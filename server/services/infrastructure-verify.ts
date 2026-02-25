import * as net from "net";
import * as tls from "tls";
import * as dns from "dns";
import { promisify } from "util";

const reverseLookup = promisify(dns.reverse);

interface RdnsResult {
  success: boolean;
  ip: string;
  hostname: string | null;
  message: string;
}

interface TlsResult {
  success: boolean;
  host: string;
  port: number;
  supportsStarttls: boolean;
  tlsVersion: string | null;
  cipher: string | null;
  certIssuer: string | null;
  certExpiry: Date | null;
  message: string;
}

interface InfrastructureReport {
  timestamp: Date;
  rdns: RdnsResult;
  tls: TlsResult;
  recommendations: string[];
}

export class InfrastructureVerifyService {
  /**
   * Verify rDNS (PTR record) for an IP address
   */
  async verifyRdns(ipAddress: string): Promise<RdnsResult> {
    try {
      // Validate IP format
      if (!net.isIP(ipAddress)) {
        return {
          success: false,
          ip: ipAddress,
          hostname: null,
          message: `Invalid IP address format: ${ipAddress}`,
        };
      }

      const hostnames = await reverseLookup(ipAddress);
      if (hostnames && hostnames.length > 0) {
        return {
          success: true,
          ip: ipAddress,
          hostname: hostnames[0],
          message: `rDNS Success: ${ipAddress} resolves to ${hostnames[0]}`,
        };
      }

      return {
        success: false,
        ip: ipAddress,
        hostname: null,
        message: `No PTR record found for ${ipAddress}`,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      return {
        success: false,
        ip: ipAddress,
        hostname: null,
        message: `rDNS lookup failed: ${errorMessage}`,
      };
    }
  }

  /**
   * Verify SMTP server supports TLS encryption
   */
  async verifySmtpTls(host: string, port: number = 587, timeout: number = 10000): Promise<TlsResult> {
    return new Promise((resolve) => {
      const result: TlsResult = {
        success: false,
        host,
        port,
        supportsStarttls: false,
        tlsVersion: null,
        cipher: null,
        certIssuer: null,
        certExpiry: null,
        message: "",
      };

      const socket = new net.Socket();
      let buffer = "";
      let starttlsSent = false;

      const cleanup = () => {
        socket.removeAllListeners();
        socket.destroy();
      };

      const timeoutId = setTimeout(() => {
        result.message = `Connection timeout after ${timeout}ms`;
        cleanup();
        resolve(result);
      }, timeout);

      socket.on("error", (err) => {
        clearTimeout(timeoutId);
        result.message = `Connection error: ${err.message}`;
        cleanup();
        resolve(result);
      });

      socket.on("data", (data) => {
        buffer += data.toString();
        const lines = buffer.split("\r\n");

        for (const line of lines) {
          // Server greeting
          if (line.startsWith("220") && !starttlsSent) {
            socket.write("EHLO localhost\r\n");
          }
          // EHLO response - check for STARTTLS
          else if (line.includes("STARTTLS")) {
            result.supportsStarttls = true;
          }
          // End of EHLO response
          else if (line.startsWith("250 ") && result.supportsStarttls && !starttlsSent) {
            starttlsSent = true;
            socket.write("STARTTLS\r\n");
          }
          // STARTTLS ready
          else if (line.startsWith("220") && starttlsSent) {
            // Upgrade to TLS
            const tlsSocket = tls.connect(
              {
                socket,
                host,
                minVersion: "TLSv1.2",
                rejectUnauthorized: false, // We want to check the cert even if self-signed
              },
              () => {
                clearTimeout(timeoutId);
                result.success = true;
                result.tlsVersion = tlsSocket.getProtocol() || null;
                const cipher = tlsSocket.getCipher();
                result.cipher = cipher?.name || null;

                const cert = tlsSocket.getPeerCertificate();
                if (cert && Object.keys(cert).length > 0) {
                  result.certIssuer = cert.issuer?.O || cert.issuer?.CN || null;
                  result.certExpiry = cert.valid_to ? new Date(cert.valid_to) : null;
                }

                result.message = `TLS Success: ${result.tlsVersion} with ${result.cipher}`;
                tlsSocket.end();
                resolve(result);
              }
            );

            tlsSocket.on("error", (err) => {
              clearTimeout(timeoutId);
              result.message = `TLS handshake failed: ${err.message}`;
              cleanup();
              resolve(result);
            });
            return;
          }
          // STARTTLS not supported after EHLO complete
          else if (line.startsWith("250 ") && !result.supportsStarttls && !starttlsSent) {
            clearTimeout(timeoutId);
            result.message = "Server does not support STARTTLS";
            socket.write("QUIT\r\n");
            cleanup();
            resolve(result);
            return;
          }
        }
      });

      socket.connect(port, host);
    });
  }

  /**
   * Run full infrastructure verification
   */
  async verifyInfrastructure(ipAddress: string, smtpHost: string, smtpPort: number = 587): Promise<InfrastructureReport> {
    const [rdns, tlsCheck] = await Promise.all([
      this.verifyRdns(ipAddress),
      this.verifySmtpTls(smtpHost, smtpPort),
    ]);

    const recommendations: string[] = [];

    // rDNS recommendations
    if (!rdns.success) {
      recommendations.push("Configure PTR record for your VPS IP to match your sending domain (e.g., mail.yourdomain.com)");
    } else if (rdns.hostname && !rdns.hostname.includes("mail")) {
      recommendations.push("Consider using a hostname that clearly identifies the server as a mail server (e.g., mail.domain.com)");
    }

    // TLS recommendations
    if (!tlsCheck.success) {
      if (!tlsCheck.supportsStarttls) {
        recommendations.push("Enable STARTTLS on your SMTP server - required for 2026 compliance");
      } else {
        recommendations.push("Fix TLS configuration - handshake failed");
      }
    } else {
      if (tlsCheck.tlsVersion && !["TLSv1.2", "TLSv1.3"].includes(tlsCheck.tlsVersion)) {
        recommendations.push(`Upgrade TLS version from ${tlsCheck.tlsVersion} to TLS 1.2 or higher`);
      }
      if (tlsCheck.certExpiry) {
        const daysUntilExpiry = Math.ceil((tlsCheck.certExpiry.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
        if (daysUntilExpiry < 30) {
          recommendations.push(`SSL certificate expires in ${daysUntilExpiry} days - renew soon`);
        }
      }
      if (tlsCheck.certIssuer === "Self-Signed" || tlsCheck.certIssuer?.toLowerCase().includes("self")) {
        recommendations.push("Replace self-signed certificate with one from a trusted CA (e.g., Let's Encrypt)");
      }
    }

    return {
      timestamp: new Date(),
      rdns,
      tls: tlsCheck,
      recommendations,
    };
  }
}

export const infrastructureVerifyService = new InfrastructureVerifyService();
