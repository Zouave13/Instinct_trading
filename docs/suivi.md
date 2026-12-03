# Suivi de reprise (mission autonome du 2026-12-03, nuit)

Ce fichier permet de reprendre sans refaire ce qui est fait. Mis à jour à chaque lot.

## Contraintes de la mission

Aucun ordre réel, aucune annulation réelle, aucun transfert ni approbation, aucune activation du live, aucune modification de limites ou de whitelist, aucune clé propriétaire, aucun service payant, aucun déploiement en production, aucune modification SSH/DNS/pare-feu.

## État de départ

- Commit déployé en production : `cfbb359578a956019db536a792d3c7115ca47b70` (read_only).
- Telegram réel opérationnel.
- Compte Polymarket : Proxy Wallet de l'ancien type détecté par `inspect-wallet.sh`. Aucun signer configuré.
- Dépôt : une seule branche, `claude/amazing-brahmagupta-l43vgh`, qui est aussi la branche par défaut. Une pull request est donc impossible sans créer une autre branche, ce que la mission n'autorise pas.

## Lots terminés

| Lot | Commit | Résultat |
| --- | --- | --- |
| P0/P1 moteur : machine à états, course POST/réconciliation, verrou worker, reprise périodique, annulation par l'auteur, double comptage `unknown`, cache geoblock | 5dd6094 | 95/95 tests ; 6 nouveaux tests de robustesse |

## En cours / à faire

1. Wallet : `inspect-wallet.sh` renforcé, chemin Proxy (clé propriétaire) testé hors ligne, comparaison des options.
2. Déploiement : diagnostic avant/après, critères stricts, sauvegardes hors serveur, `diag`.
3. Documentation Instinct (502/504 ambigus), recette du réveil, `npm audit`, test de charge isolé.
4. Rapport final.

## Décisions en attente (utilisateur)

Voir la section du même nom dans le rapport final, une fois le lot wallet terminé.
