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
- **Diagnostic de lecture** (version 69bba08, révisé ci-dessous) : `node dist/cli/positions-probe.js [essais=3] [intervalle_s=20]`. Même adaptateur, mêmes paramètres et délais que le worker, aucun signer ni base, essais bornés (1 à 5, 5 à 60 s d'écart). Un échec donne sa cause classée, plus le statut d'une requête brute vers la même URL publique (en-têtes en liste blanche : `retry-after`, `cf-ray`, `x-cache`…).
- **Instantané** (version 69bba08, remplacé ci-dessous) : la lecture des positions est réessayée 2 fois (après 5 s puis 15 s), seulement pour un échec passager (limite de débit, délai, transport, HTTP 429/5xx). Chaque échec est journalisé avec sa cause. Après 3 échecs, l'erreur remonte (santé « error », alerte) et aucun instantané n'est inventé. L'API (`GET /v1/positions`) ne réessaie pas : elle renvoie 502 avec la cause classée.
- **Preuve disponible (bac à sable, pas le serveur)** : le diagnostic, lancé depuis le bac à sable de développement (sortie réseau partagée, pas l'IP du serveur), a obtenu 2 échecs sur 8 essais le 2026-12-04 (15:16 à 15:24 UTC). Les deux sont un HTTP 429 de la Data API sur `/v2/positions` : corps vide, sans `Retry-After`, en-tête `x-cache: Error from cloudfront`. La requête brute envoyée juste après a aussi reçu un 429. Les essais suivants, 20 s plus tard, ont réussi (23 lignes, environ 230 ms). Gamma et le CLOB répondaient normalement. Le SDK n'envoie aucun en-tête particulier. La limitation est donc passagère et propre à la Data API. Un `Retry-After` absent est désormais rapporté comme `retry_after_seconds: null`, et non plus `0`.
- **À établir sur le serveur** : la cause réelle des échecs de production, via la journalisation corrigée (prochain démarrage du worker) et le diagnostic ci-dessus. Aucune limite de débit n'est supposée côté serveur sans cette preuve.

## Lectures de positions coordonnées (cause prouvée sur le serveur, 2026-12-04)

Preuve sur le serveur (69bba08) :
- `positions-probe` à 15:31:35 UTC : HTTP 429 (`RateLimitError`, sans `Retry-After`), requête brute également en 429 ; succès à 15:31:57 et 15:32:17 (23 positions, liste complète) ;
- worker à 15:31:29 et 15:31:36 UTC : lecture des positions refusée par 429, réessais journalisés.

Épisodes à intégrer à l'observation : `live_snapshot` en erreur à partir de 16:36:53 UTC, puis « Rétabli : live_snapshot en état ok » à 17:42 Europe/Paris (16:42 UTC). Ce rétablissement isolé n'est pas une résolution.

Défaut de 69bba08 : chaque essai applicatif (3 par instantané) contenait 2 réessais rapprochés du SDK, soit jusqu'à 9 requêtes par cycle pendant une limitation. L'API et le worker lisaient aussi indépendamment. Correctif (`src/services/positions-reader.ts`, migration `0005_positions_read_state.sql`) :
- **Mutualisation** : une seule lecture en vol par wallet dans un processus. Entre l'API et le worker, un verrou consultatif PostgreSQL par wallet ; un appel qui attendait reçoit la lecture faite pendant son attente.
- **Cache court partagé** (table `positions_read_state`) : affichage 15 s, instantané 30 s. Chaque réponse porte origine (`live`/`cache`), `fetched_at`, âge, `complete` et `stale`. `as_of` de `GET /v1/positions` et des instantanés = heure de la lecture Polymarket.
- **Backoff commun** après un échec passager : 5 s × 2^(n-1) en 087ae24 (15 s × 2^(n-1) ensuite, voir ci-dessous), borné à 2 min, jitter entre la moitié et la totalité, jamais inférieur au `Retry-After` (borné à 1 h). Pendant la pause, ni l'API, ni le worker, ni le diagnostic n'envoient de requête.
- **Un seul niveau de réessai** : `retries: 0` pour le SDK sur cette lecture. Instantané : 2 requêtes au plus par cycle, attente de pause de 60 s au plus (087ae24 ; revu ci-dessous). Affichage : 1 requête au plus, sans attente.
- **Démarrage étalé** : premier instantané 20 à 35 s après le démarrage du worker ; alertes de prix, portefeuille paper et surveillance des marchés décalés avec jitter.
- **Diagnostic** : passe par le lecteur coordonné (respecte la pause, la pose en cas d'échec). La requête brute n'est faite qu'avec `--brut`, jamais automatiquement. Observation passive sans aucune requête Polymarket : `node dist/cli/admin.js lectures` (état partagé, compteurs, santé, derniers instantanés).
- **Jamais de donnée ancienne présentée comme fraîche** : à l'affichage, une lecture de moins de 15 min peut être servie en repli, marquée `stale: true` avec sa cause et la fin de la pause (« PÉRIMÉ… Ne pas décider sur ces chiffres. » sur Telegram). Au-delà : 502 avec le délai restant. L'instantané n'utilise jamais de donnée périmée. La règle d'exposition (instantané complet de moins de 15 min) porte sur l'âge réel de la lecture.
- **Alertes non masquées** : composant de santé `polymarket_positions` (`degraded` pendant une pause, `error` sur échec non passager) en plus de `live_snapshot` ; la surveillance de santé alerte si l'état dure.
- **`limit=500`** : pas nécessaire pour 23 positions, toute taille ≥ 23 tient en une requête. Conservé car il minimise le nombre de requêtes quand le wallet grandit (21 positions résolues déjà accumulées ; défaut du SDK 100, maximum 1000). Rien ne relie la taille de page aux 429 : la même URL échoue puis réussit 20 s plus tard.

### Observation de 087ae24 et reprise dans le cycle

Observation sur le serveur :
- 4 lectures réussies, instantanés complets à 17:08, 17:13, 17:18 et 17:23 UTC ;
- cycle de 17:28 : 2 requêtes, toutes deux refusées par HTTP 429 (6 tentatives au total, 2 échecs) ;
- aucun instantané périmé écrit comme frais ;
- à 17:29:32 : dernier instantané âgé de 364 s, `live_snapshot=error`, `polymarket_positions=degraded`, alors que `backoff_until` (17:28:39) était déjà passé ;
- deux alertes Telegram vers 17:30 UTC (délai de grâce de 60 s, inchangé).

Analyse :
- **Refus externe** : les deux 429 viennent de la Data API. DTrader a envoyé 2 requêtes espacées de la pause commune, sans rafale.
- **Défaut de récupération** (réel) : la première pause (2,5 à 5 s) était plus courte que la fenêtre de limitation, donc le 2e essai est tombé dans la même fenêtre. Le cycle a ensuite abandonné, et plus rien ne relisait après la fin de la pause : l'instantané attendait le cycle suivant (environ 17:33), soit jusqu'à 10 min d'âge, avec des alertes pour une limitation de quelques dizaines de secondes.
- **Exploitable tel quel**, à condition de suspendre les décisions qui dépendent des positions (sûr par construction) :
  - politique actuelle (plafonds désactivés) : l'achat ne dépend pas de l'instantané (cash relu en direct), la vente relit l'inventaire au CLOB ;
  - limites d'exposition actives : achat refusé si l'instantané a plus de 15 min, soit après deux cycles manqués de suite ;
  - Instinct reçoit `stale: true` (âge, cause) ou un 502 et doit suspendre ce qui en dépend.

Correctif (reprise bornée et coordonnée, dans le même cycle) :
- pause commune de base 15 s (7,5 à 15 s au 1er échec, puis 15-30, 30-60, 60-120 s ; Retry-After toujours respecté) ;
- instantané : nouvel essai à la fin de la pause commune + jitter, 3 requêtes au plus par cycle, 150 s d'attente cumulée au plus (moins que l'intervalle de 5 min) ; un Retry-After plus long que ce budget n'entraîne aucune requête de plus dans le cycle ;
- une lecture réussie entre-temps par l'API ou Telegram est reprise par l'instantané sans nouvelle requête ;
- refus persistant : échec du cycle après 3 requêtes espacées (environ 35 s), santé en erreur, alerte au-delà du délai de grâce, inchangé ; le cycle suivant respecte la pause exponentielle ;
- objectif : ni zéro 429, ni alerte supprimée. Une limitation brève (moins de 60 s) se rétablit sans alerte ; une limitation durable alerte comme avant. Chaque 429 reste journalisé et compté (`rate_limited_total`).

## Résolution d'ensemble des lectures de positions (2026-12-05)

### Faits mesurés (données transmises par l'utilisateur, 087ae24 puis 861fb96)
- Entre 17:08:51 et 18:01:08 UTC : 15 requêtes, 10 réussies, 5 refusées (toutes en HTTP 429), soit 67 % de réussite par requête.
- Sur 12 cycles d'instantané, 10 ont réussi (83 %). Deux interruptions : 17:23:28 → 17:33:28 (600 s, âge maximal 10 min) et à partir de 17:55:32 (cycle de 18:00 refusé 3 fois en 36 s, âge de 336 s au dernier relevé).
- Charge réelle : une requête par 5 min en régime normal (aucune lecture API ou Telegram : `served_cache_total` = 0) ; au plus 3 requêtes en 36 s pendant un refus.
- Notifications : chaque épisode produisait 2 alertes et 2 rétablissements (un par composant, délai de grâce 60 s).
- Les 429 de la Data API arrivent sans `Retry-After`, avec un corps vide et `x-cache: Error from cloudfront` (constaté sur le serveur avec `positions-probe` et depuis le bac à sable, deux IP différentes).

### Contrat officiel (docs.polymarket.com, lu le 2026-12-05)
- `/v2/positions` : 200 requêtes / 10 s par IP (Cloudflare) ; Data API v2 : 800 / 10 s au total.
- Selon la page « Rate limits », un dépassement est mis en file d'attente plutôt que rejeté. Selon la documentation v2, une forte charge renvoie un 429 avec un corps JSON (`error`, `code`, `retryable`, `trace_id`), un en-tête `Retry-After` et `x-trace-id`.
- Pagination par curseur uniquement ; `limit` de 0 à 1000 ; statut par défaut OPEN ; v1 `/positions` retirée le 2 novembre 2026 (DTrader utilise v2 via le SDK).
- Aucun canal de support documenté.

### Analyse
- Paramètres : conformes (v2, `user`, `limit=500` ≤ 1000, une page pour 23 positions, curseur géré par le SDK).
- Cadence et coordination : environ 12 requêtes par heure contre 200 autorisées par 10 s, aucune rafale, une seule lecture à la fois. Aucune anomalie trouvée côté DTrader.
- Les 429 reçus ne correspondent pas au 429 documenté (pas de `Retry-After` ni de corps JSON) : ils proviennent de la couche CloudFront.
- **Conclusion** : limitation externe persistante, sans lien avec notre charge. Hypothèses non prouvées : protection de capacité côté Polymarket, ou limite par client plus stricte que celle documentée. Brouillon de dossier : `admin.js dossier-support 24` (à relire, jamais envoyé automatiquement).
- **Défauts DTrader corrigés** : notifications non regroupées (2 alertes et 2 rétablissements par épisode) ; reprise limitée à un nombre fixe d'essais par cycle au lieu de suivre la fin de la pause commune ; mesures incomplètes (pas de journal par requête ni d'en-têtes de diagnostic).

### Correctif intégré
- **Une seule règle de reprise** : la prochaine requête part à la fin de la pause commune. Pause de 7,5 s à 5 min, exponentielle avec jitter, jamais avant le `Retry-After`. Une requête au plus par lecture ; aucun réessai du SDK. Le worker planifie la reprise de l'instantané à la fin de la pause, avant le cycle suivant. En refus durable, la cadence ne dépasse pas une requête par 5 min, comme en régime normal.
- **Journal par requête** (`positions_read_attempts`, conservé 30 jours) : usage, processus, résultat, durée, en-têtes `cf-ray`, `x-cache`, `x-amz-cf-pop`, `x-amz-cf-id`, `x-trace-id`, `retry-after` (liste blanche).
- **Incident regroupé** (`incidents`), pour `polymarket_positions` et `live_snapshot` :
  - alerte après 3 min d'échec continu ;
  - rappel au plus toutes les 30 min ;
  - un seul rétablissement confirmé, après 15 min sans échec et un instantané réussi ;
  - aucun rétablissement sans alerte préalable ;
  - récidives regroupées et déduplication persistante, y compris après un redémarrage ; reprise des alertes déjà envoyées par l'ancien mécanisme.

  Les autres composants (ordres, verrou, règlements, signer…) gardent leurs alertes distinctes. Les états réels restent exposés par l'API.
- **Fraîcheur par opération** : `positions_data` dans `GET /v1/status` (état, âge, échec, incident, règle par opération), `decision` dans `GET /v1/positions`, ligne dédiée dans `/status` sur Telegram (voir `docs/instinct.md`).
- **Mesure automatique** : rapport horaire calculé par le worker depuis la base (`observation_reports`), avec rattrapage des 24 h passées au démarrage. Commandes `admin.js rapports`, `bilan` et `dossier-support`, sur la base seule, sans requête Polymarket.

## Divergence /v1/status et /v1/positions pendant un 429 (2026-12-05)

Observation d'Instinct (6653f10) :
1. `/v1/status` → décision autorisée ;
2. `/v1/positions` → lecture périmée, `decision.usable=false` ;
3. deux secondes plus tard, `/v1/status` → refusée et `/v1/positions` → données fraîches utilisables.

Analyse :
- **Transitions légitimes** : `/v1/status` observe l'état partagé sans jamais lire Polymarket, alors que `/v1/positions` lance une lecture dès que le cache de 15 s est dépassé, et fait donc changer l'état.
  - Un `/v1/positions` refusé (429) fait passer le même état de « autorisé » à « échec en cours ».
  - Une lecture de reprise réussie entre deux requêtes fait l'inverse.
  - Sans référence commune, Instinct ne pouvait pas ordonner ces réponses.
- **Incohérence de règle (défaut réel)** :
  - `/v1/status` refusait dès qu'un échec était en cours ;
  - `/v1/positions` ne refusait que lorsqu'il servait une lecture de repli, si bien qu'un cache frais (moins de 15 s) restait « utilisable » malgré un échec survenu après la lecture (diagnostic ou autre processus).

Correctif (migration 0007) :
- une **évaluation unique** (`evaluateDecision`) pour les deux routes, avec codes de motif stables, `evaluated_at` et `valid_until` ;
- une **référence commune** : `state_version`, augmentée à chaque lecture réussie ou échec, et `read_attempt_id`, la requête du journal dont les données sont servies ;
- la conduite à tenir entre deux états est documentée dans `docs/instinct.md`.

Aucune valeur forcée à true, aucune erreur masquée. Tests de concurrence : `tests/integration/positions-consistency.test.ts`.

## Charge réelle des lectures et coordination (2026-12-05)

Contexte : Instinct trade désormais en autonomie. Un doublon de sa tâche de suivi (environ 144 GET/h avant 13:50 UTC) a été supprimé en même temps que `/positions` était retiré du polling, à 13:50:56 UTC (14:50:56 Paris), sans reprise depuis : `/positions` est désormais réservé aux décisions, aux exécutions et aux consultations réelles. Les deux effets ne sont pas séparables.

- Audit des appels indirects, cycle de suivi simulé, verrou, crash, exécutions et données incomplètes : vérifiés sur le code de c8ea8a2 par `tests/integration/positions-coordination.test.ts`. **Aucun défaut de coordination.**
- La charge Data API se mesure déjà avec le journal `positions_read_attempts` (processus, usage, résultat) ; les appels HTTP à DTrader avec les journaux de l'API. Procédure en lecture seule et limites statistiques : `docs/mesure-lectures.md`.
- **Aucun correctif serveur** : la réduction s'obtient côté Instinct (suivi par `/v1/status`, `/v1/positions` seulement avant une décision ou après une exécution). L'instrumentation supplémentaire envisagée (journal de toutes les requêtes amont et des requêtes API) a été abandonnée : non nécessaire pour répondre.

## Incident de notification ≠ autorisation de décision (2026-12-06)

Instinct a suspendu une opportunité (RU-UA) en attendant « 15 min sans échec », confondant la clôture de l'incident de notification avec l'autorisation de décision. Il a corrigé son interprétation.

- **Chemin de soumission de c8ea8a2 (testé)** : ni l'incident, ni la santé des composants, ni l'état partagé des positions ne sont lus par `POST /v1/order`. Les cinq scénarios de `tests/integration/submission-path.test.ts` passent sur le code serveur de c8ea8a2, une fois retirées les deux assertions sur les nouveaux champs :
  - incident ouvert et données fraîches : achat et vente acceptés ;
  - positions périmées : décision de portefeuille suspendue, achat et vente acceptés sur lectures directes, vente refusée si l'inventaire CLOB est illisible ;
  - avec une limite d'exposition active, seul l'achat est refusé (`donnees_perimees`, règle `positions_snapshot`) ;
  - reprise : décision possible dès la première lecture réussie, incident encore ouvert ;
  - refus avec code et règle stables.
- **Défauts établis (textes et sémantique, pas le comportement)** :
  - l'alerte Telegram disait « décisions… à suspendre » et annonçait le rétablissement après 15 min sans échec ;
  - le rappel disait « toujours à suspendre » ;
  - le runbook liait la suspension à la durée de l'incident ;
  - `positions_data.incident.recovery_confirmation` (« en attente (15 min sans échec) ») et l'événement `system.degraded` ne disaient pas que l'incident n'interdit rien.
- **Correctif** :
  - textes d'alerte, de rappel et de rétablissement clarifiés ;
  - `notification_only: true` et `affects_operations: false` dans `positions_data.incident` et dans l'événement ;
  - ligne `/status` de Telegram, `docs/instinct.md`, runbook et OpenAPI mis à jour.

  Aucune règle de contrôle modifiée.

## Premier cycle réel : réconciliation « pending » et frais Chicago (2026-12-06)

Données rapportées par Instinct (non vérifiées par DTrader) :
- RU-UA : achat 4,9036 pUSD, vente 4,8093 pUSD, frais nuls, résultat −0,0943 ;
- Chicago : 5 parts à 0,20, frais 0,04, débit total 1,04 ;
- trois transactions minées sur Polygon, les trois ordres en réconciliation `pending`.

Défauts **reproduits** (tests rejoués sur le code serveur de c8ea8a2, qui échouent) :
1. **Règlement jamais suivi** : le SDK v2 transmet les statuts de trade sous la forme `TRADE_STATUS_*` (`MINED`, `CONFIRMED`, `FAILED`…), que DTrader ne reconnaissait pas. Tous les fills restaient `matched`, et un règlement **échoué** n'était jamais détecté (ni retrait de l'exécution, ni alerte). La relecture des trades ne remontait de plus que 6 h avant le fill le plus récent.
2. **`pending` figé** : un ordre accepté `matched` à la soumission est enregistré `pending`. Passé à `filled` par l'ingestion des trades, il sortait de la boucle de réconciliation sans que `reconcile_state` soit mis à jour.
3. **Frais inconnus affichés à 0** : `fees_paid = COALESCE(SUM(fee), 0)` alors que le frais d'un fill taker est `NULL`. L'ordre, les flux de stratégie et le réalisé présentaient 0. Les ventes n'enregistraient pas non plus le frais du barème (aucune estimation possible).

