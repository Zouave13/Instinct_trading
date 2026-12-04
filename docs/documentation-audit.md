# Audit documentaire — Polymarket et Telegram

Date de consultation : **2026-12-03** (récupération des pages à 13:39:01 UTC ; vérifications en lecture réelle entre 14:30 et 14:33 UTC).
SDK installé : **`@polymarket/client` 0.21.0** (épinglé exactement dans `package.json`, `engines.node >= 24`).

Ce document sépare clairement :
- **[DOC]** : ce que dit la documentation officielle consultée ;
- **[SDK]** : ce qui a été vérifié dans le paquet installé (`node_modules/@polymarket/client/dist/*.d.ts`) ;
- **[OBSERVÉ]** : ce qui a été constaté en exécution réelle (lecture publique uniquement, aucun ordre) ou hors ligne avec le SDK réel ;
- **[HYPOTHÈSE]** : ce qui reste à confirmer (voir §6).

---

## 1. Sources consultées

### Polymarket (documentation officielle, format Markdown servi par `https://docs.polymarket.com/<page>.md`)

| Page | Usage dans DTrader |
| --- | --- |
| `llms.txt` (index) | inventaire des pages |
| `index`, `polymarket-101`, `getting-started/sdks-apis`, `getting-started/typescript`, `getting-started/api` | choix du SDK unifié, clients public/sécurisé |
| `concepts/markets-events`, `concepts/positions-tokens`, `concepts/negative-risk`, `concepts/prices-orderbook`, `concepts/pusd`, `concepts/order-lifecycle`, `concepts/resolution` | modèle de données, `token_id` vs `position_id`, cycle de vie des ordres, résolution |
| `market-data/overview`, `discover-markets`, `market-details`, `prices-order-books`, `public-analytics`, `realtime-data` | recherche, détail, carnet, prix, flux temps réel |
| `trading/overview`, `quickstart`, `wallets-auth`, `session-keys`, `place-orders`, `manage-orders`, `realtime-order-updates`, `wallet-activity`, `fees`, `market-making`, `matching-engine` | authentification, session key, ordres limites, annulation, frais, heartbeats |
| `trading/positions/how-positions-work`, `manage`, `combinatorial` | positions, redeem (non utilisé) |
| `migrate/data-api-v1-to-v2`, `clob-sdk-to-unified-sdk`, `rtds-to-polybolt`, `polymarket-v2/overview`, `api-integrations`, `sdk-integrations`, `contract-integrations` | différences v1/v2 ; **exemples legacy écartés** |
| `resources/contracts`, `onchain-position-data`, `error-codes`, `blockchain-data` | adresses (résolveurs), codes d'erreur |
| `changelog/predictions`, `changelog/sdks` | état du SDK 0.21.0 |
| `programs/builders/overview`, `tiers` | `builderCode` (optionnel, non requis) |
| `api-reference/geoblock`, `api-reference/rate-limits`, `api-reference/trading-rate-limits` | juridictions restreintes, limites de débit |
| Spécifications : `api-spec/clob-openapi.yaml`, `api-spec/gamma-openapi.yaml`, `https://data-api.polymarket.com/v2/openapi.json`, `asyncapi.json`, `asyncapi-user.json` | schémas de référence |

### Telegram

| Page | Usage |
| --- | --- |
| `https://core.telegram.org/bots/api` (Bot API **10.5**, entrée du 22 novembre 2026 en tête de page) | `setWebhook` (`secret_token`, `allowed_updates`), `getWebhookInfo`, `getUpdates`, `sendMessage` |
| `https://core.telegram.org/bots/webhooks`, `bots/faq`, `bots/tutorial` | exigences du webhook, exclusivité webhook / `getUpdates` |

### Pages non lues ou hors périmètre (volontairement)

Perps, Combos/RFQ, récompenses (rewards), sports, bridge/dépôts, SDK Python, détails du programme Builder au-delà de la vue d'ensemble. Aucune fonctionnalité de DTrader n'en dépend.

