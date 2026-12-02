const assert = require('node:assert/strict');
const { create, pay, request, db } = require('./support.cjs');
const standby = 'http://standby-api:3000';

async function run() {
  const [phase, serialized] = process.argv.slice(2);
  if (phase === 'mixed') {
    const token = require('node:crypto').randomBytes(32).toString('base64url');
    const path = '/v1/users/replayable';
    const options = { method: 'POST', body: { initialBalance: '100' }, token };
    const legacy = 'http://legacy:3000';
    assert.equal((await request(path, { ...options, url: legacy })).status, 404);
    assert.equal((await request(path, { method: 'POST', body: options.body })).status, 400);
    const created = await request(path, options);
    assert.equal(created.status, 201);
    assert.equal((await request(path, { ...options, url: legacy })).status, 404);
    const recovered = await request(path, options);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.id, created.body.id);
    assert.equal((await request(path, { ...options, body: { initialBalance: '99' } })).status, 409);
    const { rows: [count] } = await db.query('SELECT count(*)::int AS total FROM "User"');
    assert.equal(count.total, 1);
    const payment = await pay(created.body, '10', 'mixed-version', legacy);
    assert.equal(payment.status, 201);
    assert.deepEqual((await pay(created.body, '10', 'mixed-version')).body, payment.body);
    return;
  }
  if (phase === 'seed') {
    const user = await create('100');
    const payment = await pay(user, '70', 'before-failover');
    assert.equal(payment.status, 201);
    process.stdout.write(JSON.stringify({ user, reference: payment.body.reference }));
    return;
  }
  const { user, reference } = JSON.parse(serialized);
  if (phase === 'isolated') {
    assert.equal((await request('/health/ready')).status, 503);
    assert.equal((await request('/health/ready', { url: standby })).status, 200);
    return;
  }
  if (phase === 'partition') {
    const second = await pay(user, '1', 'paused-apply');
    assert.equal(second.status, 201);
    return;
  }
  const target = phase === 'restored' ? 'http://restored-api:3000' : standby;
  const read = path => request(path, { url: target, token: user.token });
  if (phase === 'stale' || phase === 'degraded') {
    assert.equal((await read('/health/live')).status, 200);
    assert.equal((await read('/health/ready')).status, 503);
    assert.equal((await read('/v1/payments/' + reference)).status, 503);
    assert.equal((await read('/v1/users/' + user.id + '/balance')).status, 503);
    const createOnThisNode = await request('/v1/users', {
      method: 'POST', body: { initialBalance: '0' }, url: standby,
    });
    assert.equal(createOnThisNode.status, 503);
    return;
  }
  assert.equal((await read('/health/ready')).status, 200);
  assert.equal((await read('/v1/payments/' + reference)).body.amount, '70');
  const replay = await pay(user, '70', 'before-failover', target);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.reference, reference);
  assert.equal((await read('/v1/users/' + user.id + '/balance')).body.balance, '29');
  const history = await read('/v1/users/' + user.id + '/payments');
  assert.equal(history.body.payments.length, 2);
  assert.equal(history.body.payments[1].reference, reference);
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.end());
