const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { db, request, create, pay, durable, totals, overlap, withBlockedPayments } = require('./support.cjs');

const gateway = process.env.API_GATEWAY_URL;
const proxy = process.env.PG_PROXY_CONTROL;
after(() => db.end());

test('PAY-L follows public locations through the gateway for creation, payment, replay and refusal', async () => {
  const account = await request('/v1/users', { method: 'POST', body: { initialBalance: '100000' }, url: gateway });
  assert.equal(account.status, 201);
  assert.equal(account.headers.get('cache-control'), 'no-store');
  const user = account.body;
  const origin = new URL(gateway).origin;
  const balancePath = account.headers.get('location');
  assert.equal(balancePath, '/api/v1/users/' + user.id + '/balance');
  assert.equal((await request(balancePath, { token: user.token, url: origin })).body.balance, '100000');

  for (const [amount, key, status] of [
    ['30000', 'public-payment', 201], ['30000', 'public-payment', 200], ['80000', 'public-refusal', 422],
  ]) {
    const result = await pay(user, amount, key, gateway);
    assert.equal(result.status, status);
    const payment = result.body.payment ?? result.body;
    const location = result.headers.get('location');
    assert.equal(location, '/api/v1/payments/' + payment.reference);
    const detail = await request(location, { token: user.token, url: origin });
    assert.deepEqual(detail.body, payment);
    assert.equal(detail.headers.get('cache-control'), 'no-store');
    const rewritten = await request('/gateway?__digitwace_path=v1/payments/' + payment.reference,
      { token: user.token, url: gateway });
    assert.deepEqual(rewritten.body, payment);
  }
  assert.deepEqual(await durable(user), totals('70000', 1, 1));
  const other = await create('0');
  const rejected = await pay(user, '80000', 'public-refusal', gateway);
  assert.equal((await request(rejected.headers.get('location'), { token: other.token, url: origin })).status, 404);
});

test('PAY-C3 recovers when PostgreSQL commits but the acknowledgment never reaches the API', async () => {
  const user = await create('100000');
  const arm = await fetch(proxy, { method: 'POST', signal: AbortSignal.timeout(2000) });
  assert.equal(await arm.text(), 'armed');
  const response = await pay(user, '30000', 'lost-commit-ack', gateway);
  assert.equal(response.status, 500);
  assert.equal(response.body.error.code, 'INTERNAL_ERROR');
  const confirmation = await fetch(proxy, { signal: AbortSignal.timeout(2000) });
  assert.equal(await confirmation.text(), 'dropped', 'the proxy must observe and drop COMMIT acknowledgment');
  const { rows: [committed] } = await db.query('SELECT reference FROM "Payment" WHERE "userId" = $1', [user.id]);
  assert.ok(committed, 'commit must already have persisted on PostgreSQL');
  assert.deepEqual(await durable(user), totals('70000', 1, 0));
  const replay = await pay(user, '30000', 'lost-commit-ack', gateway);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.reference, committed.reference);
  assert.deepEqual(await durable(user), totals('70000', 1, 0));
});

test('PAY-D6 deduplicates two in-flight requests on different API processes', async () => {
  const user = await create('100000');
  const direct = () => pay(user, '30000', 'shared-key');
  const proxied = () => pay(user, '30000', 'shared-key', gateway);
  const results = await overlap(user, direct, proxied);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 201]);
  assert.deepEqual(results[0].body, results[1].body);
  assert.deepEqual(await durable(user), totals('70000', 1, 0));
});

test('PAY-D7 recovers from a saturated connection pool and preserves independent work', async () => {
  const user = await create('100');
  const other = await create('100');
  // The pinned node-postgres pool defaults to ten connections in the API.
  const keys = Array.from({ length: 10 }, (_, index) => 'pool-' + index);
  const first = await withBlockedPayments(user, keys.map(key => () => pay(user, '1', key)), async () => {
    const [ready, independent] = await Promise.all([
      request('/health/ready'),
      pay(other, '1', 'other-process-while-saturated', gateway),
    ]);
    assert.equal(ready.status, 503, 'the saturated instance cannot get a database connection for readiness');
    assert.equal(independent.status, 201);
    assert.deepEqual(await durable(user), totals('100', 0, 0));
  });
  assert.ok(first.every(result => result.status === 201 || result.status === 500));
  for (const key of keys) {
    assert.ok([200, 201].includes((await pay(user, '1', key)).status));
  }
  assert.equal((await request('/health/ready')).status, 200);
  assert.deepEqual(await durable(user), totals('90', 10, 0));
  assert.deepEqual(await durable(other), totals('99', 1, 0));
});
