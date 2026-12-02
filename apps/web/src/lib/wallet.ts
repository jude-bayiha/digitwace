export type Account = { id: string; token: string; initialBalance?: string };
export type Payment = {
  reference: string;
  userId: string;
  amount: string;
  currency: 'XAF';
  status: 'SUCCEEDED' | 'REJECTED';
  createdAt: string;
};
export type PaymentPage = { payments: Payment[]; nextCursor: string | null };
export type Wallet = PaymentPage & { balance: string };
export type PendingPayment = { amount: string; key: string };
export type WalletSession = { account: Account; pending: PendingPayment | null };

export class ApiError extends Error {
  readonly status: number;

  readonly code?: string;

  constructor(status: number, code?: string) {
    super(`Payment API returned HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

const errors = new Map<string, string>([
  ['INVALID_AMOUNT', 'Le montant dépasse les limites autorisées ou son format est incorrect.'],
  ['INVALID_CREATION_TOKEN', 'Le jeton de création est invalide. Recommencez la création.'],
  ['ACCOUNT_CREATION_CONFLICT', 'Ce jeton a déjà servi à créer un compte avec un autre solde initial.'],
  ['IDEMPOTENCY_CONFLICT', 'Cette demande a déjà été utilisée pour un autre montant. Consultez votre historique.'],
  ['INVALID_IDEMPOTENCY_KEY', 'La clé de paiement est invalide. Saisissez une nouvelle demande.'],
  ['USER_NOT_FOUND', 'Ce compte est introuvable ou inaccessible.'],
  ['INVALID_BODY', 'Le format de la demande est incorrect.'],
  ['INVALID_LIMIT', 'Le nombre de paiements demandé est invalide.'],
]);

export function describeError(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    const message = errors.get(error.code ?? '');
    if (message) return message;
    if (error.status === 401) return 'Le jeton de ce compte est invalide. Créez un nouveau compte pour continuer.';
    if (error.status === 429) return 'Trop de demandes. Patientez avant de réessayer.';
    if (error.status >= 500) return 'Le service est temporairement indisponible. Réessayez.';
  }
  if (error instanceof Error && error.name === 'TimeoutError') return 'Le délai de réponse est dépassé. Réessayez.';
  if (error instanceof TypeError) return 'Connexion interrompue. Vérifiez votre connexion et réessayez.';
  return fallback;
}

async function request<T>(path: string, options: RequestInit = {}, account?: Account, acceptedStatus?: number) {
  const headers = new Headers(options.headers);
  if (options.body) headers.set('Content-Type', 'application/json');
  if (account) headers.set('Authorization', `Bearer ${account.token}`);
  const response = await fetch(`/api/v1${path}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(12_000),
  });
  if (!response.ok && response.status !== acceptedStatus) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, body?.error?.code);
  }
  return { status: response.status, data: await response.json() as T };
}

const creationKey = 'digitwace.account-creation.v1';
type PendingCreation = { initialBalance: string; token: string };

export function readPendingCreation(): PendingCreation | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(creationKey) ?? 'null');
    return saved && typeof saved.initialBalance === 'string'
      && validateAmount(saved.initialBalance, true) === saved.initialBalance
      && typeof saved.token === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(saved.token)
      ? { initialBalance: saved.initialBalance, token: saved.token } : null;
  } catch {
    return null;
  }
}

export function finishAccountCreation() {
  sessionStorage.removeItem(creationKey);
}

export async function createAccount(initialBalance: string): Promise<Account> {
  let attempt = readPendingCreation();
  if (!attempt) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    attempt = { initialBalance, token };
    sessionStorage.setItem(creationKey, JSON.stringify(attempt));
  }
  const { data } = await request<Account & { balance: string }>('/users', {
    method: 'POST', headers: { Authorization: `Bearer ${attempt.token}` },
    body: JSON.stringify({ initialBalance: attempt.initialBalance }),
  });
  return { id: data.id, token: data.token, initialBalance: data.balance };
}

export async function listPayments(account: Account, cursor?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ limit: '8' });
  if (cursor) query.set('cursor', cursor);
  const { data } = await request<PaymentPage>(`/users/${account.id}/payments?${query}`, { signal }, account);
  return data;
}

export async function getWallet(account: Account, signal: AbortSignal): Promise<Wallet> {
  const [balance, history] = await Promise.all([
    request<{ balance: string }>(`/users/${account.id}/balance`, { signal }, account),
    listPayments(account, undefined, signal),
  ]);
  return { ...history, balance: balance.data.balance };
}

export async function findPayment(account: Account, reference: string, signal?: AbortSignal) {
  const { data } = await request<Payment>(`/payments/${encodeURIComponent(reference)}`, { signal }, account);
  return data;
}

export async function sendPayment(account: Account, pending: PendingPayment) {
  const result = await request<Payment | { payment: Payment }>(`/users/${account.id}/payments`, {
    method: 'POST',
    headers: { 'Idempotency-Key': pending.key },
    body: JSON.stringify({ amount: pending.amount }),
  }, account, 422);
  return 'payment' in result.data ? result.data.payment : result.data;
}

const integer = new Intl.NumberFormat('fr-FR');
const date = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const storageKey = 'digitwace.wallet.v1';

export const formatAmount = (amount: string) => integer.format(BigInt(amount)).replaceAll('\u202f', '\u00a0');
export const formatDate = (value: string) => date.format(new Date(value));
export const isReference = (value: string) => uuid.test(value);

export function validateAmount(input: string, allowZero = false) {
  const trimmed = input.trim();
  if (!/^\d{1,19}$/.test(trimmed)) return null;
  const value = BigInt(trimmed);
  if ((!allowZero && value === 0n) || value > 9_223_372_036_854_775_807n) return null;
  return value.toString();
}

export function balanceBreakdown(initial: string | undefined, available: string) {
  if (!initial || validateAmount(initial, true) !== initial) return null;
  const total = BigInt(initial);
  const current = BigInt(available);
  if (current > total) return null;
  return {
    debited: (total - current).toString(),
    availablePercent: total === 0n ? null : Number(current * 10_000n / total) / 100,
  };
}

export function readSession(): WalletSession | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as WalletSession | null;
    if (!saved || !isReference(saved.account?.id) || !/^[A-Za-z0-9_-]{43}$/.test(saved.account.token)) return null;
    const pending = saved.pending;
    return {
      account: saved.account,
      pending: pending && validateAmount(pending.amount) === pending.amount && isReference(pending.key) ? pending : null,
    };
  } catch {
    return null;
  }
}

export function saveSession(session: WalletSession) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(session));
  } catch {
    // The current tab can still function in memory if browser storage is unavailable.
  }
}
