# Modèle de sécurité de DTrader

## 1. Ce que DTrader peut faire, et ce qu'il ne peut pas faire

| Capacité | Présente ? |
| --- | --- |
| Lire marchés, carnets et prix (public) | oui |
| Lire solde, positions, ordres et trades du wallet configuré | oui |
| Passer des ordres **LIMIT** (GTC/GTD, post-only facultatif) dans les limites de risque | oui |
| Annuler des ordres | oui |
| Ordres au marché, FOK/FAK | **non** |
| Retrait, transfert, bridge, approbation de token, transaction on-chain | **non** : aucune route ; le signer refuse `sendTransaction` |
| Signature de message ou de données arbitraires | **non** : aucune route |
| Exécution de code ou de commande à distance | **non** |
| Liquidation automatique de positions | **non** |
| Stratégie de trading | **non** : DTrader exécute, il ne décide pas |

### Pouvoirs réels du signer Polymarket

- **Session key** (recommandée) : passer et annuler des ordres CLOB pour le Deposit Wallet ; **pas de retrait** (documentation Polymarket). Expiration à 180 jours, révocable par le propriétaire.
- **Clé du propriétaire** (`owner_eoa`, déconseillée) : **tous** les pouvoirs sur le wallet, y compris le retrait. DTrader n'utilise que la signature d'ordres, mais une fuite de cette clé exposerait la totalité des fonds.
- Risque résiduel avec une session key : trading à perte par un tiers qui détiendrait la clé. Atténuations :
  - limites de risque ;
  - fichier 600 lisible uniquement par l'uid des conteneurs ;
  - conteneurs non-root, en lecture seule, sans capacités ;
  - révocation (`docs/compte-polymarket.md` §8).

## 2. Authentification et autorisation

- **Tokens Bearer** :
  - format `dtr_` suivi de 256 bits aléatoires (base64url) ;
  - seul le **hash SHA-256** est stocké, affiché une seule fois à la création ;
  - comparaison en temps constant ;
  - rotation et révocation immédiates (CLI `principal`).
- **Principals** : `agent` (Instinct), `operator` (administrateur), `telegram` (interne, sans token HTTP).
- **Scopes** :

| Scope | Permet |
| --- | --- |
| `read` | lectures, ping, connection-test, événements |
| `trade` | `POST /v1/order` |
| `cancel` | `POST /v1/cancel`, `POST /v1/pause` (pause protectrice uniquement) |
| `admin` | mode, reprise, configuration de risque, `cancel-all`, apport paper, résolution d'un ordre `unknown`, live-gate |

- Un principal `agent` **ne peut pas** recevoir `admin` : refus à la création, et double contrôle dans le service d'administration.
- Instinct ne peut donc ni relever ses limites, ni modifier la whitelist ou les stratégies, ni activer le live, ni reprendre après une pause.
- **Telegram** : un message n'est traité que si l'**user_id ET le chat_id** sont autorisés (IDs numériques). Les inconnus ne reçoivent aucune réponse et sont journalisés (`telegram.unauthorized`). Les actions sensibles exigent `/confirm` : code aléatoire de 8 caractères hexadécimaux, 2 minutes, usage unique, même utilisateur et même chat.
- **Webhook Telegram** : secret de 256 bits, distinct du token du bot, vérifié en temps constant. Un update forgé reçoit 401 et n'est jamais mis en file.

## 3. Entrées non fiables

- Tous les corps sont validés par des schémas **stricts** : champs inconnus refusés, tailles bornées.
  - 16 Kio maximum par corps (1 Mo au niveau de Caddy).
  - Montants et prix en chaînes décimales, sans arrondi silencieux.
- Les textes issus de Polymarket (questions, règles, libellés) et de Telegram sont des **données** : jamais interprétés comme des instructions.
  - Nettoyés des caractères de contrôle et bidirectionnels, tronqués.
  - Envoyés à Telegram sans `parse_mode`.
  - Signalés comme non vérifiés.
- `discovery_ref` : un ordre doit provenir d'une découverte récente (15 min) faite **par le même principal**, sur le même asset.
- `connection-test` refuse un nonce qui ressemble à un secret (préfixe `dtr_`, clé hexadécimale…).
- Limite de débit : 120 requêtes par minute et par IP (`API_RATE_LIMIT_PER_MINUTE`). Les limites d'ordres par minute et par jour s'ajoutent dans la configuration de risque.

## 4. Callbacks sortants (SSRF)

- L'URL est fixée **par l'administrateur** (`CALLBACK_URL`), jamais par une requête. HTTPS obligatoire ; identifiants interdits dans l'URL.
- Avant **chaque** envoi, **toutes** les adresses DNS de l'hôte sont résolues et vérifiées. Sont refusés :
  - bouclage, réseaux privés RFC 1918, lien local (dont `169.254.169.254`, métadonnées cloud) ;
  - CGNAT, multicast, réservés ;
  - IPv6 locales et ULA, IPv4 mappées en IPv6.
