# Digitwace

Mini-système de paiement sur solde en FCFA. Le monorepo pnpm contient le portefeuille web React dans `apps/web` et l’API NestJS dans `apps/api`.

**[Ouvrir la démonstration sur Vercel](https://digitwace.vercel.app)**. Créez un compte avec le solde proposé de 100 000 FCFA, puis effectuez un paiement de 30 000 FCFA pour voir le solde passer à 70 000 FCFA. La démonstration utilise des fonds fictifs et s’ouvre sans installation ni connexion à Vercel.

## Installation et démarrage

Prérequis pour la vérification complète. Node.js 22.13+ ou 24, pnpm 10.33.0 et Docker avec le plugin Compose.

```bash
pnpm install --frozen-lockfile
pnpm dev
pnpm dev:web
```

Compose démarre PostgreSQL, applique les migrations Prisma puis expose l’API sur `http://127.0.0.1:3000`. Ouvrez le portefeuille à `http://localhost:5173`. Le serveur web héberge les composants shadcn/ui, Tailwind CSS et la police Red Hat Display. Il transmet les requêtes `/api` à l’API locale.

Si le port 3000 est occupé, lancez `DIGITWACE_PORT=3001 pnpm dev`, puis `DIGITWACE_API_URL=http://127.0.0.1:3001 pnpm dev:web`. Pour servir la compilation du frontend, acheminez `/api/*` vers le serveur NestJS en retirant le préfixe `/api`.

```bash
curl -fsS http://127.0.0.1:3000/health/ready
docker compose --project-name digitwace-dev -f apps/api/compose.yaml -f apps/api/compose.local.yaml down
```

Les données locales restent dans le volume PostgreSQL. Pour configurer un lancement hors Docker, définissez `DATABASE_URL` dans le processus ou dans `apps/api/.env`, puis lancez `pnpm --filter @digitwace/api migrate`, `pnpm build` et `pnpm --filter @digitwace/api start`.

## Tester les fonctionnalités

### Depuis le portefeuille web

Créez un compte avec 100 000 FCFA et envoyez un paiement de 30 000 FCFA. Le solde passe à 70 000 FCFA et la répartition affiche 30 000 FCFA débités. Sélectionnez une ligne de l’historique pour ouvrir son détail en lecture seule. Pour un paiement refusé, la fiche indique le motif du refus. Utilisez la recherche ou `Ctrl+K` (`⌘K` sur Mac) pour saisir une référence. Un paiement interrompu peut être rejoué avec sa clé initiale. Le compte de démonstration est conservé dans l’onglet pendant sa session.

Si la réponse de création du compte se perd, choisissez **Reprendre la création** dans le même onglet. Le portefeuille conserve le jeton et le solde initial avant le premier envoi, même après un rechargement. Si le navigateur empêche cet enregistrement, le portefeuille vous le signale avant tout envoi.

### Depuis l’API

Créez un compte de démonstration avec 100 000 FCFA.

```bash
API=https://digitwace.vercel.app/api
curl -i "$API/v1/users" \
  -H 'Content-Type: application/json' \
  -d '{"initialBalance":"100000"}'
```

Pour lancer les mêmes commandes en local, utilisez `API=http://127.0.0.1:3000`.

La réponse de création fournit un en-tête `Location` vers le solde. Les réponses de paiement, y compris les rejeux et les refus, fournissent un `Location` vers le détail. Suivez le chemin tel quel depuis l’origine avec le jeton du compte. Sur Vercel, il inclut `/api`.

Recopiez `id` et `token` de la réponse. Envoyez un paiement de 30 000 FCFA, puis relancez la même commande. Les réponses sont `201` puis `200`, avec la même référence.

```bash
USER_ID='id retourné'
TOKEN='token retourné'
curl -i "$API/v1/users/$USER_ID/payments" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: test-30000' \
  -H 'Content-Type: application/json' \
  -d '{"amount":"30000"}'

curl -fsS "$API/v1/users/$USER_ID/balance" -H "Authorization: Bearer $TOKEN"
curl -fsS "$API/v1/users/$USER_ID/payments?limit=10" -H "Authorization: Bearer $TOKEN"
REFERENCE='reference retournée'
curl -fsS "$API/v1/payments/$REFERENCE" -H "Authorization: Bearer $TOKEN"
```

Le solde attendu est `"70000"`. Avec une nouvelle clé et un montant de `"80000"`, l’API répond `422` et conserve une opération `REJECTED`. Relancer cette demande retourne le même refus et la même référence. Réutiliser la clé `test-30000` avec un autre montant donne `409`.

Après une coupure ou une erreur serveur, rejouez avec la clé et le montant d’origine. Si le débit avait déjà été validé, vous retrouverez la référence existante.

### Rejouer une création de compte

Pour récupérer une création après une coupure, le client peut fournir dès le premier appel un jeton Bearer généré par un générateur cryptographique. Conservez ce jeton de 32 octets encodé en base64url comme une clé d’accès.

```bash
TOKEN=$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))")
curl -i "$API/v1/users" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"initialBalance":"100000"}'
```

Avec le même jeton et le même solde initial, l’API répond `200` avec l’identifiant et le résultat d’origine. Le solde courant peut avoir évolué. Consultez-le via le `Location`. Avec un autre solde initial et le même jeton, elle répond `409`. Sans en-tête `Authorization`, chaque demande crée un nouveau compte et l’API génère son jeton.

## Contrat de l’API

| Méthode et chemin | Résultat |
| --- | --- |
| `POST /v1/users` | Crée le compte de démonstration à partir de `{"initialBalance":"100000"}`. Réponse `201` avec `id`, `balance`, `currency`, `token`. |
| `GET /v1/users/{id}/balance` | Renvoie `userId`, `balance`, `currency`. |
| `POST /v1/users/{id}/payments` | Reçoit `{"amount":"30000"}` et un en-tête `Idempotency-Key`. Renvoie le paiement ou un refus avec la forme `{ "error": { "code": "...", "message": "..." }, "payment": { ... } }`. |
| `GET /v1/payments/{reference}` | Renvoie le paiement et son état. |
| `GET /v1/users/{id}/payments` | Renvoie `payments` et `nextCursor`. Envoyer `?limit=25&cursor=<nextCursor>` pour la suite. Limite de 1 à 100, avec 25 par défaut. |

Le portefeuille utilise `POST /v1/users/replayable` avec un Bearer obligatoire. Une ancienne API qui ignore cette route retourne `404` et le client conserve le jeton pour le prochain essai. `GET /v1/users/{id}/wallet?limit=8` renvoie le solde et la première page de paiements depuis le même instantané PostgreSQL.

Un paiement contient `reference`, `userId`, `amount`, `currency`, `status` et `createdAt` au format ISO 8601 UTC.

Le jeton Bearer est généré par le serveur ou fourni lors d’une création rejouable. Il est requis pour consulter un compte ou ses paiements et pour effectuer un paiement. Une demande protégée sans jeton valide reçoit `401`. Les ressources d’un autre utilisateur sont invisibles et reçoivent `404`. La base conserve uniquement l’empreinte du jeton.

Les montants sont des chaînes décimales entières de 1 à 19 chiffres, sans signe ni zéro initial. La borne supérieure est `"9223372036854775807"`. Seul le solde initial peut valoir `"0"`. Le code devise est `XAF`. Une clé valide contient de 1 à 128 lettres ASCII, chiffres ou caractères `.`, `_`, `~`, `-`. Le serveur conserve la clé pour les rejeux. Le résultat du paiement est consultable dans l’historique.

## Vérification automatisée

```bash
pnpm test           # Validation et précision
pnpm test:web       # Précision des montants, refus métier et conservation de la clé de rejeu
pnpm test:e2e       # HTTP, PostgreSQL, reprise après panne et passerelle dans Docker
pnpm test:ha        # Réplication PostgreSQL, bascule et coexistence de deux versions réelles
pnpm test:mutation  # Stryker et mutations ciblées sur l’API et le schéma
pnpm verify        # Lint, compilation, types, tests, mutations et audit des dépendances
```

Les tests Docker créent et suppriment leurs propres conteneurs, réseau et volume. Ils utilisent des comptes synthétiques et couvrent entre autres les pertes de réponse, les paiements simultanés sur deux instances, la saturation du pool, l’arrêt de l’API pendant un paiement et l’indisponibilité de PostgreSQL. Un test soumet un paiement sans jeton et vérifie en base que le solde et l’historique restent intacts. Un autre crée 101 paiements et retrouve chaque référence une seule fois sur une première page de 100 paiements puis une dernière page contenant le paiement restant. Les rapports de mutation sont générés dans `apps/api/reports/`.

La dernière campagne a validé 31 tests HTTP, trois scénarios d’arrêt et de redémarrage, 5 tests unitaires API et 8 tests frontend. Elle a détecté 84 mutations, dont 70 avec Stryker et 14 avec Docker.

Voir les [choix techniques](docs/architecture.md) et la [matrice des scénarios et des preuves](docs/testing/payments.md).

## Déploiement Vercel

Le projet Vercel sert le portefeuille et l’API sur le même domaine. Configurez `DATABASE_URL` dans l’environnement de production du projet. Appliquez les migrations avec `pnpm --filter @digitwace/api migrate` en utilisant la connexion PostgreSQL directe.

Après avoir lié le projet Vercel avec `vercel link` et exécuté `pnpm verify`, préparez le build depuis la racine du monorepo.

```bash
stage=$(mktemp -d)
mkdir "$stage/.vercel"
cp .vercel/project.json "$stage/.vercel/"
bash scripts/build-vercel.sh "$stage/.vercel/output"
(cd "$stage" && vercel deploy --prebuilt --prod --skip-domain)
```

Promouvez le déploiement avec `vercel promote URL_DU_DEPLOIEMENT`. Sur le domaine public, vérifiez `/api/health/ready`, puis suivez les en-têtes `Location` de création et de paiement avec le jeton du compte.
