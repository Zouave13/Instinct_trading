-- Suivi des transitions d'état des composants pour les alertes (surveillance de santé du worker).
ALTER TABLE component_health
  ADD COLUMN status_since   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN alerted_status TEXT;
