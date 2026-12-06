# Runbooks : incidents et opérations

Conventions :
- `dtr` est la commande installée par `setup-host.sh` : elle exécute une commande en tant que `dtrader` dans `deploy/` ;
- l'administration se fait par SSH avec `dtr docker compose exec -T api node dist/cli/admin.js <commande>`, sans token admin : `status`, `live-gate`, `risk-get`, `risk-set`, `mode`, `pause`, `resume`, `resolve-unknown`.

SQL en lecture :

```bash
dtr docker compose exec -T postgres psql -U dtrader -d dtrader
```

**Réflexe général** : en cas de doute, `/pause` sur Telegram ou `POST /v1/pause`.
- La pause bloque les nouveaux ordres, sans rien annuler.
- `/cancel_all` annule les ordres actifs **sans** liquider de positions.
- DTrader ne liquide jamais rien automatiquement.

---

## 1. Ordre `unknown` (soumission incertaine)

**Symptôme** : alerte Telegram « ordre incertain » après 60 s. Réponse `202` à Instinct, `state: "unknown"`.

**Cause** : timeout, coupure réseau ou erreur 5xx **pendant** la soumission. L'ordre a pu être accepté par Polymarket.

**Ce que fait DTrader** :
- **aucune resoumission** ;
- la réconciliation cherche l'ordre par son hash pré-calculé (`precomputed_order_hash`) toutes les 30 s ;
- s'il est trouvé, l'ordre reprend son état réel (`open`, `filled`…) ;
- la réservation de fonds est conservée tant que l'issue est inconnue.

**Actions** :
1. Attendre quelques cycles : `GET /v1/order/{order_uuid}` ; `reconcile_state` doit passer à `ok`.
2. Vérifier sur polymarket.com (ordres et activité du wallet).
3. Si l'ordre est **confirmé absent** après au moins 5 minutes, le clore sans resoumettre. DTrader revérifie par hash juste avant ; refus si l'ordre existe ou si des fills existent :

```bash
dtr docker compose exec -T api node dist/cli/admin.js resolve-unknown <order_uuid>
```

4. Rappeler à Instinct : **jamais** de nouveau `client_order_id` pour la même décision tant que l'issue est inconnue.

Au redémarrage du worker, un ordre resté `submitting` passe en `unknown`, jamais resoumis. Un ordre `received` ou `validated`, jamais envoyé, est rejeté.

## 2. Règlement échoué (`settlement_status: failed`)

**Symptôme** : alerte « Règlement ÉCHOUÉ pour le trade … ».

**Ce que fait DTrader** :
- le fill **ne compte pas** dans la quantité exécutée ;
- l'ordre n'est jamais marqué `filled` sur un échec ;
- l'ordre passe en `reconcile_state: divergent`.

