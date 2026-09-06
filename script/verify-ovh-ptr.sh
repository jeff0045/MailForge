#!/usr/bin/env bash
# G2 verification script — runs ON the OVH VPS via sshpass.
# Audits PTR (reverse DNS) records for every public IPv4 assigned to the box,
# then cross-checks each against the expected mail.* hostname our SMTP provider
# advertises in its EHLO greeting (server/providers/smtp.ts:212 PORT_TO_HOSTNAME).
#
# Usage:  bash script/verify-ovh-ptr.sh
# Reads $OVH_SSH_USER / $OVH_SSH_HOST / $OVH_SSH_PASSWORD from env.
#
# Output: one row per IP — IP | PTR record | matches HELO domain? | status
# A "MISMATCH" or "NO_PTR" row is something to fix in the OVH control panel.

set -euo pipefail

if [ -z "${OVH_SSH_PASSWORD:-}" ] || [ -z "${OVH_SSH_USER:-}" ] || [ -z "${OVH_SSH_HOST:-}" ]; then
  echo "ERROR: OVH_SSH_USER / OVH_SSH_HOST / OVH_SSH_PASSWORD must be set in env." >&2
  exit 2
fi

export SSHPASS="$OVH_SSH_PASSWORD"

sshpass -e ssh -o StrictHostKeyChecking=no -o ConnectTimeout=10 \
  "$OVH_SSH_USER@$OVH_SSH_HOST" 'bash -s' <<'REMOTE'
set -euo pipefail

# Expected HELO hostnames per port (mirror of server/providers/smtp.ts:213-228).
declare -A PORT_HOST=(
  [10013]="mail.newyorkslot.com"
  [10204]="mail.american777.com"
  [10205]="mail.newfoundland777.com"
  [10207]="mail.canada777.today"
  [10210]="mail6.play-777-now.com"
  [10182]="mail.canada777.store"
  [10183]="mail8.play-777-now.com"
  [10184]="mail9.play-777-now.com"
  [10018]="mail10.play-777-now.com"
  [10025]="mail.play-777-now.com"
  [10026]="mail.newyorkslot.com"
  [10027]="mail.american777.com"
  [10028]="mail.canada777.today"
  [10029]="mail.novascotia777.com"
  [10030]="mail.newfoundland777.ca"
)

echo "=== Public IPv4 addresses on this VPS ==="
ips=$(ip -4 -o addr show scope global | awk '{print $4}' | cut -d/ -f1 | sort -u)
echo "$ips"
echo

echo "=== SMTP listener port -> bound IP ==="
# Match each listening SMTP port (10000-65535) to its bind address.
declare -A PORT_BIND
while IFS= read -r line; do
  port=$(echo "$line" | awk '{print $4}' | awk -F: '{print $NF}')
  bind=$(echo "$line" | awk '{print $4}' | sed "s/:$port$//" | tr -d '[]')
  [ -z "$port" ] && continue
  [[ "$port" =~ ^[0-9]+$ ]] || continue
  PORT_BIND[$port]="$bind"
  printf "  port %-6s -> bind %s\n" "$port" "$bind"
done < <(ss -tlnp 2>/dev/null | awk '/LISTEN/ && ($4 ~ /:1[0-9]{4}$/ || $4 ~ /:25$/)')
echo

echo "=== PTR audit (one row per public IP) ==="
printf "%-18s | %-50s | %s\n" "IP" "PTR record" "STATUS"
printf "%-18s-+-%-50s-+-%s\n" "------------------" "--------------------------------------------------" "-------------------------"
for ip in $ips; do
  # Skip private ranges
  case "$ip" in
    10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*|127.*|169.254.*) continue ;;
  esac
  ptr=$(dig +short -x "$ip" 2>/dev/null | head -1 | sed 's/\.$//')
  if [ -z "$ptr" ]; then
    status="NO_PTR (set one in OVH control panel)"
  else
    # Find any port bound to this IP, look up expected HELO
    expected=""
    for port in "${!PORT_BIND[@]}"; do
      bind="${PORT_BIND[$port]}"
      if [ "$bind" = "$ip" ] || [ "$bind" = "0.0.0.0" ] || [ "$bind" = "*" ]; then
        if [ -n "${PORT_HOST[$port]:-}" ]; then
          expected="${PORT_HOST[$port]}"
          break
        fi
      fi
    done
    if [ -z "$expected" ]; then
      status="OK_BUT_NO_PORT_MAPPING (PTR=$ptr; no SMTP listener bound to this IP)"
    elif [ "$ptr" = "$expected" ]; then
      status="MATCH (HELO=$expected)"
    else
      # Acceptable if PTR is *under* the same domain (e.g. ip6.canada777.today vs mail.canada777.today)
      ptr_domain=$(echo "$ptr" | awk -F. '{print $(NF-1)"."$NF}')
      exp_domain=$(echo "$expected" | awk -F. '{print $(NF-1)"."$NF}')
      if [ "$ptr_domain" = "$exp_domain" ]; then
        status="DOMAIN_ALIGNED (PTR=$ptr, HELO=$expected — same domain, OK)"
      else
        status="MISMATCH (PTR=$ptr, expected HELO domain=$expected — fix in OVH panel)"
      fi
    fi
  fi
  printf "%-18s | %-50s | %s\n" "$ip" "${ptr:-<none>}" "$status"
done

echo
echo "=== Summary ==="
echo "Run again any time:  bash script/verify-ovh-ptr.sh"
echo "Fix MISMATCH/NO_PTR rows in: https://www.ovh.com/manager  →  Bare Metal Cloud  →  IP  →  Reverse DNS"
REMOTE
