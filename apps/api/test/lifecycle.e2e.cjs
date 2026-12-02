const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { db, request, create, pay, durable, totals, waitForBlockedSessions } = require('./support.cjs');

async function waitFor(action, matches, description) {
  const deadline = performance.now() + 25_000;
  do {
    const value = await action().catch(() => undefined);
    if (matches(value)) return value;
    await delay(100);
  } while (performance.now() < deadline);
  assert.fail(description);
}

function waitForReady(status) {
  return waitFor(() => request('/health/ready'), result => result?.status === status,
    'readiness must reach HTTP ' + status);
}

async function databaseOutage() {
  const user = await create('100000');
  const initial = await pay(user, '30000', 'database-outage');
  assert.equal(initial.status, 201);
  process.stdout.write('PAY-K3 ready for database outage\n');

  const unavailable = await waitForReady(503);
  assert.equal(unavailable.body.error.code, 'SERVICE_UNAVAILABLE');
  assert.deepEqual((await request('/health/live')).body, { status: 'up' });
  const failed = await pay(user, '15000', 'while-database-unavailable');
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error.code, 'INTERNAL_ERROR');
  process.stdout.write('PAY-K3 observed database outage\n');

  await waitForReady(200);
  const replay = await pay(user, '30000', 'database-outage');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, initial.body);
  assert.deepEqual(await durable(user), totals('70000', 1, 0));
  const retried = await pay(user, '15000', 'while-database-unavailable');
  assert.equal(retried.status, 201);
  assert.deepEqual(await durable(user), totals('55000', 2, 0));
  process.stdout.write('PAY-K3 database outage recovered without a duplicate debit\n');
}

async function interruptPayment() {
  const user = await create('100000');
  const lock = 49218;
  const key = 'process-interrupt';
  const gate = await db.connect();
  let pending;
  try {
    await db.query(`
      CREATE SEQUENCE e2e_shutdown_seen;
      CREATE FUNCTION e2e_hold_payment() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT balance FROM "User" WHERE id = NEW."userId") = 70000
           AND EXISTS (SELECT FROM "Payment" WHERE reference = NEW.reference) THEN
          PERFORM nextval('e2e_shutdown_seen');
        END IF;
        PERFORM pg_advisory_xact_lock(49218);
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER e2e_hold_payment AFTER INSERT ON "Payment" FOR EACH ROW
      WHEN (NEW."idempotencyKey" = 'process-interrupt')
      EXECUTE FUNCTION e2e_hold_payment();
    `);
    await gate.query('BEGIN');
    await gate.query('SELECT pg_advisory_xact_lock($1::bigint)', [lock]);
    const { rows: [root] } = await gate.query('SELECT pg_backend_pid() AS pid');
    pending = pay(user, '30000', key);
    void pending.catch(() => {});
    await waitForBlockedSessions(root.pid, 1);
    const { rows: [marker] } = await db.query('SELECT is_called FROM e2e_shutdown_seen');
    assert.equal(marker.is_called, true, 'database must have observed the debit and insertion');
    assert.deepEqual(await durable(user), totals('100000', 0, 0));
    process.stdout.write('PAY-K2 ready for API termination\n');
    await assert.rejects(pending, { name: 'TypeError' });
  } finally {
    try {
      await gate.query('ROLLBACK');
    } finally {
      gate.release();
    }
    if (pending) await Promise.allSettled([pending]);
    await db.query('DROP TRIGGER IF EXISTS e2e_hold_payment ON "Payment"');
    await db.query('DROP FUNCTION IF EXISTS e2e_hold_payment()');
    await db.query('DROP SEQUENCE IF EXISTS e2e_shutdown_seen');
  }
  assert.deepEqual(await durable(user), totals('100000', 0, 0));
  await waitForReady(200);
  const retry = await pay(user, '30000', key);
  assert.equal(retry.status, 201);
  assert.deepEqual((await pay(user, '30000', key)).body, retry.body);
  assert.deepEqual(await durable(user), totals('70000', 1, 0));
  process.stdout.write('PAY-K2 termination rolled back both writes and replay debited once\n');
}

const scenario = { databaseOutage, interruptPayment }[process.argv[2]];
assert.equal(typeof scenario, 'function');
void scenario().finally(() => db.end()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
