# Architecture de DTrader

## Vue d'ensemble

```
                 HTTPS (Caddy ou proxy existant)
Instinct ──Bearer──► API Fastify (/v1) ─┐
Telegram ─webhook──► /telegram/webhook ─┤  (persiste l'update, répond 200)
                                        ▼
                          Services partagés (un seul moteur)
             MarketService · OrderService · RiskEngine · AdminService · LiveGate
                                        │
                     PostgreSQL : ordres, fills, réservations, audit,
                     outbox événements/Telegram, configuration versionnée
                                        ▲
Worker (un seul actif, verrou PostgreSQL) ─┤
  réconciliation live · moteur paper · alertes de prix · surveillance des marchés
  file Telegram (entrée/sortie) · callbacks HMAC · rapport de midi · santé
                                        │
                     Polymarket (SDK officiel @polymarket/client 0.21.0)
```

- **Deux processus** à partir de la même image : `api` et `worker`. Ils sont sans état ; tout est en base.
- **Un seul moteur** : l'API HTTP et les commandes Telegram appellent les **mêmes** services. Il n'existe aucun chemin d'ordre propre à Telegram.
- **Ports et adaptateurs** : `MarketDataPort` et `TradingPort` (`src/polymarket/port.ts`) isolent le SDK. Les tests utilisent des adaptateurs simulés ; la production utilise `sdk-adapter.ts`.

## Arborescence

| Dossier | Rôle |
| --- | --- |
| `src/api` | serveur Fastify, authentification, routes `/v1`, erreurs JSON uniformes |
| `src/services` | logique métier partagée : ordres, comptes, marchés, administration, journal (ledger), notifications |
| `src/risk` | configuration versionnée, moteur de risque, éligibilité et barrières live |
| `src/domain` | décimaux, erreurs, modèle paper |
| `src/polymarket` | ports, adaptateur SDK, normalisation des réponses |
| `src/workers` | tâches périodiques du worker |
| `src/telegram` | client, commandes, mise en forme |
| `src/security` | principals, tokens, HMAC, SSRF, caviardage |
| `src/persistence` | pool PostgreSQL, transactions, verrous, migrations |
| `src/cli` | migrate, principal, telegram, session-key |
| `migrations/` | SQL versionné (checksum vérifié) |
| `deploy/` | Compose, Caddy, scripts, systemd |

## Cycle de vie d'un ordre

```
received ──► validated ──► submitting ──► open ──► partially_filled ──► filled
   │             │              │           │              │
   ▼             ▼              ▼           ▼              ▼
rejected      rejected       unknown ──► (open | partially_filled | filled | cancelled | expired | rejected)
                                         (réconciliation par hash ; jamais de resoumission)
open / partially_filled ──► cancelled | expired
```

1. **received** : intention persistée. Unicité (`account_id`, `client_order_id`) ; hash canonique du contenu.
2. **validated** : risque évalué **et** fonds ou parts réservés, atomiquement, sous verrou de compte (`pg_advisory_xact_lock`).
3. **submitting** : en live, l'ordre est signé, son hash EIP-712 **pré-calculé** et l'ordre signé **persistés avant** l'unique POST.
4. Résultat :
   - accepté → `open`, `partially_filled` ou `filled` ;
   - refus définitif → `rejected`, réservation libérée ;
   - issue incertaine (timeout, 5xx, réseau) → **`unknown`**, réservation conservée.
5. La **réconciliation** (toutes les 30 s) fait foi : `fetchOrder` et trades, statuts de règlement (`matched`, `mined`, `confirmed`, `retrying`, `failed`).

Invariants :
- aucun retry automatique d'un POST de trading ;
- un ordre absent de la liste des ordres ouverts n'est jamais considéré comme annulé sans `fetchOrder` ;
- une réservation n'est libérée que sur un état terminal confirmé ;
- un fill en échec de règlement n'est jamais compté ;
- au redémarrage, `submitting` devient `unknown`, et `received`/`validated` deviennent `rejected` (rien n'a été envoyé).

## Moteur de risque

Il est déterministe et lit uniquement :
- la configuration **active** (version enregistrée sur l'ordre) ;
- l'état du journal ;
- le carnet frais.

Contrôles, avec un code de règle dans chaque refus :
- stratégie autorisée, whitelist marché/événement ;
- `discovery_ref` valide ;
- prix sur la grille (tick), quantité ≥ minimum ;
- marché ouvert, fin pas trop proche (`min_seconds_to_end`) ;
- carnet récent (`max_book_age_seconds`), spread, profondeur ;
- notionnel par ordre ;
- expositions par marché, par événement (refus si l'événement est inconnu), par groupe corrélé et totale ;
- nombre d'ordres ouverts, cadence par minute et par jour ;
- perte du jour, réserve de cash ;
- solde et parts disponibles (pas de vente à découvert) ;
- frais taker réservés.

Une limite à `null` est désactivée : c'est un choix explicite de l'administrateur. La configuration initiale a une whitelist et des stratégies **vides** : aucun ordre n'est possible.

## Modes

| Mode | Ordres | Données de compte |
| --- | --- | --- |
| `read_only` (initial) | aucun (423) | live si configuré, sinon `unavailable` |
| `paper` | simulés contre le carnet réel (`docs/modele-paper.md`) | journal paper, étiqueté |
| `live` | réels, via la session key | Polymarket |

La pause est orthogonale au mode : elle bloque les nouveaux ordres et n'annule rien.

## Événements et notifications (outbox)

- Chaque changement d'état écrit, **dans la même transaction**, l'événement (`event_outbox`) et la notification Telegram (`telegram_outbox`), avec une clé de dédoublonnage.
- Livraison asynchrone par le worker : callbacks HMAC avec retries et file morte ; Telegram avec retries.
- `GET /v1/events` lit `event_outbox` par curseur (`seq` monotone) : c'est la source de vérité pour Instinct.
- Entrées Telegram : le webhook persiste l'update (unique par `update_id`), le worker le traite. Les doublons sont ignorés.

## Concurrence

- Verrou consultatif par compte pour validation, réservation et transitions.
- Contraintes d'unicité pour l'idempotence : deux requêtes concurrentes identiques donnent un seul ordre.
- Un seul worker actif, grâce à `pg_try_advisory_lock` de session. Un second worker reste inactif.

## Décisions et compromis

| Décision | Raison |
| --- | --- |
| REST périodique plutôt que WebSocket | simplicité et robustesse ; latence de détection ≤ 30 s acceptée. Le WebSocket est une évolution possible. |
| Pas de heartbeats d'ordres Polymarket | ils annulent automatiquement tous les ordres en cas de silence : comportement implicite écarté. Pause et annulation restent explicites. |
| PostgreSQL seul (pas de Redis ni de file externe) | outbox transactionnelle, verrous et curseurs suffisent à ce volume |
| Secrets en fichiers, pas en variables d'environnement | moins de fuites (`/proc`, `docker inspect`, journaux) |
| Migrations explicites, démarrage refusé sinon | pas de migration implicite au démarrage d'un conteneur |
| `orderId` comparé au hash pré-calculé | permet de retrouver un ordre `unknown` sans resoumettre (hypothèse à confirmer au premier ordre live) |
