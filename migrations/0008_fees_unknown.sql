-- Frais d'exécution : NULL = inconnus (au moins un fill taker sans montant de frais publié). Un frais inconnu n'est plus
-- présenté comme 0 ; l'estimation par le barème du marché est exposée séparément (filled_quantity × fee_rate_reserved).
ALTER TABLE orders ALTER COLUMN fees_paid DROP NOT NULL;
