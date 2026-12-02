const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { after, test } = require('node:test');
const { Pool } = require('pg');

const base = process.env.API_URL;
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 2000,
  statement_timeout: 6000,
});
after(() => db.end());

async function request(path, { method = 'GET', token, key, body } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (key !== undefined) headers['idempotency-key'] = key;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(base + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(9000),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function create(balance) {
  const response = await request('/v1/users', { method: 'POST', body: { initialBalance: balance } });
  assert.equal(response.status, 201, 'create user');
  assert.equal(response.body.balance, balance);
  assert.equal(response.body.currency, 'XAF');
  assert.equal(response.headers.get('location'), `/v1/users/${response.body.id}/balance`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.body;
}

function paymentsPath(user) {
  return `/v1/users/${user.id}/payments`;
}

function pay(user, amount, key = randomUUID()) {
  return request(paymentsPath(user), { method: 'POST', token: user.token, key, body: { amount } });
}

function history(user, query = '') {
  return request(paymentsPath(user) + query, { token: user.token });
}

async function balance(user) {
  const result = await request(`/v1/users/${user.id}/balance`, { token: user.token });
  assert.equal(result.status, 200);
  assert.equal(result.body.currency, 'XAF');
  assert.equal(result.body.userId, user.id);
  return result.body.balance;
}

async function durable(user) {
  const { rows } = await db.query(`
    SELECT u.balance::text, count(p.reference)::int AS "count",
           count(p.reference) FILTER (WHERE p.status = 'SUCCEEDED')::int AS succeeded,
           count(p.reference) FILTER (WHERE p.status = 'REJECTED')::int AS rejected
    FROM "User" u LEFT JOIN "Payment" p ON p."userId" = u.id
    WHERE u.id = $1 GROUP BY u.id
  `, [user.id]);
  return rows[0];
}

function totals(balance, succeeded, rejected) {
  return { balance, count: succeeded + rejected, succeeded, rejected };
}

async function overlap(user, ...start) {
  const gate = await db.connect();
  const awaited = [];
  try {
    await gate.query('BEGIN');
    const { rows: [root] } = await gate.query('SELECT pg_backend_pid() AS pid');
    await gate.query('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', [user.id]);
    for (const submit of start) {
      const response = submit();
      // Observe rejections immediately while the database barrier is still open.
      response.catch(() => {});
      awaited.push(response);
    }
    const until = performance.now() + 3500;
    let blocked = 0;
    while (performance.now() < until) {
      const { rows: [state] } = await db.query(`
        WITH RECURSIVE waiters(pid) AS (
          SELECT $1::int UNION
          SELECT a.pid FROM pg_stat_activity a
          JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
          WHERE a.datname = current_database()
        ) SELECT count(*)::int - 1 AS blocked FROM waiters
      `, [root.pid]);
      blocked = state.blocked;
      if (blocked === start.length) break;
      await delay(25);
    }
    assert.equal(blocked, start.length, 'both independent database connections reached the account lock');
  } finally {
    try {
      await gate.query('ROLLBACK');
    } finally {
      gate.release();
      await Promise.allSettled(awaited);
    }
  }
  return Promise.all(awaited);
}

test('HEALTH runtime is ready after the deployment migration', async () => {
  assert.deepEqual((await request('/health/live')).body, { status: 'up' });
  assert.equal((await request('/health/ready')).status, 200);
  const { rows } = await db.query('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL');
  assert.deepEqual(rows, [{ migration_name: '20261202000000_initial' }]);
});

test('PAY-A debits once and exposes the durable payment through both reads', async () => {
  const user = await create('100000');
  const payment = await pay(user, '30000');
  assert.equal(payment.status, 201);
  assert.deepEqual(payment.body, {
    reference: payment.body.reference, userId: user.id, amount: '30000',
    currency: 'XAF', status: 'SUCCEEDED', createdAt: new Date(payment.body.createdAt).toISOString(),
  });
  const location = `/v1/payments/${payment.body.reference}`;
  assert.equal(payment.headers.get('location'), location);
  const detail = await request(location, { token: user.token });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body, payment.body);
  assert.equal(await balance(user), '70000');
  assert.deepEqual((await history(user)).body, { payments: [payment.body], nextCursor: null });
  assert.deepEqual(await durable(user), totals('70000', 1, 0));
});

test('PAY-B persists an insufficient-funds decision and accepts the exact available balance', async () => {
  const user = await create('20000');
  const rejected = await pay(user, '35000', 'insufficient');
  assert.equal(rejected.status, 422);
  assert.equal(rejected.body.error.code, 'INSUFFICIENT_FUNDS');
  const payment = rejected.body.payment;
  assert.equal(payment.status, 'REJECTED');
  assert.equal(payment.userId, user.id);
  assert.equal(payment.amount, '35000');
  assert.ok(payment.reference);
  assert.deepEqual((await request(`/v1/payments/${payment.reference}`, { token: user.token })).body, payment);
  assert.deepEqual((await history(user)).body.payments, [payment]);
  const replay = await pay(user, '35000', 'insufficient');
  assert.equal(replay.status, 422);
  assert.deepEqual(replay.body, rejected.body);
  assert.deepEqual(await durable(user), totals('20000', 0, 1));
  assert.equal((await pay(user, '20000')).status, 201);
  assert.equal(await balance(user), '0');
  assert.deepEqual(await durable(user), totals('0', 1, 1));
});

test('PAY-C replays the committed result even when the current balance is too low', async () => {
  const firstUser = await create('100000');
  const secondUser = await create('90000');
  const initial = await pay(firstUser, '80000', 'shared-key');
  assert.equal(initial.status, 201);
  const replay = await pay(firstUser, '80000', 'shared-key');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, initial.body);
  const conflict = await pay(firstUser, '10000', 'shared-key');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  const independent = await pay(secondUser, '80000', 'shared-key');
  assert.equal(independent.status, 201);
  assert.notEqual(independent.body.reference, initial.body.reference);
  assert.deepEqual(await durable(firstUser), totals('20000', 1, 0));
  assert.deepEqual(await durable(secondUser), totals('10000', 1, 0));
});

test('PAY-C2 recovers the committed payment when the client discards the response body', async () => {
  const user = await create('50000');
  const key = 'missing-response-body';
  const response = await fetch(base + paymentsPath(user), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${user.token}`, 'idempotency-key': key, 'content-type': 'application/json',
    },
    body: '{"amount":"35000"}',
    signal: AbortSignal.timeout(9000),
  });
  assert.equal(response.status, 201);
  await response.body.cancel();
  assert.deepEqual(await durable(user), totals('15000', 1, 0));

  const replay = await pay(user, '35000', key);
  assert.equal(replay.status, 200);
  const { rows } = await db.query('SELECT reference FROM "Payment" WHERE "userId" = $1', [user.id]);
  assert.deepEqual(rows, [{ reference: replay.body.reference }]);
  assert.deepEqual(await durable(user), totals('15000', 1, 0));
});

test('PAY-D1 serializes two payments whose sum exceeds the balance', async () => {
  const user = await create('100000');
  const results = await overlap(user, () => pay(user, '80000'), () => pay(user, '50000'));
  assert.deepEqual(results.map(result => result.status).sort(), [201, 422]);
  const success = results.find(result => result.status === 201).body;
  const failure = results.find(result => result.status === 422).body.payment;
  assert.notEqual(success.reference, failure.reference);
  const expected = (100000n - BigInt(success.amount)).toString();
  assert.equal(await balance(user), expected);
  assert.deepEqual(await durable(user), totals(expected, 1, 1));
});

test('PAY-D2 serializes concurrent submissions of the same key', async () => {
  const user = await create('100000');
  const results = await overlap(user, () => pay(user, '40000', 'repeat'), () => pay(user, '40000', 'repeat'));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 201]);
  assert.deepEqual(results[0].body, results[1].body);
  assert.deepEqual(await durable(user), totals('60000', 1, 0));
});

test('PAY-E rolls back a verified debit when payment insertion fails, then permits retry', async () => {
  const user = await create('100000');
  try {
    await db.query(`
      CREATE SEQUENCE e2e_debit_seen;
      CREATE FUNCTION e2e_interrupt_payment() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.amount = 12345 THEN
          IF (SELECT balance FROM "User" WHERE id = NEW."userId") = 87655 THEN
            PERFORM nextval('e2e_debit_seen');
          END IF;
          RAISE EXCEPTION 'synthetic insert failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER e2e_interrupt_payment BEFORE INSERT ON "Payment"
      FOR EACH ROW EXECUTE FUNCTION e2e_interrupt_payment();
    `);
    const result = await pay(user, '12345', 'retry');
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
    const marker = await db.query('SELECT is_called FROM e2e_debit_seen');
    assert.equal(marker.rows[0].is_called, true, 'the database observed the debit before rejecting insertion');
    assert.deepEqual(await durable(user), totals('100000', 0, 0), 'debit and payment must roll back together');
    assert.deepEqual((await history(user)).body.payments, []);
  } finally {
    await db.query(`
      DROP TRIGGER IF EXISTS e2e_interrupt_payment ON "Payment";
      DROP FUNCTION IF EXISTS e2e_interrupt_payment();
      DROP SEQUENCE IF EXISTS e2e_debit_seen;
    `);
  }
  const retried = await pay(user, '12345', 'retry');
  assert.equal(retried.status, 201);
  assert.deepEqual(await durable(user), totals('87655', 1, 0));
});

test('PAY-F authenticates the bearer and scopes all protected endpoints', async () => {
  const owner = await create('99999');
  const other = await create('0');
  const { body: payment } = await pay(owner, '9999');
  const resource = `/v1/payments/${payment.reference}`;
  const balancePath = `/v1/users/${owner.id}/balance`;
  for (const path of [resource, balancePath, paymentsPath(owner)]) {
    const unauthorized = await request(path);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await request(path, { token: 'Z'.repeat(43) })).status, 401);
    assert.equal((await request(path, { token: other.token })).status, 404);
  }
  const spoofed = await pay({ id: owner.id, token: other.token }, '1');
  assert.equal(spoofed.status, 404);
  assert.equal((await request(`/v1/payments/${randomUUID()}`, { token: owner.token })).status, 404);
  assert.equal((await request('/v1/payments/invalid', { token: owner.token })).status, 400);
  const { rows: [account] } = await db.query('SELECT "tokenHash" FROM "User" WHERE id = $1', [owner.id]);
  assert.equal(account.tokenHash, createHash('sha256').update(owner.token).digest('hex'));
  assert.deepEqual(await durable(owner), totals('90000', 1, 0));
  assert.deepEqual(await durable(other), totals('0', 0, 0));
});

test('PAY-G validates the HTTP envelope and preserves values beyond Number precision', async () => {
  const user = await create('9223372036854775807');
  const path = paymentsPath(user);
  for (const body of [{ amount: '0' }, { amount: 1 }, { amount: '1.5' }, { amount: '9223372036854775808' },
    { amount: '01' }, { amount: '1', userId: user.id }, {}, [], null]) {
    assert.equal((await request(path, { method: 'POST', token: user.token, key: 'g', body })).status, 400);
  }
  for (const key of [undefined, 'a,b', 'x'.repeat(129)]) {
    assert.equal((await request(path, { method: 'POST', token: user.token, key, body: { amount: '1' } })).status, 400);
  }
  const badCreation = await request('/v1/users', { method: 'POST', body: { initialBalance: '-1' } });
  assert.equal(badCreation.status, 400);
  const oversized = await request(path, {
    method: 'POST', token: user.token, key: 'oversize', body: { amount: '1'.repeat(17000) },
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error.code, 'PAYLOAD_TOO_LARGE');
  const malformed = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${user.token}` },
    body: '{"amount":',
    signal: AbortSignal.timeout(9000),
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'BAD_REQUEST');
  assert.deepEqual(await durable(user), totals('9223372036854775807', 0, 0));
  const result = await pay(user, '9007199254740993');
  assert.equal(result.status, 201);
  assert.equal(result.body.amount, '9007199254740993');
  const expected = (9223372036854775807n - 9007199254740993n).toString();
  assert.equal(await balance(user), expected);
  assert.deepEqual(await durable(user), totals(expected, 1, 0));
});

