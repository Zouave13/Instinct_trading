# Compte Polymarket, wallet et session key

État : la lecture publique fonctionne sans configuration. Pour le trading :
- signature hors ligne testée avec le SDK réel ;
- génération de session key testée en conteneur ;
- **aucun ordre réel** n'a été passé ;
- aucune session key n'a été autorisée.

Sources : documentation Polymarket consultée le 2026-12-03 (`trading/session-keys`, `trading/wallets-auth`, `api-reference/geoblock`). Voir `docs/documentation-audit.md`.

## 1. Éligibilité (avant tout)

- L'utilisateur vérifie lui-même que les conditions de Polymarket autorisent le trading **depuis son pays de résidence**.
- DTrader ne déduit jamais ce pays : il est **déclaré** (`ELIGIBILITY_DECLARED_COUNTRY`, ISO 3166-1 alpha-2) et **attesté** (`ELIGIBILITY_ATTESTED=true`), par l'utilisateur, dans `deploy/.env`.
- Les juridictions publiées sont figées dans `src/risk/eligibility.ts` :
  - **bloquées** : IR, SY, CU, KP, certaines régions d'Ukraine ;
  - **close-only** (aucun achat, réduction de positions seulement) : notamment AR, AU, BE, BR, **DE**, **FR**, IT, PL, RU, SG, TW, TH, **GB**, **US**, certaines provinces du Canada ;
  - **close-only côté site** : IE, JP, MT, NL, KR. DTrader y applique la même règle (aucun achat), pour ne pas servir de contournement.
- Le geoblock vu **du serveur** est vérifié aussi. Un résultat favorable **ne prouve pas** l'éligibilité de l'utilisateur.
- **Aucun contournement** : pas de VPN ni de proxy, et pas de déplacement du serveur pour changer le résultat.
- Les ordres partent de l'IP du **serveur**. Un serveur Hetzner en Allemagne (FSN1, NBG1) est en close-only frontend et API : DTrader y interdit tout achat (`server_jurisdiction_status`), quel que soit le pays de résidence. Le préflight indique la localisation réelle.

## 2. Identifier le compte (lecture seule, sans clé)

Depuis le serveur, à partir de l'adresse publique du compte :

```bash
/opt/dtrader/Instinct_trading/deploy/scripts/inspect-wallet.sh 0x<adresse>
```

Le script déduit le type de wallet du contrat on-chain sur Polygon :
- **Deposit Wallet** : proxy beacon `0x7A18…c3a` ;
- **Safe** : `VERSION()` et `getOwners()` ;
- **Proxy Wallet** : proxy minimal EIP-1167 ;
- **EOA** : aucun code à l'adresse.

Il lit aussi :
- le solde **pUSD on-chain** (`0xC011…2DFB`) ;
- le profil public Polymarket ;
- la valeur des positions (**Data API v2** ; la v1 est retirée et répond 410).

Le type définitif est confirmé par le SDK (`client.account.walletType`) dès qu'un signer est configuré.

Constat du 2026-12-03 pour le compte communiqué (profil public Polymarket) :
- l'adresse `0x5325…a9` est bien le **wallet du compte** (`proxyWallet`) ;
- compte créé le **2026-04-15**, avant le 4 mai 2026. Ce n'est donc probablement **pas** un Deposit Wallet, mais un Proxy ou un Safe. Le type exact se confirme avec le script ci-dessus, depuis le serveur ;
- positions lisibles publiquement : DTrader les affiche avec la seule adresse configurée (`POLYMARKET_WALLET_ADDRESS`), sans signer ;
- le **cash pUSD disponible pour le CLOB** exige en revanche un client authentifié.

## 3. Type de wallet et options

| Wallet | Session key | Recommandation |
| --- | --- | --- |
| **Deposit Wallet** (tous les wallets déployés depuis le 4 mai 2026) | oui | **recommandé** : signer `session_key` |
| Safe ou Proxy Wallet (plus anciens) | non (migration annoncée, pas encore disponible) | attendre la migration ; ne pas confier la clé du propriétaire au serveur |

Si le compte est un **Proxy** ou un **Safe** (type ancien), il n'existe pas aujourd'hui de délégation sans pouvoir de retrait. Trois options :

| Option | Pouvoirs de la clé sur le serveur | Avis |
| --- | --- | --- |
| A. Nouveau compte Polymarket dédié à DTrader (Deposit Wallet), approvisionné **par vous** du montant choisi, puis session key | ordres et annulations uniquement, **pas de retrait** ; exposition limitée au solde de ce compte | **recommandée** |
| B. Clé du propriétaire du compte actuel sur le serveur (`owner_eoa`) | **tous** les pouvoirs : retrait de la totalité des fonds. Pour un Safe, c'est la clé MetaMask/Rabby, qui contrôle aussi tout ce qu'elle détient ailleurs | déconseillée ; uniquement par décision explicite |
| C. Attendre la migration officielle vers les Deposit Wallets, annoncée par Polymarket | — | sans date connue |

DTrader accepte techniquement `POLYMARKET_SIGNER_KIND=owner_eoa`, mais c'est **déconseillé**.
- La clé du propriétaire a **tous** les pouvoirs, y compris le retrait des fonds.
- Le live affiche alors un avertissement.
- Ce mode n'est testé que hors ligne.

## 4. Pouvoirs réels de la session key

D'après la documentation Polymarket :
- elle peut **passer et annuler des ordres** CLOB au nom du Deposit Wallet ;
- elle **ne peut pas retirer** de fonds ;
- elle expire au bout de **180 jours**, sans durée plus courte configurable ;
- elle ne voit que **ses propres** ordres et trades.

