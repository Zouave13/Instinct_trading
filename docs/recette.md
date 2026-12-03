# Recette DTrader

Ce document distingue ce qui est **implémenté**, **testé** (tests automatisés ou exécution réelle) et **connecté réellement**. Il est mis à jour à chaque étape du déploiement. Aucune ligne n'est marquée « connectée » sur la seule base de tests simulés.

## Matrice

| Fonction | Implémentée | Testée | Connectée réellement | Reste à faire |
| --- | --- | --- | --- | --- |
| `GET /v1/ping`, `POST /v1/connection-test`, Bearer, 401 | oui | intégration ; conteneurs locaux | **401 sans jeton vérifié en HTTPS réel** ; Bearer non testé (Instinct en dernier) | test Instinct |
| Recherche, marché, carnet, prix (`/v1/markets/search`, `/market`, `/book`, `/price`) | oui | intégration ; lecture réelle Polymarket depuis le développement | non | — |
| Positions du compte avec la seule adresse (Data API **v2**) | oui | lecture réelle du compte communiqué, via le SDK (v2/positions, v2/value) | non | configurer `POLYMARKET_WALLET_ADDRESS` |
| Cash pUSD du CLOB, allowances | oui | simulé | non | signer (selon le type de wallet) |
| Type de wallet (`inspect-wallet.sh`) | oui | nœud Polygon simulé (EOA, Safe, Proxy, Deposit Wallet) ; profil réel lu | non | exécution depuis le serveur |
| Ordres LIMIT live : signature, hash pré-calculé, POST unique, `unknown`, réconciliation | oui | faux CLOB ; signature hors ligne par le SDK réel (session key Deposit Wallet et EOA) | non | wallet et signer ; **aucun ordre réel n'a été passé** |
| Wallets Proxy/Safe signés par la clé propriétaire (`owner_eoa`) | délégué au SDK | non testé | non | uniquement si cette option est choisie |
| Idempotence (`account_id`, `client_order_id`), 409, rejeu | oui | intégration (20 requêtes concurrentes, conflit, rejeu de refus) | — | — |
| Réservations atomiques, vente à découvert interdite | oui | intégration (concurrence) | — | — |
| Ordres ouverts **hors DTrader** comptés dans l'exposition et le cash engagé | oui | intégration (refus fonds/plafond, fail-closed si lecture impossible) | non | — |
| Positions déjà détenues comptées dans l'exposition | oui (instantanés Data API, 5 min) | intégration | non | — |
| Reprise après crash (avant envoi, pendant soumission, réponse perdue) | oui | intégration | — | — |
| Échéance des décisions (`decision_valid_until`) | oui | intégration | — | à utiliser côté Instinct |
| Telegram : webhook signé, dédoublonnage, chat privé, IDs autorisés, menu, 429 | oui | faux client Telegram | **oui** : bot de production, IDs confirmés sur un message réel, webhook actif, réponses et alertes reçues | vérification commande par commande (docs/telegram.md §5) |
| Telegram : `/track`, pagination `/orders` et `/fills`, règlement distinct, règles du marché, découpage des longues réponses, erreurs explicites | oui | oui | non (version suivante à déployer) | déployer, scénario de lecture |
| Santé Telegram (envoi, réception, faux incident d'activation corrigé) | oui | oui | non (version suivante à déployer) | — |
| `/cancel_all` limité aux ordres DTrader (plus aucun « cancel all » Polymarket) | oui | oui (un ordre manuel du même compte n'est pas touché) | — | — |
| Contrôle du type de signer constaté par Polymarket (OWNER / SESSION_KEY) | oui | non (dépend d'une authentification réelle) | non | lors de la configuration du signer |
| Notifications d'ordre (tous les états) via outbox | oui | intégration | non | — |
| Événements `/v1/events`, callbacks HMAC, anti-rejeu, SSRF | oui | intégration | non | URL de callback (facultative) |
| Alertes de santé, `/health/worker` | oui | intégration ; conteneurs locaux | **oui** : `/health/worker` 200 ; alerte puis rétablissement reçus sur Telegram | sonde externe gratuite (facultative) |
| Installation automatisée (`install.sh`, `setup-host.sh`, `set-env.sh`) | oui | de bout en bout sur Ubuntu 24.04 (compte de service, commit exact, relance idempotente, 4 conteneurs sains) | **oui** : CAX11, commit 8bbf5d0 | — |
| Image linux/arm64 | oui | images et dépendances vérifiées en CI ; exécution arm64 en émulation | **oui** : build et pile arm64 sur le CAX11 | — |
| HTTPS Let's Encrypt | Caddy | validation normale du certificat | **oui** : dtrader.klokko.fr | — |
| Sauvegardes chiffrées (age) | oui | sauvegarde **et** restauration vérifiées en local | non | clé publique age ; copie hors serveur vers le Mac |
| Administration par SSH sans token (`admin.js`) | oui | exécutée sur base réelle locale | non | — |
| Flux WebSocket | non | — | — | REST : réconciliation toutes les 30 s ; la soumission n'attend jamais cette boucle |

## Délais réels (polling)

| Mesure | Délai |
| --- | --- |
| Détection d'un fill ou d'un changement d'état | jusqu'à environ 30 s (réconciliation REST) |
| Positions du Data API | quelques secondes de retard possibles sur le CLOB ; instantané pour le risque toutes les 5 min |
| Alertes de prix | échantillon toutes les 30 s |
| Soumission d'un ordre | synchrone, pendant la requête d'Instinct, avec un délai maximal de 30 s |

## Limites connues (non masquées)

- Serveur unique : les politiques de redémarrage ne constituent **pas** de la haute disponibilité.
- Un worker arrêté ne peut pas alerter lui-même : `/health/worker` doit être surveillé de l'extérieur.
- Aucune garantie exactly-once sur les notifications externes. Les ordres ne sont jamais resoumis automatiquement.
- Une sauvegarde restée sur le serveur ne protège pas de la perte du serveur : une copie hors serveur est nécessaire.

## Journal du déploiement réel

| Date (UTC) | Étape | Résultat |
| --- | --- | --- |
| 2026-12-03 | Préflight (lecture seule) | Ubuntu 24.04.5, aarch64, hel1-dc2 (FI), DNS A correct, aucun AAAA ni CAA |
| 2026-12-03 | SSH : compte `dtradmin` (sudo), mots de passe désactivés | validé par l'utilisateur |
| 2026-12-03 | Connexion root SSH désactivée (`PermitRootLogin no`) | validé : nouvelle connexion dtradmin + sudo OK |
| 2026-12-03 | Déploiement du commit 8bbf5d0 (install.sh) | HTTPS Let's Encrypt valide ; `/v1/ping` sans jeton : 401 ; `/health/worker` : 200 ; api, postgres et worker sains, caddy démarré ; read_only |
| 2026-12-03 | Telegram réel | IDs confirmés sur un message réel (8756361545) ; webhook actif ; réponses reçues ; alerte transitoire à l'activation (corrigée dans la version suivante) |
| 2026-12-03 | Mise à jour vers b677e5f | **échec à la migration** (`ConfigError` : secret Telegram non monté dans le conteneur `migrate`) ; image construite mais pile restée sur 8bbf5d0 ; **b677e5f non déployé** |
| 2026-12-03 | Correctif (migrate/principal : base seule ; outil Telegram : ses secrets seuls) | test Compose réel ajouté à la CI : reproduit l'échec sur b677e5f, réussit avec le correctif |
