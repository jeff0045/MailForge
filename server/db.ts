import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import pg from 'pg';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import ws from "ws";
import * as schema from "@shared/schema";

const { Pool: PgPool } = pg;

const OVH_DATABASE_URL = process.env.OVH_DATABASE_URL;
if (OVH_DATABASE_URL) {
  // Preserve the ORIGINAL local DATABASE_URL so dev-only subsystems (e.g. the
  // session store) can opt out of writing to the prod DB. Without this guard
  // every workspace login creates a row in the prod `session` table.
  if (process.env.DATABASE_URL && !process.env.LOCAL_DATABASE_URL) {
    process.env.LOCAL_DATABASE_URL = process.env.DATABASE_URL;
  }
  // OVH Postgres requires TLS via the `hostssl` rule. Strip any existing
  // sslmode and force sslmode=no-verify. The `pg` library's connection-string
  // parser maps `no-verify` → ssl: { rejectUnauthorized: false }, which is
  // what we want with the snake-oil cert. (`require` maps to ssl: true and
  // would ignore our explicit Pool ssl config.)
  let url = OVH_DATABASE_URL.replace(/([?&])sslmode=[^&]*&?/g, '$1').replace(/[?&]$/, '');
  url += (url.includes('?') ? '&' : '?') + 'sslmode=no-verify';
  process.env.DATABASE_URL = url;
  console.log('[db] Using OVH_DATABASE_URL override → connecting to OVH production database (TLS enforced)');
}
const isOvhTarget = !!OVH_DATABASE_URL;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

function detectDatabaseDriver(): 'neon' | 'pg' {
  const explicitDriver = process.env.DATABASE_DRIVER?.toLowerCase();
  if (explicitDriver === 'neon') return 'neon';
  if (explicitDriver === 'pg' || explicitDriver === 'postgres') return 'pg';
  
  const url = process.env.DATABASE_URL || '';
  const isNeonUrl = url.includes('neon.tech') || 
                    url.includes('.neon.') ||
                    url.includes('neon-');
  const isLocalhost = url.includes('localhost') || url.includes('127.0.0.1');
  
  if (isLocalhost) return 'pg';
  if (isNeonUrl) return 'neon';
  
  return 'pg';
}

const driverType = detectDatabaseDriver();

let pool: NeonPool | InstanceType<typeof PgPool>;
let db: ReturnType<typeof drizzleNeon> | ReturnType<typeof drizzlePg>;

