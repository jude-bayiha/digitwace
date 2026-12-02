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
| PAY-D3 | P0 | Deux demandes bloquées sur le même compte, avec la même clé et deux montants différents | 201 et 409, un seul débit correspondant au montant retenu, et rejeu stable du gagnant. |
| PAY-D4 | P1 | PostgreSQL retient une demande du compte A sur son verrou. Le compte B paie avec la même clé | B valide et débite son solde pendant que A attend. A valide après libération de son verrou. |
| PAY-E | P0 | Une fonction PostgreSQL de test vérifie le débit puis interrompt l'insertion | 500 générique, aucun paiement ni débit durable, même clé utilisable après retrait de la faute. |
| PAY-E2 | P0 | Un trigger différé observe les deux écritures, retient la transaction puis fait échouer le commit | Pendant l’attente, le solde et l’historique exposent l’état validé précédent. Après le 500, les deux écritures sont annulées et un rejeu crée un seul paiement. |
| PAY-F | P0 | Appels sans jeton, avec jeton invalide ou depuis un autre compte | 401 ou 404 suivant le cas, zéro lecture protégée et zéro écriture interdite. |
| PAY-F2 | P0 | Soumettre un paiement valide sans jeton puis reprendre sa clé avec le jeton du compte | Réponse `401` avec défi Bearer, solde intact et zéro paiement en SQL. La demande autorisée crée ensuite un seul débit. |
| PAY-G | P1 | Montants hors limites, fraction, objets invalides, clé absente ou invalide, et montant supérieur à la précision entière de JavaScript | 400 et aucun effet sur les entrées invalides, conversion exacte des montants valides. |
| PAY-H | P1 | Plusieurs opérations, pagination, curseurs absents ou appartenant à un autre compte | Tri et pages sans doublon, fin signalée, curseur étranger ou inconnu invisible. |
| PAY-H2 | P1 | Un paiement plus récent est enregistré entre deux pages | Le curseur poursuit la lecture des opérations plus anciennes sans répéter une ligne déjà affichée. |
| PAY-H3 | P1 | Créer 101 paiements via HTTP et parcourir l’historique avec `limit=100` | Les deux pages contiennent 100 puis 1 paiement. Chaque référence créée apparaît exactement une fois et le dernier curseur vaut `null`. |
| PAY-I | P0 | Écritures invalides directement sur le schéma PostgreSQL jetable | Contraintes effectives sur solde, montant, référence, idempotence et propriétaire. |
| PAY-J | P0 | 84 opérations déterministes sur trois comptes, avec succès, refus, rejeux et conflits | Le solde après chaque opération correspond au modèle. Toutes les références sont uniques et les écritures finales en base correspondent au modèle. |
| PAY-K | P0 | Un paiement est validé avant le redémarrage du processus API, avec PostgreSQL conservé | Le rejeu retourne 200 et la référence d’origine. Le détail, le solde et l’unique écriture restent cohérents. |

### Régressions de déploiement et de reprise

| ID | Priorité | Condition et preuve attendue |
| --- | --- | --- |
| PAY-L | P1 | Via la passerelle, suivre le `Location` de la création, du débit, du rejeu et du refus. Solde et détail répondent sous `/api` avec le jeton du propriétaire. Le conteneur NestJS direct garde ses chemins habituels. |
| PAY-C3 | P0 | Perdre la confirmation PostgreSQL d'un `COMMIT` déjà exécuté. Le débit et la référence sont présents avant le rejeu. La même clé retrouve exactement cette opération. |
| PAY-D5 | P1 | Bloquer deux paiements de 60 000 et 40 000 FCFA sur un solde de 100 000 FCFA. Les deux valident et le solde durable vaut zéro. |
| PAY-D6 | P0 | Soumettre le même paiement à deux processus API partageant PostgreSQL. Observer les deux sessions en attente. Une seule référence, un seul débit. |
| PAY-D7 | P1 | Occuper le pool de l'instance avec des paiements en attente. Vérifier la réponse bornée de la sonde, la progression de l'autre instance, puis le retour à la normale et le rapprochement de tous les rejeux. |
| PAY-D8 | P1 | Un compte vide reçoit deux demandes simultanées pour la même clé. Les deux réponses `422` décrivent une seule opération durable et aucun débit. |
| PAY-K2 | P0 | Arrêter de force l'API alors que les deux écritures du paiement sont tentatives. Vérifier leur annulation en PostgreSQL, puis un seul débit après reprise avec la même clé. |
| PAY-K3 | P1 | Arrêter et redémarrer PostgreSQL en conservant le volume. La disponibilité répond `503` pendant l'arrêt, le processus reste vivant et le rejeu retrouve l'état durable après reprise. |
| PAY-M | P1 | Tenter de modifier ou supprimer un paiement par HTTP. Le détail, sa référence, le solde et l'écriture restent intacts. |
| PAY-N | P1 | Payer le montant maximal pris en charge avec ce même solde initial. Le montant reste exact, le solde vaut zéro et le rejeu retrouve la même référence. |
| ACC-A | P1 | Perdre la réponse de création, rejouer avec le même jeton généré par le client et le même solde initial. Deux créations mises en attente sur le même index PostgreSQL donnent une seule ligne. Un autre montant donne `409`, sans réinitialiser le solde. |
| ACC-B | P0 | Rejeter les jetons de création invalides sans écrire de compte et vérifier que seule l'empreinte est conservée. Un jeton distinct crée un compte isolé et ne peut consulter le premier. |
| ACC-C | P1 | Appliquer la migration initiale sur un volume vide, y écrire un compte et un paiement, puis déployer la migration suivante. Le jeton, la référence et le solde d'origine restent utilisables et un rejeu ne débite rien. |

