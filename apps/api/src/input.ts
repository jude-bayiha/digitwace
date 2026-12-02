import { ApiError } from './errors';

const maxAmount = 9223372036854775807n;
const canonicalAmount = /^(?:0|[1-9][0-9]{0,18})$/;
const keyPattern = /^[A-Za-z0-9._~-]{1,128}$/;

function amount(value: unknown, field: string, minimum: bigint): bigint {
  const message = `${field} must be a decimal FCFA string between ${minimum} and ${maxAmount}`;
  if (typeof value !== 'string' || !canonicalAmount.test(value)) {
    throw new ApiError(400, 'INVALID_AMOUNT', message);
  }

  const parsed = BigInt(value);
  if (parsed < minimum || parsed > maxAmount) {
    throw new ApiError(400, 'INVALID_AMOUNT', message);
  }
  return parsed;
}

export function paymentAmount(value: unknown): bigint {
  return amount(value, 'amount', 1n);
}

export function initialBalance(value: unknown): bigint {
  return amount(value, 'initialBalance', 0n);
}

export function idempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !keyPattern.test(value)) {
    throw new ApiError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must contain 1 to 128 supported characters');
  }
  return value;
}

export function singleField(body: unknown, field: string): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || !Object.hasOwn(body, field)) {
    throw new ApiError(400, 'INVALID_BODY', `Request body must contain exactly the ${field} field`);
  }
  return (body as Record<string, unknown>)[field];
}

export function pageSize(value: unknown): number {
  if (value === undefined) return 25;
  if (typeof value !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(value)) {
    throw new ApiError(400, 'INVALID_LIMIT', 'limit must be an integer from 1 to 100');
  }
  return Number(value);
}
