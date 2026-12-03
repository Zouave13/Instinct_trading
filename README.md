# DTrader

Service personnel d'accès et d'exécution **Polymarket** :
- **API HTTPS** (Bearer) pour l'agent de décision **Instinct** ;
- **bot Telegram** pour les commandes et la supervision de l'utilisateur ;
- **un seul moteur** déterministe de risque et d'exécution, partagé par les deux interfaces.

```
Instinct (HTTPS, Bearer) ─┐                       ┌─> Polymarket (SDK officiel @polymarket/client 0.21.0)
                          ├─> services DTrader ───┤
Telegram (webhook) ───────┘   risque, idempotence └─> PostgreSQL (journal, outbox, réservations)
                                        │
Polymarket ──> réconciliation ──> journal ──> Telegram + événements Instinct (/v1/events, callbacks HMAC)
```

DTrader ne décide rien : il exécute, dans des limites fixées par l'administrateur, les décisions qu'Instinct ou l'utilisateur lui soumettent. Il n'implémente **aucune stratégie**.

## État du projet (2026-12-03)

| Élément | Implémenté | Testé | Déployé |
| --- | --- | --- | --- |
| `GET /v1/ping`, `POST /v1/connection-test`, auth Bearer, 401 JSON | oui | oui (intégration + conteneurs locaux) | **non** |
| Lectures marchés : recherche, détail, carnet, prix, midpoints, geoblock | oui | oui, **en lecture réelle** depuis le cloud de développement | non |
| Ordres paper : idempotence, risque, réservation, fills simulés, annulation | oui | oui (intégration, PostgreSQL réel) | non |
| Ordres live : signature, soumission unique, `unknown`, réconciliation | oui | **simulé uniquement** + signature hors ligne par le SDK réel ; **aucun ordre réel** | non |
| Telegram : webhook, dédoublonnage, allowlist, commandes, confirmations | oui | oui (faux client Telegram) | non |
| Événements Instinct : `/v1/events`, callbacks HMAC, anti-rejeu, SSRF | oui | oui | non |
| Alertes de prix (0.15), surveillance litige/résolution, rapport de midi | oui | oui | non |
| Supervision : alertes de santé (Telegram + `system.degraded`), sonde `/health/worker` | oui | oui (intégration + conteneurs locaux) | non |
| Session key : génération sur le serveur sans affichage, surveillance de l'expiration | oui | oui (conteneurs locaux) ; **aucune session key autorisée** | non |
| Docker, Compose, Caddy, sauvegardes chiffrées, CI | oui | oui (pile complète en conteneurs locaux, utilisateur de service non-root, sauvegarde + restauration) | non |
| Compatibilité linux/arm64 (Hetzner CAX) : images, dépendances, exécution | oui | images et dépendances contrôlées en CI ; exécution arm64 **en émulation** (71/73 tests, API, worker) ; pas encore sur un hôte arm64 réel | non |
| Flux WebSocket Polymarket | non (REST périodique) | — | — |

**Bloqué** (informations ou accès manquants) : voir [Points bloquants](#points-bloquants).

## Démarrage local (développement)

Prérequis : Node 24, PostgreSQL 16.

```bash
npm ci
```

```bash
export DATABASE_URL=postgres://dtrader:dtrader_test@127.0.0.1:5432/dtrader_test
```

```bash
npm run build && node dist/cli/migrate.js
```

```bash
npm run dev:api
```

Tests (base jetable, adaptateurs simulés, aucun fonds) :

```bash
TEST_DATABASE_URL=postgres://dtrader:dtrader_test@127.0.0.1:5432/dtrader_test npm test
```

Contrôles CI : `npm run lint`, `npm run typecheck`, `npm run openapi:check`, `npm run secrets:check`.

## Documentation

| Document | Contenu |
| --- | --- |
| [docs/instinct.md](docs/instinct.md) | **Guide de connexion Instinct** : test de connexion, séquence complète, retries, annulation, événements, permissions |
| [docs/openapi.yaml](docs/openapi.yaml) | Contrat OpenAPI 3.1 (vérifié contre les routes réelles en CI) |
| [docs/deploiement.md](docs/deploiement.md) | Déploiement sur le serveur Hetzner : inventaire, utilisateur, SSH, pare-feu, DNS/HTTPS, mises à jour, rollback |
| [docs/telegram.md](docs/telegram.md) | Création du bot (BotFather), IDs numériques, webhook, commandes |
| [docs/compte-polymarket.md](docs/compte-polymarket.md) | Wallet, session key, éligibilité |
| [docs/activation-live.md](docs/activation-live.md) | Checklist d'activation du mode live |
| [docs/runbooks.md](docs/runbooks.md) | Incidents : ordre incertain, règlement échoué, rotation de token, restauration… |
| [docs/securite.md](docs/securite.md) | Modèle de sécurité, secrets, scopes, pouvoirs réels du signer |
| [docs/architecture.md](docs/architecture.md) | Architecture, décisions, états d'ordre, concurrence |
| [docs/modele-paper.md](docs/modele-paper.md) | Modèle de simulation paper |
| [docs/recette.md](docs/recette.md) | **Recette** : matrice implémenté / testé / connecté réellement, délais, journal du déploiement réel |
| [docs/documentation-audit.md](docs/documentation-audit.md) | Audit documentaire Polymarket/Telegram, écarts, questions ouvertes |
| [examples/](examples/) | `instinct.http` (requêtes), `verify-callback.mjs` (vérification HMAC, testée contre DTrader), `risk-config.example.json` |

## Points bloquants

Ces informations ne peuvent pas être devinées. Aucun secret ne doit être envoyé dans un chat.

1. **Accès au serveur** : rien n'est déployé. Il faut un accès SSH (ou un dossier partagé par Remote Control), puis la sortie de `deploy/scripts/preflight.sh` : OS, architecture, services existants, ports, localisation réelle.
2. **Domaine** : nom DNS à faire pointer vers le serveur.
3. **Telegram** : IDs numériques de l'utilisateur et du chat. Le token du bot est saisi sur le serveur via `set-secret.sh`, jamais dans un chat.
4. **Polymarket** : type de compte et de wallet (Deposit Wallet requis pour une session key), adresse du wallet, mise en place de la session key.
5. **Éligibilité** : pays de résidence déclaré par l'utilisateur (jamais déduit). Plusieurs pays sont en close-only (dont FR, DE, GB, US) : aucun achat n'y est alors possible.
6. **Risque** : limites, whitelist et stratégies autorisées. Par défaut, elles sont vides, donc aucun ordre n'est possible.
7. **Rapport de midi** : fuseau IANA explicite (par exemple `Europe/Oslo`).
8. **Instinct** : URL de callback (facultative), canal de remise du secret. Le test de bout en bout côté Instinct reste **en attente** du déploiement.