Le risque résiduel reste réel : une clé volée peut **trader à de mauvais prix**, donc perdre la valeur du wallet. D'où :
- les limites de risque de DTrader ;
- le stockage de la clé en fichier 600, lisible seulement par l'uid des conteneurs ;
- la révocation immédiate en cas de doute (§8).

DTrader n'envoie **aucune transaction on-chain** : le signer refuse `sendTransaction`. Il n'existe aucune route de retrait, de transfert, de bridge ou de signature arbitraire.

## 5. Mise en place

### 5.1 Générer la session key sur le serveur

La clé privée est écrite directement dans le fichier secret et n'est **jamais affichée**. Seule l'adresse publique s'affiche :

```bash
dtr docker compose run --rm --no-deps -T api node dist/cli/session-key.js generate | sudo bash -c 'K=/opt/dtrader/Instinct_trading/deploy/secrets/polymarket_signer_key; umask 077; cat > "$K.tmp" && chown 10001:10001 "$K.tmp" && mv -f "$K.tmp" "$K"'
```

- Résultat affiché : `{"session_key_address":"0x…"}`.
- Si la sortie n'est pas redirigée (terminal), l'outil refuse de générer la clé.
- Vérification ultérieure : `dtr docker compose run --rm --no-deps -T -e POLYMARKET_SIGNER_KEY_FILE=/run/secrets/polymarket_signer_key api node dist/cli/session-key.js address`.

### 5.2 Autoriser l'adresse (propriétaire, hors du serveur)

L'autorisation est faite par le **propriétaire** du Deposit Wallet, **sur son propre poste**, avec le SDK officiel (`createSecureClient` avec la clé du propriétaire et une **Relayer API key** créée sur polymarket.com → Settings → API keys), puis :

```ts
await secureClient.authorizeSessionKey({
  address: "<adresse publique de la session key>",
  scopes: [SessionKeyKnownScope.CLOB]   // CLOB uniquement : DTrader n'utilise pas les Combos
});
```

- La clé du propriétaire et la Relayer API key ne vont **jamais** sur le serveur, ni dans DTrader, ni dans un chat.
- Noter `validUntil` (secondes Unix) dans le résultat, ou via `fetchSessionKeys()`.

### 5.3 Configurer DTrader

Dans `deploy/.env` :

```dotenv
POLYMARKET_WALLET_ADDRESS=0x<adresse du Deposit Wallet>
POLYMARKET_SIGNER_KIND=session_key
POLYMARKET_SIGNER_KEY_FILE=/run/secrets/polymarket_signer_key
POLYMARKET_SESSION_KEY_EXPIRES_AT=<résultat de : date -u -d @<validUntil> +%Y-%m-%dT%H:%M:%SZ>
```

```bash
dtr docker compose up -d --force-recreate api worker
```

Contrôles avec le token admin :
- `GET /v1/status` → `trading_configured: true`, `signer_kind: "session_key"` ;
- `GET /v1/balance?account=live` → solde réel (ou `unavailable` avec la raison, jamais un chiffre inventé) ;
- `GET /v1/admin/live-gate` → raisons bloquantes restantes.

Le mode reste `read_only` ou `paper` tant que l'activation n'a pas été faite (`docs/activation-live.md`).

### 5.4 Approvisionnement

Le dépôt de pUSD se fait par l'interface Polymarket. DTrader n'a **aucune** fonction de dépôt, de retrait ou de transfert.

## 6. Expiration (180 jours)

- `POLYMARKET_SESSION_KEY_EXPIRES_AT` est surveillée toutes les heures :
  - à moins de 14 jours : composant `session_key` en `degraded`, alerte Telegram ;
  - une fois expirée : `error`, et le live est **bloqué**.
- Sans cette variable, l'expiration n'est pas surveillée : un avertissement le signale dans `live-gate`.

## 7. Renouvellement (manuel)

Une session key ne voit que **ses** ordres. Après remplacement, les ordres ouverts de l'ancienne clé ne peuvent plus être suivis par DTrader. Et révoquer l'ancienne clé **annule ses ordres ouverts**. Procédure :

1. `/pause` (Telegram), puis attendre que les ordres actifs se terminent, ou `/cancel_all`. Vérifier `GET /v1/orders?state=active` : liste vide.
2. Générer la nouvelle clé (§5.1) **dans un fichier distinct** : remplacer `polymarket_signer_key` par `polymarket_signer_key.new` dans la commande. L'autoriser (§5.2).
3. Remplacer le fichier (`sudo mv` du fichier `.new` sur `polymarket_signer_key`), mettre à jour `POLYMARKET_SESSION_KEY_EXPIRES_AT`, puis recréer `api` et `worker`.
4. Vérifier `/v1/status` et `/v1/balance`, puis `/resume`.
5. Le propriétaire **révoque l'ancienne clé** : `revokeSessionKey({ address: <ancienne adresse> })`.

## 8. Révocation d'urgence (fuite suspectée)

1. `/pause` immédiatement : les nouveaux ordres sont bloqués.
2. Le propriétaire appelle `revokeSessionKey({ address })` depuis son poste. Polymarket annule alors les ordres ouverts de cette clé.
3. Vider le fichier secret, avec `sudo` :

```bash
sudo bash -c ': > /opt/dtrader/Instinct_trading/deploy/secrets/polymarket_signer_key'
```

   Puis commenter `POLYMARKET_SIGNER_KEY_FILE` et recréer `api` et `worker` : le live est désactivé.
4. Examiner les journaux d'audit (`audit_log`) et les ordres récents. Voir `docs/runbooks.md`.

## 9. Builder code (facultatif)

`POLYMARKET_BUILDER_CODE` (bytes32) attribue les ordres à un profil builder. Il n'est pas nécessaire au trading.
