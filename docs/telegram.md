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

## 2. Identifiants numériques

DTrader n'accepte un message que si **l'user_id ET le chat_id** figurent dans les listes autorisées. Les noms d'utilisateur (`@pseudo`) ne sont pas utilisés, car ils peuvent changer.

Pour obtenir vos IDs sans outil tiers :
1. Envoyer `/start` à votre bot.
2. Webhook **pas encore configuré** : appeler `getUpdates` **depuis le serveur**, en lisant le token depuis le fichier, sans l'afficher :

```bash
sudo bash -c 'curl -sS "https://api.telegram.org/bot$(cat /opt/dtrader/Instinct_trading/deploy/secrets/telegram_bot_token)/getUpdates" | jq ".result[].message | {user_id: .from.id, chat_id: .chat.id}"'
```

En conversation privée, `chat_id` = `user_id`. Ce sont des nombres, et non des secrets.

Dans `deploy/.env` :

```dotenv
TELEGRAM_MODE=webhook
TELEGRAM_ALLOWED_USER_IDS=<votre user_id>
TELEGRAM_ALLOWED_CHAT_IDS=<votre chat_id>
TELEGRAM_ALERT_CHAT_ID=<chat_id qui reçoit alertes et rapport>
TELEGRAM_BOT_TOKEN_FILE=/run/secrets/telegram_bot_token
TELEGRAM_WEBHOOK_SECRET_FILE=/run/secrets/telegram_webhook_secret
```

Le secret du webhook est généré par `init-secrets.sh`, distinct du token. Il est vérifié en temps constant sur l'en-tête `X-Telegram-Bot-Api-Secret-Token`.

## 3. Activation du webhook

```bash
dtr docker compose up -d --force-recreate api worker
```

```bash
dtr docker compose exec -T api node dist/cli/telegram.js set-webhook
```

```bash
dtr docker compose exec -T api node dist/cli/telegram.js info
```

- `set-webhook` enregistre `https://<domaine>/telegram/webhook`, `allowed_updates: ["message"]` et le secret. Le secret n'est jamais affiché.
- `info` montre l'URL, `pending_update_count` et la dernière erreur.
- Le worker vérifie le webhook toutes les 5 minutes et alerte s'il ne correspond pas à l'URL attendue.

Fonctionnement :
- le webhook **persiste** l'update en base (dédoublonnée par `update_id`) puis répond 200 immédiatement ;
- le worker traite la file durable ;
- un update rejoué par Telegram n'est jamais exécuté deux fois.

Le **long polling** est réservé au développement. Il est refusé si `NODE_ENV=production` ou si un webhook est configuré : jamais les deux en même temps.

## 4. Commandes

Seules les commandes structurées sont acceptées. Le texte libre est refusé, et rien n'est interprété en langage naturel.

| Commande | Effet | Confirmation |
| --- | --- | --- |
| `/status` | mode, pause, version de la config de risque, signer, ordres incertains, santé des composants | — |
| `/balance [paper\|live]` | solde (`[PAPER - fictif]` en paper ; « indisponible » plutôt qu'un faux chiffre) | — |
| `/positions [paper\|live]` | positions | — |
| `/orders [active]` | 10 derniers ordres | — |
| `/fills` | 10 dernières exécutions, avec statut de règlement | — |
| `/search <texte>` | recherche de marchés (textes Polymarket signalés comme non vérifiés) | — |
| `/market <market_id>` | détail : statut, tick, minimum, issues, asset_id, mécanisme de résolution | — |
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
