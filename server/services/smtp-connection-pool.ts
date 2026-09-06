import type { Node } from "@shared/schema";

export interface PooledConnection {
  nodeId: number;
  createdAt: Date;
  lastUsedAt: Date;
  useCount: number;
  isHealthy: boolean;
  errorCount: number;
}

export interface PoolConfig {
  maxConnectionsPerNode: number;
  connectionTtlMs: number;
  idleTimeoutMs: number;
  healthCheckIntervalMs: number;
  maxErrorsBeforeEvict: number;
  maxUseCount: number;
}

export interface PoolStats {
  totalConnections: number;
  activeConnections: number;
  idleConnections: number;
  evictedConnections: number;
  createdConnections: number;
  nodeBreakdown: Record<number, {
    total: number;
    active: number;
    idle: number;
    avgAge: number;
    avgUseCount: number;
    healthyCount: number;
  }>;
}

const DEFAULT_POOL_CONFIG: PoolConfig = {
  maxConnectionsPerNode: 10,
  connectionTtlMs: 30 * 60 * 1000,
  idleTimeoutMs: 5 * 60 * 1000,
  healthCheckIntervalMs: 60 * 1000,
  maxErrorsBeforeEvict: 3,
  maxUseCount: 100,
};

interface PoolEntry {
  connection: PooledConnection;
  inUse: boolean;
  lastHealthCheck: Date;
}

const connectionPools: Map<number, PoolEntry[]> = new Map();
let totalCreated = 0;
let totalEvicted = 0;
let healthCheckTimer: ReturnType<typeof setInterval> | null = null;

export class SmtpConnectionPool {
  private config: PoolConfig;

  constructor(config?: Partial<PoolConfig>) {
    this.config = { ...DEFAULT_POOL_CONFIG, ...config };
  }

  initialize(): void {
    if (healthCheckTimer) return;
    healthCheckTimer = setInterval(() => this.runHealthChecks(), this.config.healthCheckIntervalMs);
    console.log("[smtp-pool] Connection pool initialized");
  }

  shutdown(): void {
    if (healthCheckTimer) {
      clearInterval(healthCheckTimer);
      healthCheckTimer = null;
    }
    connectionPools.clear();
    console.log("[smtp-pool] Connection pool shut down");
  }

  acquire(nodeId: number): PooledConnection | null {
    const pool = connectionPools.get(nodeId) || [];
    const now = new Date();

    const availableEntry = pool.find(entry =>
      !entry.inUse &&
      entry.connection.isHealthy &&
      entry.connection.useCount < this.config.maxUseCount &&
      (now.getTime() - entry.connection.createdAt.getTime()) < this.config.connectionTtlMs
    );

    if (availableEntry) {
      availableEntry.inUse = true;
      availableEntry.connection.lastUsedAt = now;
      availableEntry.connection.useCount++;
      return availableEntry.connection;
    }

    const activeCount = pool.filter(e => e.inUse).length;
    if (activeCount >= this.config.maxConnectionsPerNode) {
      return null;
    }

    const newConnection: PooledConnection = {
      nodeId,
      createdAt: now,
      lastUsedAt: now,
      useCount: 1,
      isHealthy: true,
      errorCount: 0,
    };

    const entry: PoolEntry = {
      connection: newConnection,
      inUse: true,
      lastHealthCheck: now,
    };

    pool.push(entry);
    connectionPools.set(nodeId, pool);
    totalCreated++;

    return newConnection;
  }

  release(nodeId: number, connection: PooledConnection, hadError: boolean = false): void {
    const pool = connectionPools.get(nodeId);
    if (!pool) return;

    const entry = pool.find(e => e.connection === connection);
    if (!entry) return;

    entry.inUse = false;
    entry.connection.lastUsedAt = new Date();

    if (hadError) {
      entry.connection.errorCount++;
      if (entry.connection.errorCount >= this.config.maxErrorsBeforeEvict) {
        entry.connection.isHealthy = false;
        this.evictEntry(nodeId, entry);
      }
    } else {
      entry.connection.errorCount = 0;
    }
  }

