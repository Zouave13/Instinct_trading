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

Le script ne demande aucune clé et n'envoie aucune transaction. Ce qu'il vérifie :
- **Réseau** : chaque nœud RPC doit répondre `chainId 137` (Polygon PoS), sinon il est écarté.
- **Type de wallet** : il est déduit du contrat on-chain et comparé aux **valeurs officielles** du SDK installé (`@polymarket/client` 0.21.0, `production.walletDerivation`), qui reprennent la page des contrats Polymarket :
  - **Proxy Wallet** : clone EIP-1167 exact de l'implémentation officielle `0x44e9…eB4f`. Certitude : *confirmé*. Un clone d'une autre implémentation est classé *inconnu*.
  - **Deposit Wallet** : beacon officiel `0x7A18…c3a`, ou implémentation UUPS officielle `0x58CA…B1eB`. Certitude : *confirmé*.
  - **Safe** : `VERSION()` et `getOwners()`. Certitude : *probable*.
  - **EOA** : aucun code à l'adresse.
- **Montants** : solde **pUSD on-chain** (`0xC011…2DFB`), calculé en décimal exact.
- **Profil public Polymarket** : rôle de l'adresse.
- **Valeur des positions** : **Data API v2** (la v1 est retirée et répond 410).

Une source indisponible est signalée « indisponible », jamais comme un solde nul. La sortie indique aussi les sources et l'horodatage.

