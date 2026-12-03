# Modèle de simulation paper (`paper_model_v1`)

Le mode paper exécute **le même chemin** que le live :
- même validation et même moteur de risque ;
- même idempotence, mêmes réservations, même journal, mêmes événements.

Seule la soumission à Polymarket est remplacée par une simulation contre le **carnet réel** (lecture publique).

Toutes les données paper sont étiquetées :
- `simulated: true` et `account_kind: "paper"` ;
- monnaie `pUSD (fictif)` ;
- source des fills `paper_model_v1` ;
- `[PAPER]` dans Telegram.

Le cash paper ne provient que d'apports **fictifs** explicites (`POST /v1/admin/paper/fund`, journalisés).

## Règles

1. **À la soumission** :
   - la partie *marketable* d'un ordre LIMIT s'exécute contre la liquidité **affichée** du côté opposé, niveau par niveau, aux prix du carnet, sans dépasser la limite (BUY : asks ≤ limite ; SELL : bids ≥ limite) ;
   - rôle **taker** : frais taker appliqués quand le marché a des frais, `taux × (p × (1 − p))^exposant` par part (p = prix), selon le barème lu sur le marché.
2. **Reliquat au repos** :
   - il ne s'exécute que si le marché **traverse strictement** la limite (BUY : un ask apparaît strictement **sous** la limite ; SELL : un bid strictement **au-dessus**) ;
   - un prix qui **touche** la limite ne produit **pas** de fill, car la position dans la file est inconnue ;
   - quantité = min(reliquat, quantité affichée au-delà de la limite), au prix limite, rôle **maker**, sans frais.
3. **Un fill au plus par instantané de carnet** (hash du carnet) et par ordre : un même carnet relu ne produit pas de second fill.
4. `post_only` : refusé s'il croiserait le carnet (`prix_invalide`).
5. GTD : expiration simulée à `expires_at`.
6. Règlement : `settlement_status: simulated`, immédiat.

## Ce que le modèle ne simule pas (biais connus)

| Phénomène réel | Effet du modèle |
| --- | --- |
| File d'attente au même prix | **pessimiste** : aucun fill au toucher |
| Impact de marché, liquidité cachée ou réapparue | optimiste ou pessimiste selon les cas |
| Latence réseau et de matching | optimiste : exécution au carnet observé |
| Concurrence d'autres participants pour la même liquidité | optimiste |
| Échecs de règlement, `retrying` | absents |
| Arrondis et tailles minimales côté matching | contrôlés à la validation (tick, minimum), pas au fill |
| Résolution du marché, rachat des parts gagnantes | non simulés : la position reste valorisée au midpoint |

Les résultats paper sont donc **indicatifs**. Ils ne garantissent pas les performances live.

## Valorisation

Toutes les 5 minutes :
- le worker enregistre un instantané du portefeuille paper : cash, réservations, positions valorisées au **midpoint** public ;
- les prix indisponibles sont signalés, jamais inventés.

`/v1/balance?account=paper` et `/v1/positions?account=paper` indiquent `source` et `as_of`.

## Évolution

Toute modification des règles crée une **nouvelle version** (`paper_model_v2`…). La version est enregistrée sur chaque fill (`source`), ce qui permet de comparer des périodes simulées avec des modèles différents.
