-- T-OVH-10: per-IP daily inbox-placement scoring (idempotent)
-- Mirrors shared/schema.ts:nodeSeedScores. One row per (node, seed-account, sweep).

CREATE TABLE IF NOT EXISTS node_seed_scores (
  id                SERIAL PRIMARY KEY,
  node_id           INTEGER NOT NULL,
  run_id            VARCHAR(100) NOT NULL,
  seed_account      VARCHAR(255) NOT NULL,
  recipient_isp     VARCHAR(50)  NOT NULL DEFAULT 'gmail',
  delivery_status   VARCHAR(30)  NOT NULL,
  smtp_send_success BOOLEAN      NOT NULL,
  triggered         VARCHAR(20)  NOT NULL DEFAULT 'ovh-sweep',
  duration_ms       INTEGER,
  created_at        TIMESTAMP    NOT NULL DEFAULT NOW()
);

-- Hot path: aggregate by node over a recency window. Composite (node_id, created_at DESC).
CREATE INDEX IF NOT EXISTS idx_node_seed_scores_node_created
  ON node_seed_scores (node_id, created_at DESC);

-- Secondary: lookup by run_id (debugging a single sweep).
CREATE INDEX IF NOT EXISTS idx_node_seed_scores_run
  ON node_seed_scores (run_id);
