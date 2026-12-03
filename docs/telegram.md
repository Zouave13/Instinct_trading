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
| `/positions [paper\|live]` | positions | — |
| `/orders [active]` | 10 derniers ordres | — |
| `/fills` | 10 dernières exécutions, avec statut de règlement | — |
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

## 5. Notifications envoyées

Toutes passent par une **outbox** durable : un échec temporaire de Telegram est réessayé, sans perte ni doublon.
- changements d'état d'ordre et exécutions (`[PAPER]` en paper) ;
- ordre `unknown` au-delà de 60 s ;
- règlement échoué, divergence de réconciliation ;
- alertes de prix (variation absolue ≥ 0.15) ;
- litige d'oracle, résolution de marché ;
- pause, reprise, changement de mode, nouvelle version de la config de risque ;
- callbacks Instinct en file morte ; composant dégradé ;
- **rapport de midi** dans `REPORT_TIMEZONE`, une seule fois par jour, même après un redémarrage.

Les textes issus de Polymarket (questions, libellés) sont tronqués et marqués comme non fiables. Le formatage Telegram n'est pas interprété : les messages sont envoyés sans `parse_mode`.
