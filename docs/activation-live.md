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
dtr docker compose exec -T api node dist/cli/admin.js live-gate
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
- [ ] Telegram opérationnel : `/status` répond ; alertes reçues dans `TELEGRAM_ALERT_CHAT_ID`.
- [ ] Sauvegarde chiffrée récente **et** test de restauration réussi.
- [ ] Supervision externe active (`/health/live`, `/health/worker`).
- [ ] Procédures connues : `/pause`, `/cancel_all`, révocation de la session key (`docs/runbooks.md`).
- [ ] Instinct a réussi le test de connexion (jalon 1) et connaît les règles de retry (`docs/instinct.md` §6).

## 3. Activation

1. Sur le serveur, barrière live et pays de résidence déclaré. Le script valide la configuration puis recrée `api` et `worker` :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh DTRADER_LIVE_ALLOWED=true ELIGIBILITY_DECLARED_COUNTRY=<code ISO> ELIGIBILITY_ATTESTED=true --apply
```

2. Vérifier `live-gate` : `can_activate: true`, et lire les `warnings`.
3. Activer, avec la confirmation obligatoire :

```bash
dtr docker compose exec -T api node dist/cli/admin.js mode live --confirm ACTIVER-LIVE
```

Depuis Telegram : `/mode live`, puis `/confirm <code>`. Les prérequis sont réévalués à chaque fois.

## 4. Premier ordre réel (suivi renforcé, aucun ordre de démonstration)

DTrader ne crée **aucun** ordre pour « prouver » son fonctionnement. Le premier ordre réel est la première intention concrète, venant d'Instinct ou de vous, dans une stratégie autorisée et sous vos limites. Il est simplement suivi de près :

1. Avant soumission : `GET /v1/market/{id}`, `GET /v1/price`. Vérifier tick, minimum, frais et `stale: false`.
2. Après la réponse :
   - `201` avec `state` `open`, `partially_filled` ou `filled` : l'ordre est **accepté**, ce qui ne veut pas dire exécuté ;
   - `202` : issue **incertaine**, ne rien renvoyer et suivre ;
   - comparer `order_id` et `precomputed_order_hash` (question ouverte n° 5 de l'audit). Une alerte `order_hash` est émise s'ils diffèrent.
3. Suivi : `GET /v1/order/by-client-order-id/{id}` ou `/v1/events`, ordre visible sur polymarket.com, réservation visible dans `/v1/balance`.
4. Statuts distincts : accepté → ouvert → partiellement exécuté → exécuté (fill `matched`) → **réglé** (`mined`, puis `confirmed`), ou annulé, expiré, incertain.
   - Un ordre LIMIT peut ne jamais être exécuté.
   - DTrader n'augmente **jamais** le prix pour forcer une exécution.
5. Consigner identifiants et horodatages dans `docs/recette.md`.

## 5. Désactivation

- `/mode paper` ou `/mode read_only` (avec confirmation), ou `POST /v1/admin/mode`. Cette action **n'annule pas** les ordres ouverts : utiliser `/cancel_all` si nécessaire.
- Pour une désactivation durable : `DTRADER_LIVE_ALLOWED=false` dans `.env`, puis recréer `api` et `worker`.
- Pause sans changer de mode : `/pause`. Instinct peut aussi déclencher la pause avec `POST /v1/pause`, mais jamais la reprise.
