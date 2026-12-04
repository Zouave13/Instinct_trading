# Bot Telegram de DTrader

Le bot sert à l'**utilisateur** à commander et superviser DTrader. Il appelle exactement les mêmes services que l'API HTTP : même moteur de risque, même idempotence, même journal.

État :
- **implémenté et testé** avec un faux client Telegram : webhook forgé refusé, doublons, allowlist, confirmations, outbox, absence de secrets dans les journaux ;
- **non testé** avec le vrai Bot API : aucun bot n'a encore été créé.

## 1. Création du bot (BotFather)

1. Dans Telegram, ouvrir **@BotFather** (badge bleu de vérification) → `/newbot` → nom puis identifiant (`…_bot`).
2. BotFather affiche le **token** du bot. Ne le copier **nulle part** ailleurs que dans le serveur, saisi au clavier :

```bash
sudo bash -c 'cd /opt/dtrader/Instinct_trading/deploy && scripts/set-secret.sh telegram_bot_token'
```

3. Réglages conseillés dans BotFather :
   - `/setjoingroups` → **Disable** : le bot ne peut pas être ajouté à des groupes ;
   - `/setprivacy` → **Enable**.
4. Si le token a pu fuiter : `/revoke` dans BotFather, puis ressaisir le nouveau token avec `set-secret.sh`. Voir `docs/runbooks.md`.

## 2. Identifiants et activation (`telegram-setup.sh`)

1. Saisir le token **sur le serveur**, au clavier : `sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-secret.sh telegram_bot_token`.
2. Envoyer `/start` au bot depuis votre compte, en conversation privée.
3. Lire les identifiants réels. Le token est lu dans son fichier et n'est jamais affiché :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/telegram-setup.sh
```

4. Configurer avec **vos** IDs (`user_id` et `chat_id` du message privé) :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/telegram-setup.sh --user-id <user_id> --chat-id <chat_id>
```

