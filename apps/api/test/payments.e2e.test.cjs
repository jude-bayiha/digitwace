const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { after, test } = require('node:test');

const {
  base, db, request, create, paymentsPath, pay, history, balance, durable, totals, overlap, waitForBlockedSessions,
} = require('./support.cjs');
after(() => db.end());

test('HEALTH runtime is ready after the deployment migration', async () => {
  assert.deepEqual((await request('/health/live')).body, { status: 'up' });
  assert.equal((await request('/health/ready')).status, 200);
  const { rows } = await db.query('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL ORDER BY migration_name');
  assert.deepEqual(rows.map(row => row.migration_name), [
    '20261202000000_initial', '20261202000100_replayable_account_creation',
  ]);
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

test('PAY-D3 resolves concurrent different amounts sharing the same key', async () => {
  const user = await create('100000');
  const key = 'competing-intents';
  const responses = await overlap(user, () => pay(user, '30000', key), () => pay(user, '50000', key));
  assert.deepEqual(responses.map(result => result.status).sort(), [201, 409]);
  const winner = responses.find(result => result.status === 201);
  const conflict = responses.find(result => result.status === 409);
  assert.equal(winner.body.amount, winner === responses[0] ? '30000' : '50000');
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  const replay = await pay(user, winner.body.amount, key);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, winner.body);
  assert.deepEqual((await history(user)).body.payments, [winner.body]);
  assert.deepEqual(await durable(user), totals((100000n - BigInt(winner.body.amount)).toString(), 1, 0));
});

test('PAY-D4 lets another account commit while a payment waits on a row lock', async () => {
  const blocked = await create('100000');
  const independent = await create('100000');
  const gate = await db.connect();
  const key = 'account-scoped-work';
  let pending;
  let finished = false;
  try {
    await gate.query('BEGIN');
    const { rows: [root] } = await gate.query('SELECT pg_backend_pid() AS pid');
    await gate.query('SELECT id FROM "User" WHERE id = $1 FOR UPDATE', [blocked.id]);
    pending = pay(blocked, '30000', key);
    void pending.then(() => { finished = true; }, () => { finished = true; });
    await waitForBlockedSessions(root.pid, 1);
    const message = 'independent account must commit while the first waits';
    const paid = await pay(independent, '10000', key).catch(error => assert.fail(`${message}: ${error.message}`));
    assert.equal(paid.status, 201, message);
    assert.equal(finished, false, message);
    assert.deepEqual(await durable(independent), totals('90000', 1, 0));
    assert.deepEqual(await durable(blocked), totals('100000', 0, 0));
  } finally {
    try {
      await gate.query('ROLLBACK');
    } finally {
      gate.release();
    }
    if (pending) await Promise.allSettled([pending]);
  }
  assert.equal((await pending).status, 201);
  assert.deepEqual(await durable(blocked), totals('70000', 1, 0));
});

test('PAY-E2 hides both uncommitted writes and rolls both back on commit failure', async () => {
  const user = await create('100000');
  const lock = 49217;
  const gate = await db.connect();
  let pending;
  try {
    await db.query(`
      CREATE SEQUENCE e2e_commit_seen;
      CREATE FUNCTION e2e_interrupt_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.amount = 23456 THEN
          IF (SELECT balance FROM "User" WHERE id = NEW."userId") = 76544
            AND EXISTS (SELECT FROM "Payment" WHERE reference = NEW.reference AND status = 'SUCCEEDED') THEN
            PERFORM nextval('e2e_commit_seen');
          END IF;
          PERFORM pg_advisory_xact_lock(49217);
          RAISE EXCEPTION 'synthetic deferred commit failure';
        END IF;
        RETURN NULL;
      END;
      $$;
      CREATE CONSTRAINT TRIGGER e2e_interrupt_commit AFTER INSERT ON "Payment"
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION e2e_interrupt_commit();
    `);
    await gate.query('BEGIN');
    await gate.query('SELECT pg_advisory_xact_lock($1::bigint)', [lock]);
    const { rows: [root] } = await gate.query('SELECT pg_backend_pid() AS pid');
    pending = pay(user, '23456', 'commit-retry');
    void pending.catch(() => {});
    await waitForBlockedSessions(root.pid, 1);
    const { rows: [marker] } = await db.query('SELECT is_called FROM e2e_commit_seen');
    assert.equal(marker.is_called, true, 'the deferred trigger saw both tentative writes');
    assert.equal(await balance(user), '100000');
    assert.deepEqual((await history(user)).body, { payments: [], nextCursor: null });
    assert.deepEqual(await durable(user), totals('100000', 0, 0));

    await gate.query('COMMIT');
    const completed = await pending;
    assert.equal(completed.status, 500);
    assert.equal(completed.body.error.code, 'INTERNAL_ERROR');
    assert.deepEqual(await durable(user), totals('100000', 0, 0), 'failed commit must discard both writes');
  } finally {
    try {
      await gate.query('ROLLBACK');
      if (pending) await Promise.allSettled([pending]);
      await db.query(`
        DROP TRIGGER IF EXISTS e2e_interrupt_commit ON "Payment";
        DROP FUNCTION IF EXISTS e2e_interrupt_commit();
        DROP SEQUENCE IF EXISTS e2e_commit_seen;
      `);
    } finally {
      gate.release();
    }
  }
  const retry = await pay(user, '23456', 'commit-retry');
  assert.equal(retry.status, 201);
  assert.equal((await pay(user, '23456', 'commit-retry')).body.reference, retry.body.reference);
  assert.deepEqual(await durable(user), totals('76544', 1, 0));
});

test('PAY-H2 keeps subsequent pages stable when a newer payment arrives', async () => {
  const user = await create('100');
  const before = [];
  for (const amount of ['1', '2', '3']) {
    const payment = await pay(user, amount);
    assert.equal(payment.status, 201);
    before.push(payment.body.reference);
    await db.query('UPDATE "Payment" SET "createdAt" = $2 WHERE reference = $1',
      [payment.body.reference, `2026-01-0${amount}T00:00:00Z`]);
  }
  const first = await history(user, '?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.payments.map(payment => payment.reference), [before[2], before[1]]);
  const newer = await pay(user, '4');
  assert.equal(newer.status, 201);
  await db.query('UPDATE "Payment" SET "createdAt" = $2 WHERE reference = $1',
    [newer.body.reference, '2026-01-04T00:00:00Z']);
  const next = await history(user, `?limit=2&cursor=${first.body.nextCursor}`);
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.payments.map(payment => payment.reference), [before[0]],
    'continuation must not repeat an already displayed payment');
  assert.equal(next.body.nextCursor, null);
  const refreshed = await history(user, '?limit=2');
  assert.equal(refreshed.body.payments[0].reference, newer.body.reference);
  assert.deepEqual(await durable(user), totals('90', 4, 0));
});

test('PAY-J reconciles a seeded sequence of payments with an independent ledger model', async () => {
  const accounts = await Promise.all(['180', '95', '0'].map(create));
  const models = accounts.map(account => ({ remaining: BigInt(account.balance), payments: new Map() }));
  let seed = 0x1a2b3c4d;
  function pick(limit) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % limit;
  }
  const observed = new Set();
  const references = new Set();
  for (let index = 0; index < 84; index++) {
    const accountIndex = pick(accounts.length);
    const model = models[accountIndex];
    const key = `case-${pick(14)}`;
    const existing = model.payments.get(key);
    const amount = existing && pick(2) === 0 ? existing.amount : BigInt(pick(65) + 1).toString();
    const result = await pay(accounts[accountIndex], amount, key);
    observed.add(result.status);
    if (existing) {
      if (existing.amount !== amount) {
        assert.equal(result.status, 409, `step ${index}`);
      } else {
        assert.equal(result.status, existing.status === 'SUCCEEDED' ? 200 : 422, `step ${index}`);
        assert.deepEqual(result.body.payment ?? result.body, existing);
      }
    } else {
      const succeeds = BigInt(amount) <= model.remaining;
      assert.equal(result.status, succeeds ? 201 : 422, `step ${index}`);
      const payment = succeeds ? result.body : result.body.payment;
      assert.equal(payment.status, succeeds ? 'SUCCEEDED' : 'REJECTED');
      assert.equal(payment.amount, amount);
      assert.equal(payment.userId, accounts[accountIndex].id);
      assert.equal(references.has(payment.reference), false);
      references.add(payment.reference);
      model.payments.set(key, payment);
      if (succeeds) model.remaining -= BigInt(amount);
    }
    assert.equal(await balance(accounts[accountIndex]), model.remaining.toString(), `step ${index}: balance`);
  }

  assert.deepEqual([...observed].sort(), [200, 201, 409, 422]);
  for (const [index, account] of accounts.entries()) {
    const model = models[index];
    const { rows } = await db.query(`
      SELECT p."idempotencyKey" AS key, reference, status, amount::text
      FROM "Payment" p WHERE p."userId" = $1
    `, [account.id]);
    assert.deepEqual(new Map(rows.map(({ key, ...payment }) => [key, payment])),
      new Map([...model.payments].map(([key, { reference, status, amount }]) => [key, { reference, status, amount }])));
  }
});

