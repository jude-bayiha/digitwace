const assert = require('node:assert/strict');
const { test } = require('node:test');
const { idempotencyKey, initialBalance, pageSize, paymentAmount, singleField } = require('../dist/input');

const max = '9223372036854775807';
const malformedAmounts = [
  undefined, null, 1, 1n, false, [], {}, '', '00', '01', '-1', '-0',
  '+1', '1.0', '1e3', ' 1', '1 ', '1\n', '١', '9223372036854775808', '10000000000000000000',
];

test('PAY-G parses positive canonical amounts with exact bounds', () => {
  assert.equal(paymentAmount('1'), 1n);
  assert.equal(paymentAmount('9007199254740993'), 9007199254740993n);
  assert.equal(paymentAmount(max), 9223372036854775807n);
  for (const value of [...malformedAmounts, '0']) {
    assert.throws(() => paymentAmount(value), { status: 400 }, String(value));
  }
});

test('PAY-G initial balance also allows zero', () => {
  assert.equal(initialBalance('0'), 0n);
  assert.equal(initialBalance('1'), 1n);
  assert.equal(initialBalance(max), 9223372036854775807n);
  for (const value of malformedAmounts) {
    assert.throws(() => initialBalance(value), { status: 400 }, String(value));
  }
});

test('PAY-G validates the idempotency key without rewriting it', () => {
  for (const key of ['a', 'Ab.0_~-', 'X'.repeat(128)]) assert.equal(idempotencyKey(key), key);
  for (const key of [undefined, null, 42, [], '', 'a b', 'a\n', 'é', 'a,b', 'X'.repeat(129)]) {
    assert.throws(() => idempotencyKey(key), { status: 400 }, String(key));
  }
});

test('PAY-G accepts only the expected JSON field', () => {
  assert.equal(singleField({ amount: '5' }, 'amount'), '5');
  assert.equal(singleField({ initialBalance: '0' }, 'initialBalance'), '0');
  for (const body of [undefined, null, 0, ['5'], '5', {}, { amount: '5', extra: true },
    { other: '5' }, Object.create({ amount: '5' }), Object.assign(() => {}, { amount: '5' })]) {
    assert.throws(() => singleField(body, 'amount'), { status: 400 });
  }
  const inheritedAmount = Object.assign(Object.create({ amount: '5' }), { other: '5' });
  assert.throws(() => singleField(inheritedAmount, 'amount'), { status: 400 });
});

test('PAY-H validates pagination defaults and boundaries', () => {
  assert.equal(pageSize(undefined), 25);
  for (const input of ['1', '9', '10', '99', '100']) assert.equal(pageSize(input), Number(input));
  for (const input of [null, 1, true, {}, ['1'], '', '000', '01', '0', '-1', '101', '9.5', '1e1', ' 1', '1\n']) {
    assert.throws(() => pageSize(input), { status: 400 }, String(input));
  }
});
