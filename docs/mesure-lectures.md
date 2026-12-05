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

Fenêtres, définies par le comportement réellement observé (UTC ; Paris = UTC+1) :
- **A** : du passage effectif à c8ea8a2 (ou du début du polling d'Instinct, s'il est plus tardif) jusqu'à
  **13:50:56 UTC**. Une seule version, une tâche de suivi en double, `/positions` dans le polling.
- **B** : de 13:50:56 UTC jusqu'à maintenant. Plus de doublon, `/positions` réservé aux décisions, aux exécutions et
  aux consultations réelles. Adoption durable confirmée par Instinct à 14:06 UTC, sans retour au polling entre les
  deux : un seul régime, pas de troisième fenêtre.

Repères à relever d'abord (lecture seule ; aucune valeur par défaut qui mélangerait des versions) :

```bash
sudo tail -n 5 /opt/dtrader/Instinct_trading/deploy/.deploy-history
```

```bash
sudo docker inspect -f '{{.Name}} {{.Config.Image}} démarré {{.State.StartedAt}}' dtrader-api-1 dtrader-worker-1
```

```bash
cd /opt/dtrader/Instinct_trading/deploy && sudo docker compose exec -T postgres psql -U dtrader -d dtrader -v ON_ERROR_STOP=1 -f - <<'SQL'
SET default_transaction_read_only = on;
\echo 'Migrations récentes (0007 = déploiement de c8ea8a2)'
SELECT version, applied_at FROM schema_migrations WHERE version >= '0005' ORDER BY version;
\echo 'Premières requêtes Data API après le déploiement de c8ea8a2 (par processus)'
SELECT component, MIN(at) AS premiere, COUNT(*) AS n
  FROM positions_read_attempts
 WHERE at >= (SELECT applied_at FROM schema_migrations WHERE version = '0007_positions_read_reference')
 GROUP BY component ORDER BY component;
SQL
```

Lecture des repères :
- `.deploy-history` donne l'heure de fin du déploiement de c8ea8a2 ; `applied_at` de la migration 0007 la précède
  de quelques secondes à une minute (les conteneurs redémarrent juste après la migration) ;
- l'heure `StartedAt` des conteneurs doit être celle de ce déploiement ; une heure plus tardive signale un
  redémarrage, à noter, sans changement de version ;
- le début du polling d'Instinct se lit dans son propre journal (création de l'exécuteur), confirmé par la première
  lecture `api` ci-dessus et par les premières requêtes du journal de l'API (section suivante) ;
- **début de A = le plus tardif** entre le passage à c8ea8a2 et le début du polling. La requête ci-dessous prend
  par défaut `applied_at` de la migration 0007 + 2 min (après le redémarrage) ; si le polling a commencé plus tard,
  décommenter et renseigner la ligne `\set a`.

Requêtes Data API, instantanés, 429 et série horaire :

```bash
cd /opt/dtrader/Instinct_trading/deploy && sudo docker compose exec -T postgres psql -U dtrader -d dtrader -v ON_ERROR_STOP=1 -f - <<'SQL'
SET default_transaction_read_only = on;
SELECT applied_at + interval '2 minutes' AS a FROM schema_migrations WHERE version = '0007_positions_read_reference' \gset
-- \set a '2026-12-05 HH:MM:SS+00'
\set b '2026-12-05 13:50:56+00'
\echo 'Fenêtre A depuis' :'a' 'jusqu à' :'b' '; fenêtre B depuis' :'b' 'jusqu à maintenant'
\echo '1. Requêtes Data API par fenêtre (A avant la réduction, B depuis la réduction jusqu à maintenant), taux horaires'
SELECT w.fen, w.debut, w.fin, ROUND(EXTRACT(EPOCH FROM w.fin - w.debut) / 3600, 2) AS heures, c.requetes, c.api, c.worker, c.ok, c.r429, c.autres_echecs,
       ROUND(c.requetes / (EXTRACT(EPOCH FROM w.fin - w.debut) / 3600), 1) AS requetes_par_h,
       ROUND(c.api / (EXTRACT(EPOCH FROM w.fin - w.debut) / 3600), 1) AS api_par_h,
       ROUND(c.r429 / (EXTRACT(EPOCH FROM w.fin - w.debut) / 3600), 2) AS r429_par_h
  FROM (SELECT 'A' AS fen, :'a'::timestamptz AS debut, :'b'::timestamptz AS fin UNION ALL SELECT 'B', :'b'::timestamptz, now()) w
  CROSS JOIN LATERAL (
    SELECT COUNT(*) AS requetes, COUNT(*) FILTER (WHERE component = 'api') AS api, COUNT(*) FILTER (WHERE component = 'worker') AS worker,
           COUNT(*) FILTER (WHERE outcome = 'ok') AS ok, COUNT(*) FILTER (WHERE outcome = 'rate_limited') AS r429,
           COUNT(*) FILTER (WHERE outcome NOT IN ('ok', 'rate_limited')) AS autres_echecs
      FROM positions_read_attempts WHERE at >= w.debut AND at < w.fin) c
 ORDER BY w.fen;
\echo '2. Détail par processus, usage et résultat'
SELECT CASE WHEN at < :'b'::timestamptz THEN 'A' ELSE 'B' END AS fen, component, purpose, outcome, COUNT(*) AS n
  FROM positions_read_attempts WHERE at >= :'a'::timestamptz GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;
\echo '3. Instantanés, interruptions (écart > 330 s), âge maximal des données'
SELECT CASE WHEN as_of < :'b'::timestamptz THEN 'A' ELSE 'B' END AS fen, COUNT(*) AS instantanes,
       COUNT(*) FILTER (WHERE gap > 330) AS interruptions, MAX(gap) AS ecart_max_s
  FROM (SELECT as_of, EXTRACT(EPOCH FROM as_of - LAG(as_of) OVER (ORDER BY as_of))::int AS gap FROM portfolio_snapshots WHERE account_id LIKE 'live:%') s
 WHERE as_of >= :'a'::timestamptz GROUP BY 1 ORDER BY 1;
\echo '4. Chaque 429 et nos requêtes Data API des 60 s précédentes (association, pas causalité)'
SELECT r.at, CASE WHEN r.at < :'b'::timestamptz THEN 'A' ELSE 'B' END AS fen, r.component, r.purpose, r.diagnostic->>'cf-ray' AS cf_ray,
       (SELECT COUNT(*) FROM positions_read_attempts x WHERE x.at >= r.at - interval '60 seconds' AND x.at < r.at) AS requetes_60s_avant
  FROM positions_read_attempts r WHERE r.at >= :'a'::timestamptz AND r.outcome = 'rate_limited' ORDER BY r.at;
\echo '5. Série horaire (variabilité de référence)'
SELECT date_trunc('hour', at) AS heure, COUNT(*) AS requetes, COUNT(*) FILTER (WHERE component = 'api') AS api,
       COUNT(*) FILTER (WHERE outcome = 'rate_limited') AS r429
  FROM positions_read_attempts WHERE at >= :'a'::timestamptz GROUP BY 1 ORDER BY 1;
SQL
```

