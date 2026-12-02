# Preuves du backend de paiement

## Contrat à vérifier

Un utilisateur initialise un portefeuille FCFA de démonstration. Le serveur lui remet un jeton opaque une seule fois. Ce jeton donne accès à son solde et à ses opérations. Le serveur conserve son empreinte. Les montants entrent et sortent sous forme de chaînes décimales canoniques représentant des FCFA entiers, de `0` à `9223372036854775807`. Un paiement exige au moins `1` FCFA.

Une demande est identifiée par le couple utilisateur et `Idempotency-Key`. Un rejeu avec le même montant retourne la référence et le résultat originaux, y compris un refus. Une clé déjà utilisée avec un montant différent donne `409`. Une demande nouvellement acceptée donne `201`, son rejeu `200`. Un solde insuffisant donne `422` et une opération consultable de statut `REJECTED`. Une erreur interne avant la validation de la transaction donne `500` et permet le rejeu de la demande après rétablissement. Le succès donne le statut `SUCCEEDED`. L'historique est paginé et ordonné de l'opération la plus récente à la plus ancienne, avec départage par référence.

## Scénarios

| ID | Priorité | Précondition et action | Résultat attendu |
| --- | --- | --- | --- |
| PAY-A | P1 | 100 000 FCFA, paiement de 30 000 FCFA puis consultations | 201, référence identique dans le détail et l'historique, exactement une ligne durable, solde 70 000 FCFA. |
| PAY-B | P0 | 20 000 FCFA, paiement de 35 000 FCFA, rejeu puis paiement du solde entier | 422 stable et une ligne de refus, aucun débit du refus, paiement du solde entier accepté. |
| PAY-C | P0 | Rejeu de la même clé, changement de montant puis réutilisation par un autre compte | Une seule référence et un seul débit par compte, 409 si montant changé, indépendance des comptes. |
| PAY-C2 | P0 | Le client reçoit les en-têtes puis abandonne le corps de la réponse après le commit | Le rejeu retrouve l’unique référence durable et ne débite pas de nouveau le compte. |
| PAY-D1 | P0 | 100 000 FCFA, deux demandes bloquées simultanément sur le verrou de compte avant reprise, 80 000 et 50 000 FCFA | Un succès et un refus, deux références distinctes, solde égal au reliquat du seul succès. |
| PAY-D2 | P0 | Deux demandes simultanées avec la même clé et le même montant | 201 et 200, même référence, une ligne et un seul débit. |
| PAY-E | P0 | Une fonction PostgreSQL de test vérifie le débit puis interrompt l'insertion | 500 générique, aucun paiement ni débit durable, même clé utilisable après retrait de la faute. |
| PAY-F | P0 | Appels sans jeton, avec jeton invalide ou depuis un autre compte | 401 ou 404 suivant le cas, zéro lecture protégée et zéro écriture interdite. |
| PAY-G | P1 | Montants hors limites, fraction, objets invalides, clé absente ou invalide, et montant supérieur à la précision entière de JavaScript | 400 et aucun effet sur les entrées invalides, conversion exacte des montants valides. |
| PAY-H | P1 | Plusieurs opérations, pagination, curseurs absents ou appartenant à un autre compte | Tri et pages sans doublon, fin signalée, curseur étranger ou inconnu invisible. |
| PAY-I | P0 | Écritures invalides directement sur le schéma PostgreSQL jetable | Contraintes effectives sur solde, montant, référence, idempotence et propriétaire. |

## Applicabilité des risques

