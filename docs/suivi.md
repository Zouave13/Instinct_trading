# Suivi de reprise (mission autonome du 2026-12-03, nuit)

Ce fichier permet de reprendre sans refaire ce qui est fait. Le rapport final de la session donne le commit candidat exact (dernier commit de la branche).

## Contraintes de la mission

Aucun ordre réel, aucune annulation réelle, aucun transfert ni approbation, aucune activation du live, aucune modification de limites ou de whitelist, aucune clé propriétaire, aucun service payant, aucun déploiement en production, aucune modification SSH/DNS/pare-feu, aucun token Instinct créé, bot Telegram de production inchangé.

## État de départ

- Commit déployé en production : `cfbb359578a956019db536a792d3c7115ca47b70` (read_only).
- Telegram réel opérationnel.
- Compte Polymarket `0x5325…a9` : **Proxy Wallet** (implémentation `0x44e999d5…aeb4f`, code 45 octets), pUSD 69,68088, positions 16,2243. Aucun signer configuré.
- Dépôt : une seule branche, `claude/amazing-brahmagupta-l43vgh`, qui est aussi la branche par défaut. **Une pull request est impossible** sans créer une autre branche, ce que la mission n'autorise pas.

## Lots terminés

| Lot | Commit | Résultat |
| --- | --- | --- |
| Moteur P0/P1 : machine à états stricte (UPDATE conditionnel), course POST/réconciliation, verrou exclusif du worker (arrêt si perdu), reprise périodique des `submitting`, annulation réservée à l'auteur, `unknown` non compté deux fois, échec geoblock mis en cache 60 s | 5dd6094 | 6 tests de robustesse |
| Wallet : constantes officielles du SDK, dérivation Proxy/Safe, relation signer ↔ wallet (`session-key.js relation`), chemin Proxy propriétaire signé hors ligne ; `inspect-wallet.sh` : chainId vérifié par RPC, certitude confirmé/probable/inconnu, « indisponible » ≠ 0 | e17e8b7 | tests unitaires (SDK réel, RPC simulé) |
| Solde live : ordres ouverts hors DTrader déduits du disponible ; disponible inconnu si la lecture échoue | 33ca1f3 | tests d'intégration |
| Déploiement : HEAD / image construite / image en service distingués, critères stricts (ready, 401 JSON, worker sain), `.deploy-state` et `.deploy-history` ; `deploy.sh` se ré-exécute dans sa nouvelle version | c844aec, 6a6e60e | dépôt et serveur simulés |
| Sauvegardes hors serveur sans clé à générer (destinataire = clé SSH ed25519 de l'admin), timer, copie vers le Mac, restauration forcée en read_only + pause | 820d704 | sauvegarde, déchiffrement par la clé SSH et restauration vérifiés en local |
| Diagnostic compact sans secret (`diag.sh`, `admin.js diag`) | d8c61c5 | pile locale |
| Telegram : conditions changées avant `/confirm` ; Instinct : réponses non JSON 502/504 = issue ambiguë ; CI Compose avec chemins signer et callbacks déclarés | 8b0afdf | tests + CI |
| Dépendances : `ws` forcé en 8.23.1 (GHSA-37g9-w4hg-h9qr, transitive via viem, non utilisée) | b5e1a24 | `npm audit --omit=dev` : 0 ; CI verte |
| Telegram : priorités d'envoi (alerte > info > ordre), regroupement des rafales de notifications d'ordres ; test de charge isolé | b03bcff | 106 tests ; charge : invariants respectés (docs/recette.md) |
| Sauvegarde pré-migration du déploiement dans le dossier copié hors serveur ; ce suivi | 2249d30 | répétition de la mise à jour sur serveur simulé ; **déployé en production** par l'utilisateur |
| Positions live : chaîne Data API v2 -> statut -> enrichissement Gamma -> vues paginées, API et Telegram ; exposition | (commit suivant) | 123 tests ; réponse publique réelle passée par le parseur du SDK et Gamma réel |

## Correctif positions live (2026-12-04)

Défaut constaté en production sur 2249d30 : `/positions live` affichait 20 lignes, surtout à prix nul, toutes « marché ? ».

- **Cause** :
  - le listing par défaut du Data API v2 contient toutes les positions DÉTENUES, y compris les 21 positions résolues perdues (statut `REDEEMABLE`, valeur 0, 126,05 $ investis au total) ;
  - Telegram tronquait à 20 lignes, ignorait le titre publié et n'affichait que `market_id`, que le Data API ne publie pas (seul asset_meta le fournissait, vide pour des achats faits sur le site).
- **Identification** (réponse publique réelle, sans clé) :
  - « Will François Hollande win the 2027 French presidential election? », No : 10,7526 parts à 0,9299, 10,03 $ investis, marché 679028, événement 79987 ;
  - « Will James Talarico be TIME Person of the Year 2026? », No : 7,7922 parts à 0,7699, 6,01 $ investis, marché 2363845, événement 528018.
- **Correctif** :
  - classement par le statut publié, jamais par le prix ;
  - vues ouvertes (défaut, statut inconnu inclus et signalé), résolues, à réclamer et toutes ;
  - titres et outcome amont prioritaires ;
  - ID de marché complété par Gamma (`listMarkets` par condition_id, marchés fermés compris), mis en cache dans asset_meta, avec un cache négatif borné (1 000 entrées, 15 min) et au plus 100 recherches par lecture ;
  - pagination réelle (API : `limit` et `cursor` ; Telegram : 8 par page) ;
  - liste tronquée signalée ;
  - parts et dollars investis distingués ;
  - `admin.js positions [vue]` pour le diagnostic serveur.
- **Risque** :
  - positions résolues exclues de l'exposition (plus de risque de marché) ;
  - positions ouvertes ou au statut inconnu comptées ;
  - coût non publié = borne haute (parts × 1 $) ;
  - position achetée hors DTrader rattachée au marché par condition_id ;
  - le marché et le prix ne surveillent plus les positions déjà résolues (sinon, 21 notifications « marché résolu » d'un coup).
- **Écart de documentation constaté** : le filtre de requête `REDEEMABLE` renvoie aussi les positions perdues (le SDK annonce « gagnantes seulement »). DTrader ne s'appuie pas sur ce filtre.

## Recette Telegram des positions (2026-12-04) et suites

Recette validée par l'utilisateur sur d689b85 : les 2 positions ouvertes s'affichent avec leurs titres, et les 21 positions résolues sont séparées et paginées. Ajustements :
- libellé `[COMPTE RÉEL]` sur les lectures, au lieu de `[LIVE]` ;
- P&L expliqué. Le latent publié par Polymarket est calculé hors frais d'entrée : Hollande 10,2956 - 9,9999 = 0,2957 ≈ 0,2956 ; Talarico 5,9961 - 5,9999 = -0,0038. Le résultat net frais compris est calculé à part : +0,2607 et -0,0176. Les données amont ne sont jamais modifiées.

Signer du compte actuel (option A) :
- procédure et pouvoirs exacts dans docs/compte-polymarket.md §5.5 ;
- liste blanche de signatures ;
- `signer-check.sh` (vérification hors ligne, effacement).

Non exécuté : aucune clé saisie, aucun signer activé, aucun ordre possible.

## Ordres ouverts du Proxy Wallet (2026-12-04)

L'activation du signer est confirmée par l'utilisateur :
- `owner_eoa`, wallet type 1 ;
- `polymarket_signer`, `reconciler` et `live_snapshot` : ok ;
- mode `read_only`.

`/balance live` échouait pourtant : `UserInputError: Wallet-wide orders require a Deposit Wallet.` (tg_991275246).

- **Cause.** `SdkTrading.listWalletOpenOrders` appelait la méthode SDK réservée aux Deposit Wallets. Ses deux usages, le solde (`AccountService.balance`) et le contrôle du risque avant soumission (`OrderService`), sont corrigés. L'erreur `UserInputError` traversait la normalisation et finissait en « Erreur interne ».
- **Correctif.**
  - `listOpenOrdersForRisk` choisit la méthode selon le type de wallet constaté :
    - Deposit Wallet : `listWalletOpenOrders` ;
    - EOA, Proxy, Safe : `listOpenOrders`, toutes les pages (au plus 50), puis `fetchApiKeys` en lecture.
  - La vue n'est complète qu'avec un seul identifiant API, celui de DTrader.
  - Disponible : certain, majorant ou inconnu, selon la vue.
  - Soumission refusée si la vue est incomplète ou illisible.
  - `UserInputError` est normalisée en `operation_non_supportee`.

## Politique finale et préparation du trading autonome (2026-12-04)

Instructions de l'utilisateur :
- déclaration FI (résidence, localisation, éligibilité) ;
- autonomie complète d'Instinct sur le capital déjà présent, perte totale acceptée ;
- tous marchés éligibles, stratégies dynamiques ;
- aucun plafond métier personnalisé, aucune réserve, aucun stop-loss automatique ;
- protections techniques conservées.

Fait :
- **Schéma de risque v2** : `"disabled"` explicite, `all_eligible`, `dynamic`, section `technical`. Les versions v1 sont lues et converties.
- **Préréglage** `admin.js policy autonome --confirm APPLIQUER-POLITIQUE-AUTONOME` : versionné, journalisé, notifié.
- **Registre de stratégies** borné à 500 (migration 0004).
- **Suspension agent** distincte de la pause administrateur, avec `POST /v1/resume` (agent).
- **Nouvelles routes** :
  - `POST /v1/cancel-own` ;
  - `GET /v1/strategies`, avec ses limites d'attribution.
- **Positions** : provenance `hors_dtrader`, `dtrader` ou `mixte`.
- **Décision incertaine** : refus d'un nouvel ordre pour la même décision tant qu'un ordre est `submitting` ou `unknown`.
- **Statut** : éligibilité présentée comme une déclaration ; résumé de la politique.

Protections techniques conservées et documentées :
- fraîcheur du carnet : 60 s ;
- anti-boucle : 30 ordres validés par minute ;
- débit HTTP : 120 requêtes par minute et par token ;
- vue complète des ordres ouverts ;
- cash réel, frais, inventaire et réservations ;
- LIMIT, tick et taille minimale ;
- provenance, marché ouvert ;
- barrière live.

## Échecs de l'instantané live (`live_snapshot`) : journalisation et diagnostic (2026-12-04)

Constat en production (63f4a6a) : `live_snapshot` en erreur quelques secondes après chaque démarrage du worker, rétabli au passage suivant (5 min) ; `GET /v1/positions` en 502 par intermittence. Les journaux ne montraient que « Lecture Polymarket impossible (positions) », sans cause.

- **Défaut de journalisation corrigé** : le hook du logger réduisait toute erreur à `{name, message}` ; la classification amont et la chaîne de causes étaient perdues. Les erreurs passent désormais par une liste blanche (`sanitizeError`, `src/security/redact.ts`) : type, message et pile masqués et bornés, `code`/`status`/`operation`, `upstream {kind, http_status, retry_after_seconds, sdk_error}`, causes sur 6 niveaux au plus et 3 erreurs agrégées au plus. Jamais d'objet requête/réponse du SDK, d'en-têtes ni de corps. Tests avec le vrai logger et sa sortie JSON : `tests/unit/logging.test.ts`.
- **Diagnostic de lecture** : `node dist/cli/positions-probe.js [essais=3] [intervalle_s=20]`. Même adaptateur, mêmes paramètres et délais que le worker, aucun signer ni base, essais bornés (1 à 5, 5 à 60 s d'écart). Un échec donne sa cause classée, plus le statut d'une requête brute vers la même URL publique (en-têtes en liste blanche : `retry-after`, `cf-ray`, `x-cache`…).
- **Instantané** : la lecture des positions est réessayée 2 fois (après 5 s puis 15 s), seulement pour un échec passager (limite de débit, délai, transport, HTTP 429/5xx). Chaque échec est journalisé avec sa cause. Après 3 échecs, l'erreur remonte (santé « error », alerte) et aucun instantané n'est inventé. L'API (`GET /v1/positions`) ne réessaie pas : elle renvoie 502 avec la cause classée.
- **Preuve disponible (bac à sable, pas le serveur)** : le diagnostic, lancé depuis le bac à sable de développement (sortie réseau partagée, pas l'IP du serveur), a obtenu 2 échecs sur 8 essais le 2026-12-04 (15:16 à 15:24 UTC). Les deux sont un HTTP 429 de la Data API sur `/v2/positions` : corps vide, sans `Retry-After`, en-tête `x-cache: Error from cloudfront`. La requête brute envoyée juste après a aussi reçu un 429. Les essais suivants, 20 s plus tard, ont réussi (23 lignes, environ 230 ms). Gamma et le CLOB répondaient normalement. Le SDK n'envoie aucun en-tête particulier. La limitation est donc passagère et propre à la Data API. Un `Retry-After` absent est désormais rapporté comme `retry_after_seconds: null`, et non plus `0`.
- **À établir sur le serveur** : la cause réelle des échecs de production, via la journalisation corrigée (prochain démarrage du worker) et le diagnostic ci-dessus. Aucune limite de débit n'est supposée côté serveur sans cette preuve.

## Mise à jour au réveil (NON exécutée en production)

Le `deploy.sh` en production (cfbb359) est l'ancienne version : on récupère d'abord le commit, pour que la **nouvelle** version du script s'exécute dès le départ. La sauvegarde est configurée avant la migration 0003 (ajout d'une colonne avec valeur par défaut, compatible avec l'ancien code en cas de retour arrière).

Commande (le SHA exact est dans le rapport final) :

```bash
dtr git fetch -q origin && dtr git -c advice.detachedHead=false checkout -q --detach <SHA> && sudo /opt/dtrader/Instinct_trading/deploy/scripts/backup-setup.sh && dtr scripts/deploy.sh <SHA>
```

Succès = le rapport final de `deploy.sh` affiche « DÉPLOIEMENT RÉUSSI », image en service = `dtrader:<SHA court>` pour api et worker. Ensuite : `dtr scripts/diag.sh`.
Retour arrière : `dtr scripts/deploy.sh cfbb359578a956019db536a792d3c7115ca47b70` (la migration 0003 n'empêche pas l'ancien code de démarrer).

## Non vérifié (honnêtement)

- Aucune signature acceptée par Polymarket en conditions réelles (aucun ordre réel, conformément à la mission).
- Le classement OWNER/POLY_PROXY du compte réel par l'API Polymarket (dépend de la clé propriétaire, non fournie).
- Les performances sur le CAX11 (2 vCPU arm64) : le test de charge a tourné sur une machine x64 de développement.
- La copie des sauvegardes vers le Mac (dépend du Mac et de la clé SSH de l'utilisateur).

## Décisions en attente (utilisateur)

1. Signer : option A (clé propriétaire du Proxy Wallet sur le serveur), B (nouveau compte Deposit Wallet + session key révocable) ou C (lecture seule). Voir docs/compte-polymarket.md §3.
2. Limites financières : par ordre, totale, par marché et par événement, réserve de cash, nombre d'ordres ouverts et cadence.
3. Marchés et stratégies autorisés (whitelist, `allowed_strategies`).
4. Stop-loss : seuil et méthode (aucun n'est préconfiguré).
5. Fuseau du rapport de midi (`REPORT_TIMEZONE`).
6. Pare-feu Hetzner (Cloud Firewall) : actif ou non (constat seulement, aucune modification faite).
7. Plus tard, Instinct : création du token, URL de callback éventuelle.