Appels HTTP à DTrader par route et par fenêtre. Les journaux de l'API ne couvrent que la période depuis le dernier
démarrage du conteneur ; la première ligne affichée indique depuis quand :

```bash
cd /opt/dtrader/Instinct_trading/deploy && sudo docker compose logs --no-log-prefix api 2>/dev/null | python3 -c '
import sys, json, collections
A, B = "2026-12-05T00:00", "2026-12-05T13:50:56"  # le journal de l API commence de toute façon au démarrage du conteneur
c = collections.Counter(); first = None
for l in sys.stdin:
    try:
        d = json.loads(l)
    except ValueError:
        continue
    t = str(d.get("time", "")); first = first or t
    u = str((d.get("req") or {}).get("url", ""))
    if d.get("msg") != "incoming request" or not u.startswith("/v1/") or t < A:
        continue
    c[("A" if t < B else "B", u.split("?")[0])] += 1
print("journal de l API disponible depuis :", first)
for (f, u), n in sorted(c.items()):
    print(f, u, n)
'
```

## 5. Lecture des résultats et limites statistiques

- **A → B** : deux changements simultanés à 13:50:56 UTC (suppression du doublon, `/positions` réservé aux besoins
  réels). Une baisse des requêtes ou des 429 ne peut pas être attribuée à l'un plutôt qu'à l'autre. Les colonnes
  `api` et `worker` séparent cependant ce qui vient d'Instinct de ce qui vient du worker.
- Comparer des **taux horaires** (`requetes_par_h`, `api_par_h`, `r429_par_h`), les fenêtres n'ayant pas la même
  durée. Tant que B ne couvre que peu d'heures, la comparaison des 429 n'est pas concluante.
- Questions à poser aux résultats :
  - `api_par_h` de B est-il proche de 0, hors lectures de décision et d'exécution ? Telegram passe par le worker ;
  - `api_par_h` de A vaut-il environ 12 ou environ 24 ? Cela indique l'écart réel entre les deux tâches dupliquées ;
  - la requête 4 montre-t-elle des 429 précédés de plusieurs de nos requêtes en moins de 60 s ?
- **Requête 4 : une association, pas une preuve.** Des 429 précédés de nos requêtes en moins de 60 s indiqueraient
  une association ; leur absence ne l'exclurait pas (fenêtre de comptage inconnue côté Polymarket, trafic des autres
  clients). Ces comptes ne suffisent ni à prouver ni à exclure une causalité.
- **Significativité** : avec quelques 429 par heure, une différence entre deux fenêtres courtes est rarement
  significative (exemple : 4 contre 1 sur une heure chacune donne p = 0,375, test binomial conditionnel). La série
  horaire (requête 5) montre la variabilité normale. Le test se calcule ainsi, avec `k1 e1 k2 e2` = 429 et heures
  (ou requêtes) de chaque fenêtre :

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
