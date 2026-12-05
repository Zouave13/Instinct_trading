-- Journal des requêtes RÉELLES de lecture des positions envoyées à la Data API (une ligne par requête) : mesure de
-- la disponibilité, du nombre d'appels et des refus, avec les en-têtes de diagnostic en liste blanche (cf-ray,
-- x-cache…) pour un éventuel dossier au support Polymarket. Aucune donnée secrète. Rétention : 30 jours.
CREATE TABLE positions_read_attempts (
  id              BIGSERIAL PRIMARY KEY,
  at              TIMESTAMPTZ NOT NULL,
  duration_ms     INTEGER,
  purpose         TEXT NOT NULL,              -- display | snapshot | probe
  component       TEXT NOT NULL,              -- api | worker | cli
  outcome         TEXT NOT NULL,              -- ok | rate_limited | http_error | timeout | transport | unexpected_response | aborted | unknown
  http_status     INTEGER,
  pages           INTEGER,
  positions_count INTEGER,
  complete        BOOLEAN,
  diagnostic      JSONB
);
CREATE INDEX positions_read_attempts_at_idx ON positions_read_attempts (at);

-- Incidents regroupés pour les notifications humaines (une famille = plusieurs composants de santé liés).
-- Un seul incident ouvert par famille ; alerte, rappels et rétablissement dédupliqués de façon persistante.
CREATE TABLE incidents (
  id                 BIGSERIAL PRIMARY KEY,
  family             TEXT NOT NULL,
  opened_at          TIMESTAMPTZ NOT NULL,
  bad_since          TIMESTAMPTZ,             -- début de l'épisode dégradé en cours ; NULL = état sain en attente de confirmation
  last_bad_at        TIMESTAMPTZ NOT NULL,
  episodes           INTEGER NOT NULL DEFAULT 1,
  alerted_at         TIMESTAMPTZ,
  last_reminder_at   TIMESTAMPTZ,
  reminders          INTEGER NOT NULL DEFAULT 0,
  closed_at          TIMESTAMPTZ,
  recovery_notified  BOOLEAN NOT NULL DEFAULT false,
  details            JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX incidents_one_open_per_family ON incidents (family) WHERE closed_at IS NULL;
CREATE INDEX incidents_family_opened_idx ON incidents (family, opened_at DESC);

-- Rapports d'observation automatiques (calculés par le worker à partir des données persistantes, sans requête
-- Polymarket). Un rapport par type et par période.
CREATE TABLE observation_reports (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,
  period_start  TIMESTAMPTZ NOT NULL,
  period_end    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  data          JSONB NOT NULL,
  UNIQUE (kind, period_start)
);
