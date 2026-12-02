const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');

const base = process.env.API_URL;
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 2000,
  statement_timeout: 6000,
});

async function request(path, { method = 'GET', token, key, body, url = base } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (key !== undefined) headers['idempotency-key'] = key;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(url + path, {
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

function pay(user, amount, key = randomUUID(), url) {
  return request(paymentsPath(user), { method: 'POST', token: user.token, key, body: { amount }, url });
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

async function waitForBlockedSessions(pid, expected) {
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
    `, [pid]);
    blocked = state.blocked;
    if (blocked === expected) break;
    await delay(25);
  }
  assert.equal(blocked, expected, 'expected PostgreSQL sessions reached the lock');
}

async function withBlockedPayments(user, start, afterBlocked) {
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
    await waitForBlockedSessions(root.pid, start.length);
    if (afterBlocked) await afterBlocked();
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

function overlap(user, ...start) {
  return withBlockedPayments(user, start);
}

module.exports = {
  base, db, request, create, paymentsPath, pay, history, balance, durable, totals, overlap, withBlockedPayments,
  waitForBlockedSessions,
};
