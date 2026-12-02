import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const api = 'apps/api';
const service = `${api}/src/payment.service.ts`;
const migration = `${api}/prisma/migrations/20261202000000_initial/migration.sql`;
const reports = join(root, api, 'reports', 'docker-mutations');
const workspaces = join(root, '.artifacts');

const mutations = [
  [
    'split-wallet-snapshot', 'DIST-S', `${api}/src/database.ts`,
    'Prisma.TransactionIsolationLevel.RepeatableRead', 'Prisma.TransactionIsolationLevel.ReadCommitted',
    /payments: \[/,
  ],
  ['skip-debit', 'PAY-A', service, 'decrement: amount', 'decrement: 0n', /70000/],
  ['reject-exact-balance', 'PAY-B', service, 'account.balance >= amount', 'account.balance > amount', /422 !== 201/],
  ['ignore-reused-amount', 'PAY-C', service, 'existing.amount !== amount', 'false', /200 !== 409/],
  ['remove-account-lock', 'PAY-D1', service, '::uuid FOR UPDATE', '::uuid', /\+\s+500/],
  [
    'lock-unrelated-accounts', 'PAY-D4', service,
    '::uuid FOR UPDATE',
    '::uuid OR id IS NOT NULL FOR UPDATE',
    /independent account must commit while the first waits/,
  ],
  [
    'skip-transaction', 'PAY-E', service,
    'return this.database.$transaction(operation, {\n      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,\n    });',
    'return operation(this.database);',
    /debit and payment must roll back together/,
  ],
  ['allow-cross-account-detail', 'PAY-F', service, 'where: { userId, reference }', 'where: { reference }', /200 !== 404/],
  [
    'use-position-based-pagination', 'PAY-H2', service,
    `        ...(position && {
          OR: [
            { createdAt: { lt: position.createdAt } },
            { createdAt: position.createdAt, reference: { lt: position.reference } },
          ],
        }),
      },`,
    '      },\n      skip: position ? limit : 0,',
    /continuation must not repeat an already displayed payment/,
  ],
  [
    'allow-negative-balance', 'PAY-I', migration,
    '"balance" BIGINT NOT NULL,\n    CONSTRAINT "User_balance_nonnegative" CHECK ("balance" >= 0)',
    '"balance" BIGINT NOT NULL',
    /Missing expected rejection/,
  ],
  [
    'allow-duplicate-key', 'PAY-I', migration,
    'CREATE UNIQUE INDEX "Payment_userId_idempotencyKey_key" ON "Payment"("userId", "idempotencyKey");\n',
    '',
    /Missing expected rejection/,
  ],
  [
    'omit-hosted-location-prefix', 'PAY-L', 'api/gateway.js',
    "createApp('/api')", 'createApp()', /\/api\/v1\/users\//,
  ],
  [
    'ignore-account-creation-conflict', 'ACC-A', `${api}/src/account.service.ts`,
    'account.creationBalance !== balance', 'false', /200 !== 409/,
  ],
  [
    'allow-noncanonical-creation-credential', 'ACC-B', `${api}/src/account.guard.ts`,
    "token && Buffer.from(token, 'base64url').toString('base64url') === token", 'token', /201 !== 400/,
  ],
];

const files = [
  '.dockerignore', 'api/gateway.js', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml',
  ...['package.json', 'tsconfig.json', 'prisma.config.ts', 'Dockerfile',
    'compose.yaml', 'compose.test.yaml', 'ci/e2e.sh'].map(file => `${api}/${file}`),
];

await mkdir(reports, { recursive: true });
await mkdir(workspaces, { recursive: true });

let killed = 0;
for (const [name, scenario, path, before, after, assertion] of mutations) {
  const workspace = await mkdtemp(join(workspaces, 'mutation-'));
  try {
    for (const file of files) {
      const target = join(workspace, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(root, file), target);
    }
    for (const directory of ['src', 'prisma', 'test']) {
      await cp(join(root, api, directory), join(workspace, api, directory), {
        recursive: true,
        filter: source => source !== join(root, api, 'src', 'generated'),
      });
    }
    const target = join(workspace, path);
    const source = await readFile(target, 'utf8');
    if (source.split(before).length !== 2) throw new Error(`Mutation site changed for ${name}`);
    await writeFile(target, source.replace(before, () => after));

    const run = spawnSync('bash', ['ci/e2e.sh', `^${scenario} `], {
      cwd: join(workspace, api),
      env: { ...process.env, E2E_EXTENDED: scenario === 'PAY-L' ? '1' : '' },
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    });
    if (run.error) throw run.error;
    const output = run.stdout + run.stderr;
    const report = join(reports, `${name}.log`);
    await writeFile(report, output);

    const failedScenario = output.match(new RegExp(`not ok \\d+ - ${scenario} [^\\n]+\\n([\\s\\S]*?)^  \\.\\.\\.`, 'm'));
    const cleaned = output.includes('Removed isolated E2E resources');
    if (run.status === 1 && cleaned && failedScenario?.[0].includes('ERR_ASSERTION')
      && assertion.test(failedScenario[0]) && output.includes('E2E verify exit status 1')) {
      killed++;
      process.stdout.write(`Killed ${name} with ${scenario}\n`);
    } else {
      const outcome = run.status === 0 ? 'Survived' : 'Invalid mutation run';
      process.stderr.write(`${outcome}: ${name}. See ${report}\n`);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

process.stdout.write(`Targeted Docker mutations killed: ${killed}/${mutations.length}\n`);
if (killed !== mutations.length) process.exitCode = 1;