Ces scénarios utilisent une pile Docker neuve et des comptes fictifs. Le proxy de test coupe uniquement une confirmation PostgreSQL dans cette pile. Relancer la suite en cas de changement du routage ou du pool, des transactions, du schéma ou de l'authentification. Les tests de saturation vérifient un rétablissement au volume exercé. Un objectif chiffré de débit ou de latence reste à définir pour une mise en service réelle.

## Applicabilité des risques

| Famille | Décision et preuve prévue |
| --- | --- |
| Métier et états | Applicable. Débit, refus terminal, montant égal au solde. PAY-A/B. |
| Représentation et validation | Applicable. FCFA exacts, types, bornes et forme de clé. PAY-G. |
| Identité et isolation | Applicable. Jeton et périmètre du compte sur écritures et lectures. PAY-C/F/H. |
| Abus et divulgation | Applicable. Limite du corps JSON, entrées strictes et erreur interne générique. PAY-E/F/G. |
| Concurrence et cohérence | Applicable. Attentes vérifiées via `pg_blocking_pids`, portée du verrou et visibilité des écritures. PAY-D1/D2/D3/D4/E2. |
| Idempotence et ambiguïté | Applicable. Réponse incomplète, clés simultanées et conflit, rejeu après erreur ou redémarrage. PAY-B/C/C2/D2/D3/E2/J/K. |
| Panne partielle et reprise | Applicable. Faute injectée à l’insertion et au commit puis rejeu. PAY-E/E2. |
| Persistance et migration | Applicable. Migration initiale sur volume vide, contraintes contrôlées et rejeu après redémarrage de l’API. PAY-I/J/K. Première version sans données historiques. |
| Contrat public | Applicable. Statuts HTTP, emplacements, données et pagination. PAY-A/B/C/F/G/H. |
| Temps et ressources | Applicable. Lecture bornée à 100 résultats et corps limité. PAY-G/H. |
| Effets et observabilité | Applicable aux lignes de paiement et au débit. PAY-A/B/D1/D2/E et sondes de santé. |
| Performance | Applicable au coût de l’historique et à la contention par compte. Pagination stable après une nouvelle écriture et progression d’un compte indépendant. PAY-H2/D4. Aucun objectif de charge spécifié. |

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

### Campagne de tests adverses

Les tests D3 et D4 utilisent des requêtes HTTP indépendantes et vérifient l’attente en base. Le test E2 arrête le commit sur un verrou PostgreSQL, puis compare les lectures HTTP et SQL pendant l’attente, après l’échec et après un rejeu. Le test J exécute une séquence reproductible à partir de la graine `0x1a2b3c4d` et rapproche le journal complet avec un modèle en mémoire.

Le [scénario de redémarrage](../../apps/api/test/restart.e2e.cjs) compare les écritures validées avant et après le remplacement du processus API, avec le même conteneur PostgreSQL et le même volume. Il vérifie le rejeu HTTP, le détail et la cardinalité SQL. Les contrôles de panne portent sur l’insertion, le commit et le redémarrage de l’API. Le test de concurrence entre comptes vérifie la progression d’une requête indépendante pendant une attente contrôlée.