test('PAY-D5 commits both overlapping debits that exactly cover the balance', async () => {
  const user = await create('100000');
  const results = await overlap(user, () => pay(user, '60000'), () => pay(user, '40000'));
  assert.deepEqual(results.map(result => result.status), [201, 201]);
  assert.notEqual(results[0].body.reference, results[1].body.reference);
  assert.deepEqual(await durable(user), totals('0', 2, 0));
});

test('PAY-D8 persists a single refusal for two overlapping submissions', async () => {
  const user = await create('0');
  const results = await overlap(user, () => pay(user, '1', 'refused'), () => pay(user, '1', 'refused'));
  assert.deepEqual(results.map(result => result.status), [422, 422]);
  assert.deepEqual(results[0].body, results[1].body);
  assert.deepEqual(await durable(user), totals('0', 0, 1));
});

test('PAY-M keeps a payment reference and its contents read-only over HTTP', async () => {
  const user = await create('10');
  const { body: payment } = await pay(user, '1');
  const path = '/v1/payments/' + payment.reference;
  for (const method of ['PATCH', 'PUT', 'DELETE']) {
    const response = await request(path, { method, token: user.token });
    assert.equal(response.status, 404);
  }
  assert.deepEqual((await request(path, { token: user.token })).body, payment);
  assert.deepEqual(await durable(user), totals('9', 1, 0));
});

