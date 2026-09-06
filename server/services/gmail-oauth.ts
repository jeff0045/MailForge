import crypto from "crypto";
import { log } from "../index";
import { pool } from "../db";

const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1";
const KV_KEY = "gmail_oauth_tokens";

let storedTokens: {
  access_token: string;
  refresh_token: string | null;
  expiry_date: number;
  email?: string;
} | null = null;

let pendingOAuthState: string | null = null;
let refreshPromise: Promise<string> | null = null;
let dbInitialized = false;

async function persistTokens(): Promise<void> {
  if (!storedTokens) return;
  try {
    await pool.query(
      `INSERT INTO system_kv (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [KV_KEY, JSON.stringify(storedTokens)]
    );
  } catch (err) {
    log(`Failed to persist OAuth tokens: ${err}`, "gmail-oauth");
  }
}

async function loadTokensFromDb(): Promise<void> {
  if (dbInitialized) return;
  dbInitialized = true;
  try {
    const res = await pool.query(`SELECT value FROM system_kv WHERE key = $1`, [KV_KEY]);
    if (res.rows.length > 0 && res.rows[0].value) {
      storedTokens = JSON.parse(res.rows[0].value);
      log(`Gmail OAuth tokens restored from database (${storedTokens?.email || "unknown"})`, "gmail-oauth");
    }
  } catch (err) {
    log(`Failed to load OAuth tokens from DB: ${err}`, "gmail-oauth");
  }
}

loadTokensFromDb().catch(() => {});

function getOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Google OAuth not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI.");
  }

  return { clientId, clientSecret, redirectUri };
}

async function refreshAccessTokenIfNeeded(): Promise<string> {
  if (!storedTokens) {
    throw new Error("Gmail not connected. Complete OAuth flow first.");
  }

  if (storedTokens.expiry_date > Date.now() + 60_000) {
    return storedTokens.access_token;
  }

  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = (async () => {
    try {
      if (!storedTokens!.refresh_token) {
        throw new Error("No refresh token available. Re-connect Gmail via OAuth.");
      }

      const { clientId, clientSecret } = getOAuthConfig();

      const resp = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: storedTokens!.refresh_token!,
          grant_type: "refresh_token",
        }),
      });

      if (!resp.ok) {
        const errorText = await resp.text();
        throw new Error(`Token refresh failed: ${resp.status} ${errorText}`);
      }

      const data = await resp.json() as any;
      if (!data.access_token) {
        throw new Error("Token refresh returned no access_token");
      }
      storedTokens!.access_token = data.access_token;
      storedTokens!.expiry_date = Date.now() + (data.expires_in || 3600) * 1000;
      await persistTokens();
      log("Gmail OAuth tokens refreshed and persisted", "gmail-oauth");

      return storedTokens!.access_token;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

async function gmailApiFetch(path: string, params?: Record<string, string>): Promise<any> {
  const accessToken = await refreshAccessTokenIfNeeded();
  const url = new URL(`${GMAIL_API_BASE}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    const errorText = await resp.text();
    throw new Error(`Gmail API error: ${resp.status} ${errorText}`);
  }

  return resp.json();
}

export function getAuthUrl(): { url: string; state: string } {
  const { clientId, redirectUri } = getOAuthConfig();
  const state = crypto.randomBytes(32).toString("hex");
  pendingOAuthState = state;

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
  });

  const url = `${GOOGLE_AUTH_URL}?${params.toString()}`;
  return { url, state };
}

export function validateState(state: string): boolean {
  if (!pendingOAuthState || state !== pendingOAuthState) {
    return false;
  }
  pendingOAuthState = null;
  return true;
}