Les mutations ciblées ajoutent deux contrôles négatifs. Un verrou débordant le compte doit faire échouer D4. Une pagination par position, sensible à une arrivée en tête de liste, doit faire échouer H2. Le frontend vérifie aussi qu’un refus durable `422` est affichable comme résultat métier, avec sa référence.

`pnpm test:e2e` a validé les 17 tests HTTP et le scénario de redémarrage PAY-K. La migration complète a été appliquée sur un volume neuf. La couverture de l’API atteint 99,04 % des lignes et 94,59 % des branches. Les 4 tests frontend passent avec `pnpm --filter @digitwace/web verify`.

La campagne de mutation a détecté les 70 mutations Stryker et les 10 mutations Docker. D4 a échoué lorsque le verrou a été élargi aux autres comptes. H2 a échoué lorsque la suite des pages a été calculée par position. Le harnais a vérifié le nettoyage des dix piles mutées.

Projet Docker `digitwace-e2e-1796237290-1770634-26595`, empreinte source `69e6445d547c64dd47c58a6433a09d5f12226f81833b478eb3b2a270192bdb76`. Le harnais a vérifié la suppression des conteneurs, du réseau et du volume de ce projet.

| Image utilisée | Identifiant SHA-256 |
| --- | --- |
| API | `39ee4de13eba53f875211fc838414b898bc676bd4230606902c364342680c9fb` |
| PostgreSQL | `aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139` |
| Migration | `d6b8c0899b0c39c68c2f7227e0c80fb52da2ec9a96b158ca228f57aa0812f5ae` |

### Régressions Vercel et reprise transactionnelle

Avant correction, `E2E_EXTENDED=1 bash apps/api/ci/e2e.sh '^PAY-L '` a retrouvé le `Location` sans `/api`. `bash apps/api/ci/e2e.sh '^ACC-'` a observé un nouveau `201` au rejeu du compte et l'acceptation d'un jeton de création invalide. Les mêmes vérifications sont ensuite passées dans la suite complète.

La suite `pnpm test:e2e` a validé 28 tests HTTP et trois vérifications avec arrêt ou redémarrage du processus API ou de PostgreSQL. Elle a observé la coupure après `COMMIT` avant de vérifier en SQL le paiement déjà enregistré. Le test de saturation a observé dix sessions en attente sur le verrou et vérifié la progression de la seconde instance pendant le `503` de la première. La couverture de l'API atteint 99,57 % des lignes et 96,09 % des branches. Les conteneurs, le réseau et le volume ont été supprimés.

`pnpm verify` a terminé avec le code 0. Stryker a détecté ses 70 mutations de validation. Les tests Docker ont détecté les 13 mutations ciblées, dont la perte du préfixe public, l'acceptation d'un jeton de création hors format canonique et l'acceptation d'un solde initial différent au rejeu. L'audit des dépendances n'a signalé aucune vulnérabilité connue.

Après la migration PostgreSQL et la promotion du déploiement Vercel, un parcours HTTP sur le domaine public a validé la disponibilité, la lecture des `Location` pour un compte, un paiement, un rejeu et un refus, la pagination, le refus d'accès à un autre compte et le solde final de 70 000 FCFA. Le rejeu de création a conservé l'identifiant et le même jeton. Un autre solde initial a été refusé avec `409`.

Projet Docker `digitwace-e2e-1796242042-1896528-26929`, empreinte source `ac316aeb584c4b64c8cee2275a9a3d4bc2d0153832741238b967703f96f31a0b`.

| Image utilisée | Identifiant SHA-256 |
| --- | --- |
| API | `8dc6a07cc275c2e5f4384e59fa770db57d512ed6f4a6e62f924c8505c0792103` |
| PostgreSQL | `aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139` |
| Migration | `5583d9b4153017eabe7fbf9c8c3e4f14c860f00ef3c80860a59346b86324b4b1` |
| Passerelle | `f088815dd220d2d602cc2f861c4a4e729e30c36d6e1b577261be5100e5274cc3` |
| Proxy PostgreSQL de test | `24c5bce34024d0bfcb969f153d1b538f7c44d2004ca4bfe00ec7a8ec8b044f1c` |

## Reprise de la création depuis le portefeuille et preuves HTTP supplémentaires

