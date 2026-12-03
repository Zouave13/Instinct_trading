# Déploiement de DTrader sur le serveur Hetzner

> **État** : cette procédure a été exécutée **en conteneurs locaux**, dans l'environnement de développement :
> - pile complète, migrations, Caddy avec une CA interne, sauvegarde, restauration ;
> - utilisateur de service non-root et permissions des secrets.
>
> Elle n'a **pas encore été exécutée sur le serveur réel**. Le certificat Let's Encrypt n'a pas été testé : il faut un vrai domaine.

Principes :
- **ne rien écraser** : DTrader est un projet Compose isolé (`name: dtrader`), dans son propre dossier, avec ses propres réseaux et volumes ;
- **aucun redémarrage d'un service existant** ;
- l'API n'écoute que sur `127.0.0.1:18080` ; seul Caddy, s'il est activé, publie 80/443 ;
- PostgreSQL n'est exposé sur **aucun** port.

## Système cible et dimensionnement

**Système : Ubuntu 24.04 LTS** (`noble`), en **amd64 ou arm64**.
- C'est le système sur lequel les scripts ont été exécutés et celui de la CI (`ubuntu-24.04`).
- Le code ne dépend pas de la version de l'hôte : tout tourne dans des conteneurs (Debian 12 pour Node, Alpine pour PostgreSQL et Caddy). L'hôte n'a besoin que de Docker, git, age, openssl, curl, jq et rsync, tous disponibles pour Ubuntu 24.04 arm64.
- Docker publie Docker Engine 29.10.1 et le plugin Compose 5.8.1 pour `noble` arm64 (dépôt officiel consulté le 2026-12-03). Ubuntu 26.04 et 22.04 y sont aussi présents, mais la procédure n'a pas été exécutée sur ces versions.

**Compatibilité arm64** (par exemple Hetzner CAX11, Ampere) :

| Élément | Vérification |
| --- | --- |
| Images épinglées (node 24.23.0 bookworm-slim, postgres 16.16-alpine, caddy 2.11.9-alpine) | index multi-architecture avec `linux/arm64/v8`, contrôlé en CI (`npm run platforms:check -- --images`) |
| Dépendances de production (109 paquets) | aucune native, aucune liée à une plateforme, aucun script d'installation (contrôlé en CI) |
| Dépendances de build et de test natives (esbuild, rolldown, lightningcss) | variantes linux-arm64 présentes dans le lockfile ; installées automatiquement par `npm ci` sur arm64 |
| Exécution | binaires arm64 extraits des images, lancés en émulation (QEMU, mode utilisateur) : Node v24.23.0 `arm64`, PostgreSQL 16.16, Caddy 2.11.9 (valide le `Caddyfile`). Compilation, typecheck, migrations, API (`ping` exact, `connection-test`, 401), worker et outil `session-key` : OK. Tests : 71/73 ; les 2 restants relancent un sous-processus, impossible en émulation sans enregistrement noyau. |
| Non fait | build de l'image **sur** un hôte arm64 réel, et exécution de la pile Compose arm64 (l'émulation complète nécessitait un conteneur privilégié, refusé ici). Le premier `deploy.sh` sur le CAX11 sera ce test : il construit l'image sur place. |

**Ressources mesurées** (pile complète en conteneurs, amd64) :

| Mesure | Valeur |
| --- | --- |
| Mémoire au repos : api / worker / postgres / caddy | 78 / 79 / 64 / 15 Mio (≈ 236 Mio) |
| Mémoire après 5 000 requêtes authentifiées via Caddy | 157 / 80 / 88 / 19 Mio (≈ 345 Mio) |
| Pic pendant un déploiement (`npm ci` 563 Mo, puis `tsc` 650 Mo, en étapes successives) | ≈ 0,7 Go en plus de la pile |
| Images arm64 (compressées) : node / postgres / caddy | 81 / 114 / 24 Mo ; ≈ 0,9 Go décompressées avec l'image DTrader |
| Cache de build et images précédentes | 1 à 2 Go ; à purger régulièrement (§14) |
| Journaux Docker | 200 Mo maximum (4 conteneurs × 5 × 10 Mo) |
| Base de données | quelques Mo au départ ; `price_samples` purgée automatiquement ; instantanés de positions ≈ 0,5 Go/an au pire (20 positions) |

