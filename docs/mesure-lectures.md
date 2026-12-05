# Lectures de positions : audit des appels et mesure de la charge réelle

Version auditée : c8ea8a2 (déployée). Audit sans modification du serveur. Les propriétés de coordination sont
vérifiées par `tests/integration/positions-coordination.test.ts`, exécuté sur ce même code.

## 1. Deux trafics distincts

- **Appels HTTP à DTrader** (Instinct → API) : comptés depuis les journaux de l'API (« incoming request »).
- **Requêtes à Polymarket** : seules les lectures de positions vont à la Data API, et chaque requête réellement
  envoyée est journalisée dans `positions_read_attempts` (heure, processus, usage, résultat, durée, en-têtes de
  diagnostic). Les autres routes interrogent le CLOB ou Gamma, des hôtes distincts dont les limites documentées
  sont séparées.

| Route appelée par Instinct | Appels amont possibles | Lecture de positions (Data API) |
|---|---|---|
| `GET /v1/status` | geoblock (cache 1 h) ; mode close-only CLOB (cache 10 min) | **non** : état partagé lu en base |
| `GET /v1/balance` | CLOB : solde, ordres ouverts (toutes pages), identifiants API | non |
| `GET /v1/positions` (compte réel) | Data API si la dernière lecture partagée a plus de 15 s et qu'aucune pause n'est en cours ; Gamma seulement pour un marché inconnu (cache en base) | **oui** |
| `GET /v1/orders`, `/v1/fills`, `/v1/events`, `/v1/strategies`, `/v1/risk` | aucun (base) | non |
| `GET /v1/markets/search` (recherche) | Gamma | non |

Worker : instantané toutes les 5 min (Data API, plus solde CLOB) ; réconciliation toutes les 30 s (CLOB) ;
reprise de l'instantané à la fin de la pause commune après un échec passager.

## 2. Coût d'un cycle de suivi (Data API)

Requêtes par heure ≈ 12 (worker) + 12 par appel `/positions` toutes les 5 min, s'il arrive plus de 15 s après la
dernière lecture partagée. Un doublon de tâche n'ajoute rien si les deux appels sont à moins de 15 s d'écart ; il
ajoute 12 requêtes par heure sinon. Résultats du test (une heure simulée) :

| Polling d'Instinct | Requêtes Data API / heure |
|---|---|
| `/positions` deux fois par cycle, à 40 s d'écart (doublon) | 36 |
| `/positions` deux fois par cycle, à 5 s d'écart (doublon) | 24 |
| `/positions` une fois par cycle | 24 |
| `/positions` 10 s après l'instantané du worker | 12 |
| sans `/positions` | 12 |

Ce sont des bornes du modèle. Les valeurs réelles se lisent dans le journal (section 4).

## 3. Coordination vérifiée (tests, code de c8ea8a2)

- **Mutualisation** : API et worker simultanés après expiration du cache donnent une seule requête et la même version d'état.
- **Pause commune** : un 429 pendant la reprise allonge la pause ; les lecteurs concurrents n'envoient aucune requête ; l'instantané n'est jamais périmé.
- **Crash du détenteur du verrou** : le verrou est libéré avec sa connexion, et la lecture en attente aboutit avec une seule requête.
- **Exécution DTrader après la lecture** : la décision est suspendue (`executions_depuis_lecture`) sur `/positions` et `/status`, puis redevient utilisable après la lecture suivante (cache de 15 s).
- **Liste incomplète ou lecture trop ancienne** : décision refusée, avec le même motif sur les deux routes.

Ce que DTrader maîtrise : la cadence, la mutualisation, la pause et la reprise, la cohérence des réponses.
Ce qui reste externe :
- la décision de Polymarket de répondre 429 ;
- le délai de propagation d'une exécution vers la Data API (non mesuré) ;
- le délai d'ingestion des exécutions par la réconciliation (30 s au plus).

## 4. Mesure en lecture seule (serveur, aucune requête Polymarket)

Fenêtres de l'expérience du 2026-12-05, en UTC (Paris = UTC+1) :
- **A** 12:50–13:50 : doublon de tâche, avec `/positions` ;
- **B** 13:50–14:50 : sans doublon, sans `/positions` ;
- **C** 14:50–15:50 : après.

