import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import pg from 'pg';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import ws from "ws";
import * as schema from "@shared/schema";

const { Pool: PgPool } = pg;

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
  pool = new PgPool({ connectionString: process.env.DATABASE_URL });
  db = drizzlePg({ client: pool as InstanceType<typeof PgPool>, schema });
  console.log('[db] Using standard PostgreSQL driver (pg)');
}

export { pool, db };
