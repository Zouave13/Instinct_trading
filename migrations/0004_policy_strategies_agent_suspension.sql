-- Registre des stratégies (attribution et audit) : une ligne par strategy_id rencontré, borné par la politique.
-- Une stratégie est un identifiant d'attribution, jamais du code exécuté par le serveur.
CREATE TABLE strategy_registry (
  strategy_id        TEXT PRIMARY KEY,
  first_principal_id UUID REFERENCES principals(id),
  first_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  orders_count       INTEGER NOT NULL DEFAULT 0
);
INSERT INTO strategy_registry (strategy_id, first_principal_id, first_seen_at, last_seen_at, orders_count)
SELECT DISTINCT ON (strategy_id) strategy_id, principal_id, MIN(created_at) OVER w, MAX(created_at) OVER w, COUNT(*) OVER w
  FROM orders
WINDOW w AS (PARTITION BY strategy_id)
 ORDER BY strategy_id, created_at;

-- Suspension initiée par l'AGENT (Instinct), distincte de la pause de l'administrateur : l'agent peut lever
-- sa propre suspension, jamais une pause de l'administrateur.
ALTER TABLE system_state
  ADD COLUMN agent_suspended        BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN agent_suspended_reason TEXT,
  ADD COLUMN agent_suspended_by     TEXT,
  ADD COLUMN agent_suspended_at     TIMESTAMPTZ;