Requêtes Data API, instantanés, 429 et référence des 24 h précédentes :

```bash
cd /opt/dtrader/Instinct_trading/deploy && sudo docker compose exec -T postgres psql -U dtrader -d dtrader -v ON_ERROR_STOP=1 -f - <<'SQL'
SET default_transaction_read_only = on;
\set a '2026-12-05 12:50:00+00'
\set b '2026-12-05 13:50:00+00'
\set c '2026-12-05 14:50:00+00'
\set d '2026-12-05 15:50:00+00'
\echo '1. Requêtes Data API réellement envoyées, par fenêtre'
SELECT CASE WHEN at < :'b'::timestamptz THEN 'A' WHEN at < :'c'::timestamptz THEN 'B' ELSE 'C' END AS fen,
       COUNT(*) AS requetes, COUNT(*) FILTER (WHERE component = 'api') AS api, COUNT(*) FILTER (WHERE component = 'worker') AS worker,
       COUNT(*) FILTER (WHERE outcome = 'ok') AS ok, COUNT(*) FILTER (WHERE outcome = 'rate_limited') AS r429,
       COUNT(*) FILTER (WHERE outcome NOT IN ('ok', 'rate_limited')) AS autres_echecs, ROUND(AVG(duration_ms)) AS ms_moy, MAX(duration_ms) AS ms_max
  FROM positions_read_attempts WHERE at >= :'a'::timestamptz AND at < :'d'::timestamptz GROUP BY 1 ORDER BY 1;
\echo '2. Détail par processus, usage et résultat'
SELECT CASE WHEN at < :'b'::timestamptz THEN 'A' WHEN at < :'c'::timestamptz THEN 'B' ELSE 'C' END AS fen, component, purpose, outcome, COUNT(*) AS n
  FROM positions_read_attempts WHERE at >= :'a'::timestamptz AND at < :'d'::timestamptz GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;
\echo '3. Instantanés, interruptions (écart > 330 s), âge maximal des données'
SELECT CASE WHEN as_of < :'b'::timestamptz THEN 'A' WHEN as_of < :'c'::timestamptz THEN 'B' ELSE 'C' END AS fen, COUNT(*) AS instantanes,
       COUNT(*) FILTER (WHERE gap > 330) AS interruptions, MAX(gap) AS ecart_max_s
  FROM (SELECT as_of, EXTRACT(EPOCH FROM as_of - LAG(as_of) OVER (ORDER BY as_of))::int AS gap FROM portfolio_snapshots WHERE account_id LIKE 'live:%') s
 WHERE as_of >= :'a'::timestamptz AND as_of < :'d'::timestamptz GROUP BY 1 ORDER BY 1;
\echo '4. Chaque 429 et nos requêtes Data API des 60 s précédentes'
SELECT r.at, r.component, r.purpose, r.diagnostic->>'cf-ray' AS cf_ray,
       (SELECT COUNT(*) FROM positions_read_attempts x WHERE x.at >= r.at - interval '60 seconds' AND x.at < r.at) AS requetes_60s_avant
  FROM positions_read_attempts r WHERE r.at >= :'a'::timestamptz AND r.at < :'d'::timestamptz AND r.outcome = 'rate_limited' ORDER BY r.at;
\echo '5. Référence : requêtes et 429 par heure, 24 h avant A'
SELECT date_trunc('hour', at) AS heure, COUNT(*) AS requetes, COUNT(*) FILTER (WHERE outcome = 'rate_limited') AS r429
  FROM positions_read_attempts WHERE at >= :'a'::timestamptz - interval '24 hours' AND at < :'a'::timestamptz GROUP BY 1 ORDER BY 1;
SQL
```

Appels HTTP à DTrader par route et par fenêtre. Les journaux de l'API ne couvrent que la période depuis le dernier
démarrage du conteneur ; la première ligne affichée indique depuis quand :

