# Dossier pour le support Polymarket : HTTP 429 sur `/v2/positions`

**Ce dossier n'est jamais envoyé automatiquement.** Il est généré sur le serveur, relu, puis transmis par l'utilisateur seulement s'il le décide. La documentation consultée le 2026-12-05 n'indique aucun canal de support.

## Générer le brouillon (aucune requête Polymarket)

```bash
cd /opt/dtrader/Instinct_trading/deploy && sudo docker compose exec -T api node dist/cli/admin.js dossier-support 24
```

Le brouillon contient, pour la fenêtre demandée :
- les requêtes réellement envoyées (nombre, cadence par heure, maximum sur 10 s) et le taux de réussite ;
- la disponibilité de données de moins de 6 min et la plus longue interruption ;
- les refus 429 récents, avec leurs en-têtes de diagnostic : `cf-ray`, `x-cache`, `x-amz-cf-pop`, `x-amz-cf-id`, `x-trace-id`, `retry-after` et la taille du corps ;
- l'écart avec la documentation : 429 sans `Retry-After` ni corps JSON, servi par CloudFront ;
- trois questions : nature de la limite, cadence recommandée, poids de `limit=500`.

## À ajouter seulement avec l'accord de l'utilisateur
- L'adresse complète du wallet (le brouillon ne montre que `0x5325…1aa9`).
- L'adresse IP du serveur.

## Interdits
Aucun contournement : ni changement d'IP, ni autre compte, ni proxy, ni multiplication des clients.