**Constat du 2026-12-03 pour le compte communiqué** (inspection lancée par l'utilisateur sur le serveur) :
- L'adresse `0x5325…a9` est le **wallet du compte**, c'est-à-dire le `proxyWallet` du profil, sur Polygon (137).
- C'est un **Proxy Wallet Polymarket de l'ancien type**. Son implémentation, `0x44e999d5c2f66ef0861317f9a4805ac2e90aeb4f`, est **identique** à `proxyImplementation` dans la configuration officielle du SDK : le type est **confirmé** par une source officielle, pas seulement déduit de la date de création (2026-04-15).
- Valeurs de l'instantané, qui **ne valent pas autorisation de dépense** : pUSD on-chain 69.68088 ; valeur estimée des positions 16.2243.
- Les **positions** sont lisibles publiquement (Data API v2), avec la seule adresse configurée (`POLYMARKET_WALLET_ADDRESS`).
- En revanche, le **disponible pour le CLOB**, les **allowances**, les **ordres ouverts** et les **exécutions du compte** exigent un client authentifié, c'est-à-dire un signer.

## 3. Options de signer pour ce compte (décision de l'utilisateur)

Ce que fait le SDK installé : il **déduit** la relation signer/wallet de l'adresse du signer, par dérivation CREATE2 sur les fabriques officielles.
- wallet égal au signer : `EOA` ;
- Deposit Wallet, Safe ou **Proxy** dérivé du signer : `OWNER` ;
- **tout autre cas** : *session key sur un Deposit Wallet*.

Une mauvaise clé configurée pour un Proxy serait donc prise pour une session key. Deux protections DTrader l'empêchent :
- `session-key.js relation` vérifie **hors ligne**, avant toute activation, la relation entre la clé (ou une simple adresse) et le wallet configuré ;
- au démarrage, DTrader refuse le live si le type constaté (`OWNER` ou `SESSION_KEY`) diffère de `POLYMARKET_SIGNER_KIND`. Ce comportement est testé hors ligne avec le SDK réel.

| | A. Compte actuel, clé du propriétaire (`owner_eoa`) | B. Deposit Wallet dédié + session key |
| --- | --- | --- |
| Compatibilité aujourd'hui | **Oui**. SDK 0.21.0 : `OWNER / POLY_PROXY`. Signature d'ordre testée **hors ligne** avec le SDK réel : `signatureType` 1, maker = proxy, signer = propriétaire, hash vérifié. **Jamais testée sur Polymarket réel.** | Les session keys sont **réservées aux Deposit Wallets**. Pour les Proxy et Safe, la documentation annonce une migration « prévue », sans date : votre compte actuel **ne peut pas** en recevoir. Il faudrait **un autre compte**, créé par vous, si les conditions de Polymarket le permettent ; ni l'autorisation ni le parcours ne sont garantis ici. |
| Droits réels de la clé sur le serveur | **Tous** : ordres, **retraits et transferts de la totalité** des fonds et positions du compte. DTrader ne l'utilise que pour signer des ordres, mais une compromission du serveur exposerait tout le compte. | Ordres et annulations **uniquement**, **pas de retrait**. Une clé volée peut néanmoins trader à perte, dans la limite des fonds de ce compte. |
| Révocation, expiration | Aucune expiration. Pas de révocation de la clé elle-même : c'est l'identité du compte. En cas de doute, il faut déplacer les fonds vous-même. | Expiration à 180 jours. Révocation par le propriétaire (`revokeSessionKey`), qui annule aussi les ordres ouverts de la clé. |
| Visibilité des ordres et trades | Ordres ouverts : `listOpenOrders`, limité aux ordres passés avec les **identifiants API** de DTrader (`listWalletOpenOrders` est réservé aux Deposit Wallets). La vue n'est complète que si le compte n'a qu'un identifiant API (`fetchApiKeys`) ; sinon elle est marquée partielle et les soumissions sont refusées. Trades du signer propriétaire. `/cancel_all` est borné aux ordres DTrader. | Ordres et trades de la session key ; `listWalletOpenOrders` voit tous les signers du wallet. |
| Étapes manuelles | 1. Exporter la clé du propriétaire depuis Polymarket, sur votre Mac (comptes e-mail/Google : export depuis les paramètres du compte). 2. La saisir **au clavier sur le serveur** (`set-secret.sh polymarket_signer_key`). 3. Vérifier `relation` = `OWNER_POLY_PROXY`. 4. Configurer `owner_eoa`. | 1. Créer le compte. 2. L'approvisionner. 3. Générer la session key sur le serveur. 4. L'autoriser avec la clé du propriétaire **du nouveau compte** et une Relayer API key, depuis votre Mac (script SDK : aucun parcours sur le site n'est documenté). 5. Configurer `session_key`. |
| Coûts | Aucun abonnement. | Aucun abonnement connu. Les frais éventuels de dépôt ou de transfert dépendent de votre moyen d'approvisionnement. |
| Fonds et positions existants | Utilisables directement : 69.68 pUSD et les positions actuelles, d'après l'instantané. | Ils **restent** sur le compte actuel : DTrader ne les voit pas et ne les gère pas, sauf transfert de votre part. Rien n'oblige à déplacer des positions. |

Les deux chemins sont prêts dans le logiciel. Aucun n'est activé.

**Option C : attendre la migration officielle** des Proxy vers les Deposit Wallets, annoncée par Polymarket sans date. En attendant, DTrader reste en lecture.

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

### 5.5 Option A : clé du propriétaire du Proxy (compte actuel `0x5325…a9`)

**Compatibilité.** Le compte est un Proxy Wallet de l'ancien type (implémentation officielle `0x44e9…eb4f`). Le SDK 0.21.0 le classe `OWNER / POLY_PROXY` pour la clé de son propriétaire : ordres de type 1, maker = le proxy, signer = le propriétaire. D'après la documentation Polymarket, ce type de wallet correspond aux comptes ouverts par e-mail ou Google (Magic). Les session keys n'existent pas pour ce type de compte (§3).

**Pouvoirs exacts.**

| Action | La clé du propriétaire le peut (Polymarket, Polygon) | DTrader le fait avec elle |
| --- | --- | --- |
| Signer des ordres CLOB pour le proxy | oui | oui, uniquement maker = `0x5325…a9`, signer = adresse de la clé, contrats d'échange officiels, Polygon ; et seulement quand toutes les barrières du live sont levées |
| S'authentifier au CLOB (créer, dériver ou révoquer des identifiants API) | oui | au démarrage : signature `ClobAuth`, puis dérivation (ou création, s'il n'en existe aucun) des identifiants API du compte. Aucune révocation |
| Annuler des ordres | oui, tous ceux du compte | uniquement les ordres créés par DTrader |
| Transférer ou retirer pUSD, USDC ou des parts (transactions sans gas via le relayer, ou transactions on-chain) | **oui** | **non** : `signMessage` refusé, `sendTransaction` refusé, aucune clé de relayer configurée, aucune route |
| Approbations (allowances), split, merge, redeem | oui | non (mêmes refus) |
| Signer un message arbitraire ou se connecter à un autre site | oui | non |
| Expiration, révocation | aucune ; la clé ne se révoque pas (c'est l'identité du compte) | effacement du fichier sur le serveur |

Les refus de DTrader sont une **liste blanche de signatures** (`src/polymarket/signer-policy.ts`) : seuls `ClobAuth` et `Order` passent, avec contrôle du wallet, du signer, du contrat et de la chaîne. Le reste est refusé (`signMessage`, `Batch`, `SafeTx`, `Withdraw`, `CreateProxy`, `Op`, type inconnu). C'est testé avec le SDK réel, hors ligne : un transfert de pUSD depuis le proxy échoue, et seule l'authentification a été signée.

**Limite à connaître** : ces refus protègent contre une erreur de DTrader ou d'une dépendance, **pas** contre une compromission du serveur. Quiconque lit le fichier de clé (root, ou le compte des conteneurs) dispose de **tout** le compte. Le montant laissé sur le compte est votre décision.

**Procédure.** Aucun ordre n'est possible à aucune étape. Trois verrous indépendants restent fermés :
- mode `read_only` ;
- `DTRADER_LIVE_ALLOWED=false` ;
- aucune stratégie, whitelist ou limite configurée.

1. **Export, sur votre Mac.** Exportez la clé du propriétaire depuis les paramètres du compte Polymarket. Je ne peux pas vérifier ce parcours dans l'interface. Ne la collez **nulle part** ailleurs qu'à l'étape 2 : ni chat, ni Telegram, ni fichier, ni capture.
2. **Saisie, sur le serveur.** Saisie masquée, hors historique ; préfixe `0x` facultatif. Ensuite, videz le presse-papiers du Mac (`pbcopy < /dev/null`).

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-secret.sh polymarket_signer_key
```

3. **Vérification hors ligne**, avant toute activation. Un conteneur jetable compare l'adresse publique de la clé au wallet configuré. Les services en marche ne sont pas touchés et aucun appel réseau n'est fait.

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/signer-check.sh
```

Résultat attendu : « clé du PROPRIÉTAIRE de ce Proxy Wallet ». Tout autre résultat (code de sortie 3) signifie que ce n'est pas la bonne clé : **arrêter** et effacer (`signer-check.sh --erase`).

4. **Activation du signer** (lectures authentifiées uniquement). DTrader valide la configuration, puis recrée api et worker.

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh POLYMARKET_SIGNER_KIND=owner_eoa POLYMARKET_SIGNER_KEY_FILE=/run/secrets/polymarket_signer_key --apply
```

Effets :
- authentification CLOB, avec dérivation ou création des identifiants API ;
- lecture du cash pUSD et des allowances du CLOB, des ordres ouverts du wallet (y compris ceux du site) et des trades ;
- le worker réconcilie toutes les 30 s et prend un instantané (solde, positions, exposition) toutes les 5 min.

5. **Contrôles, en lecture.**
- `polymarket.signer_configured` doit valoir `true`, avec `wallet_type` = `1` (POLY_PROXY, énumération du SDK) et `signer_address` = l'adresse affichée à l'étape 3 ;
- le composant `polymarket_signer` doit être `ok` ;
- `live_submission.enabled` doit valoir `false`, avec ses raisons de blocage ;
- sur Telegram, `/balance` affiche le cash CLOB `[COMPTE RÉEL]`.

```bash
dtr docker compose exec -T api node dist/cli/admin.js status
```

Si Polymarket constate un autre type de signer que `OWNER`, DTrader refuse le signer : `polymarket_signer` passe en erreur et DTrader reste en lecture publique.

**Ordres ouverts et disponible, après activation.** Pour ce compte, le SDK n'offre que `listOpenOrders`, limité aux ordres passés avec les identifiants API de DTrader. `listWalletOpenOrders` est réservé aux Deposit Wallets : l'appeler sur ce compte produisait l'erreur `Wallet-wide orders require a Deposit Wallet.` (corrigé). DTrader compte alors les identifiants API du compte avec `fetchApiKeys`, en lecture seule :
- un seul identifiant, celui de DTrader : vue complète, disponible certain ;
- plusieurs identifiants, ou nombre illisible : vue **partielle**. Des ordres passés avec un autre identifiant (site, autre outil) peuvent être invisibles. `/balance` affiche alors « Disponible : au plus … (NON garanti) », et **toute nouvelle soumission est refusée** (`vue_ordres_incomplete`) ;
- lecture impossible : engagement et disponible « INCONNUS », soumissions refusées.

Constat sur votre compte réel : non vérifié ici ; le `/balance` après la mise à jour l'indiquera (nombre d'identifiants API et périmètre).

**Retour arrière** : effacer la clé et désactiver le signer.

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/signer-check.sh --erase
```

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh POLYMARKET_SIGNER_KEY_FILE= --apply
```

Les identifiants API créés à l'étape 4 restent associés au compte côté Polymarket. Sans la clé, ils permettent de lire le compte et d'annuler des ordres, mais ni de signer un ordre, ni de retirer des fonds.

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