test('PAY-H paginates in stable descending order and keeps cursors account-scoped', async () => {
  const user = await create('10');
  const other = await create('1');
  assert.deepEqual((await history(user)).body, { payments: [], nextCursor: null });
  const first = (await pay(user, '1')).body;
  const second = (await pay(user, '2')).body;
  const foreign = (await pay(other, '1')).body;
  await db.query('UPDATE "Payment" SET "createdAt" = $2 WHERE "userId" = $1', [user.id, first.createdAt]);
  const order = [first.reference, second.reference].sort().reverse();
  const page = await history(user, '?limit=1');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.payments.map(payment => payment.reference), [order[0]]);
  assert.equal(page.body.nextCursor, order[0]);
  const next = await history(user, `?limit=1&cursor=${page.body.nextCursor}`);
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.payments.map(payment => payment.reference), [order[1]]);
  assert.equal(next.body.nextCursor, null);
  for (const query of ['?limit=0', '?limit=101', '?limit=1&limit=2', '?limit=1e1', '?cursor=invalid']) {
    assert.equal((await history(user, query)).status, 400);
  }
  assert.equal((await history(user, '?limit=100')).status, 200);
  assert.equal((await history(user, `?cursor=${foreign.reference}`)).status, 404);
  assert.equal((await history(user, `?cursor=${randomUUID()}`)).status, 404);
});

test('PAY-I PostgreSQL enforces ownership, uniqueness and monetary bounds', async () => {
  const user = await create('10');
  const result = await pay(user, '2', 'database-constraint');
  assert.equal(result.status, 201);
  const reference = result.body.reference;
  const insert = (ref, owner, key, amount) => db.query(`
    INSERT INTO "Payment" (reference, "userId", "idempotencyKey", amount, status)
    VALUES ($1, $2, $3, $4, 'SUCCEEDED')
  `, [ref, owner, key, amount]);
  await assert.rejects(db.query('UPDATE "User" SET balance = -1 WHERE id = $1', [user.id]), { code: '23514' });
  await assert.rejects(insert(randomUUID(), user.id, 'zero', '0'), { code: '23514' });
  await assert.rejects(insert(randomUUID(), user.id, 'negative', '-1'), { code: '23514' });
  await assert.rejects(insert(reference, user.id, 'duplicate-reference', '1'), { code: '23505' });
  await assert.rejects(insert(randomUUID(), user.id, 'database-constraint', '1'), { code: '23505' });
  await assert.rejects(insert(randomUUID(), randomUUID(), 'unknown-user', '1'), { code: '23503' });
  assert.deepEqual(await durable(user), totals('8', 1, 0));
});