Le test frontend a d’abord échoué sur l’absence du Bearer dans la requête de création. Après correction, il retrouve le même jeton et le même solde après rechargement. Un parcours Chromium sur le frontend compilé a interrompu la première réponse HTTP simulée, rechargé l’onglet et utilisé **Reprendre la création**. Le champ conservait le solde en lecture seule et la deuxième requête a permis d’ouvrir le portefeuille. ACC-A vérifie séparément l’unicité du compte en PostgreSQL.

PAY-F2 et PAY-H3 ont réussi dans les 30 tests HTTP de la suite Docker, projet `digitwace-e2e-1796243439-1932501-21192`. La suite a appliqué les migrations sur un volume neuf puis supprimé ses ressources. Image API `sha256:11b9d87e2e37797793ea4fc288d8b4e13c4c4013578e18adb1decc82465e3cfd`, image PostgreSQL `sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139`.

## Inventaire distribué du portefeuille

Le contrat porte sur un seul primaire PostgreSQL autorisé à écrire pour un compte. Plusieurs processus API, versions de l’application et connexions indépendantes peuvent le joindre. Une clé identifie une intention de paiement pour un seul compte. Les preuves HTTP utilisent des données synthétiques.

| Incident ou frontière | Garantie, mécanisme et scénario |
| --- | --- |
| Deux processus débitent le même compte ou rejouent une clé simultanément | Verrou de ligne, transaction, contrainte unique. PAY-D1 à D8 vérifient les soldes, les références, les refus et l’isolation entre comptes. |
| Le réseau coupe la réponse de paiement ou de création | Rejouer la clé, le montant ou le jeton initial. PAY-C3 coupe la confirmation après le commit. ACC-A et le test web vérifient la reprise de création. Une nouvelle clé représente une nouvelle intention. |
| Arrêt de l’API, panne SQL, transaction incomplète | PAY-E/E2/K/K2/K3 vérifient le rollback, le redémarrage et la réconciliation du paiement. |
| Déploiement progressif ou retour à une ancienne API | DIST-MIX utilise l’image construite au commit historique `5330f6b` et une API actuelle sur le même schéma. L’ancienne version refuse la route de création rejouable. La nouvelle renvoie le même compte au rejeu. Un paiement effectué sur l’ancienne version se relit par rejeu sur la nouvelle. ACC-C couvre la migration additive. |
| Tableau de bord lu pendant un débit | DIST-S fait attendre la lecture de l’historique sur un verrou SQL, puis valide une modification. Le premier résultat conserve le solde et l’historique du même instant. La lecture suivante voit les deux changements. |
| Lecture sur un serveur en récupération | DIST-STALE envoie des requêtes à une API reliée au secondaire pendant une pause de réplication. Le processus est vivant, la disponibilité et les lectures protégées répondent `503`. Les vérifications du rôle et les lectures utilisent la même transaction. |
| Réplication interrompue en cours de paiement | DIST-SYNC suspend l’application du journal sur le secondaire, observe une session réellement bloquée sur `SyncRep`, puis rétablit la réplication. La requête reçoit sa confirmation après la reprise. Un client qui expire doit conserver la clé. |
| Perte du primaire après confirmation | DIST-FAILOVER arrête brutalement l’ancien primaire, vérifie son arrêt, promeut le secondaire synchrone et rejoue le paiement. Vérifications du solde, du détail, de la référence et du nombre de paiements sur le nouveau primaire. |
| Retour en service avec un seul exemplaire des données | DIST-DEGRADED lance les requêtes sur le primaire promu avec `REQUIRE_SYNC_REPLICA=true`. Il refuse le trafic métier en l’absence de secondaire synchrone. La suite crée un nouveau secondaire à partir du primaire promu avant de vérifier la reprise. |
| Partition et deux écrivains potentiels | Le test déconnecte le primaire du réseau de service avant de le tuer et de promouvoir le secondaire. Il redémarre ensuite l’ancien processus et vérifie que son API reste indisponible. La procédure de production exige une exclusion durable de l’ancien primaire, y compris après son redémarrage. Deux bases indépendantes qui acceptent librement des écritures ne peuvent pas garantir ce solde commun. |
| Multiplication des connexions ou compte très sollicité | PAY-D4/D7 exercent la contention et la saturation. Régler `DATABASE_POOL_SIZE` selon le nombre maximal d’instances et le budget de connexions restant après réservation pour l’administration et les migrations. |
| Pagination concurrente et ordre des événements | PAY-H/H2/H3 vérifient la continuation par date et référence, les égalités et les nouvelles opérations. L’historique utilise les horodatages enregistrés. Il ne fournit pas un ordre global de causalité entre centres de données. |
| Ancienne session, curseur étranger ou accès intercompte | PAY-F/F2/H et ACC-B vérifient les autorisations au niveau de l’API et l’absence d’effet durable. |
| Perte de tous les exemplaires, restauration depuis une sauvegarde, bascule automatique du fournisseur | DIST-RESTORE exporte un instantané puis restaure les comptes, les références et les clés sur une base indépendante une fois les serveurs de réplication arrêtés. Les écritures ultérieures à la sauvegarde requièrent un archivage du journal ou une autre copie durable. Les objectifs de perte et de délai dépendent de l’hébergeur. Aucune qualification de ce type n’a été exécutée sur la production. |