```bash
cd /opt/dtrader/Instinct_trading/deploy && sudo docker compose logs --no-log-prefix api 2>/dev/null | python3 -c '
import sys, json, collections
A, B, C, D = "2026-12-05T12:50", "2026-12-05T13:50", "2026-12-05T14:50", "2026-12-05T15:50"
c = collections.Counter(); first = None
for l in sys.stdin:
    try:
        d = json.loads(l)
    except ValueError:
        continue
    t = str(d.get("time", "")); first = first or t
    u = str((d.get("req") or {}).get("url", ""))
    if d.get("msg") != "incoming request" or not u.startswith("/v1/") or not (A <= t < D):
        continue
    c[("A" if t < B else "B" if t < C else "C", u.split("?")[0])] += 1
print("journal de l API disponible depuis :", first)
for (f, u), n in sorted(c.items()):
    print(f, u, n)
'
```

## 5. Lecture des résultats et limites statistiques

- **A → B** : deux changements simultanés (suppression du doublon, retrait de `/positions`). Une baisse des
  requêtes ou des 429 ne peut pas être attribuée à l'un plutôt qu'à l'autre. Les colonnes `api` et `worker`
  séparent cependant ce qui vient d'Instinct de ce qui vient du worker.
- Trois questions à poser aux résultats :
  - la colonne `api` de B est-elle à 0 ? Elle devrait l'être sans `/positions` (Telegram passe par le worker) ;
  - la colonne `api` de A vaut-elle 12 ou 24 ? Cela indique l'écart réel entre les deux tâches dupliquées ;
  - la requête 4 montre-t-elle des 429 précédés de plusieurs de nos requêtes en moins de 60 s ? C'est ce qui
    trancherait un rôle de notre propre rafale.
- **Significativité** : avec quelques 429 par heure, une heure par fenêtre ne permet pas de conclure. Exemple :
  4 contre 1 donne p = 0,375 (test binomial conditionnel). Comparer plutôt B à la variabilité horaire des 24 h
  précédentes (requête 5). Le test se calcule ainsi : `k1 e1 k2 e2` = 429 et requêtes (ou heures) de chaque fenêtre.

```bash
python3 -c 'import sys, math; k1, e1, k2, e2 = map(float, sys.argv[1:5]); n = int(k1 + k2); p = e1 / (e1 + e2); f = [math.comb(n, i) * p**i * (1 - p)**(n - i) for i in range(n + 1)]; print("p =", round(min(1, sum(x for x in f if x <= f[int(k1)] * (1 + 1e-9))), 3))' 4 1 1 1
```

## 6. Recommandation : aucune modification du serveur

La réduction demandée s'obtient côté Instinct, sans nouveau paramètre ni nouvelle route :
- **suivi toutes les 5 min** : `GET /v1/status`. `positions_data` donne l'âge, l'état, l'échec en cours,
  l'incident et la décision sur la même référence que `/v1/positions`, sans aucune requête Polymarket ;
- **`GET /v1/positions`** : seulement avant une décision de portefeuille, après une exécution
  (`executions_depuis_lecture`), ou quand `positions_data.decision.usable` est faux et que la liste est nécessaire.
  Chaque appel plus de 15 s après la dernière lecture partagée coûte une requête Data API ;
- une recherche horaire de marchés ne lit pas les positions.

Résultat attendu : environ 12 requêtes Data API par heure (le worker), plus les lectures de décision. Un paramètre
serveur du type `usage=suivi` ne ferait pas mieux que ce choix côté client, et ajouterait une surface d'API.

## 7. Risques résiduels (documentés, non corrigés sans preuve)

- **Propagation d'une exécution** : une lecture prise quelques secondes après une exécution peut ne pas encore
  l'inclure (délai de la Data API, non mesuré). La règle compare l'heure de l'exécution à celle de la lecture ;
  pour une décision de portefeuille juste après sa propre exécution, Instinct peut s'appuyer sur `/v1/fills` et
  `/v1/orders`, qui viennent du CLOB.
- **Détenteur du verrou figé sans être mort** : les lecteurs en attente échouent après 25 s (cause classée `timeout`)
  tant que PostgreSQL n'a pas détecté la coupure. L'impact est borné requête par requête ; aucun cas observé.