Sans lien établi entre eux : le `pending` (défaut 2) ne modifie ni les frais ni les réservations. Les 0,04 de Chicago correspondent au barème si le marché applique 0,05 × p(1−p), soit 0,008 par part à 0,20 (hypothèse à confirmer par `fee_rate_reserved` et par `entry_fees` publiés par la Data API).

Conséquences vérifiées par les tests :
- les réservations sont libérées dès l'exécution (indépendamment de `reconcile_state`) ;
- le disponible vient du solde relu au CLOB, après débit réel des frais ;
- l'inventaire d'une vente est relu au CLOB ;
- la soumission suivante n'est pas bloquée ;
- le journal (frais, coût net, réalisé) sous-estimait les coûts ;
- un règlement échoué serait passé inaperçu.

Correctif (non déployé) :
- `settlementFrom` retire le préfixe `TRADE_STATUS_` ;
- la relecture des trades remonte jusqu'au plus ancien fill non réglé (14 jours au plus) ;
- les ordres terminés encore `pending` sont confirmés par quantités, sans changement d'état ;
- un règlement échoué marque l'ordre `divergent` ;
- frais inconnus `null`, avec une estimation par le barème clairement étiquetée (migration 0008) ;
- frais du barème conservés pour les ventes.

Tests : `tests/integration/settlement-fees.test.ts` et `tests/unit/open-orders.test.ts`, qui passent les trades par le vrai SDK.