### Exécuter la qualification

Depuis un clone qui contient le commit historique, lancer `pnpm test:ha` avec Docker, Bash et GNU timeout. La campagne crée son réseau privé, migre un volume neuf, construit les images des deux versions, exerce le primaire et les secondaires PostgreSQL 16 puis détruit ses ressources. `pnpm test:e2e` exécute séparément DIST-S et les scénarios de concurrence, de reprise et de migration.

### Conditions d’exploitation

1. Utiliser l’endpoint écrivain du fournisseur. Configurer une destination synchrone identifiée, `synchronous_commit=remote_apply` et le contrôle des accès de réplication. Activer `REQUIRE_SYNC_REPLICA=true` sur **toutes** les API du profil PostgreSQL synchrone. Le rôle SQL doit pouvoir observer la réplication. Un service managé utilisant un autre protocole de durabilité demande une qualification adaptée.
2. Si le primaire devient injoignable, retirer le trafic et obtenir la preuve indépendante qu’il ne peut plus accepter d’écritures. Une panne de sonde HTTP ne constitue pas cette preuve. Quand l’exclusion est incertaine, suspendre la promotion.
3. Promouvoir uniquement le secondaire synchrone ayant reçu les transactions confirmées. Conserver l’ancien primaire isolé, reconstruire un secondaire depuis la nouvelle chronologie, puis rétablir le routage vers le nouvel écrivain lorsque la réplication et la disponibilité sont rétablies.
4. Pour un déploiement progressif, migrer d’abord, déployer les routes additives sur les API puis publier le client. Les anciens clients de création sur `POST /v1/users` exigent un routage exclusivement vers les versions qui comprennent leur jeton. Après une perte de réponse, conserver l’identité de la demande à travers les tentatives.

La configuration Docker contient des identifiants synthétiques et un seul hôte physique. La réplication synchrone, la promotion et l’exclusion de l’ancien primaire sont décrites dans la [documentation PostgreSQL sur la réplication](https://www.postgresql.org/docs/16/warm-standby.html) et la [procédure de bascule](https://www.postgresql.org/docs/16/warm-standby-failover.html).

### Preuves de la campagne distribuée

Le projet Docker `digitwace-e2e-1796245016-2005772-24910` a validé 31 tests HTTP et les trois scénarios de cycle de vie. Image API `sha256:22b4895c409e707089ea7b5a5e9f76dbb913f874164bd700bcb4781c2d5996e7`, PostgreSQL `sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139`. Le test DIST-S détecte la mutation qui remplace `REPEATABLE READ` par `READ COMMITTED`. La transaction de lecture ajoutée pour authentifier le compte a nécessité de cibler explicitement le commit de la transaction ayant inséré le paiement dans le proxy de PAY-C3.

La qualification HA finale `digitwace-ha-2015893-24570` a démarré avec un volume neuf et exécuté les migrations. Les tests HTTP ont vérifié la coexistence de versions, la lecture sur un secondaire, la pause d’application du WAL, la promotion, le redémarrage de l’ancien primaire isolé, la reconstruction de la redondance et la restauration indépendante. Le test exige un secondaire qui signale une position de rejeu du WAL. Une connexion de sauvegarde en cours de copie ne suffit pas. Les deux campagnes ont supprimé leurs conteneurs et volumes.

La campagne a détecté les 70 mutations Stryker et les 14 mutations Docker. Les 8 tests frontend et les 5 tests unitaires API passent. L’audit des dépendances a terminé sans vulnérabilité connue.
