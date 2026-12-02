# Fonctionnement du backend

## Structure

NestJS porte le contrat HTTP et le contrôle d’accès. Prisma relie les services à PostgreSQL et applique la migration versionnée. Le code de l’API réside dans `apps/api`.

Le compte est créé avec un identifiant UUID et un jeton aléatoire de 256 bits. La base conserve une empreinte SHA-256 du jeton. Les consultations de paiement et les curseurs incluent l’identifiant du propriétaire dans leurs requêtes. Les montants sont validés à l’entrée, convertis en `bigint`, stockés en `BIGINT` et sérialisés en chaînes décimales.

## Traitement d’un paiement

1. Le serveur authentifie l’utilisateur et valide le montant et la clé de la demande.
2. Une transaction PostgreSQL en isolation `READ COMMITTED` verrouille la ligne du compte avec `SELECT ... FOR UPDATE`. Les demandes sur ce compte attendent le verrou, puis lisent le solde courant.
3. Une demande dont la clé existe déjà rejoue le résultat mémorisé si le montant correspond. Un montant différent est un conflit.
4. Si le solde suffit, la transaction débite le compte et inscrit une opération `SUCCEEDED`. Si le solde est insuffisant, elle inscrit une opération `REJECTED` et préserve le solde.
5. Le paiement devient visible au commit, dans un état terminal. Une erreur avant le commit annule les écritures. Le client peut réutiliser la même clé après une réponse perdue ou une erreur transitoire.

La référence est la clé primaire du paiement. Une contrainte d’unicité couvre chaque couple compte et clé d’idempotence. La base vérifie également l’existence du propriétaire, le solde non négatif et le montant de paiement strictement positif. L’historique utilise un curseur sur le couple date et référence, avec un index préfixé par le compte pour les lectures.

## Périmètre et exploitation

Ce système gère un solde interne de démonstration et expose publiquement sa création. Il n’initie aucun mouvement de fonds externe. L’initialisation d’un solde et la politique de délivrance des jetons sont propres à l’exercice. Les identifiants de la pile Compose sont locaux. La migration initiale est appliquée avant le démarrage de l’API, tandis que les sondes séparent le fonctionnement du processus et l’accès à PostgreSQL.