---

## 2. SDK installé et exports vérifiés [SDK]

- Paquet : `@polymarket/client@0.21.0` (+ `@polymarket/bindings`, schémas zod). Le SDK legacy `@polymarket/clob-client` **n'est pas utilisé** ; les exemples de la page de migration « CLOB SDK → SDK unifié » n'ont pas été mélangés au code.
- Exports utilisés (présents dans `dist/index.d.ts`, `dist/viem.d.ts`, `dist/actions`) :
  - racine : `createPublicClient`, `createSecureClient`, `AssetType`, `OrderSide`, `OrderPostStatus`, classes d'erreur `RequestRejectedError`, `RateLimitError`, `UserInputError`, `SigningError`, `TimeoutError`, `TransportError`, `UnexpectedResponseError` ;
  - `@polymarket/client/viem` : `privateKey` (signer à partir d'une clé) ;
  - `@polymarket/client/actions` : `fetchBalanceAllowance`.
- Méthodes du client utilisées : `search`, `fetchMarket`, `listMarketClarifications`, `fetchResolutions`, `fetchOrderBook`, `fetchLastTradePrice`, `fetchMidpoints`, `listPositions`, `createLimitOrder`, `postOrder`, `fetchOrder`, `listWalletOpenOrders` (Deposit Wallet seulement), `listOpenOrders` + `fetchApiKeys` (EOA, Proxy, Safe), `listAccountTrades`, `cancelOrder`, `cancelAll`, `fetchClosedOnlyMode`.
- Méthodes **jamais appelées** (et non exposées) : transferts ERC-20, retraits, bridge, `splitPosition`/`mergePositions`/`redeemPositions`, `authorizeSessionKey`/`revokeSessionKey`, approbations de trading, heartbeats d'ordres, perps, RFQ. Le signer fourni au SDK **refuse `sendTransaction`**.
- `createSecureClient({ signer, wallet, fetch })` : sans `wallet`, le SDK utilise le Deposit Wallet déterministe du signer et peut le déployer ; DTrader passe toujours `wallet` explicitement.

### Appels réseau observés hors ligne [OBSERVÉ]

Avec un `fetch` simulé (test `tests/unit/sdk-adapter.test.ts`) :

| Opération SDK | Appels HTTP effectués |
| --- | --- |
| `createSecureClient` | `GET clob.polymarket.com/auth/api-key` ; `GET relayer-v2.polymarket.com/deployed?address=<wallet>&type=WALLET` |
| `createLimitOrder` | `GET clob.polymarket.com/markets-by-token/{assetId}` ; `GET clob.polymarket.com/clob-markets/{conditionId}` |

`createLimitOrder` signe sans rien soumettre (aucun POST). Le client détecte `signerType: SESSION_KEY` et `walletType: 3` (Deposit Wallet).

---

## 3. Schémas et méthodes retenus

### Marchés et identifiants [DOC][OBSERVÉ]
- Un marché porte `version` (`v1` | `v2`). Les issues sont `outcomes.yes` / `outcomes.no`, avec `tokenId` (v1) et `positionId` (v2).
- **Règle DTrader** : v1 → `asset_type = token_id` ; v2 → `asset_type = position_id`, `token_id = null`. Version absente ou inconnue → aucun identifiant de trading (`tradable_identifiers_available: false`).
- Observé le 2026-12-03 : les résultats de recherche « bitcoin » et « election » étaient tous en `v1`.
- Gamma publie `bestBid = 0` / `bestAsk = 1` sur des marchés sans carnet : DTrader les remplace par `null`.

### Carnet, prix [SDK][OBSERVÉ]
- `fetchOrderBook({ assetId })` : bids/asks, `tickSize`, `minOrderSize`, `negRisk`, `hash`, `timestamp` (ms).
- `fetchMidpoints([{ assetId }])` → `Record<assetId, string>` (signature du `.d.ts` ; corrigé dans DTrader après constat en lecture réelle).
- Ticks possibles : 0.1, 0.01, 0.005, 0.0025, 0.001, 0.0001. Quantités : au plus 2 décimales.

### Ordres [SDK][OBSERVÉ]
- `createLimitOrder({ assetId, side, price, size, postOnly, expiration, builderCode })` → ordre signé ; `postOrder(signed)` → `{ ok: true, orderId, status: live | matched | delayed, makingAmount, takingAmount, tradeIds }` ou `{ ok: false, code, message }` (`RejectedOrderResponse`).
- Structure EIP-712 réellement signée par le SDK 0.21.0 :
  `Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)`.
- Deposit Wallet + session key : `signatureType = 3` (POLY_1271), `maker = signer = adresse du wallet`. La signature vaut `abi.encode(address sessionKey, uint256, bytes erc7739)`, où `erc7739 = sig(65) ‖ appDomainSeparator(32) ‖ hashStruct(order)(32) ‖ contentsType ‖ uint16(len)`.
- DTrader calcule le **digest EIP-712 de l'ordre** avant soumission (`precomputed_order_hash`). Le test hors ligne vérifie qu'il est égal à `keccak256(0x1901 ‖ appDomainSeparator ‖ hashStruct(order))` extrait de la signature produite par le SDK.
- Montants : 10 parts à 0.45 → `makerAmount = 4500000`, `takerAmount = 10000000` (6 décimales).

### Trades et règlement [DOC]
- Statuts de trade : `MATCHED`, `MINED`, `CONFIRMED`, `RETRYING`, `FAILED`.
- DTrader : un fill `FAILED` n'est **jamais** compté comme exécuté ; un ordre n'est marqué `filled` qu'à partir de fills non échoués.

### Session keys [DOC]
- Réservées aux **Deposit Wallets** ; autorisation par le propriétaire, **expiration 180 jours**, périmètre (`scopes` : `CLOB`, `COMBOSRFQ`).
- **Une session key ne peut pas retirer de fonds du Deposit Wallet.**
- Visibilité : notifications et mises à jour temps réel limitées à ses propres ordres. `fetchOrder` / `listOpenOrders` ne voient que les ordres de la session key, alors que `listWalletOpenOrders` voit tous les signers du wallet.

### Heartbeats d'ordres [DOC]
- Le premier heartbeat accepté **active l'annulation automatique** de tous les ordres ouverts de la clé d'API si les heartbeats cessent (envoi requis toutes les 5 s).
- **DTrader n'en envoie jamais**, donc la fonction reste inactive. Une coupure de DTrader n'annule pas les ordres : c'est cohérent avec le principe « pause ≠ cancel_all », sans automatisme caché.

### Limites de débit [DOC]
- Seaux de jetons **par signer**, l'un pour les ordres (`POST /order`), l'autre pour les annulations (`DELETE /order`, `/orders`, `/cancel-all` = 1 + nombre d'ordres annulés…).
- S'y ajoutent les limites Cloudflare par IP.
- DTrader ne fait **aucun retry automatique** des POST de trading ; un `429` est un refus certain (`rate_limited`).

### Geoblock [DOC][OBSERVÉ]
- `GET https://polymarket.com/api/geoblock` → `{ blocked, ip, country, region }`.
- Bloqués : IR, SY, CU, KP, UA-43, UA-14, UA-09.
- Close-only (frontend + API) : AR, AU, BY, BE, BI, BR, CA-BC, CA-ON, CA-AB, CA-QC, CF, CD, ET, FR, DE, IQ, IT, LB, LY, MM, NZ, NI, PL, RU, SG, SO, SK, SI, SS, SD, TW, TH, GB, US, UM, VE, YE, ZW.
- Close-only frontend seulement : IE, JP, MT, NL, KR.
- Vu depuis ce conteneur cloud : `blocked: true, country: US, region: VA`. Cette valeur concerne l'environnement de développement, **pas** le serveur Hetzner de l'utilisateur.

### Telegram [DOC]
- `setWebhook` avec `secret_token` (1 à 256 caractères `A-Za-z0-9_-`), renvoyé dans l'en-tête `X-Telegram-Bot-Api-Secret-Token`.
- `allowed_updates`, `drop_pending_updates`.
- `getUpdates` est impossible tant qu'un webhook est configuré (exclusivité).
- Telegram réessaie les livraisons non acquittées (d'où le dédoublonnage par `update_id`).

---

## 4. Différences entre le contrat DTrader et l'API native

| Sujet | API / SDK Polymarket | Contrat DTrader |
| --- | --- | --- |
| Identifiants | `tokenId` (v1), `positionId` (v2), `assetId` générique | `asset_id` + `asset_type` (`token_id`/`position_id`) ; un `position_id` n'est jamais renvoyé comme `token_id` ; requêtes ambiguës refusées |
| Types d'ordres | limites GTC/GTD, marché FOK/FAK, lots (`postOrders`) | **LIMIT GTC/GTD uniquement**, un ordre par requête |
| Arrondi | Le SDK calcule les montants ; il arrondit les valeurs non conformes **[HYPOTHÈSE]**, ou les refuse | Prix hors tick et quantités à plus de 2 décimales **refusés avant signature** ; aucun arrondi silencieux |
| Idempotence | aucune clé client ; `orderId` = hash d'ordre | `client_order_id` unique par compte + hash métier canonique ; rejeu → même opération ; conflit → 409 |
| Issue incertaine | timeout = inconnu côté client | état `unknown`, réponse 202, réconciliation par hash pré-calculé, **jamais** de resoumission |
| Statuts | `live` / `matched` / `delayed` + statuts de trade | 10 états (`received` … `rejected`), notifications distinctes |
| Provenance | aucune | `discovery_ref` lié au principal, TTL, liaison marché/issue/asset, revérification fraîche |
| Éligibilité | geoblock par IP | geoblock serveur **et** pays de résidence déclaré **et** attestation ; close-only = aucun BUY |
| Soldes | unités de base (6 décimales) | chaînes décimales ; `available` = solde − réservations DTrader |
| Événements | WebSocket utilisateur | outbox transactionnelle : `GET /v1/events` + callbacks HMAC ; réconciliation REST périodique |
| Événement d'un marché | `fetchMarket` peut renvoyer `events: []` | événement repris de la découverte par recherche ; limite par événement **fail-closed** si inconnu |
| Prix Gamma | `bestBid 0 / bestAsk 1` sans carnet | `null` |
| Heartbeats | annulation auto optionnelle | non utilisés |

---

## 5. Limites de l'implémentation actuelle

- **WebSocket** : non testable depuis cet environnement (proxy sortant sans WebSocket). La réconciliation repose sur des lectures REST périodiques (30 s par défaut). Le flux WS utilisateur pourra s'ajouter plus tard pour réduire la latence ; la correction n'en dépend pas.
- **Expiration de la session key (180 jours)** : la session key ne peut pas lire elle-même sa date d'expiration (`fetchSessionKeys()` exige le client du propriétaire). L'administrateur la déclare donc (`POLYMARKET_SESSION_KEY_EXPIRES_AT`, d'après `validUntil`). Le worker alerte 14 jours avant, et le live est bloqué une fois la date passée. Le renouvellement est manuel (`docs/compte-polymarket.md` §7).
- **Aucun ordre live n'a été passé** : la soumission réelle, l'annulation réelle et la réconciliation réelle n'ont été testées qu'avec des adaptateurs simulés et la signature hors ligne du SDK réel.

---

## 6. Contradictions, incertitudes et questions ouvertes

1. **`fetchMarket` sans événement [OBSERVÉ]**
   - Constat : sur les marchés 2467206 et 6618999, `fetchMarket` renvoie `events: []`, alors que `search` fournit l'`event_id` (1305365 pour le second).
   - Traitement : l'événement connu par la recherche est conservé. Si la limite par événement est active et que l'événement reste inconnu, l'ordre est refusé (`donnees_perimees`).
2. **Résolveurs non documentés [OBSERVÉ]**
   - Constat : `resolvedBy` vaut `0x69c47De9D4D3Dad79590d61b9e05918E03775f24` et `0x65070BE91477460D8A7AeEb94ef92fe056C2f2A7` sur des marchés actifs. Ces adresses sont absentes de `resources/contracts`.
   - Traitement : DTrader affiche `mechanism: "unknown"` plutôt que de deviner.
   - Question : quel adaptateur ces adresses représentent-elles ?
3. **Contradiction documentaire [DOC]**
   - `resources/contracts` liste `0xCB1822859cEF82Cd2Eb4E6276C7916e692995130` à la fois comme « UMA Optimistic Oracle » et comme « UmaCtfAdapter v1.0.0 ».
   - DTrader le classe `uma_optimistic_oracle` dans les deux cas.
4. **Exemple du `.d.ts` incohérent [SDK]**
   - L'exemple `fetchMidpoints` utilise un `assetId` hexadécimal (`'0x0122…0000'`), alors que les identifiants observés sont décimaux.
5. **`orderId` = digest EIP-712 pour un ordre POLY_1271 de session key ? [HYPOTHÈSE]**
   - Ce n'est pas énoncé explicitement. DTrader compare `orderId` et `precomputed_order_hash` à l'acceptation.
   - En cas d'écart : alerte, l'ordre est suivi par l'`orderId` renvoyé, aucune resoumission.
   - **À confirmer au premier ordre live manuel.**
6. **Unité de `matchedAmount` côté maker [HYPOTHÈSE]** : supposée en parts. À confirmer sur le premier fill maker réel.
7. **Ordres terminés et `fetchOrder` [HYPOTHÈSE]**
   - On ignore si `fetchOrder` renvoie encore un ordre terminé.
   - Un ordre absent n'est **jamais** considéré comme annulé : il passe en `divergent` ou `indeterminate`, sans libération de réservation.
8. **Solde CLOB net des ordres ouverts ? [HYPOTHÈSE]** DTrader soustrait ses réservations. C'est prudent, mais `available` peut être sous-estimé.
9. **Frais taker live [HYPOTHÈSE]**
   - DTrader réserve, pour un BUY, les frais calculés par la formule `rate × (p(1−p))^exponent` par part.
   - Les frais réellement prélevés d'un fill live restent `null` tant qu'ils ne sont pas fournis explicitement.
10. **Close-only « frontend seulement » (IE, JP, MT, NL, KR) [DOC]**
    - Selon la documentation, l'API n'est pas restreinte. DTrader refuse quand même tout BUY, pour ne pas servir de contournement.
11. **Localisation du serveur**
    - Le serveur est annoncé « en Norvège ». À notre connaissance, Hetzner n'exploite pas de datacenter en Norvège (sites connus : Falkenstein et Nuremberg (DE), Helsinki (FI), Ashburn et Hillsboro (US), Singapour).
    - **À vérifier sur le serveur** (`deploy/scripts/preflight.sh` lit la zone Hetzner Cloud et le geoblock).
    - Si le serveur est en Allemagne (DE, close-only), aucun BUY n'est possible depuis ce serveur.
    - Dans tous les cas, un geoblock favorable ne prouve pas l'éligibilité de l'utilisateur.
12. **Pays de résidence de l'utilisateur** : non déclaré. Il n'est jamais déduit, ni de la langue ni de l'adresse IP. Le live reste bloqué tant qu'il n'est pas déclaré et attesté.
