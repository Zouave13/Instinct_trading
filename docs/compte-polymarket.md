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
| Visibilité des ordres et trades | Tous les ordres et trades du compte, y compris ceux passés sur le site avec ce même signer. `/cancel_all` est borné aux ordres DTrader. | Ordres et trades de la session key ; `listWalletOpenOrders` voit tous les signers du wallet. |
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

### 5.5 Option A : clé du propriétaire du Proxy (uniquement si vous choisissez cette option)

Le live reste désactivé pendant toute cette procédure.

1. Sur votre Mac, exportez la clé du propriétaire depuis les paramètres de votre compte Polymarket. Ne la collez **nulle part** ailleurs : ni chat, ni fichier, ni capture.
2. Sur le serveur, saisissez-la au clavier : saisie masquée, hors historique, format `0x` suivi de 64 caractères hexadécimaux.

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-secret.sh polymarket_signer_key
```

3. Écrivez la configuration, sans redémarrer :

```bash
sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh POLYMARKET_WALLET_ADDRESS=0x5325bfa20b2faa4907093090b65d340c6ef11aa9 POLYMARKET_SIGNER_KIND=owner_eoa POLYMARKET_SIGNER_KEY_FILE=/run/secrets/polymarket_signer_key
```

4. Vérifiez **hors ligne** que la clé est bien celle du propriétaire de ce Proxy (seule l'adresse publique s'affiche) :

```bash
dtr docker compose run --rm --no-deps -T api node dist/cli/session-key.js relation
```

Résultat attendu : `"relation":"OWNER_POLY_PROXY"`. Avec tout autre résultat, **arrêter** : ce n'est pas la bonne clé. Videz alors le fichier (`sudo bash -c ': > /opt/dtrader/Instinct_trading/deploy/secrets/polymarket_signer_key'`) et retirez `POLYMARKET_SIGNER_KEY_FILE`.

5. Appliquez la configuration : `sudo /opt/dtrader/Instinct_trading/deploy/scripts/set-env.sh --apply`. `/status` doit alors indiquer un signer `owner_eoa`. Le live reste bloqué (mode, limites, barrière serveur).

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