## Ordres introuvables via fetchOrder (404) après 39aa906 (2026-12-06)

Constat en production après déploiement de 39aa906 :
- fills `confirmed` depuis 10:43:17 UTC ;
- ordres revisités à 10:43:47 mais toujours `pending` ;
- collecte : `fetchOrder` répond **404** pour les trois ordres ; les fills confirmés égalent les quantités exécutées.

Cause : sur 404, `confirmTerminal` ne faisait que dater la visite, silencieusement. Polymarket ne renvoie pas ces ordres, exécutés à l'arrivée, par la lecture d'ordre.

Correctif (migration 0009, colonne `reconcile_detail`) :
- **Preuve admise** : seulement les trades authentifiés du compte, rattachés à l'ordre et réglés `confirmed`. `ok` si tous les fills sont confirmés et totalisent exactement la quantité d'un ordre `filled`.
- **Cas non résolus, toujours visibles** (motif + alerte) :
  - règlement en cours : `pending`, puis `indeterminate` au-delà d'1 h ;
  - fill échoué : `divergent` ;
  - trades en excès : `divergent` ;
  - trades insuffisants : `indeterminate` ;
  - ordre annulé ou expiré : `indeterminate`, l'annulation n'étant pas prouvable par les trades.
- **Ordre accepté `matched` sans trade encore visible** : plus de fausse divergence. Il reste `pending`, avec réservation conservée, puis passe `indeterminate` avec alerte après 10 min.
- Jamais de changement d'état ni de passage forcé à `ok` sur un 404.

Tests : `tests/integration/reconcile-404.test.ts`.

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