  private evictEntry(nodeId: number, entry: PoolEntry): void {
    const pool = connectionPools.get(nodeId);
    if (!pool) return;

    const index = pool.indexOf(entry);
    if (index !== -1) {
      pool.splice(index, 1);
      totalEvicted++;
    }
  }

  private runHealthChecks(): void {
    const now = new Date();

    for (const [nodeId, pool] of Array.from(connectionPools.entries())) {
      const toEvict: PoolEntry[] = [];

      for (const entry of pool) {
        if (entry.inUse) continue;

        const age = now.getTime() - entry.connection.createdAt.getTime();
        if (age > this.config.connectionTtlMs) {
          toEvict.push(entry);
          continue;
        }

        const idleTime = now.getTime() - entry.connection.lastUsedAt.getTime();
        if (idleTime > this.config.idleTimeoutMs) {
          toEvict.push(entry);
          continue;
        }

        if (!entry.connection.isHealthy) {
          toEvict.push(entry);
          continue;
        }

        entry.lastHealthCheck = now;
      }

      for (const entry of toEvict) {
        this.evictEntry(nodeId, entry);
      }

      if (pool.length === 0) {
        connectionPools.delete(nodeId);
      }
    }
  }

  getStats(): PoolStats {
    let totalConnections = 0;
    let activeConnections = 0;
    let idleConnections = 0;
    const nodeBreakdown: Record<number, {
      total: number;
      active: number;
      idle: number;
      avgAge: number;
      avgUseCount: number;
      healthyCount: number;
    }> = {};

    const now = Date.now();

    for (const [nodeId, pool] of Array.from(connectionPools.entries())) {
      let nodeActive = 0;
      let nodeIdle = 0;
      let totalAge = 0;
      let totalUse = 0;
      let healthy = 0;

      for (const entry of pool) {
        if (entry.inUse) {
          nodeActive++;
          activeConnections++;
        } else {
          nodeIdle++;
          idleConnections++;
        }
        totalAge += now - entry.connection.createdAt.getTime();
        totalUse += entry.connection.useCount;
        if (entry.connection.isHealthy) healthy++;
      }

      totalConnections += pool.length;

      nodeBreakdown[nodeId] = {
        total: pool.length,
        active: nodeActive,
        idle: nodeIdle,
        avgAge: pool.length > 0 ? Math.round(totalAge / pool.length / 1000) : 0,
        avgUseCount: pool.length > 0 ? Math.round(totalUse / pool.length) : 0,
        healthyCount: healthy,
      };
    }

    return {
      totalConnections,
      activeConnections,
      idleConnections,
      evictedConnections: totalEvicted,
      createdConnections: totalCreated,
      nodeBreakdown,
    };
  }

  getNodePoolSize(nodeId: number): number {
    return connectionPools.get(nodeId)?.length || 0;
  }

  getNodeActiveCount(nodeId: number): number {
    return connectionPools.get(nodeId)?.filter(e => e.inUse).length || 0;
  }

  drainNode(nodeId: number): void {
    const pool = connectionPools.get(nodeId);
    if (!pool) return;

    for (const entry of pool) {
      if (!entry.inUse) {
        totalEvicted++;
      }
    }

    const active = pool.filter(e => e.inUse);
    connectionPools.set(nodeId, active);

    if (active.length === 0) {
      connectionPools.delete(nodeId);
    }

    console.log(`[smtp-pool] Drained idle connections for node ${nodeId}`);
  }

  updateConfig(config: Partial<PoolConfig>): void {
    this.config = { ...this.config, ...config };
    console.log("[smtp-pool] Configuration updated");
  }
}

export const smtpConnectionPool = new SmtpConnectionPool();
