-- État PARTAGÉ (API et worker) des lectures de positions Polymarket (Data API) par wallet :
--  - dernière lecture réussie (horodatée, complète ou non) servie comme cache court, toujours avec son âge ;
--  - pause de backoff commune après un échec passager (limite de débit, délai, transport, HTTP 5xx) ;
--  - compteurs cumulés pour l'observation (aucune donnée personnelle, aucun secret).
-- Les lectures elles-mêmes sont sérialisées par un verrou consultatif par wallet (voir positions-reader.ts).
CREATE TABLE positions_read_state (
  wallet               TEXT PRIMARY KEY,
  fetched_at           TIMESTAMPTZ,
  positions            JSONB,
  complete             BOOLEAN,
  pages                INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_until        TIMESTAMPTZ,
  last_error           JSONB,
  last_error_at        TIMESTAMPTZ,
  last_attempt_at      TIMESTAMPTZ,
  attempts_total       BIGINT NOT NULL DEFAULT 0,
  failures_total       BIGINT NOT NULL DEFAULT 0,
  rate_limited_total   BIGINT NOT NULL DEFAULT 0,
  served_cache_total   BIGINT NOT NULL DEFAULT 0,
  served_stale_total   BIGINT NOT NULL DEFAULT 0,
  skipped_backoff_total BIGINT NOT NULL DEFAULT 0,
  counters_since       TIMESTAMPTZ NOT NULL DEFAULT now()
);
