-- DTrader - schéma initial.
-- Toutes les quantités financières sont en NUMERIC (jamais de float).
-- Les identifiants Polymarket (ids de marché, token/position ids, order hash) sont en TEXT.

CREATE TABLE principals (
  id            UUID PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL CHECK (kind IN ('agent', 'operator', 'telegram')),
  scopes        TEXT[] NOT NULL,
  token_hash    BYTEA UNIQUE,              -- SHA-256 du token, jamais le token
  token_prefix  TEXT,                      -- 8 premiers caractères, pour identification humaine
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ,
  last_used_at  TIMESTAMPTZ,
  CHECK (scopes <@ ARRAY['read', 'trade', 'cancel', 'admin']::TEXT[])
);

CREATE TABLE audit_log (
  id            BIGSERIAL PRIMARY KEY,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  principal_id  UUID REFERENCES principals(id),
  actor         TEXT NOT NULL,             -- nom lisible (principal, telegram:<user_id>, system)
  action        TEXT NOT NULL,
  request_id    TEXT,
  details       JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_at_idx ON audit_log (at DESC);

-- État global (une seule ligne).
CREATE TABLE system_state (
  id            SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  mode          TEXT NOT NULL DEFAULT 'read_only' CHECK (mode IN ('read_only', 'paper', 'live')),
  paused        BOOLEAN NOT NULL DEFAULT false,
  paused_reason TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    TEXT NOT NULL DEFAULT 'migration'
);
INSERT INTO system_state (id) VALUES (1);

-- Configuration de trading versionnée (limites, whitelist, groupes corrélés, stratégies, alertes).
-- La version active est la plus grande. Les versions ne sont jamais modifiées.
CREATE TABLE trading_config_versions (
  version       INTEGER PRIMARY KEY,
  config        JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    TEXT NOT NULL,
  comment       TEXT
);

-- Provenance des assets : chaque recherche / détail enregistre ce qui a été montré au principal.
CREATE TABLE discovery_refs (
  ref           TEXT PRIMARY KEY,
  principal_id  UUID NOT NULL REFERENCES principals(id),
  source        TEXT NOT NULL,             -- 'search' | 'market_detail'
  query         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX discovery_refs_expires_idx ON discovery_refs (expires_at);

CREATE TABLE discovery_assets (
  ref              TEXT NOT NULL REFERENCES discovery_refs(ref) ON DELETE CASCADE,
  market_id        TEXT NOT NULL,
  asset_id         TEXT NOT NULL,
  asset_type       TEXT NOT NULL CHECK (asset_type IN ('token_id', 'position_id')),
  outcome_index    SMALLINT NOT NULL,
  outcome_label    TEXT NOT NULL,
  condition_id     TEXT,
  event_id         TEXT,
  protocol_version TEXT NOT NULL CHECK (protocol_version IN ('v1', 'v2')),
  neg_risk         BOOLEAN,
  PRIMARY KEY (ref, market_id, asset_id)
);

CREATE TABLE accounts (
  id             TEXT PRIMARY KEY,          -- 'live:<wallet>' ou 'paper:<nom>'
  mode           TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
  wallet_address TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Intentions et ordres. Contrainte d'idempotence : (account_id, client_order_id).
CREATE TABLE orders (
  id                     UUID PRIMARY KEY,
  account_id             TEXT NOT NULL REFERENCES accounts(id),
  client_order_id        TEXT NOT NULL,
  principal_id           UUID REFERENCES principals(id),
  actor                  TEXT NOT NULL,
  channel                TEXT NOT NULL CHECK (channel IN ('api', 'telegram')),
  mode                   TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
  payload_hash           TEXT NOT NULL,
  request_payload        JSONB NOT NULL,
  discovery_ref          TEXT,
  market_id              TEXT NOT NULL,
  condition_id           TEXT,
  event_id               TEXT,
  asset_id               TEXT NOT NULL,
  asset_type             TEXT CHECK (asset_type IN ('token_id', 'position_id')),
  protocol_version       TEXT CHECK (protocol_version IN ('v1', 'v2')),
  neg_risk               BOOLEAN,
  outcome_label          TEXT,
  side                   TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  limit_price            NUMERIC(20, 10) NOT NULL,
  quantity               NUMERIC(30, 10) NOT NULL,
  time_in_force          TEXT NOT NULL CHECK (time_in_force IN ('GTC', 'GTD')),
  expires_at             TIMESTAMPTZ,
  post_only              BOOLEAN NOT NULL DEFAULT false,
  strategy_id            TEXT NOT NULL,
  decision_id            TEXT NOT NULL,
  config_version         INTEGER,
  state                  TEXT NOT NULL CHECK (state IN (
                           'received', 'validated', 'submitting', 'unknown', 'open',
                           'partially_filled', 'filled', 'cancelled', 'expired', 'rejected')),
  upstream_status        TEXT,
  order_id               TEXT UNIQUE,      -- identifiant Polymarket (order hash) ou 'paper:<uuid>'
  precomputed_order_hash TEXT,
  signed_order           JSONB,            -- ordre signé persisté AVANT envoi (ne contient pas de clé privée)
  filled_quantity        NUMERIC(30, 10) NOT NULL DEFAULT 0,
  filled_notional        NUMERIC(30, 10) NOT NULL DEFAULT 0,
  fees_paid              NUMERIC(30, 10) NOT NULL DEFAULT 0,
  reserved_cash          NUMERIC(30, 10) NOT NULL DEFAULT 0,
  reserved_shares        NUMERIC(30, 10) NOT NULL DEFAULT 0,
  fee_rate_reserved      NUMERIC(20, 10) NOT NULL DEFAULT 0,
  reject_code            TEXT,
  reject_reason          TEXT,
  cancel_requested_at    TIMESTAMPTZ,
  cancel_state           TEXT CHECK (cancel_state IN ('requested', 'confirmed', 'not_cancelled', 'uncertain')),
  reconcile_state        TEXT NOT NULL DEFAULT 'none' CHECK (reconcile_state IN ('none', 'pending', 'ok', 'divergent', 'indeterminate')),
  unknown_since          TIMESTAMPTZ,
  last_reconciled_at     TIMESTAMPTZ,
  validated_at           TIMESTAMPTZ,
  submitted_at           TIMESTAMPTZ,
  request_id             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, client_order_id)
);
CREATE INDEX orders_state_idx ON orders (state);
CREATE INDEX orders_account_state_idx ON orders (account_id, state);
CREATE INDEX orders_created_idx ON orders (account_id, created_at DESC);

CREATE TABLE order_events (
  id          BIGSERIAL PRIMARY KEY,
  order_uuid  UUID NOT NULL REFERENCES orders(id),
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  from_state  TEXT,
  to_state    TEXT NOT NULL,
  source      TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX order_events_order_idx ON order_events (order_uuid, at);

-- Exécutions (fills). Dédupliquées par (account_id, fill_id, order_id).
CREATE TABLE fills (
  id                BIGSERIAL PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  fill_id           TEXT NOT NULL,          -- identifiant du trade Polymarket ou 'paper:<uuid>'
  order_id          TEXT NOT NULL,          -- order hash de NOTRE ordre impliqué
  order_uuid        UUID REFERENCES orders(id),
  market_id         TEXT,
  condition_id      TEXT,
  asset_id          TEXT NOT NULL,
  side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  price             NUMERIC(20, 10) NOT NULL,
  quantity          NUMERIC(30, 10) NOT NULL,
  fee               NUMERIC(30, 10),        -- null = inconnu (jamais 0 inventé)
  fee_currency      TEXT,
  liquidity_role    TEXT CHECK (liquidity_role IN ('maker', 'taker')),
  settlement_status TEXT NOT NULL CHECK (settlement_status IN ('matched', 'mined', 'confirmed', 'retrying', 'failed', 'simulated')),
  upstream_status   TEXT,
  tx_hash           TEXT,
  matched_at        TIMESTAMPTZ NOT NULL,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  source            TEXT NOT NULL,          -- 'clob_rest' | 'clob_ws' | 'paper_model_v1'
  UNIQUE (account_id, fill_id, order_id)
);
CREATE INDEX fills_account_time_idx ON fills (account_id, matched_at DESC, id DESC);

-- Instantanés de compte (live) : solde de collatéral, allowances, positions.
CREATE TABLE balance_snapshots (
  id              BIGSERIAL PRIMARY KEY,
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  as_of           TIMESTAMPTZ NOT NULL,
  collateral_base TEXT,                     -- unités de base (6 décimales pUSD), texte brut upstream
  allowances      JSONB,
  source          TEXT NOT NULL
);
CREATE INDEX balance_snapshots_idx ON balance_snapshots (account_id, as_of DESC);

CREATE TABLE position_snapshots (
  account_id   TEXT NOT NULL REFERENCES accounts(id),
  asset_id     TEXT NOT NULL,
  condition_id TEXT,
  size         NUMERIC(30, 10) NOT NULL,
  payload      JSONB NOT NULL,
  as_of        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (account_id, asset_id)
);

-- Ledger paper : apports de cash fictif explicitement identifiés.
CREATE TABLE paper_cash_movements (
  id          BIGSERIAL PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES accounts(id),
  amount      NUMERIC(30, 10) NOT NULL,
  reason      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  TEXT NOT NULL
);

-- Telegram : file durable des updates (dédupliqués par update_id) avant acquittement.
CREATE TABLE telegram_updates (
  update_id     BIGINT PRIMARY KEY,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload       JSONB NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed', 'ignored')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  locked_until  TIMESTAMPTZ,
  processed_at  TIMESTAMPTZ,
  error         TEXT
);
CREATE INDEX telegram_updates_pending_idx ON telegram_updates (status, received_at) WHERE status IN ('pending', 'processing');

-- Messages Telegram sortants (notifications) : outbox dédupliquée.
CREATE TABLE telegram_outbox (
  id              BIGSERIAL PRIMARY KEY,
  chat_id         BIGINT NOT NULL,
  text            TEXT NOT NULL,
  dedupe_key      TEXT UNIQUE,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
CREATE INDEX telegram_outbox_pending_idx ON telegram_outbox (status, next_attempt_at) WHERE status = 'pending';

-- Événements pour Instinct (callbacks signés) : outbox transactionnelle.
CREATE TABLE event_outbox (
  event_id        UUID PRIMARY KEY,
  seq             BIGSERIAL NOT NULL UNIQUE,   -- curseur monotone pour GET /v1/events
  type            TEXT NOT NULL,
  payload         JSONB NOT NULL,
  dedupe_key      TEXT UNIQUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead', 'disabled')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  delivered_at    TIMESTAMPTZ
);
CREATE INDEX event_outbox_pending_idx ON event_outbox (status, next_attempt_at) WHERE status = 'pending';

-- Échantillons de prix pour les alertes de variation absolue.
CREATE TABLE price_samples (
  asset_id   TEXT NOT NULL,
  at         TIMESTAMPTZ NOT NULL,
  midpoint   NUMERIC(20, 10),
  best_bid   NUMERIC(20, 10),
  best_ask   NUMERIC(20, 10),
  PRIMARY KEY (asset_id, at)
);

CREATE TABLE price_alert_state (
  asset_id       TEXT PRIMARY KEY,
  last_alert_at  TIMESTAMPTZ NOT NULL,
  last_reference NUMERIC(20, 10),
  last_price     NUMERIC(20, 10)
);

-- Suivi de l'état de résolution des marchés surveillés.
CREATE TABLE market_watch (
  market_id      TEXT PRIMARY KEY,
  condition_id   TEXT,
  last_state     JSONB NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tâches planifiées persistantes et dédupliquées (ex. rapport de midi).
CREATE TABLE scheduled_runs (
  job         TEXT NOT NULL,
  period_key  TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  status      TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  details     JSONB,
  PRIMARY KEY (job, period_key)
);

-- Santé des composants (heartbeat du worker, état du flux temps réel).
CREATE TABLE component_health (
  component   TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Métadonnées des assets vus (découverte, ordres) : rattachement asset -> marché / événement.
CREATE TABLE asset_meta (
  asset_id          TEXT PRIMARY KEY,
  asset_type        TEXT NOT NULL CHECK (asset_type IN ('token_id', 'position_id')),
  protocol_version  TEXT NOT NULL CHECK (protocol_version IN ('v1', 'v2')),
  market_id         TEXT NOT NULL,
  condition_id      TEXT,
  event_id          TEXT,
  outcome_index     SMALLINT,
  outcome_label     TEXT,
  question          TEXT,
  end_date          TIMESTAMPTZ,
  neg_risk          BOOLEAN,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX asset_meta_market_idx ON asset_meta (market_id);

-- Valorisation périodique du portefeuille (seuil de perte journalière, rapport de midi).
CREATE TABLE portfolio_snapshots (
  id            BIGSERIAL PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  as_of         TIMESTAMPTZ NOT NULL,
  cash          NUMERIC(30, 10),
  positions_value NUMERIC(30, 10),
  equity        NUMERIC(30, 10),
  complete      BOOLEAN NOT NULL,        -- false si un prix manquait (valeur partielle)
  details       JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX portfolio_snapshots_idx ON portfolio_snapshots (account_id, as_of DESC);

-- Actions Telegram sensibles en deux temps (/order, /cancel_all, /mode) : confirmation explicite.
CREATE TABLE telegram_pending_actions (
  code          TEXT PRIMARY KEY,
  chat_id       BIGINT NOT NULL,
  user_id       BIGINT NOT NULL,
  action        JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  consumed_at   TIMESTAMPTZ
);

-- Configuration de risque initiale : AUCUN ordre possible (whitelist et stratégies vides).
-- L'utilisateur doit définir ses propres limites (commande admin), jamais Instinct.
INSERT INTO trading_config_versions (version, config, created_by, comment) VALUES (
  1,
  '{
    "allowed_strategies": [],
    "whitelist": { "market_ids": [], "event_ids": [] },
    "correlated_groups": [],
    "limits": {
      "max_order_notional": "5",
      "max_market_exposure": "10",
      "max_event_exposure": "20",
      "max_group_exposure": "20",
      "max_total_exposure": "50",
      "max_open_orders": 5,
      "max_daily_loss": "10",
      "min_cash_reserve": "0",
      "max_spread": "0.05",
      "min_depth_notional": "0",
      "max_book_age_seconds": 60,
      "min_seconds_to_end": 3600,
      "max_orders_per_minute": 3,
      "max_orders_per_day": 30
    },
    "price_alert": { "threshold": "0.15", "window_seconds": 3600, "cooldown_seconds": 3600, "extra_asset_ids": [] }
  }'::jsonb,
  'migration',
  'Valeurs conservatrices par défaut ; whitelist et stratégies vides => aucun ordre possible'
);