Ce que fait le script :
- il vérifie qu'un message **privé** de cet utilisateur existe dans ce chat ;
- il écrit la configuration non secrète (`TELEGRAM_MODE=webhook`, IDs, chat d'alerte, fichiers secrets) ;
- il recrée `api` et `worker`, puis enregistre le webhook (avec son secret) et le menu des commandes.

Règles d'accès :
- un message n'est traité que si l'**user_id ET le chat_id** sont autorisés **et** que la conversation est **privée**. Groupes, canaux et autres utilisateurs sont ignorés sans réponse et journalisés (`telegram.unauthorized`) ;
- les noms d'utilisateur (`@pseudo`) ne sont pas utilisés ;
- le secret du webhook est généré par `init-secrets.sh`, distinct du token. Il est vérifié en temps constant sur l'en-tête `X-Telegram-Bot-Api-Secret-Token`. Un update forgé reçoit 401 et n'est jamais mis en file ;
- le webhook **persiste** l'update (dédoublonné par `update_id`) avant de répondre 200 ; le worker traite ensuite la file durable ;
- le long polling est réservé au développement : il est refusé en production ou si un webhook est actif ;
- les envois respectent `retry_after` en cas de 429, et les messages sont limités à 4 000 caractères ;
- aucun bouton n'est utilisé, donc il n'y a aucun callback de bouton à vérifier ;
- les messages partent en texte brut, sans `parse_mode` : un texte de marché ne peut pas injecter de balisage.

## 4. Commandes

Seules les commandes structurées sont acceptées. Le texte libre est refusé, et rien n'est interprété en langage naturel.

| Commande | Effet | Confirmation |
| --- | --- | --- |
| `/help` | aide et syntaxe exacte de chaque commande | — |
| `/status` | mode, pause, version de la config de risque, signer, ordres incertains, santé des composants | — |
| `/balance [paper\|live]` | solde (`[PAPER - fictif]` en paper ; « indisponible » plutôt qu'un faux chiffre) | — |
| `/strategies [live\|paper]` | attribution par stratégie (flux, réalisé des assets refermés, ordres par état), même source que `GET /v1/strategies` | — |
| `/positions [live\|paper] [ouvertes\|resolues\|a_reclamer\|toutes] [page]` | positions, 8 par page ; **ouvertes** par défaut (statut inconnu inclus et signalé) | — |
| `/orders [active] [page]` | ordres (10 par page) : état, quantités exécutée et restante, commande `/track` prête à l'emploi | — |
| `/fills [page]` | exécutions (10 par page) : « exécuté, règlement en cours / miné / RÉGLÉ / ÉCHOUÉ », frais, lien `/track` | — |
| `/track <client_order_id\|order_uuid\|order_id>` | détail d'un ordre : état, quantités exécutée et restante, prix moyen, frais, exécutions par état de règlement, annulation, réconciliation, identifiants | — |
| `/search <texte>` | recherche de marchés (textes Polymarket signalés comme non vérifiés) | — |
| `/market <market_id>` | détail : statut, tick, minimum, issues, asset_id, mécanisme de résolution | — |
| `/price <market_id> <0\|1\|yes\|no>` | meilleur bid/ask, midpoint, spread, dernier échange, âge du carnet | — |
| `/book <market_id> <0\|1\|yes\|no>` | carnet, 5 niveaux de chaque côté, tick et minimum | — |
| `/order <market_id> <0\|1\|yes\|no> <buy\|sell> <prix> <quantité> <strategy_id>` | prépare un ordre **LIMIT** et affiche le récapitulatif | **oui** |
| `/confirm <code>` | confirme l'action préparée : code de 8 caractères, valable 2 minutes, usage unique, lié au même utilisateur et au même chat | — |
| `/cancel <order_uuid\|order_id\|client_order_id>` | annule un ordre | — |
| `/pause [raison]` | bloque les **nouveaux** ordres ; **n'annule rien** | — |
| `/resume` | reprise | — |
| `/cancel_all` | annule tous les ordres actifs du mode courant ; **ne liquide aucune position** | **oui** |
| `/risk` | limites actives | — |
| `/report` | rapport immédiat | — |
| `/mode <read_only\|paper\|live>` | change de mode. Pour `live`, les prérequis sont vérifiés avant même de proposer la confirmation | **oui** |

L'utilisateur autorisé sur Telegram est administrateur (principal interne `telegram-operator`, sans token HTTP).
- Le passage en `live` exige toujours les barrières de `docs/activation-live.md`.
- Un ordre passé depuis Telegram reçoit le `client_order_id` `tg-<update_id>`. Un update rejoué ne crée donc jamais un second ordre.

La confirmation `/confirm` concerne **uniquement** les ordres préparés depuis Telegram.
- Les ordres d'Instinct passent par l'API, sous les limites et la politique live actives, **sans** confirmation par ordre.
- Ils sont notifiés à chaque étape : reçu, refusé, soumis, ouvert, partiellement exécuté, exécuté, annulé, expiré, incertain.
- Une notification Telegram en échec n'a **aucun** effet sur l'ordre : elle n'est jamais une raison de le resoumettre.

## Santé du bot (ce que mesure chaque composant)

| Composant | Mesure | ok | degraded / error |
| --- | --- | --- | --- |
| `telegram` | **envoi** (outbox : réponses, notifications, alertes), recalculé toutes les 30 s d'après l'outbox | aucun message en attente depuis plus de 2 min, aucun abandon dans l'heure | `degraded` : message en attente depuis plus de 2 min ; `error` : message abandonné après 8 essais dans l'heure |
| `telegram_webhook` | **réception** (configuration chez Telegram), contrôlée toutes les 60 s | URL attendue, aucune erreur de livraison depuis 10 min | `degraded` : URL différente ou absente sur **2 contrôles consécutifs**, ou erreur de livraison de moins de 10 min ; `error` : API Telegram injoignable |
| `telegram_updates` | traitement des messages reçus | — | `error` si la tâche échoue (levé au succès suivant) |

Correctifs du 2026-12-03 :
- `telegram` n'était jamais mis à jour une fois le bot activé : il restait sur `disabled`.
- Une erreur ancienne conservée par Telegram (`last_error_message`) maintenait l'état `degraded`.
- L'activation recréait le worker **avant** d'enregistrer le webhook, ce qui provoquait un faux incident au premier contrôle. Le nouvel ordre est : API, puis webhook, puis worker. En plus, une URL incorrecte n'est signalée qu'au 2e contrôle consécutif, soit environ 1 min.

Un incident durable (plus de 60 s) déclenche une alerte et un événement `system.degraded`, puis un message de rétablissement. Si l'envoi Telegram lui-même est en panne, l'alerte reste en file jusqu'au rétablissement. La sonde externe `/health/worker` couvre l'arrêt du worker.

## Matrice de vérification des commandes

Pour toutes les commandes :
- même contrôle d'accès : `user_id` ET `chat_id` autorisés, conversation privée ;
- un argument invalide donne un « Usage » ou « Paramètres invalides » ; aucune action n'est effectuée ;
- une source Polymarket indisponible donne « Indisponible (…) — Aucune action effectuée » ;
- une erreur inattendue donne « Erreur interne (référence) » ;
- les réponses ne contiennent aucun secret, et les réponses longues sont découpées sans troncature.

| Commande | Implémentée | Test automatisé | Test réel (bot de production) |
| --- | --- | --- | --- |
| `/help`, `/status` | oui | oui | fonctionnement général confirmé |
| `/balance`, `/positions` | oui | oui (paper ; live simulé) | à faire, compte configuré |
| `/orders`, `/track`, `/fills` | oui | oui (pagination, identifiants, règlement) | à faire |
| `/search`, `/market`, `/price`, `/book` | oui | oui (issues yes/no, règles, source indisponible) | à faire (scénario §5) |
| `/order` + `/confirm` | oui | oui (code à usage unique, 2 min, lié au chat et à l'utilisateur, aucun ordre si mal formé) | à faire, après activation live et sur votre accord |
| `/cancel`, `/cancel_all` | oui | oui (périmètre : ordres DTrader uniquement, un par un) | à faire |
| `/pause`, `/resume` | oui | oui (pause n'annule rien ; annulation toujours possible) | à faire |
| `/risk`, `/report`, `/mode` | oui | oui | à faire |

## 5. Scénario de vérification réelle (lecture seule, aucun ordre)

1. `/status` : mode, wallet, signer, raisons qui bloquent encore la soumission live.
2. `/search <sujet>`, puis `/market <market_id>` : issues `0 (= yes)` et `1 (= no)` avec leurs `asset_id`, extrait des règles.
3. `/price <market_id> yes` et `/book <market_id> yes` : même asset que celui affiché par `/market`.
4. `/balance`, `/positions` : chiffres réels avec leur source. « Indisponible » indique une lecture impossible, à distinguer d'une liste vide.
5. `/positions` puis `/positions resolues`, `/positions a_reclamer`, `/positions toutes 2` : chaque ligne donne la question, l'outcome, les **parts** détenues, le prix moyen, le prix actuel, la valeur et le montant **investi** (en dollars, frais compris), le P&L publié, le statut et l'ID du marché (ou « ID marché inconnu » avec le slug si Gamma n'a pas pu être lu).

**Pause, suspension, annulation.**
- `/pause` : pause **administrateur**. Seul `/resume` (ou `/v1/admin/resume`) la lève ; Instinct ne le peut pas.
- Instinct peut demander une **suspension agent** et lever la sienne. `/status` affiche les deux séparément, et `/resume` lève les deux.
- `/cancel_all` : annule, un par un, **tous les ordres DTrader actifs** du mode courant (ceux d'Instinct et ceux passés par Telegram), **jamais** les ordres passés hors DTrader. Ce périmètre n'a pas changé avec la politique autonome. Instinct dispose de son propre `POST /v1/cancel-own`, limité à ses ordres.
- Les ordres d'Instinct ne demandent aucune confirmation ; `/order` et `/confirm` (manuels) gardent la leur.

**Politique.** `/risk` affiche la version active, son résumé, les plafonds métier actifs (« aucun » avec la politique autonome) et les protections techniques conservées.

**Libellés.** `[COMPTE RÉEL]` marque une lecture du compte Polymarket réel (positions, solde, rapport) : il ne signifie **pas** que la soumission live est activée. `[LIVE]` est réservé aux ordres réellement soumis à Polymarket. `[PAPER]` signale le compte fictif.

**P&L.** « P&L publié » restitue les chiffres de Polymarket tels quels : le latent est calculé hors frais d'entrée, et à la résolution Polymarket passe ces frais en réalisé. « Net calculé » est un calcul de DTrader : valeur moins montant investi frais compris. Il n'est pas fait en cas de sortie partielle. Un écart entre le latent publié et le calcul est signalé, jamais corrigé.

**Positions : règles de classement.** Le statut publié par le Data API v2 décide, jamais le prix :
- `OPEN` : ouverte, même à prix nul ;
- `REDEEMABLE` : marché résolu, parts encore détenues ; gagnante (valeur > 0 : à réclamer), perdue (valeur 0 : rien à réclamer) ou valeur inconnue ;
- toute autre valeur ou champ absent : « statut inconnu » (affiché dans la vue par défaut, jamais rangé arbitrairement).
Constat sur l'API réelle (2026-12-04) : le filtre de requête `REDEEMABLE` renvoie aussi les positions perdues, contrairement à la documentation du SDK. DTrader lit donc la liste complète des positions détenues et classe lui-même chaque ligne. Une liste tronquée (pagination) est signalée « ATTENTION : liste incomplète ».
5. `/orders`, `/fills` : une liste vide est correcte tant qu'aucun ordre n'a été passé par DTrader.

## 6. Notifications envoyées

Toutes passent par une **outbox** durable : un échec temporaire de Telegram est réessayé, sans perte ni doublon.
- changements d'état d'ordre et exécutions (`[PAPER]` en paper) ;
- ordre `unknown` au-delà de 60 s ;
- règlement échoué, divergence de réconciliation ;
- alertes de prix (variation absolue ≥ 0.15) ;
- litige d'oracle, résolution de marché ;
- pause, reprise, changement de mode, nouvelle version de la config de risque ;
- callbacks Instinct en file morte ; composant dégradé ;
- **rapport de midi** dans `REPORT_TIMEZONE`, une seule fois par jour, même après un redémarrage.

**Ordre d'envoi (priorités).** Une rafale de notifications ne retarde jamais une alerte ni la réponse à une commande :

| Priorité | Messages |
| --- | --- |
| 0 — alerte | santé (dégradé / rétabli), réconciliation, ordre `unknown`, litige d'oracle, callback en file morte, pause, reprise, changement de mode, nouvelle config de risque |
| 1 — information | réponses aux commandes, rapport de midi, résolution de marché, alertes de prix, synthèse de rafale |
| 2 — ordre | cycle de vie des ordres (reçu, ouvert, rejeté, annulé, expiré, exécuté) |

**Rafale.** Au-delà de 20 notifications d'ordres en attente d'envoi pour le chat, les notifications « reçu, ouvert, rejeté, annulé, expiré » ne sont plus envoyées une par une : un seul message « Rafale d'ordres » par minute le signale (priorité 1, avec `/orders`, `/fills` et `/pause`). Les **exécutions** (partielles ou totales) et les alertes ne sont **jamais** regroupées. La source de vérité reste `/orders`, `/fills` et `GET /v1/events` (les événements Instinct ne sont pas affectés).
Mesure (test de charge isolé, 300 ordres en rafale) : 227 messages au lieu de 802, l'alerte et les réponses en tête de file.

Les textes issus de Polymarket (questions, libellés) sont tronqués et marqués comme non fiables. Le formatage Telegram n'est pas interprété : les messages sont envoyés sans `parse_mode`.
