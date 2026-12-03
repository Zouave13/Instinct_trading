# Activation du mode live : checklist

Le live n'est **jamais** activé automatiquement, ni par la CI, ni par le déploiement, ni par Instinct. Il exige **à la fois** :
1. une barrière d'environnement sur le serveur ;
2. des prérequis vérifiés par le code ;
3. une commande d'administrateur avec confirmation explicite.

Si un seul élément manque, `POST /v1/admin/mode {"mode":"live"}` répond `423 trading_suspendu` avec la liste des raisons.

> État au 2026-12-03 : **aucun ordre live n'a jamais été passé** par DTrader. Le premier ordre réel doit être **manuel**, minimal et surveillé (§4).

## 1. Prérequis vérifiés par le code (`GET /v1/admin/live-gate`)

| Barrière | Source | Bloquant |
| --- | --- | --- |
| `DTRADER_LIVE_ALLOWED=true` | `deploy/.env`, posé par l'administrateur | oui |
| `ELIGIBILITY_ATTESTED=true` | attestation de l'utilisateur | oui |
| `ELIGIBILITY_DECLARED_COUNTRY` renseigné et non bloqué | déclaration de l'utilisateur, jamais déduite | oui |
| Signer configuré (wallet + fichier de clé lisible) | `docs/compte-polymarket.md` | oui |
| Geoblock du serveur disponible et non bloqué | `https://polymarket.com/api/geoblock`, vu du serveur | oui |
| Session key non expirée | `POLYMARKET_SESSION_KEY_EXPIRES_AT` | oui |
| Pays déclaré en close-only, ou compte close-only, ou statut inconnu | — | non, mais **achats interdits** (`buy_allowed: false`) |
| Serveur situé dans un pays close-only frontend et API (par exemple l'Allemagne : Hetzner FSN1/NBG1) | geoblock vu du serveur (`server_jurisdiction_status`) | non, mais **achats interdits** depuis ce serveur |
| Signer = clé du propriétaire, ou expiration non renseignée ou proche | — | avertissement |

```bash
curl -sS -H "Authorization: Bearer $(cat ~/.dtrader-admin-token)" http://127.0.0.1:18080/v1/admin/live-gate | jq
```

## 2. Checklist humaine (non vérifiable par le code)

- [ ] Conditions de Polymarket relues pour le pays de résidence. Aucun contournement (VPN, proxy, déplacement du serveur).
- [ ] Localisation réelle du serveur confirmée (préflight, console Hetzner).
- [ ] Session key autorisée avec le scope **CLOB uniquement**. Clé du propriétaire **hors** du serveur.
- [ ] Wallet approvisionné avec un montant que l'utilisateur accepte de perdre entièrement pendant la période d'essai.
- [ ] Configuration de risque relue (`GET /v1/admin/risk-config`) :
  - whitelist restreinte ;
  - `max_order_notional` faible (par exemple 1 à 5 pUSD) ;
  - `max_total_exposure` et `max_daily_loss` bas ;
  - `max_orders_per_minute` / `per_day` bas ;
  - stratégies autorisées explicitement fournies par l'utilisateur.
- [ ] Mode paper utilisé au préalable avec les mêmes limites ; ordres, annulations et notifications vérifiés.
- [ ] Telegram opérationnel : `/status` répond ; alertes reçues dans `TELEGRAM_ALERT_CHAT_ID`.
- [ ] Sauvegarde chiffrée récente **et** test de restauration réussi.
- [ ] Supervision externe active (`/health/live`, `/health/worker`).
- [ ] Procédures connues : `/pause`, `/cancel_all`, révocation de la session key (`docs/runbooks.md`).
- [ ] Instinct a réussi le test de connexion (jalon 1) et connaît les règles de retry (`docs/instinct.md` §6).

## 3. Activation

1. Sur le serveur, dans `deploy/.env` :

```dotenv
DTRADER_LIVE_ALLOWED=true
ELIGIBILITY_DECLARED_COUNTRY=<code ISO du pays de résidence>
ELIGIBILITY_ATTESTED=true
```

2. Recréer les services :

```bash
dtr docker compose up -d --force-recreate api worker
```

3. Vérifier `GET /v1/admin/live-gate` : `can_activate: true`, et lire les `warnings`.
4. Activer, avec la confirmation obligatoire :

```bash
curl -sS -X POST -H "Authorization: Bearer $(cat ~/.dtrader-admin-token)" -H 'Content-Type: application/json' -d '{"mode":"live","confirm":"ACTIVER-LIVE"}' http://127.0.0.1:18080/v1/admin/mode
```

Depuis Telegram : `/mode live`, puis `/confirm <code>`. Les prérequis sont réévalués à chaque fois.

## 4. Premier ordre réel (manuel, surveillé)

1. Choisir un marché liquide de la whitelist, loin de sa date de fin.
2. Passer **un** ordre LIMIT de taille minimale, **non marketable** : prix d'achat nettement sous le meilleur ask. Par Telegram (`/order …` puis `/confirm`) ou par l'API avec le token admin.
3. Vérifier :
   - réponse `201`, `state: "open"` ;
   - `order_id` égal à `precomputed_order_hash`. Sinon une alerte `order_hash` est émise. Voir la question ouverte n° 5 de `docs/documentation-audit.md` ;
   - l'ordre est visible sur polymarket.com ;
   - `/v1/balance?account=live` montre la réservation.
4. **Annuler** (`/cancel <client_order_id>`) : `cancel: "confirmed"`, `state: "cancelled"` ; la réservation est libérée après confirmation par Polymarket.
5. Seulement ensuite, éventuellement, un ordre exécutable minimal, pour valider :
   - fills, statuts de règlement (`matched` → `mined` → `confirmed`) ;
   - positions ;
   - notifications.
6. Consigner les résultats (identifiants, horodatages) et répondre aux questions ouvertes de l'audit.

## 5. Désactivation

- `/mode paper` ou `/mode read_only` (avec confirmation), ou `POST /v1/admin/mode`. Cette action **n'annule pas** les ordres ouverts : utiliser `/cancel_all` si nécessaire.
- Pour une désactivation durable : `DTRADER_LIVE_ALLOWED=false` dans `.env`, puis recréer `api` et `worker`.
- Pause sans changer de mode : `/pause`. Instinct peut aussi déclencher la pause avec `POST /v1/pause`, mais jamais la reprise.
