-- Priorité d'envoi des messages Telegram : une rafale de notifications d'ordres ne doit jamais retarder une
-- alerte (santé, réconciliation, ordre incertain) ni la réponse à une commande.
--   0 = alerte, 1 = réponse / information, 2 = notification d'ordre (peut être regroupée en cas de rafale).
ALTER TABLE telegram_outbox ADD COLUMN priority SMALLINT NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 2);
DROP INDEX telegram_outbox_pending_idx;
CREATE INDEX telegram_outbox_pending_idx ON telegram_outbox (priority, id) WHERE status = 'pending';