Un **CAX11 (2 vCPU, 4 Go, 40 Go)** suffit donc largement : moins de 0,5 Go pour la pile en service ; environ 1,5 Go au pic d'un déploiement, système et BuildKit compris (estimation) ; moins de 10 Go de disque avec l'OS. Le temps CPU n'a pas été mesuré sur Ampere ; la compilation prend 7,5 s sur l'environnement de développement x86. Un swap de 2 Go reste une assurance peu coûteuse (facultatif) :

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

**Emplacement** : les ordres partent de l'IP du serveur.
- Polymarket classe l'**Allemagne** (FSN1, NBG1) en **close-only frontend et API** : depuis un serveur allemand, **aucun achat** n'est possible, quel que soit votre pays de résidence. DTrader l'applique (`server_jurisdiction_status` dans `GET /v1/admin/live-gate`).
- La Finlande (HEL1) n'est pas dans les listes du 2026-12-03.
- Vérifier dans la console Hetzner les emplacements où le CAX11 est proposé. Ne jamais choisir un emplacement pour contourner une restriction qui s'applique à **vous** (pays de résidence).

## 0. Inventaire du serveur (lecture seule, avant toute modification)

Depuis un poste qui possède une copie du dépôt :

```bash
scp deploy/scripts/preflight.sh <admin>@<serveur>:/tmp/dtrader-preflight.sh
```

```bash
ssh -t <admin>@<serveur> 'sudo bash /tmp/dtrader-preflight.sh; rm -f /tmp/dtrader-preflight.sh'
```

Le script ne modifie rien. Il affiche :
- l'OS, l'architecture, les ressources et la synchronisation NTP ;
- la **localisation réelle**, d'après les métadonnées Hetzner Cloud, ou un renvoi vers la console Robot pour un serveur dédié ;
- le résultat geoblock Polymarket vu du serveur, IP masquée ;
- les conteneurs et projets Compose existants ;
- les ports occupés, le pare-feu, la configuration SSH et les outils présents.

À vérifier avant de continuer :

| Point | Pourquoi |
| --- | --- |
| Localisation | Hetzner n'a, à notre connaissance, aucun datacenter en **Norvège** (Allemagne : FSN1/NBG1 ; Finlande : HEL1 ; États-Unis : ASH/HIL ; Singapour : SIN). Une annonce « Norvège » doit être confirmée. Le serveur **ne doit pas** être déplacé pour contourner une restriction. |
| Geoblock | `blocked: true` ⇒ le live est impossible. Serveur en **`DE`** (close-only frontend et API selon la documentation Polymarket du 2026-12-03) ⇒ achats impossibles depuis ce serveur. Un résultat favorable **ne prouve pas** l'éligibilité de l'utilisateur. |
| Ports 80/443 | libres ⇒ profil `caddy` ; occupés ⇒ passer par le reverse proxy existant (§6.b) |
| Système | Ubuntu 24.04 LTS (le préflight signale tout autre système) |
| Architecture | `x86_64` ou `aarch64` : images multi-architecture ; l'image applicative est construite sur place |
| Ressources | minimum 2 Go de RAM et 10 Go libres ; CAX11 (4 Go, 40 Go) : largement suffisant (voir ci-dessus) |

## 1. Accès administrateur, utilisateur de service et code

**Accès SSH**, à faire avant tout le reste, en gardant une session root ouverte jusqu'au dernier test :
- utilisateur administrateur avec `sudo` et la même clé publique que root ;
- fichier `/etc/ssh/sshd_config.d/10-dtrader-hardening.conf` : `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, puis `PermitRootLogin no`. Ubuntu lit ces fichiers par ordre alphabétique et la **première** valeur l'emporte : `10-…` passe avant `50-cloud-init.conf` ;
- après chaque changement : `sshd -t`, `sshd -T`, `systemctl reload ssh`, puis test d'une **nouvelle** connexion depuis le poste.

**Compte de service et clé de déploiement GitHub en lecture seule**, générée sur le serveur.
- Le compte `dtrader` n'a ni shell ni connexion SSH.
- Les clés d'hôte de GitHub sont lues depuis `https://api.github.com/meta` (TLS vérifié), donc jamais acceptées à l'aveugle.
- Le bloc ne contient ni barre oblique inverse, ni heredoc, ni guillemets imbriqués. Il peut être rejoué : la clé existante est conservée.

