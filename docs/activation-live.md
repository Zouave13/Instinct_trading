# Activation du mode live : checklist

Le live n'est **jamais** activé automatiquement, ni par la CI, ni par le déploiement, ni par Instinct. Il exige **à la fois** :
1. une barrière d'environnement sur le serveur ;
2. des prérequis vérifiés par le code ;
3. une commande d'administrateur avec confirmation explicite.

Si un seul élément manque, `POST /v1/admin/mode {"mode":"live"}` répond `423 trading_suspendu` avec la liste des raisons.

> État au 2026-12-04 : **aucun ordre live n'a jamais été passé** par DTrader. Aucun ordre de démonstration n'est créé ; le premier ordre réel est la première décision concrète d'Instinct ou de l'utilisateur, suivie de près (§4).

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

## 2. Checklist (compte Zouave13, politique du 2026-12-04)

- [x] Déclaration de l'utilisateur : résidence FI, localisation FI, éligibilité attestée. Elle est enregistrée telle quelle (`ELIGIBILITY_DECLARED_COUNTRY=FI`, `ELIGIBILITY_ATTESTED=true`) et présentée comme une **déclaration**, non vérifiée par DTrader. Seule la localisation du serveur est contrôlée techniquement, par le geoblock Polymarket vu de son IP (Hetzner Helsinki).
- [x] Signer : clé du propriétaire du Proxy Wallet sur le serveur (option A, `docs/compte-polymarket.md` §5.5), `owner_eoa`, type 1.
- [ ] Politique active = politique de l'utilisateur (`admin.js policy show`) : « Tous marchés éligibles ; stratégies dynamiques ; totalité du capital disponible ; pas de plafond métier personnalisé ; pas de stop-loss automatique ». L'utilisateur accepte la perte totale du capital présent sur le compte. Aucun dépôt, emprunt ni approvisionnement automatique.
- [ ] Telegram opérationnel : `/status` répond, alertes reçues.
- [ ] Sauvegarde chiffrée récente ; copie hors serveur confirmée sur le Mac.
- [ ] Procédures connues : `/pause` (pause administrateur), `/cancel_all` (tous les ordres DTrader actifs, jamais ceux passés hors DTrader), `/resume`.
- [ ] Instinct connecté : `GET /v1/ping` et `POST /v1/connection-test` réussis avec son token. Il connaît les règles d'incertitude (`docs/instinct.md` §6).

## 3. Activation (une seule commande, en dernier)

Les prérequis (FI, politique, Instinct connecté) sont posés avant. L'activation lève la barrière d'environnement, puis passe le mode en live avec la confirmation obligatoire :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh DTRADER_LIVE_ALLOWED=true --apply && dtr docker compose exec -T api node dist/cli/admin.js mode live --confirm ACTIVER-LIVE
```

Si un prérequis manque, la seconde commande répond `trading_suspendu` avec la liste des raisons, et rien n'est activé. Depuis Telegram, l'équivalent est `/mode live`, puis `/confirm <code>`. Les prérequis sont réévalués à chaque fois.

## 4. Premier ordre réel (suivi renforcé, aucun ordre de démonstration)

DTrader ne crée **aucun** ordre pour « prouver » son fonctionnement. Le premier ordre réel est la première intention concrète, venant d'Instinct ou de vous, selon la politique active. Il est simplement suivi de près :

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
- Pause sans changer de mode : `/pause` (pause administrateur, levée seulement par `/resume`). Instinct peut demander une **suspension agent** (`POST /v1/pause`) et lever la sienne (`POST /v1/resume`), jamais une pause administrateur. Aucune pause n'annule d'ordre ni ne liquide de position.