if (driverType === 'neon') {
  neonConfig.webSocketConstructor = ws;
  pool = new NeonPool({ connectionString: process.env.DATABASE_URL });
  db = drizzleNeon({ client: pool as NeonPool, schema });
  console.log('[db] Using Neon serverless driver (WebSocket)');
} else {
  const isProduction = process.env.NODE_ENV === 'production';
  // When dev workspace targets OVH prod, the local dev pool of 5 is too small —
  // background pollers + dashboard fan-out (14 parallel COUNTs) saturates instantly.
  // Bump dev→prod pool to 15 so a single dashboard request can complete without
  // starving the pollers (which we also gate behind RUN_BACKGROUND_WORKERS).
  const defaultPoolMax = isProduction ? '50' : (isOvhTarget ? '15' : '5');
  const poolMax = parseInt(process.env.DB_POOL_MAX || defaultPoolMax, 10);
  const statementTimeoutMs = parseInt(process.env.DB_STATEMENT_TIMEOUT_MS || '60000', 10);
  // Read-only guard: when dev workspace is pointed at OVH prod and the operator
  // has not explicitly opted into writes, force every connection into a read-only
  // transaction by default. Writes from a dev session to prod = blast-radius
  // incident waiting to happen. Override with ALLOW_PROD_DB_FROM_DEV=true.
  const dbReadOnly = isOvhTarget && !isProduction && process.env.ALLOW_PROD_DB_FROM_DEV !== 'true';
  pool = new PgPool({
    connectionString: process.env.DATABASE_URL,
    // OVH uses a self-signed (snake-oil) TLS cert, so accept it.
    // (Prod-grade hardening = swap for a Let's Encrypt cert, then remove this.)
    ssl: isOvhTarget ? { rejectUnauthorized: false } : undefined,
    max: poolMax,
    idleTimeoutMillis: isProduction ? 30_000 : 10_000,
    connectionTimeoutMillis: 5_000,
    // libpq `options` is sent as part of the startup packet, so statement_timeout
    // is in effect BEFORE any query runs on the connection. This eliminates the
    // race where the first query on a new pool client could outlive the timeout.
    // Long-running ops can opt out via `SET LOCAL statement_timeout = 0` inside a tx.
    options: `-c statement_timeout=${statementTimeoutMs}`,
  } as any);
  // Defense-in-depth: re-issue SET on every new client in case the libpq options
  // path is not honored by the driver/server combination. Idempotent and harmless
  // if already set in startup. Run as a fire-and-forget; statement_timeout from
  // startup options is already protective for the very first query.
  (pool as InstanceType<typeof PgPool>).on('connect', (client) => {
    client.query(`SET statement_timeout = ${statementTimeoutMs}`).catch((err) => {
      console.warn('[db] failed to re-affirm statement_timeout on new connection:', err instanceof Error ? err.message : String(err));
    });
    if (dbReadOnly) {
      // SESSION-level (not LOCAL) so it persists across queries on this pooled client.
      client.query(`SET default_transaction_read_only = on`).catch((err) => {
        console.warn('[db] failed to set read-only on new connection:', err instanceof Error ? err.message : String(err));
      });
    } else if (isOvhTarget) {
      // Audit fix #4 (2026-05-13): OVH's mailforge role has
      // `default_transaction_read_only = on` set at the role level (proven
      // by `ALTER ROLE ... SET default_transaction_read_only` semantics —
      // confirmed empirically when an UPDATE silently rolled back even with
      // ALLOW_PROD_DB_FROM_DEV=true on 2026-05-13). Without this explicit
      // override, every new pool connection inherits read-only and silently
      // ROLLBACKs every COMMIT — the worst possible failure mode (no error,
      // no log, just lost writes). Mirror the read-only branch and force
      // writable transactions on every connection when the dev workspace
      // has explicitly opted into prod writes (or when this IS prod).
      client.query(`SET default_transaction_read_only = off`).catch((err) => {
        console.warn('[db] failed to set read-write on new connection:', err instanceof Error ? err.message : String(err));
      });
    }
  });
  (pool as InstanceType<typeof PgPool>).on('error', (err) => {
    // Idle client errors must be handled or pg will crash the process.
    console.error('[db] idle client error:', err instanceof Error ? err.message : String(err));
  });
  db = drizzlePg({ client: pool as InstanceType<typeof PgPool>, schema });
  console.log(`[db] Using standard PostgreSQL driver (pg) — pool max=${poolMax}, statement_timeout=${statementTimeoutMs}ms${dbReadOnly ? ', READ-ONLY (dev→prod safety; set ALLOW_PROD_DB_FROM_DEV=true to override)' : ''}`);

  // Saturation watchdog: every 30s, log warn if active connections > 80% of pool,
  // log critical if any clients are waiting on a free connection. Run in ALL envs
  // (was prod-only) — dev workspace hitting prod is exactly when starvation occurs.
  const watchdog = setInterval(() => {
    const p = pool as InstanceType<typeof PgPool>;
    const total = (p as any).totalCount ?? 0;
    const idle = (p as any).idleCount ?? 0;
    const waiting = (p as any).waitingCount ?? 0;
    const active = total - idle;
    const pct = poolMax > 0 ? Math.round((active / poolMax) * 100) : 0;
    if (waiting > 0) {
      console.error(`[db-watchdog] CRITICAL: ${waiting} client(s) waiting for connection (active=${active}/${poolMax}, idle=${idle}). Pool exhausted.`);
    } else if (pct >= 80) {
      console.warn(`[db-watchdog] HIGH: pool at ${pct}% (active=${active}/${poolMax}, idle=${idle})`);
    }
  }, 30_000);
  if (watchdog.unref) watchdog.unref();
}

export function getPoolStats(): { total: number; idle: number; waiting: number; max: number; activePct: number } {
  const p = pool as any;
  const total = p.totalCount ?? 0;
  const idle = p.idleCount ?? 0;
  const waiting = p.waitingCount ?? 0;
  const max = (p.options?.max ?? p.totalCount ?? 0);
  const active = total - idle;
  return { total, idle, waiting, max, activePct: max > 0 ? Math.round((active / max) * 100) : 0 };
}

export { pool, db };
