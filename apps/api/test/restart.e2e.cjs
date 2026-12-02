const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Pool } = require('pg');

const base = process.env.API_URL;
const idempotencyKey = 'process-restart';
const amount = '30000';

async function request(path, { user, body, key } = {}) {
  const headers = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (body) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers, body: JSON.stringify(body), signal: AbortSignal.timeout(9000),
  });
  return { status: response.status, data: await response.json() };
}

async function pay(user) {
  return request(`/v1/users/${user.id}/payments`, { user, body: { amount }, key: idempotencyKey });
}

async function seed() {
  const { status, data: user } = await request('/v1/users', { body: { initialBalance: '100000' } });
  assert.equal(status, 201);
  const { status: paymentStatus, data: payment } = await pay(user);
  assert.equal(paymentStatus, 201);
  // The harness captures this fixture without printing it and passes it through stdin.
  process.stdout.write(JSON.stringify({ user, payment }));
}

async function verify() {
  const { user, payment } = JSON.parse(readFileSync(0, 'utf8'));
  const replay = await pay(user);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, payment);
  const detail = await request(`/v1/payments/${payment.reference}`, { user });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data, payment);
  const balance = await request(`/v1/users/${user.id}/balance`, { user });
  assert.equal(balance.status, 200);
  assert.equal(balance.data.balance, '70000');

  const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2000,
    statement_timeout: 6000,
  });
  try {
    const { rows } = await db.query(`
      SELECT u.balance::text, p.reference, p.amount::text, p.status
      FROM "User" u LEFT JOIN "Payment" p ON p."userId" = u.id WHERE u.id = $1
    `, [user.id]);
    assert.deepEqual(rows, [{ balance: '70000', reference: payment.reference, amount, status: 'SUCCEEDED' }]);
  } finally {
    await db.end();
  }
  process.stdout.write('PAY-K process restart preserved one payment and one debit\n');
}

const command = { seed, verify }[process.argv[2]];
assert.equal(typeof command, 'function');
void command().catch(error => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