test('PAY-N debits the largest supported FCFA amount without losing precision', async () => {
  const max = '9223372036854775807';
  const user = await create(max);
  const payment = await pay(user, max, 'exact-max');
  assert.equal(payment.status, 201);
  assert.equal(payment.body.amount, max);
  assert.deepEqual(await durable(user), totals('0', 1, 0));
  assert.deepEqual((await pay(user, max, 'exact-max')).body, payment.body);
});

function initialize(token, initialBalance = '100000') {
  return request('/v1/users', { method: 'POST', token, body: { initialBalance } });
}

test('ACC-A replays a lost account creation and serializes concurrent initializations', async () => {
  const token = randomBytes(32).toString('base64url');
  const first = await fetch(base + '/v1/users', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: '{"initialBalance":"100000"}',
    signal: AbortSignal.timeout(9000),
  });
  assert.equal(first.status, 201);
  await first.body.cancel();
  const recovered = await initialize(token);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.token, token);
  assert.equal(recovered.headers.get('location'), first.headers.get('location'));
  assert.equal((await pay(recovered.body, '30000')).status, 201);
  assert.deepEqual((await initialize(token)).body, recovered.body);
  assert.equal((await initialize(token, '75000')).status, 409);
  assert.deepEqual(await durable(recovered.body), totals('70000', 1, 0));

  const other = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(other).digest('hex');
  const gate = await db.connect();
  const pending = [];
  try {
    await gate.query('BEGIN');
    const { rows: [session] } = await gate.query('SELECT pg_backend_pid() AS pid');
    await gate.query('INSERT INTO "User" (id, "tokenHash", balance, "creationBalance") VALUES ($1, $2, 100000, 100000)',
      [randomUUID(), hash]);
    pending.push(initialize(other), initialize(other));
    for (const attempt of pending) void attempt.catch(() => {});
    await waitForBlockedSessions(session.pid, 2);
  } finally {
    try {
      await gate.query('ROLLBACK');
    } finally {
      gate.release();
      await Promise.allSettled(pending);
    }
  }
  const results = await Promise.all(pending);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 201]);
  assert.deepEqual(results[0].body, results[1].body);
  const { rows: [row] } = await db.query('SELECT count(*)::int AS count FROM "User" WHERE "tokenHash" = $1', [hash]);
  assert.equal(row.count, 1);
});