**Actions** :
1. Vérifier le trade sur polymarket.com et Polygonscan (`tx_hash` du fill, s'il existe).
2. Contrôler `/v1/positions?account=live` (source Polymarket) et les fills (`GET /v1/fills`).
3. Polymarket peut retenter le règlement (`retrying`) : la réconciliation suivante met le fill à jour.
4. Si la divergence persiste : `/pause`, documenter, contacter le support Polymarket avec le `trade_id`.

## 3. Divergence de réconciliation ou annulation incertaine

- `reconcile_state: divergent` : l'état Polymarket diffère du journal local. **Polymarket fait foi** : DTrader recalcule à partir de `fetchOrder` et des trades.
- `cancel_state: uncertain` : la réponse d'annulation a été perdue.
  - L'ordre reste **actif** pour le risque, sans libération de réservation, jusqu'à confirmation par Polymarket.
  - Relancer `POST /v1/cancel` est sans danger : l'annulation est idempotente.
- Un ordre absent de la liste des ordres ouverts n'est **jamais** considéré comme annulé sans confirmation par `fetchOrder`.

## 4. Token d'Instinct : rotation et révocation

Rotation (planifiée ou fuite suspectée). L'ancien token est invalide **immédiatement** :

```bash
( umask 077; dtr docker compose exec -T api node dist/cli/principal.js rotate instinct > ~/instinct-token.json )
```

Remettre le nouveau token par le canal de secrets (`docs/instinct.md` §2), puis `shred -u ~/instinct-token.json`.

Révocation (arrêt total de l'accès d'Instinct) :

```bash
dtr docker compose exec -T api node dist/cli/principal.js revoke instinct
```

Audit des usages :

```sql
SELECT created_at, actor, action, request_id FROM audit_log WHERE actor LIKE '%instinct%' ORDER BY created_at DESC LIMIT 50;
```

Le token **admin** se gère de la même façon (`rotate admin`). En cas de fuite, faire la rotation en premier, puis vérifier `audit_log` (changements de mode, de configuration de risque, `cancel-all`).

## 5. Token du bot Telegram compromis

1. BotFather → `/revoke` → choisir le bot. L'ancien token cesse de fonctionner immédiatement.
2. Saisir le nouveau token, puis recréer les services et réenregistrer le webhook :

```bash
sudo bash -c 'cd /opt/dtrader/Instinct_trading/deploy && scripts/set-secret.sh telegram_bot_token'
```

```bash
dtr docker compose up -d --force-recreate api worker && dtr docker compose exec -T api node dist/cli/telegram.js set-webhook
```

## 6. Rotation du secret du webhook Telegram ou du secret HMAC des callbacks

Vider le fichier : `init-secrets.sh` régénère uniquement les fichiers vides. Ensuite, recréer les services. Exemple pour le webhook :

```bash
sudo bash -c 'cd /opt/dtrader/Instinct_trading/deploy && : > secrets/telegram_webhook_secret && scripts/init-secrets.sh'
```

```bash
dtr docker compose up -d --force-recreate api worker && dtr docker compose exec -T api node dist/cli/telegram.js set-webhook
```

Pour `callback_secret`, procéder de même puis transmettre le nouveau secret à Instinct par le canal de secrets. Pendant la transition, les callbacks échouent côté Instinct : ils sont réessayés puis passent en file morte. `/v1/events` reste disponible.

## 7. Webhook Telegram en erreur

**Symptôme** : alerte de santé `telegram_webhook`, ou bot muet.

```bash
dtr docker compose exec -T api node dist/cli/telegram.js info
```

| `last_error_message` | Piste |
| --- | --- |
| `Wrong response from the webhook: 401` | secret désynchronisé : relancer `set-webhook` |
| `SSL error` / `Connection refused` | certificat, DNS, Caddy ou proxy : `curl -I https://<domaine>/health/live` |
| URL différente | un autre outil a changé le webhook : relancer `set-webhook` |

Les updates en attente (`pending_update_count`) sont conservés par Telegram jusqu'à 24 h, puis rejoués. Le dédoublonnage par `update_id` empêche toute double exécution.

## 8. Callbacks en file morte

**Symptôme** : alerte « callback en file morte ». Les événements restent consultables par `GET /v1/events`.

```sql
SELECT event_id, type, attempts, last_error FROM event_outbox WHERE status = 'dead' ORDER BY seq DESC LIMIT 20;
```

Après correction côté Instinct, remettre en file les événements récents :

```sql
UPDATE event_outbox SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE status = 'dead' AND created_at > now() - interval '1 day';
```

`last_error = ssrf` : la destination résout vers une adresse privée ou locale. C'est un refus volontaire : corriger `CALLBACK_URL`.

## 9. Mode dégradé : Polymarket indisponible ou données périmées

**Comportement** :
- lectures en `503 donnees_perimees` ou `502 upstream_indisponible`, avec `retryable: true` ;
- **aucun ordre** n'est accepté sur un carnet trop ancien (`max_book_age_seconds`) ;
- la réconciliation continue de réessayer ;
- les réservations restent en place ;
- le geoblock indisponible bloque l'activation du live.

**Actions** :
1. Consulter la page de statut Polymarket.
2. `GET /v1/status` (composants).
3. `/pause` si l'indisponibilité dure, pour éviter des décisions d'Instinct sur des données anciennes.
4. Rien à relancer à la main : les tâches reprennent seules. Leur rétablissement est signalé sur Telegram.

### 9 bis. Lectures de positions refusées (HTTP 429 de la Data API)

- **Notifications** : un seul incident « positions Polymarket » regroupe `polymarket_positions` et `live_snapshot`. L'alerte part après 3 min d'échec continu, un rappel au plus toutes les 30 min, et un seul « Rétabli (confirmé) » après 15 min sans échec. Aucun rétablissement n'est envoyé sans alerte préalable. Les états réels restent dans `GET /v1/status` (`components`, `positions_data`).
- **Comportement** : une seule règle de reprise. La prochaine requête part à la fin de la pause commune (7,5 s à 5 min, exponentielle, jamais avant un `Retry-After`). Une requête au plus par lecture, jamais pendant la pause, et un seul niveau de réessai (aucun réessai du SDK).
- **Observation**, sur la base seule, sans aucune requête Polymarket :
  - `docker compose exec -T api node dist/cli/admin.js rapports 24` : rapports horaires enregistrés par le worker ;
  - `docker compose exec -T api node dist/cli/admin.js bilan 24` : bilan détaillé sur une fenêtre au choix ;
  - `docker compose exec -T api node dist/cli/admin.js dossier-support 24` : brouillon pour le support Polymarket, **à relire, jamais envoyé automatiquement**.
- **Actions** : aucune relance manuelle, aucun changement d'IP, de compte ou de proxy. L'incident est une notification : il n'interdit rien. Instinct suspend ses décisions de portefeuille seulement tant que `positions_data.decision.usable = false`, et les reprend dès que ce champ redevient vrai, sans attendre « Rétabli (confirmé) ». Achats et ventes gardent leurs contrôles directs.

## 10. Worker arrêté (`/health/worker` en 503)

Sans worker, il n'y a plus de réconciliation, d'envoi Telegram, de callbacks, d'alertes de prix ni de rapport. L'API continue d'accepter les ordres paper, mais leur suivi est suspendu.

```bash
dtr docker compose ps worker && dtr docker compose logs --since 30m worker | tail -n 50
```

```bash
dtr docker compose up -d worker
```

Un seul worker actif à la fois : un verrou PostgreSQL empêche un second worker de travailler.

## 11. Démarrage refusé

| Message (journaux) | Cause | Correction |
| --- | --- | --- |
| `ConfigError: Fichier secret introuvable pour …` pendant la **migration** | version antérieure au correctif du 2026-12-03 : `migrate` lisait toute la configuration | déployer une version corrigée ; `migrate` ne lit plus que la base |
| `schéma de base non à jour` / `Migrations en attente` | nouvelle version sans migration | `dtr docker compose --profile tools run --rm migrate` puis `dtr docker compose up -d` |
| `Configuration invalide: …` | variable `.env` invalide (le message donne le nom, jamais la valeur) | corriger `deploy/.env` |
| `EACCES … /run/secrets/…` | fichier secret qui n'appartient plus à l'uid 10001 (par exemple après un `chown -R`) | `sudo chown 10001:10001 /opt/dtrader/Instinct_trading/deploy/secrets/*` |
| `lisible par tous` | permissions trop larges sur un secret | `sudo chmod 600 …/secrets/*` |
| `TELEGRAM_ALLOWED_* requis` | Telegram activé sans IDs | compléter `.env` ou `TELEGRAM_MODE=disabled` |

## 12. Restauration

1. **Vérification** (non destructive, base temporaire), voir `docs/deploiement.md` §8 :

```bash
dtr scripts/restore.sh backups/<fichier>.dump.age /opt/dtrader/restore-identity.txt
```

2. **Remplacement** (destructif) : confirmation `REMPLACER` ; `api` et `worker` sont arrêtés.

```bash
dtr scripts/restore.sh backups/<fichier>.dump.age /opt/dtrader/restore-identity.txt --replace
```

3. **Avant** de redémarrer, se mettre en sécurité : la sauvegarde peut contenir `mode = live`, et des ordres ont pu évoluer depuis.

```sql
UPDATE system_state SET mode = 'read_only', paused = true, paused_reason = 'restauration', updated_by = 'runbook';
```

4. `dtr docker compose --profile tools run --rm migrate && dtr docker compose up -d api worker`.
5. Laisser la réconciliation rattraper les ordres live (états et fills réels chez Polymarket). Vérifier les ordres `unknown` (§1).
6. Repasser au mode voulu, puis `/resume`.
7. Effacer l'identité age du serveur : `sudo shred -u /opt/dtrader/restore-identity.txt`.

## 13. Disque plein

- Journaux Docker : rotation 10 Mo × 5 par conteneur.
- Sauvegardes : rétention de 14 jours (`BACKUP_RETENTION_DAYS`).
- Diagnostic : `df -h`, `docker system df`, `du -sh /opt/dtrader/Instinct_trading/deploy/backups`.
- Ne jamais supprimer le volume `dtrader_pgdata`.
- Les anciennes images `dtrader:<commit>` peuvent être supprimées (`docker image rm`), sauf celle en service et la précédente (retour arrière).

## 14. Fuite de la session key Polymarket

Voir `docs/compte-polymarket.md` §8 : pause, révocation par le propriétaire (qui annule les ordres de la clé), clé vidée, live désactivé, audit.