| Famille | Décision et preuve prévue |
| --- | --- |
| Métier et états | Applicable. Débit, refus terminal, montant égal au solde. PAY-A/B. |
| Représentation et validation | Applicable. FCFA exacts, types, bornes et forme de clé. PAY-G. |
| Identité et isolation | Applicable. Jeton et périmètre du compte sur écritures et lectures. PAY-C/F/H. |
| Abus et divulgation | Applicable. Limite du corps JSON, entrées strictes et erreur interne générique. PAY-E/F/G. |
| Concurrence et cohérence | Applicable. Deux connexions HTTP en attente derrière un verrou de ligne observé via `pg_blocking_pids`. PAY-D1/D2. |
| Idempotence et ambiguïté | Applicable. Rejeu après réponse incomplète, clés simultanées et conflit. PAY-B/C/C2/D2/E. |
| Panne partielle et reprise | Applicable. Interruption PostgreSQL entre débit et insertion, nouvelles demandes après rollback. PAY-E. |
| Persistance et migration | Applicable. Migration initiale sur volume vide et contraintes vérifiées directement. PAY-I et démarrage du scénario Docker. Première version sans données historiques. |
| Contrat public | Applicable. Statuts HTTP, emplacements, données et pagination. PAY-A/B/C/F/G/H. |
| Temps et ressources | Applicable. Lecture bornée à 100 résultats et corps limité. PAY-G/H. |
| Effets et observabilité | Applicable aux lignes de paiement et au débit. PAY-A/B/D1/D2/E et sondes de santé. |
| Performance | Applicable au coût de l'historique et à la contention par compte. Pagination indexée et assertions bornées de concurrence. Aucun objectif de charge spécifié. |

Tout changement des transactions, contraintes, types monétaires, routes ou accès déclenche la réexécution des scénarios concernés. Les paiements reposent uniquement sur les soldes internes de démonstration. Les prestataires, webhooks et virements sont hors périmètre.

## Exécution

La phase RED a confirmé que les trois premiers tests de validation échouaient dans les fonctions en attente d’implémentation. L’API minimale exécutée sur l’hôte, avec PostgreSQL dans un conteneur jetable et la migration appliquée, répondait à la sonde de santé. Les dix scénarios métier écrits à ce stade échouaient à la création du compte avec `404`.

La phase GREEN utilise [la suite HTTP](../../apps/api/test/payments.e2e.test.cjs). Elle exerce l’image d’exécution après migration sur un volume vierge. Les tests D1 et D2 observent deux sessions réellement bloquées dans PostgreSQL avant de libérer le verrou de test. Le test E utilise un trigger de faute et une séquence PostgreSQL pour prouver que l’insertion échoue après que le débit a été observé dans la transaction.

[Stryker](../../apps/api/stryker.config.mjs) exige 100 % de détection sur les mutations exécutées du validateur d’entrée et exclut les mutations de littéraux de texte. Les [mutations ciblées](../../apps/api/ci/mutation-e2e.mjs) modifient une copie jetable du code ou de la migration. Chacune exige l’échec du test HTTP attendu, le diagnostic d’assertion correspondant et le nettoyage de la pile. Les rapports sont écrits sous `apps/api/reports/`.

### Preuves du 2 décembre 2026

| Contrôle | Résultat observé |
| --- | --- |
| Compilation, types et lint | `pnpm build`, `pnpm typecheck` et `pnpm lint` passent. |
| Tests unitaires | `pnpm test` passe, 5 tests. |
| Tests de bout en bout | `pnpm test:e2e` passe, 12 tests sur PostgreSQL 16.15. Migration initiale appliquée, requêtes HTTP authentifiées, assertions d’état durable et nettoyage du volume, du réseau et des conteneurs. |
| Couverture HTTP | 99,04 % des lignes, 94,44 % des branches et 100 % des fonctions de l’API, hors client Prisma généré. |
| Mutations automatiques | Stryker détecte les 70 mutations de validation exécutées. |
| Mutations ciblées | Les tests détectent les 8 défauts injectés sur le débit, le paiement du solde exact, le conflit de clé, le verrou, la transaction, l’accès au détail et les deux contraintes SQL. Chaque pile Docker est nettoyée. |
| Développement local | `pnpm dev` démarre la pile et expose l’API. Création, paiement, rejeu et solde testés depuis l’hôte comme dans le README. |
| Audit des dépendances | `pnpm audit` ne signale aucune vulnérabilité connue. |

`pnpm verify` se termine avec le code 0.

Le projet Docker `digitwace-e2e-1796232248-1599419-19684` a utilisé l’empreinte source `2e96bd50bedce38d074d2508f3a0e41763a52732e4abface20d4e4b8087c8cdc`.

| Image utilisée | Identifiant SHA-256 |
| --- | --- |
| API | `a7b9807edbb5c83226a4b9e0b98c368f6de33b3bf6f08230aa0cf867ed786e5f` |
| PostgreSQL | `aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139` |
| Migration | `e67ab5ea4c3732778899f5fe7660cff42428cd4089a4445ad57329b60a3055c4` |
