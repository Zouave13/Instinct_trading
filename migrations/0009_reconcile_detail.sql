-- Motif lisible de l'état de réconciliation (base de la confirmation, ou ce qui reste non résolu). Visible dans l'API.
ALTER TABLE orders ADD COLUMN reconcile_detail TEXT;