```bash
sudo apt-get install -y -qq jq
sudo useradd --system --create-home --home-dir /opt/dtrader --shell /usr/sbin/nologin dtrader
sudo install -d -m 700 -o dtrader -g dtrader /opt/dtrader/.ssh
sudo test -f /opt/dtrader/.ssh/github_deploy || sudo -u dtrader ssh-keygen -q -t ed25519 -N '' -C dtrader-deploy -f /opt/dtrader/.ssh/github_deploy
curl -fsS https://api.github.com/meta | jq -r '.ssh_keys[] | "github.com " + .' | sudo -u dtrader tee /opt/dtrader/.ssh/known_hosts > /dev/null
{ echo 'Host github.com'; echo '  IdentityFile ~/.ssh/github_deploy'; echo '  IdentitiesOnly yes'; echo '  StrictHostKeyChecking yes'; } | sudo -u dtrader tee /opt/dtrader/.ssh/config > /dev/null
sudo chmod 600 /opt/dtrader/.ssh/config /opt/dtrader/.ssh/known_hosts
sudo -u dtrader ssh-keygen -lf /opt/dtrader/.ssh/known_hosts
sudo cat /opt/dtrader/.ssh/github_deploy.pub
```

Ajouter la clé **publique** affichée dans GitHub → `Zouave13/Instinct_trading` → Settings → Deploy keys → Add deploy key, **sans** cocher « Allow write access ». Puis cloner et installer, en une fois, le **commit exact** dont la CI est verte :

```bash
sudo -u dtrader -H git clone --quiet --branch claude/amazing-brahmagupta-l43vgh git@github.com:Zouave13/Instinct_trading.git /opt/dtrader/Instinct_trading
sudo /opt/dtrader/Instinct_trading/deploy/scripts/install.sh --commit <SHA complet> --domain dtrader.exemple.fr --swap 2G
```

Aucun token, aucune URL contenant un identifiant : l'accès repose uniquement sur cette clé en lecture seule.

## 2. Installation automatisée (`install.sh`)

`install.sh` est idempotent : chaque étape détecte l'état existant, et le script peut être relancé sans risque.

1. **Commit exact** : le dépôt est placé sur le SHA demandé, puis le script se relance depuis cette version, **avant** toute autre action.
2. **Hôte** (`setup-host.sh`) :
   - Docker Engine, Compose et Buildx depuis le dépôt officiel, après vérification de l'empreinte de la clé (`9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88`) ;
   - age, jq, rsync ;
   - `dtrader` ajouté au groupe `docker` ;
   - commande `/usr/local/bin/dtr` ;
   - swap ;
   - **pare-feu ufw** : les ports SSH effectifs (`sshd -T`) sont autorisés **en premier**, puis 80/tcp, 443/tcp et 443/udp. Les connexions établies ne sont pas coupées. Option `--no-firewall` pour l'ignorer.
3. **Configuration non secrète** : `.env` créé, domaine et URL publique écrits, valeurs d'exemple `<…>` neutralisées.
4. **Secrets techniques** générés sans affichage (`init-secrets.sh`).
5. **Déploiement** (`deploy.sh`) :
   - build de l'image du commit (réutilisée si elle existe déjà) ;
   - sauvegarde si elle est configurée ;
   - migration, démarrage, test de fumée ;
   - étiquette de l'image enregistrée dans `.env` (`DTRADER_IMAGE_TAG`).
6. **HTTPS** vérifié avec la validation **normale** du certificat (jamais `curl -k`). Le script vérifie aussi le 401 sans jeton et la sonde du worker.
7. **Résumé** : état des conteneurs et inventaire des valeurs manquantes (`config-check`), sans aucun secret.

