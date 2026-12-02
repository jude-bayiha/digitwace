import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, balanceBreakdown, readSession, saveSession, sendPayment, validateAmount } from '../src/lib/wallet.ts';

function installStorage(t, storage) {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  });
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'sessionStorage', previousStorage);
    else delete globalThis.sessionStorage;
  });
}

test('amount entry preserves exact FCFA values beyond Number precision', () => {
  assert.equal(validateAmount(' 00030000 '), '30000');
  assert.equal(validateAmount('9007199254740993'), '9007199254740993');
  assert.equal(validateAmount('9223372036854775807'), '9223372036854775807');
  for (const amount of ['', '0', '-1', '3.50', '3e4', '9223372036854775808']) {
    assert.equal(validateAmount(amount), null);
  }
  assert.equal(validateAmount('0', true), '0');
});

test('the balance breakdown derives the exact debit from the original balance', () => {
  assert.deepEqual(balanceBreakdown('100000', '70000'), { debited: '30000', availablePercent: 70 });
  assert.deepEqual(balanceBreakdown('9223372036854775807', '9223372036854775805'), {
    debited: '2', availablePercent: 99.99,
  });
  assert.deepEqual(balanceBreakdown('0', '0'), { debited: '0', availablePercent: null });
  assert.equal(balanceBreakdown(undefined, '70000'), null);
  assert.equal(balanceBreakdown('50000', '70000'), null);
});

test('a durable refusal is returned as a terminal payment result', async t => {
  const account = { id: '0bbe881f-27d3-4f25-b570-0c2020643ef0', token: 'a'.repeat(43) };
  const pending = { amount: '30000', key: '5d6cd980-02a3-4544-bd97-eca36dfcf51a' };
  const payment = { reference: '5dde5fa6-caa2-4314-b098-94b953fa33dd', status: 'REJECTED', amount: pending.amount };
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.get('Idempotency-Key'), pending.key);
    return Response.json({ error: { code: 'INSUFFICIENT_FUNDS' }, payment }, { status: 422 });
  });
  assert.deepEqual(await sendPayment(account, pending), payment);
});

test('a retry after reloading the session sends the original amount and idempotency key', async t => {
  const storage = new Map();
  installStorage(t, storage);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/users/0bbe881f-27d3-4f25-b570-0c2020643ef0/payments');
    assert.equal(options.headers.get('Idempotency-Key'), '5d6cd980-02a3-4544-bd97-eca36dfcf51a');
    assert.deepEqual(JSON.parse(options.body), { amount: '30000' });
    return options.headers.has('Authorization') && storage.get('retry')
      ? Response.json({ reference: 'original', status: 'SUCCEEDED' })
      : Response.json({}, { status: 503 });
  });

  const account = { id: '0bbe881f-27d3-4f25-b570-0c2020643ef0', token: 'a'.repeat(43) };
  const pending = { amount: '30000', key: '5d6cd980-02a3-4544-bd97-eca36dfcf51a' };
  saveSession({ account, pending });
  await assert.rejects(sendPayment(account, pending), error => error instanceof ApiError && error.status === 503);

  storage.set('retry', true);
  const restored = readSession();
  assert.deepEqual(restored, { account, pending });
  assert.deepEqual(await sendPayment(restored.account, restored.pending), { reference: 'original', status: 'SUCCEEDED' });
});

test('account creation reuses the stored credential and balance after a lost response', async t => {
  const storage = new Map();
  installStorage(t, storage);
  const id = '0bbe881f-27d3-4f25-b570-0c2020643ef0';
  const headers = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/users/replayable');
    assert.deepEqual(JSON.parse(options.body), { initialBalance: '500' });
    const bearer = options.headers.get('Authorization');
    assert.match(bearer, /^Bearer [A-Za-z0-9_-]{43}$/);
    headers.push(bearer);
    if (headers.length === 1) throw new TypeError('connection lost');
    return Response.json({ id, token: bearer.slice(7), balance: '500' });
  });

  const wallet = await import('../src/lib/wallet.ts');
  await assert.rejects(wallet.createAccount('500'), /connection lost/);
  const reloaded = await import('../src/lib/wallet.ts?reload');
  assert.equal(reloaded.readPendingCreation()?.initialBalance, '500');
  const account = await reloaded.createAccount('999');
  assert.equal(headers[1], headers[0]);
  assert.equal(account.token, headers[0].slice(7));
  reloaded.finishAccountCreation();
  assert.equal(reloaded.readPendingCreation(), null);
  await reloaded.createAccount('500');
  assert.notEqual(headers[2], headers[0]);
});

test('account creation sends no request when the tab cannot store the retry credential', async t => {
  const storage = new Map();
  installStorage(t, storage);
  t.mock.method(storage, 'set', () => { throw new Error('storage unavailable'); });
  const fetch = t.mock.method(globalThis, 'fetch');
  const { createAccount } = await import('../src/lib/wallet.ts');
  await assert.rejects(createAccount('500'), /storage unavailable/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('payment errors explain a conflicting request and preserve a safe fallback on gateway failure', async t => {
  const { describeError } = await import('../src/lib/wallet.ts');
  const account = { id: 'demo', token: 'demo' };
  const pending = { amount: '50', key: 'test' };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'IDEMPOTENCY_CONFLICT' } }, { status: 409 }));
  await assert.rejects(sendPayment(account, pending), error =>
    describeError(error, '').includes('autre montant'));
  fetch.mock.mockImplementation(async () => new Response('Gateway error', { status: 503 }));
  await assert.rejects(sendPayment(account, pending), error =>
    describeError(error, '').includes('temporairement indisponible'));
});

test('the dashboard loads balance and history from one wallet snapshot', async t => {
  const { getWallet } = await import('../src/lib/wallet.ts');
  const account = { id: 'example', token: 'example' };
  const snapshot = { balance: '75', payments: [], nextCursor: null };
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/v1/users/example/wallet?limit=8');
    assert.equal(options.headers.get('Authorization'), 'Bearer example');
    return Response.json(snapshot);
  });
  assert.deepEqual(await getWallet(account, new AbortController().signal), snapshot);
  assert.equal(fetch.mock.callCount(), 1);
});