export async function handleCallback(code: string): Promise<{ email: string }> {
  const { clientId, clientSecret, redirectUri } = getOAuthConfig();

  const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });

  if (!tokenResp.ok) {
    const errorText = await tokenResp.text();
    throw new Error(`Token exchange failed: ${tokenResp.status} ${errorText}`);
  }

  const tokens = await tokenResp.json() as any;

  if (!tokens.access_token) {
    throw new Error("No access token received from Google.");
  }

  const profileResp = await fetch(`${GMAIL_API_BASE}/users/me/profile`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });

  if (!profileResp.ok) {
    const errorText = await profileResp.text();
    throw new Error(`Gmail profile fetch failed: ${profileResp.status} ${errorText}`);
  }

  const profile = await profileResp.json() as any;
  const email = profile.emailAddress || "unknown";

  storedTokens = {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token || null,
    expiry_date: Date.now() + (tokens.expires_in || 3600) * 1000,
    email,
  };

  await persistTokens();
  log(`Gmail OAuth connected and persisted: ${email}`, "gmail-oauth");
  return { email };
}

export async function getConnectionStatus(): Promise<{ connected: boolean; email?: string }> {
  await loadTokensFromDb();
  if (!storedTokens) {
    return { connected: false };
  }
  return { connected: true, email: storedTokens.email };
}

export async function disconnectGmail(): Promise<void> {
  storedTokens = null;
  try {
    await pool.query(`DELETE FROM system_kv WHERE key = $1`, [KV_KEY]);
  } catch (err) {
    log(`Failed to clear OAuth tokens from DB: ${err}`, "gmail-oauth");
  }
  log("Gmail OAuth disconnected", "gmail-oauth");
}

export async function getAuthenticatedGmailClient() {
  await loadTokensFromDb();
  if (!storedTokens) {
    throw new Error("Gmail not connected. Complete OAuth flow first.");
  }
  await refreshAccessTokenIfNeeded();
  return {
    users: {
      messages: {
        list: async (params: { userId: string; q: string; maxResults: number }) => {
          const data = await gmailApiFetch(`/users/${params.userId}/messages`, {
            q: params.q,
            maxResults: String(params.maxResults),
          });
          return { data };
        },
        get: async (params: { userId: string; id: string; format: string; metadataHeaders?: string[] }) => {
          const queryParams: Record<string, string> = { format: params.format };
          if (params.metadataHeaders) {
            queryParams.metadataHeaders = params.metadataHeaders.join(",");
          }
          const data = await gmailApiFetch(`/users/${params.userId}/messages/${params.id}`, queryParams);
          return { data };
        },
      },
      getProfile: async (params: { userId: string }) => {
        const data = await gmailApiFetch(`/users/${params.userId}/profile`);
        return { data };
      },
    },
  };
}

export async function searchGmailForSubject(
  subject: string
): Promise<{ found: boolean; folder?: string; headers?: Record<string, string>; snippet?: string }> {
  const gmail = await getAuthenticatedGmailClient();

  const inboxRes = await gmail.users.messages.list({
    userId: "me",
    q: `subject:"${subject}" in:inbox`,
    maxResults: 1,
  });

  if (inboxRes.data.messages && inboxRes.data.messages.length > 0) {
    const msgId = inboxRes.data.messages[0].id!;
    const msg = await gmail.users.messages.get({
      userId: "me",
      id: msgId,
      format: "full",
    });

    const hdrs: Record<string, string> = {};
    for (const h of (msg.data.payload?.headers || [])) {
      if (h.name && h.value) hdrs[h.name] = h.value;
    }

    return { found: true, folder: "INBOX", headers: hdrs, snippet: msg.data.snippet || "" };
  }

  const spamRes = await gmail.users.messages.list({
    userId: "me",
    q: `subject:"${subject}" in:spam`,
    maxResults: 1,
  });

  if (spamRes.data.messages && spamRes.data.messages.length > 0) {
    const msgId = spamRes.data.messages[0].id!;
    const msg = await gmail.users.messages.get({
      userId: "me",
      id: msgId,
      format: "full",
    });

    const hdrs: Record<string, string> = {};
    for (const h of (msg.data.payload?.headers || [])) {
      if (h.name && h.value) hdrs[h.name] = h.value;
    }

    return { found: true, folder: "[Gmail]/Spam", headers: hdrs, snippet: msg.data.snippet || "" };
  }

  return { found: false };
}
