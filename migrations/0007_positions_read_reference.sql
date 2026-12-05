-- Référence commune de lecture des positions : chaque changement de l'état partagé (lecture réussie ou échec)
-- incrémente state_version ; fetched_attempt_id désigne la requête (journal) dont les données sont servies.
-- /v1/status et /v1/positions exposent cette référence : deux réponses de même version (et même nombre d'exécutions
-- DTrader depuis la lecture) décrivent le même état et donnent la même décision.
ALTER TABLE positions_read_state
  ADD COLUMN state_version      BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN fetched_attempt_id BIGINT;
