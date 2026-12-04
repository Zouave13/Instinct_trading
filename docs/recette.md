# Recette DTrader

Ce document distingue ce qui est **implémenté**, **testé** (tests automatisés ou exécution réelle) et **connecté réellement**. Il est mis à jour à chaque étape du déploiement. Aucune ligne n'est marquée « connectée » sur la seule base de tests simulés.

## Matrice

| Fonction | Implémentée | Testée | Connectée réellement | Reste à faire |
| --- | --- | --- | --- | --- |
| `GET /v1/ping`, `POST /v1/connection-test`, Bearer, 401 | oui | intégration ; conteneurs locaux | **401 sans jeton vérifié en HTTPS réel** ; Bearer non testé (Instinct en dernier) | test Instinct |
| Recherche, marché, carnet, prix (`/v1/markets/search`, `/market`, `/book`, `/price`) | oui | intégration ; lecture réelle Polymarket depuis le développement | non | — |
| Positions du compte avec la seule adresse (Data API **v2**) : vues ouvertes / résolues / à réclamer / toutes, statut publié (jamais le prix), statut inconnu signalé, titres amont, ID de marché complété par Gamma (cache asset_meta + cache négatif borné), pagination réelle, liste incomplète signalée | oui | intégration (cache vide, titres amont, ouvertes/résolues, prix nul ouvert, statut inconnu, pagination, Gamma indisponible, liste tronquée) ; **réponse publique réelle du 2026-12-04** passée par le parseur du SDK et enrichie par Gamma réel : 2 ouvertes (marchés 679028 et 2363845), 21 résolues perdues, 23/23 marchés retrouvés | défaut constaté en production sur 2249d30 (20 lignes « marché ? ») ; correctif non déployé | déployer |
| Positions : P&L publié restitué tel quel (latent hors frais d'entrée, frais passés en réalisé à la résolution), frais, résultat net calculé (valeur - investi frais compris, sans sortie partielle), contrôle de cohérence | oui | unitaire sur les chiffres réels (Hollande +0.2956 publié / +0.2607 net ; Talarico -0.0038 / -0.0176 ; résolue perdue) ; sortie partielle et écart | non | déployer |
| Libellé `[COMPTE RÉEL]` sur les lectures du compte (positions, solde, rapport) ; `[LIVE]` réservé aux ordres réellement soumis | oui | intégration Telegram | non | déployer |
| Liste blanche de signatures (ClobAuth, Order du wallet configuré sur un échange officiel ; refus de signMessage, Batch, SafeTx, Withdraw, CreateProxy, Op) | oui | unitaire ; SDK réel hors ligne : transfert de pUSD depuis le proxy refusé, seule l'authentification signée | non | — |
| Vérification hors ligne de la clé (`signer-check.sh`), effacement | oui | serveur simulé : mauvaise clé (refus, code 3), clé propriétaire du proxy (compatible), effacement | non | à exécuter avec la vraie clé si l'option A est retenue |
| Ordres ouverts selon le type de wallet : Deposit Wallet -> `listWalletOpenOrders` ; Proxy / EOA / Safe -> `listOpenOrders` (toutes les pages) + `fetchApiKeys` ; vue complète seulement avec un seul identifiant API | oui | SDK réel hors ligne : l'erreur de production `Wallet-wide orders require a Deposit Wallet.` est reproduite ; Proxy + propriétaire : lecture compatible sur 2 pages, vue complète ; 2 identifiants ou lecture impossible : vue partielle ; Deposit Wallet + session key : wallet-wide | défaut constaté en production (tg_991275246) ; correctif non déployé | déployer, puis `/balance` |
| Disponible : certain (vue complète), majorant « au plus » (vue partielle), inconnu (lecture impossible) ; soumission refusée si la vue est incomplète (`vue_ordres_incomplete`) ou illisible ; `operation_non_supportee` normalisée (API 422, Telegram) | oui | intégration : calcul 69,68088 - 8 = 61,68088, Telegram, refus sans POST | non | — |
| Politique de risque v2 explicite : limites métier `"disabled"`, `markets.all_eligible`, `strategies.dynamic` (registre borné), section technique séparée ; versions v1 lues et converties ; résumé affiché (API, Telegram, CLI) ; `admin.js policy autonome` avec confirmation | oui | intégration : ordres au-delà des anciens plafonds acceptés, cash réel et inventaire toujours limitants, concurrence, marché hors whitelist accepté et marché fermé refusé, whitelist vide = aucun marché, registre plein, format invalide, anti-boucle 429 | non | déployer, appliquer la politique |
| Pouvoirs d'Instinct : suspension agent distincte de la pause administrateur, `POST /v1/resume` (agent), `POST /v1/cancel-own`, `GET /v1/strategies`, provenance des positions ; refus d'un nouvel identifiant pour une décision incertaine | oui | intégration (pause admin non levable par l'agent ; cancel-own limité ; 202 unknown puis 409 pour la même décision, un seul POST) | non | connecter Instinct |
| Déclaration FI (résidence, localisation, éligibilité) | variables `ELIGIBILITY_*`, présentées comme déclaration non vérifiée ; geoblock du serveur contrôlé | intégration (FI : non listé, achat et vente permis) | non | `set-env.sh` sur le serveur |
| Lectures de positions et d'ordres : cause amont classée (`details.upstream`, journal, Telegram) ; ordre ouvert illisible (accepté tel quel par le schéma du SDK) => vue incomplète et refus ; limite d'exposition active => instantané des positions < 15 min et complet exigé ; vente refusée si l'inventaire CLOB est illisible | oui | unitaire (classification, ordres illisibles via le SDK réel hors ligne) ; intégration (refus sans POST, 502 classé, Telegram) | non | déployer |
| Exposition : positions détenues hors DTrader | résolues exclues ; ouvertes et statut inconnu comptées ; coût absent = borne haute (parts × 1 $) ; rattachement au marché par condition_id | intégration (refus d'un ordre qui dépasserait le plafond par marché à cause d'une position achetée sur le site) | non | — |
| Cash pUSD du CLOB, allowances | oui | simulé | non | signer (selon le type de wallet) |
| Type de wallet (`inspect-wallet.sh`) | oui | nœud Polygon simulé (EOA, Safe, Proxy, Deposit Wallet) ; profil réel lu | non | exécution depuis le serveur |
| Ordres LIMIT live : signature, hash pré-calculé, POST unique, `unknown`, réconciliation | oui | faux CLOB ; signature hors ligne par le SDK réel (session key Deposit Wallet et EOA) | non | wallet et signer ; **aucun ordre réel n'a été passé** |
| Wallets Proxy/Safe signés par la clé propriétaire (`owner_eoa`) | délégué au SDK | **Proxy** : adresse dérivée (CREATE2, constantes officielles du SDK) classée OWNER/POLY_PROXY par le SDK ; ordre signé hors ligne (signatureType 1, maker = proxy, signer = propriétaire, hash vérifié) ; refus si la clé ne correspond pas au wallet. **Safe** : dérivation seulement | non | uniquement si l'option A est choisie |
| Idempotence (`account_id`, `client_order_id`), 409, rejeu | oui | intégration (20 requêtes concurrentes, conflit, rejeu de refus) | — | — |
| Réservations atomiques, vente à découvert interdite | oui | intégration (concurrence) | — | — |
| Ordres ouverts **hors DTrader** comptés dans l'exposition et le cash engagé | oui | intégration (refus fonds/plafond, fail-closed si lecture impossible) | non | — |
| Positions déjà détenues comptées dans l'exposition | oui (instantanés Data API, 5 min, avec un signer) | intégration depuis le 2026-12-04 (`tests/integration/positions.test.ts`) ; la mention « intégration » antérieure n'était couverte par aucun test : corrigé | non | — |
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
| Sauvegardes chiffrées (age), copie hors serveur | oui : destinataire = clé SSH ed25519 de l'administrateur (aucune clé à générer), timer quotidien | sauvegarde, copie, déchiffrement avec la clé SSH et restauration vérifiés sur une pile locale ; restauration forcée en `read_only` + pause | non | `backup-setup.sh` sur le serveur ; `rsync` depuis le Mac (docs/deploiement.md §8) |
| Administration par SSH sans token (`admin.js`), diagnostic compact (`diag.sh`) | oui | exécutée sur base locale et pile Compose locale | non | — |
| Telegram : priorités d'envoi, regroupement des rafales de notifications d'ordres | oui | intégration + test de charge isolé | non | déployer |
| Dépendances : `npm audit --omit=dev` | `ws` forcé en 8.23.1 (transitive via viem, non utilisée) | 0 vulnérabilité ; suite complète et build OK | — | — |
| Déploiement : image construite = image en service, critères stricts, ré-exécution de la nouvelle version de `deploy.sh` | oui | dépôt et serveur simulés (miroir local), y compris l'auto-mise à jour du script | non | appliqué au prochain déploiement |
| Flux WebSocket | non | — | — | REST : réconciliation toutes les 30 s ; la soumission n'attend jamais cette boucle |

## Test de charge isolé (2026-12-03)

`tests/load/charge.ts` : API Fastify réelle en HTTP local, PostgreSQL local, faux Polymarket (latence simulée 30 ms par lecture), faux Telegram. **Aucun service externe, aucune production.** Machine de développement x64, 4 vCPU, Node 24 ; API et worker dans le même processus (pools distincts de 10 et 5 connexions, comme en production). Le CAX11 (2 vCPU arm64) sera plus lent : ces chiffres sont des ordres de grandeur, pas une promesse.

| Phase | Résultat | Invariant vérifié |
| --- | --- | --- |
| A. 3 000 lectures, 50 en parallèle | ≈ 1 070 req/s ; p50 38 ms, p95 89 ms, p99 172 ms ; 100 % de 200 | aucune erreur |
| B. 300 ordres distincts, 30 en parallèle, cash 500 | ≈ 92 ordres/s ; p95 477 ms ; 111 acceptés, 189 `fonds_insuffisants` | réservé 499,5 ≤ 500 ; exactement floor(500 / 4,5) acceptés |
| C. 100 requêtes identiques simultanées | 1 refus (vente sans position) + 99 rejeux 202 « en cours » | **1 seul ordre** en base |
| D. 250 webhooks Telegram (25 % de doublons) | p99 27 ms ; lot de 20 updates traité en ≈ 380 ms | 200 updates traitées **une fois chacune** ; après correctif, 227 messages au lieu de 802 |
| E. saturation : 400 lectures simultanées sur un pool de 10 | ≈ 650 req/s ; p99 1,6 s ; jusqu'à 388 requêtes en attente de connexion | **aucune** erreur, aucun 5xx (attente bornée à 10 s par connexion) |
| F. limiteur par défaut (120/min), rafale de 200 | 120 acceptées, 80 refusées en 429 `rate_limited` | aucun 5xx |

Mémoire (même processus que le générateur de charge) : tas 20 → 65 Mo après GC ; RSS 122 → 431 Mo, gonflé par les 400 sockets du générateur. Constat corrigé : la rafale B générait ~600 notifications Telegram en FIFO devant toute alerte (voir docs/telegram.md §6).
Relancer : `TEST_DATABASE_URL=… node --expose-gc --import tsx tests/load/charge.ts` (base de test réinitialisée).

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