- La connexion est épinglée sur l'adresse vérifiée (protection contre le rebinding DNS).
- Pas de redirection suivie ; délai court.
- Signature `HMAC-SHA256` de `timestamp.event_id.corps`, avec une tolérance de 300 s à la vérification et un anti-rejeu par `event_id`.

## 5. Secrets

| Secret | Emplacement | Qui le lit |
| --- | --- | --- |
| Mot de passe et URL PostgreSQL | `deploy/secrets/db_password`, `database_url` | postgres, api, worker |
| Token du bot Telegram | `deploy/secrets/telegram_bot_token` | api, worker |
| Secret du webhook Telegram | `deploy/secrets/telegram_webhook_secret` | api, worker |
| Secret HMAC des callbacks | `deploy/secrets/callback_secret` | worker, Instinct |
| Clé de la session key | `deploy/secrets/polymarket_signer_key` | api, worker |
| Tokens Bearer | **hash** en base ; valeur chez leur détenteur uniquement | — |
| Clé privée age (sauvegardes) | **hors serveur** | administrateur |
| Clé du propriétaire du wallet, Relayer API key | **hors serveur**, jamais dans DTrader | propriétaire |

Règles appliquées par le code et la configuration :
- secrets lus **uniquement depuis des fichiers** (`*_FILE`) : une variable d'environnement contenant directement un secret est ignorée ;
- un fichier lisible par tous est **refusé** au démarrage ;
- dossier `deploy/secrets/` en 700 ; fichiers en 600, propriété de l'uid 10001 ; montés en lecture seule sous `/run/secrets` ;
- exclus de Git (`.gitignore`) et de l'image (`.dockerignore`) ; le contrôle CI `secrets:check` analyse tous les fichiers suivis ;
- journaux :
  - en-têtes `Authorization`, `Cookie` et secret du webhook masqués ;
  - toute valeur de secret chargée est enregistrée pour caviardage dans les messages et les erreurs ;
  - motifs caviardés dans tout message : token de bot Telegram (`bot<id>:<clé>`), `Bearer …`, tokens `dtr_…` ;
  - aucune valeur dans les messages d'erreur de configuration ;
- saisie des secrets tiers au clavier, sur le serveur (`set-secret.sh`, sans écho), jamais en argument, dans une URL, dans un chat ou dans Telegram ;
- remise d'un token à Instinct : `docs/instinct.md` §2.

Rotation et révocation : `docs/runbooks.md` §4 à §6, et `docs/compte-polymarket.md` §7 et §8.

## 6. Conteneurs et réseau

- Images épinglées par digest. Utilisateur non-root (10001), système de fichiers en **lecture seule**, `cap_drop: ALL`, `no-new-privileges`. L'image finale ne contient que les dépendances de production : pas de compilateur ni de dépendances de développement. Le shell de l'image de base Debian slim reste présent.
- Réseau `backend` **interne** : PostgreSQL n'a aucune route vers l'extérieur et aucun port publié.
- L'API écoute sur `127.0.0.1:18080` ; Caddy expose seulement `/v1/*`, `/telegram/webhook`, `/health/live` et `/health/worker`.
- En-têtes : HSTS, `nosniff`, `no-referrer`, `no-store`.
- Docker contourne ufw : seuls les ports volontairement publiés sont exposés (`docs/deploiement.md` §7).

## 7. Intégrité des opérations de trading

- **Idempotence** :
  - unicité (`account_id`, `client_order_id`) ;
  - hash canonique du contenu ;
  - `409` si le contenu diffère ;
  - un même identifiant n'est jamais lié à deux principals.
- **Aucun retry automatique de POST** vers Polymarket. Une issue incertaine devient `unknown`, puis est réconciliée par le hash de l'ordre pré-calculé avant l'envoi. L'ordre signé est persisté **avant** l'envoi.
- **Réservations** de fonds et de parts sous verrou de compte. Libération uniquement sur un état terminal confirmé.
- Un fill dont le règlement a échoué n'est jamais compté.
- **Journal d'audit** (`audit_log`) : création et rotation de principals, ordres reçus, changements de mode, pauses et reprises, versions de configuration de risque, accès Telegram refusés.
- Configuration de risque **versionnée**, jamais modifiée sur place. Chaque ordre enregistre la version appliquée.

## 8. Limites connues

- L'expiration de la session key est surveillée **seulement si** `POLYMARKET_SESSION_KEY_EXPIRES_AT` est renseignée.
- Pas de flux WebSocket : réconciliation REST toutes les 30 s, donc latence de détection jusqu'à environ 30 s.
- Tokens Bearer sans expiration automatique : rotation manuelle conseillée, par exemple tous les 90 jours.
- Un worker arrêté ne peut pas alerter lui-même : la supervision externe de `/health/worker` est nécessaire.
- Aucun ordre live n'a encore été passé : voir `docs/activation-live.md` §4.