test('ACC-B rejects invalid initialization credentials and isolates independent accounts', async () => {
  const count = () => db.query('SELECT count(*)::int AS count FROM "User"').then(result => result.rows[0].count);
  const before = await count();
  for (const invalid of ['', 'short', 'A'.repeat(42) + 'B']) {
    assert.equal((await initialize(invalid)).status, 400);
  }
  assert.equal(await count(), before);
  const token = randomBytes(32).toString('base64url');
  const owner = (await initialize(token)).body;
  const other = (await initialize(randomBytes(32).toString('base64url'))).body;
  assert.notEqual(owner.id, other.id);
  const { rows: [row] } = await db.query('SELECT "tokenHash" FROM "User" WHERE id = $1', [owner.id]);
  assert.equal(row.tokenHash, createHash('sha256').update(token).digest('hex'));
  assert.equal((await request('/v1/users/' + owner.id + '/balance', { token: other.token })).status, 404);
  const legacy = await create('100000');
  assert.equal((await initialize(legacy.token)).status, 409);
});

test('ACC-C preserves account credentials, balance and payment replay across the schema migration', async () => {
  const user = { id: '00000000-0000-4000-8000-000000000001', token: 'd'.repeat(42) + 'A' };
  const reference = '00000000-0000-4000-8000-000000000002';
  const replay = await pay(user, '2000', 'legacy-payment');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.reference, reference);
  assert.deepEqual((await history(user)).body.payments, [replay.body]);
  assert.equal((await initialize(user.token, '10000')).status, 409);
  assert.deepEqual(await durable(user), totals('8000', 1, 0));
});

test('PAY-F2 a payment without a bearer cannot debit the account or reserve the key', async () => {
  const owner = await create('100');
  const key = randomUUID();
  const response = await request(paymentsPath(owner), { method: 'POST', key, body: { amount: '25' } });
  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, 'UNAUTHORIZED');
  assert.equal(response.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(await durable(owner), totals('100', 0, 0));
  assert.equal((await pay(owner, '25', key)).status, 201);
  assert.deepEqual(await durable(owner), totals('75', 1, 0));
});

test('PAY-H3 returns every reference exactly once across a full 100-payment page', async () => {
  const user = await create('101');
  const expected = new Set();
  for (let i = 0; i < 101; i++) {
    const payment = await pay(user, '1');
    assert.equal(payment.status, 201);
    expected.add(payment.body.reference);
  }
  assert.equal(expected.size, 101);
  const first = await history(user, '?limit=100');
  assert.equal(first.status, 200);
  assert.equal(first.body.payments.length, 100);
  assert.equal(first.body.nextCursor, first.body.payments.at(-1).reference);
  const last = await history(user, `?limit=100&cursor=${first.body.nextCursor}`);
  assert.equal(last.status, 200);
  assert.equal(last.body.payments.length, 1);
  assert.equal(last.body.nextCursor, null);
  const references = [...first.body.payments, ...last.body.payments].map(payment => payment.reference);
  assert.deepEqual(new Set(references), expected);
});

test('DIST-S wallet balance and history use the same snapshot across a concurrent commit', async () => {
  const user = await create('100');
  const path = '/v1/users/' + user.id + '/wallet?limit=8';
  const read = () => request(path, { token: user.token });
  assert.equal((await request(path)).status, 401);
  const other = await create('0');
  assert.equal((await request(path, { token: other.token })).status, 404);
  const gate = await db.connect();
  let pending;
  try {
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE "Payment" IN ACCESS EXCLUSIVE MODE');
    const { rows: [root] } = await gate.query('SELECT pg_backend_pid() AS pid');
    await gate.query('UPDATE "User" SET balance=75 WHERE id=$1', [user.id]);
    await gate.query(`INSERT INTO "Payment" (reference, "userId", amount, status, "idempotencyKey")
      VALUES ($1,$2,25,'SUCCEEDED','snapshot')`, [randomUUID(), user.id]);
    pending = read();
    pending.catch(() => {});
    await waitForBlockedSessions(root.pid, 1);
    await gate.query('COMMIT');
    const before = await pending;
    assert.equal(before.status, 200);
    assert.deepEqual(before.body, { balance: '100', payments: [], nextCursor: null });
    const after = await read();
    assert.equal(after.body.balance, '75');
    assert.equal(after.body.payments[0].amount, '25');
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
    if (pending) await Promise.allSettled([pending]);
  }
});