Testé de bout en bout sur Ubuntu 24.04, compte de service compris : bascule de commit, relance idempotente, migrations, 4 conteneurs sains. Avec `localhost`, l'étape 6 refuse comme prévu un certificat non publiquement valide.

`dtr <commande>` exécute une commande en tant que `dtrader` dans `deploy/`, par exemple `dtr docker compose ps`.

> L'appartenance au groupe `docker` équivaut à un accès root sur l'hôte. Réserver ce compte à DTrader et ne jamais y autoriser de connexion SSH.

**Modifier une valeur non secrète** : `set-env.sh` n'accepte que les variables réellement lues par DTrader ou Compose, avec contrôle du format. Avec `--apply`, il valide la configuration puis recrée `api` et `worker` :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh REPORT_TIMEZONE=Europe/Oslo --apply
```

**Administration sans token admin** (limites, mode, live-gate, pause/reprise, ordres `unknown`), par SSH, avec les mêmes contrôles que l'API :

```bash
dtr docker compose exec -T api node dist/cli/admin.js status
```

## 3. Configuration non secrète

> Les sections 3 à 9 détaillent ce que `install.sh` fait déjà (référence en cas de problème). Ne pas les refaire à la main.

```bash
dtr cp .env.example .env
```

```bash
dtr chmod 600 .env
```

Éditer `/opt/dtrader/Instinct_trading/deploy/.env` (par exemple `sudo -u dtrader -H nano /opt/dtrader/Instinct_trading/deploy/.env`) :

| Variable | Valeur |
| --- | --- |
| `DTRADER_DOMAIN`, `PUBLIC_BASE_URL` | domaine choisi (§5) |
| `COMPOSE_PROFILES` | `caddy` si 80/443 sont libres, sinon vide |
| `REPORT_TIMEZONE` | fuseau IANA explicite (`Europe/Oslo`…) ; vide = pas de rapport de midi |
| `TELEGRAM_*` | laisser `TELEGRAM_MODE=disabled` jusqu'à `docs/telegram.md` |
| `DTRADER_LIVE_ALLOWED` | `false` (voir `docs/activation-live.md`) |

Une variable laissée vide (`NOM=`) est traitée comme absente. Les lignes `*_FILE` ne doivent être décommentées que lorsque le fichier secret correspondant est rempli.

## 4. Secrets

Génération des secrets techniques, sans aucun affichage. Le script crée **vides** les fichiers du token Telegram et de la clé du signer :

```bash
sudo bash -c 'cd /opt/dtrader/Instinct_trading/deploy && scripts/init-secrets.sh'
```

Résultat :
- `deploy/secrets/` (700) appartient à `dtrader` ;
- les fichiers (600) appartiennent à l'uid 10001, celui des conteneurs ;
- l'utilisateur de service peut vérifier leur présence mais **pas** les lire.

Saisie d'un secret fourni par un tiers (token du bot Telegram, plus tard la session key) : **au clavier, sur le serveur**, sans écho ni historique, jamais en argument de commande ni dans un chat :

```bash
sudo bash -c 'cd /opt/dtrader/Instinct_trading/deploy && scripts/set-secret.sh telegram_bot_token'
```

Les fichiers secrets sont exclus de Git (`.gitignore`) et de l'image Docker (`.dockerignore`). Le contrôle `npm run secrets:check` (CI) le vérifie.

## 5. DNS et HTTPS

1. Créer un enregistrement `A` (et `AAAA` si IPv6) `dtrader.<votre-domaine>` vers l'IP du serveur.
2. Vérifier la résolution : `dig +short dtrader.<votre-domaine>`.
3. Avec le profil `caddy`, le certificat Let's Encrypt est obtenu automatiquement au premier démarrage : le port 80 ou le port 443 doit être joignable depuis Internet. Certificats et clés restent dans le volume `dtrader_caddy_data`.

Caddy n'expose que `/v1/*`, `/telegram/webhook`, `/health/live` et `/health/worker`. Tout le reste répond 404.
- Taille de requête limitée à 1 Mo.
- En-têtes de sécurité : HSTS, `nosniff`, `no-referrer`, `no-store`.
- Le journal d'accès supprime `Authorization`, `X-Telegram-Bot-Api-Secret-Token` et les cookies.

## 6. Exposition

### a. Caddy de DTrader (ports 80/443 libres)

Rien à faire de plus : `COMPOSE_PROFILES=caddy`.

### b. Reverse proxy déjà présent sur l'hôte (ports 80/443 occupés)

`COMPOSE_PROFILES=` (vide). Ajouter un site au proxy existant, **sans modifier les autres sites**, qui relaie seulement quatre chemins vers `127.0.0.1:18080`. Le proxy doit **remplacer** `X-Forwarded-For` par l'IP du client : la limite de débit s'en sert. Exemple nginx :

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name dtrader.<votre-domaine>;
    # ssl_certificate / ssl_certificate_key : selon la configuration existante
    client_max_body_size 1m;
    access_log off;   # ou un format sans en-têtes ni query string
    location ~ ^/(v1/|telegram/webhook$|health/live$|health/worker$) {
        proxy_pass http://127.0.0.1:18080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 60s;
        add_header Cache-Control "no-store" always;
        add_header Strict-Transport-Security "max-age=31536000" always;
    }
    location / { return 404; }
}
```

Recharger le proxy (`nginx -t && systemctl reload nginx`) : c'est un rechargement, pas un redémarrage.

## 7. Pare-feu

Docker publie ses ports **en contournant ufw** : un port publié sur `0.0.0.0` est joignable même si ufw le bloque. DTrader ne publie que :
- 80/443, et seulement avec le profil `caddy` ;
- `127.0.0.1:18080`.

Règles ufw minimales, si ufw est utilisé et pas encore configuré. Ne pas toucher aux règles existantes :

```bash
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 443/udp
```

Le pare-feu Hetzner Cloud (console) peut en plus limiter SSH aux IP de l'administrateur.

## 8. Sauvegardes chiffrées et copie hors serveur

**Principe** : aucune clé à générer, aucun service payant.
- Les sauvegardes sont chiffrées avec age pour la **clé SSH ed25519 publique** de l'administrateur, déjà présente sur le serveur (`~/.ssh/authorized_keys`).
- Seule la clé privée correspondante peut les déchiffrer. Elle est sur votre Mac (`~/.ssh/dtrader_ed25519`) et **ne va jamais sur le serveur**.
- Conservez-en une copie dans votre gestionnaire de mots de passe : si le Mac est perdu, cette clé sert à la fois à l'accès SSH et au déchiffrement.

**Sur le serveur**, une seule fois :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/backup-setup.sh
```

Le script :
- écrit les destinataires de chiffrement ;
- crée `/var/backups/dtrader` (fichiers **chiffrés**, lisibles par votre groupe pour la copie, sans sudo) ;
- installe le timer quotidien (03:17 UTC) ;
- lance une première sauvegarde.

Chaque sauvegarde contient :
- la base (`.dump.age`) ;
- la configuration **non secrète** (`.env.age`) ;
- les sommes de contrôle, sur les noms de fichiers.

Rétention : 14 jours ; une archive de moins de 1 Kio est refusée.

**Copie hors serveur, depuis votre Mac** (à relancer quand vous le souhaitez, par exemple chaque semaine) :

```bash
mkdir -p ~/DTrader-backups && rsync -a dtrader:/var/backups/dtrader/ ~/DTrader-backups/ && cd ~/DTrader-backups && shasum -a 256 -c "$(ls -t *.sha256 | head -1)"
```

Une sauvegarde restée **uniquement** sur le serveur ne protège pas contre la perte du serveur : c'est cette copie qui le fait.

**Ce qui n'est PAS sauvegardé** :
- les secrets ;
- les certificats Caddy, qui sont réémis automatiquement.

Après une perte totale du serveur :
- le mot de passe de la base, le secret du webhook et le secret HMAC sont régénérés (`init-secrets.sh`, puis `telegram-setup.sh` pour le webhook) ;
- le token du bot et la clé du signer sont ressaisis avec `set-secret.sh` ;
- le token Instinct est réémis (`principal.js rotate`).

**Restauration** : déchiffrement sur le Mac, la clé privée ne va pas sur le serveur. Il faut age sur le Mac (`brew install age`, ou le binaire officiel du projet age).

```bash
age -d -i ~/.ssh/dtrader_ed25519 -o restore.dump ~/DTrader-backups/<fichier>.dump.age && scp restore.dump dtrader:/tmp/
```

Puis, sur le serveur, vérifiez d'abord sans rien modifier : restauration dans une base temporaire, comptages, suppression.

```bash
sudo install -o dtrader -g dtrader -m 640 /tmp/restore.dump /opt/dtrader/restore.dump && dtr scripts/restore.sh /opt/dtrader/restore.dump --plain
```

Le remplacement de la base (`--replace`, confirmation `REMPLACER`) impose ensuite le mode `read_only` et la **pause**. Une sauvegarde ancienne ignore les ordres et exécutions postérieurs : il faut réconcilier avec Polymarket **avant** toute reprise (runbooks §12). Il n'y a jamais de retour automatique au live.

Procédure testée de bout en bout sur une pile isolée : sauvegarde, copie par l'administrateur sans sudo, vérification des sommes, déchiffrement avec une clé SSH ed25519, restauration de vérification, remplacement avec `read_only` et pause imposés, migration et test de fumée.

## 9. Premier déploiement

Choisir une révision précise (commit ou tag) de la branche validée par la CI :

```bash
dtr scripts/deploy.sh <commit>
```

Étapes du script :
1. refus si l'arbre Git est modifié ;
2. construction de l'image `dtrader:<commit>` ;
3. sauvegarde, sauf au tout premier déploiement ;
4. **migration explicite** ;
5. `docker compose up -d` du seul projet `dtrader` ;
6. test de fumée : `/health/ready` OK et `401` sur `/v1/ping` sans jeton ;
7. ajout d'une ligne dans `.deploy-history`.

L'API et le worker **refusent de démarrer** si une migration est en attente.

Vérifications :

```bash
dtr docker compose ps
```

```bash
curl -fsS https://dtrader.<votre-domaine>/health/live
```

## 10. Principals (tokens Bearer)

Un token n'est affiché **qu'une fois**. Le rediriger vers un fichier protégé plutôt qu'à l'écran.

Administrateur (scope `admin`, type `operator`), à conserver dans le gestionnaire de mots de passe :

```bash
( umask 077; dtr docker compose exec -T api node dist/cli/principal.js create admin operator read,trade,cancel,admin > ~/admin-token.json )
```

Instinct (`agent` : le scope `admin` lui est **refusé** par construction) :

```bash
( umask 077; dtr docker compose exec -T api node dist/cli/principal.js create instinct agent read,trade,cancel > ~/instinct-token.json )
```

Remise à Instinct : voir `docs/instinct.md` §2. Effacer ensuite les fichiers : `shred -u ~/admin-token.json ~/instinct-token.json`.

Liste (préfixes uniquement, jamais les tokens) : `dtr docker compose exec -T api node dist/cli/principal.js list`.

## 11. Premier test Instinct (jalon 1)

Mode initial : `read_only`. Transmettre à Instinct le message de `docs/instinct.md` §3, puis attendre **sa** réponse (codes, `request_id`, nonce). Le succès de bout en bout n'est déclaré qu'à ce moment.

## 12. Limites de risque et mode

Les limites se définissent par SSH, avec la commande d'administration locale. Aucun token admin n'est nécessaire.

1. Copier `examples/risk-config.example.json` vers `~/risk.json`.
2. Y mettre **vos** limites, **vos** stratégies et **votre** whitelist. DTrader n'en invente aucune.
3. Envoyer le fichier. Chaque envoi crée une nouvelle version, sans jamais modifier les précédentes :

```bash
dtr docker compose exec -T api node dist/cli/admin.js risk-set "limites initiales" < ~/risk.json
```

Le mode paper est **facultatif** : aucune phase de simulation n'est imposée avant le live. Le live suit `docs/activation-live.md`. Il n'est **jamais** activé automatiquement :

```bash
dtr docker compose exec -T api node dist/cli/admin.js live-gate
```

## 13. Mises à jour et retour arrière

**Mise à jour vers un commit exact**, dont la CI est verte : la même commande que l'installation, qui est idempotente.
- Elle conserve `.env`, `secrets/`, les volumes (base, certificats), la configuration Telegram et les identités.
- Elle ne réinstalle rien qui soit déjà en place.

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/install.sh --commit <SHA complet> --domain dtrader.exemple.fr
```

**Migrations** : la liste se trouve dans `migrations/`. Un retour arrière vers un commit **antérieur** à une migration déjà appliquée peut échouer au démarrage, car le contrôle de schéma le refuse. Il faut alors restaurer la sauvegarde prise juste avant la migration (runbooks §12). Chaque note de version signale si une migration est incluse.

```bash
dtr git fetch origin && dtr git log --oneline -5 origin/claude/amazing-brahmagupta-l43vgh
```

```bash
dtr scripts/deploy.sh <nouveau-commit>
```

**Depuis une version antérieure à 6a6e60e** (dont cfbb359) : l'ancien `deploy.sh` changeait de version pendant sa propre exécution. Récupérer d'abord le commit pour que la nouvelle version du script s'exécute dès le départ :

```bash
dtr git fetch -q origin && dtr git -c advice.detachedHead=false checkout -q --detach <SHA> && dtr scripts/deploy.sh <SHA>
```

La sauvegarde prise avant la migration va dans `/var/backups/dtrader` si `backup-setup.sh` a été exécuté (copiée ensuite vers le Mac), sinon dans `deploy/backups`. Sans destinataire de chiffrement configuré, elle échoue et le déploiement s'arrête avant toute migration : lancer `sudo …/deploy/scripts/backup-setup.sh` (ou, en connaissance de cause, `--skip-backup`).

Retour arrière : `dtr cat .deploy-history`, puis `dtr scripts/deploy.sh <commit-précédent>`.
- Si la version annulée avait appliqué une **migration**, le code précédent peut ne pas fonctionner sur le nouveau schéma : restaurer la sauvegarde prise automatiquement avant la migration (`docs/runbooks.md`, « Restauration »).
- Les migrations sont versionnées et vérifiées par checksum. Une migration déjà appliquée et modifiée bloque le démarrage.

## 14. Journaux et supervision

| Quoi | Commande ou source |
| --- | --- |
| Journaux (JSON, rotation 10 Mo × 5) | `dtr docker compose logs --since 1h api worker` |
| État des conteneurs et healthchecks | `dtr docker compose ps` |
| Santé interne | `curl -s http://127.0.0.1:18080/health/ready` (base de données) |
| Composants (worker, réconciliation, Telegram…) | `GET /v1/status` → `components[]` (heartbeats) |
| Supervision externe | deux sondes HTTP, par exemple Uptime Kuma hors de ce serveur : `https://dtrader.<domaine>/health/live` (API) et `https://dtrader.<domaine>/health/worker` (503 si le worker ne publie plus son heartbeat depuis 120 s : il ne peut alors plus alerter lui-même) |
| Espace disque | `df -h /` et `docker system df`. Purge sans risque pour les données : `docker builder prune -f --filter until=168h`, puis supprimer les anciennes images `dtrader:<commit>` sauf l'actuelle et la précédente (`docker image ls dtrader`) |
| Alertes | Telegram (`TELEGRAM_ALERT_CHAT_ID`) : ordres incertains, règlement échoué, file morte des callbacks. Tout composant `degraded`/`error` pendant plus de 60 s (webhook Telegram, réconciliation, tâche périodique en échec…) déclenche une alerte et un événement `system.degraded`, puis un message de rétablissement |

Les journaux ne contiennent ni token, ni secret de webhook, ni clé : en-têtes masqués, chaînes connues caviardées. Ce point a été vérifié dans les journaux des quatre conteneurs lors des tests locaux.

## 15. Arrêt et désinstallation

- Arrêt de DTrader seul : `dtr docker compose stop`. Les autres projets ne sont pas touchés.
- Désinstallation, **destructive** (volumes = base de données) : faire d'abord une sauvegarde, puis `dtr docker compose down -v`. Supprimer aussi le timer systemd et l'utilisateur `dtrader`.
