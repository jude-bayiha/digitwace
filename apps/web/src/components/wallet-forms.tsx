import { useEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { ArrowRight, CheckCircle2, CircleAlert, LoaderCircle, Search } from 'lucide-react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ApiError, describeError, createAccount, finishAccountCreation, readPendingCreation, findPayment, formatAmount, formatDate, isReference, validateAmount } from '@/lib/wallet';
import type { Account, Payment, PendingPayment } from '@/lib/wallet';

export function Money({ amount }: { amount: string }) {
  return <>{formatAmount(amount)} <span className="money-currency">FCFA</span></>;
}

export function PaymentBadge({ payment }: { payment: Payment }) {
  return (
    <Badge variant="secondary" className={payment.status === 'SUCCEEDED' ? 'status-success' : 'status-rejected'}>
      {payment.status === 'SUCCEEDED' ? 'Réussi' : 'Refusé'}
    </Badge>
  );
}

function AmountInput({ id, amount, onChange, error, disabled }: {
  id: string;
  amount: string;
  onChange: (value: string) => void;
  error: string;
  disabled: boolean;
}) {
  return (
    <>
      <div className="amount-control">
        <Input
          id={id}
          name={id}
          value={amount}
          onChange={event => onChange(event.target.value)}
          inputMode="numeric"
          autoComplete="off"
          maxLength={19}
          disabled={disabled}
          placeholder="Saisissez un montant"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error` : undefined}
        />
        <span aria-hidden="true">FCFA</span>
      </div>
      <FieldError id={`${id}-error`}>{error}</FieldError>
    </>
  );
}

export function AccountForm({ onCreated, onBusy }: {
  onCreated: (account: Account) => void;
  onBusy?: (busy: boolean) => void;
}) {
  const [pending, setPending] = useState(readPendingCreation);
  const [amount, setAmount] = useState(pending?.initialBalance ?? '100000');
  const [fieldError, setFieldError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current) return;
    const value = validateAmount(amount, true);
    if (value === null) {
      setFieldError('Saisissez un solde initial en FCFA entiers.');
      return;
    }
    lock.current = true;
    setError('');
    setBusy(true);
    onBusy?.(true);
    try {
      const account = await createAccount(value);
      onCreated(account);
      finishAccountCreation();
    } catch (cause) {
      if (cause instanceof ApiError && [400, 409].includes(cause.status)) finishAccountCreation();
      const attempt = readPendingCreation();
      setPending(attempt);
      setError(describeError(cause, attempt ? 'Réponse indisponible. Réessayez avec le même solde pour retrouver votre compte.'
        : 'Impossible de préparer la création. Vérifiez que le stockage de cet onglet est disponible.'));
    } finally {
      lock.current = false;
      onBusy?.(false);
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <FieldGroup className="wallet-fields">
        <Field data-invalid={Boolean(fieldError)}>
          <FieldLabel htmlFor="initial-balance">Solde initial</FieldLabel>
          <AmountInput id="initial-balance" amount={amount} error={fieldError} disabled={busy || Boolean(pending)}
            onChange={value => { setAmount(value); setFieldError(''); }} />
        </Field>
        {error && <Alert variant="destructive" role="alert"><CircleAlert /><AlertDescription>{error}</AlertDescription></Alert>}
        <Button type="submit" className="wallet-submit" disabled={busy}>
          {busy ? <LoaderCircle className="animate-spin" data-icon="inline-start" /> : <ArrowRight data-icon="inline-end" />}
          {busy ? 'Création en cours…' : pending ? 'Reprendre la création' : 'Créer un compte'}
        </Button>
      </FieldGroup>
    </form>
  );
}

export function PaymentForm({ pending, busy, error, result, onSubmit, onResult }: {
  pending: PendingPayment | null;
  busy: boolean;
  error: string;
  result: Payment | null;
  onSubmit: (amount: string) => void;
  onResult: (reference: string) => void;
}) {
  const [amount, setAmount] = useState('');
  const [fieldError, setFieldError] = useState('');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = pending?.amount ?? validateAmount(amount);
    if (value === null) {
      setFieldError('Saisissez un montant entier supérieur à zéro.');
      return;
    }
    setAmount('');
    onSubmit(value);
  }

  return (
    <form onSubmit={submit}>
      <FieldGroup className="wallet-fields">
        <Field data-invalid={Boolean(fieldError)}>
          <FieldLabel htmlFor="payment-amount">Montant</FieldLabel>
          <AmountInput id="payment-amount" amount={pending?.amount ?? amount} error={fieldError}
            disabled={busy || Boolean(pending)} onChange={value => { setAmount(value); setFieldError(''); }} />
        </Field>
        <Button type="submit" className="wallet-submit" disabled={busy}>
          {busy && <LoaderCircle className="animate-spin" data-icon="inline-start" />}
          {busy ? 'Paiement en cours…' : pending ? 'Réessayer le paiement' : 'Effectuer le paiement'}
        </Button>
        {error && (
          <Alert variant="destructive" role="alert"><CircleAlert /><AlertDescription>{error}</AlertDescription></Alert>
        )}
        {pending && !busy && !error && (
          <Alert><CircleAlert /><AlertDescription>Paiement à vérifier. Réessayez pour retrouver son résultat.</AlertDescription></Alert>
        )}
        {result && (
          <Alert role="status" variant={result.status === 'REJECTED' ? 'destructive' : 'default'}>
            {result.status === 'REJECTED' ? <CircleAlert /> : <CheckCircle2 />}
            <AlertDescription>
              <p>{result.status === 'REJECTED' ? 'Paiement refusé. Solde insuffisant.' : 'Paiement effectué.'}</p>
              <button className="text-link w-fit" type="button" onClick={() => onResult(result.reference)}>Voir le détail</button>
            </AlertDescription>
          </Alert>
        )}
      </FieldGroup>
    </form>
  );
}

export function ReferenceDialog({ account, reference, onClose, opener }: {
  account: Account;
  reference: string;
  onClose: () => void;
  opener: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>{reference ? 'Détail du paiement' : 'Rechercher un paiement'}</DialogTitle>
          <DialogDescription>
            {reference ? 'Informations sur cette opération.' : 'Saisissez la référence complète d’un paiement de ce compte.'}
          </DialogDescription>
        </DialogHeader>
        {reference ? <PaymentResult account={account} reference={reference} /> : <ReferenceForm account={account} />}
      </DialogContent>
    </Dialog>
  );
}

function ReferenceForm({ account }: { account: Account }) {
  const [input, setInput] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [query, setQuery] = useState<{ reference: string; attempt: number } | null>(null);

  return (
    <>
      <form onSubmit={event => {
        event.preventDefault();
        const value = input.trim();
        if (!isReference(value)) {
          setFieldError('Saisissez la référence complète du paiement.');
          return;
        }
        setQuery(previous => ({ reference: value, attempt: (previous?.attempt ?? 0) + 1 }));
      }}>
        <FieldGroup className="wallet-fields">
          <Field data-invalid={Boolean(fieldError)}>
            <FieldLabel htmlFor="reference">Référence</FieldLabel>
            <Input id="reference" value={input} autoComplete="off" maxLength={50}
              onChange={event => { setInput(event.target.value); setFieldError(''); }}
              aria-invalid={Boolean(fieldError)} aria-describedby={fieldError ? 'reference-error' : undefined} />
            <FieldError id="reference-error">{fieldError}</FieldError>
          </Field>
          <Button type="submit"><Search data-icon="inline-start" /> Rechercher</Button>
        </FieldGroup>
      </form>
      {query && <PaymentResult key={query.attempt} account={account} reference={query.reference} />}
    </>
  );
}

function PaymentResult({ account, reference }: { account: Account; reference: string }) {
  const [result, setResult] = useState<{ payment: Payment } | { error: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    void findPayment(account, reference, signal).then(
      payment => { if (!controller.signal.aborted) setResult({ payment }); },
      (error: unknown) => {
        if (!controller.signal.aborted) setResult({
          error: error instanceof ApiError && error.status === 404
            ? 'Aucun paiement trouvé pour cette référence.'
            : describeError(error, 'Impossible de récupérer le paiement. Rouvrez son détail pour réessayer.'),
        });
      },
    );
    return () => controller.abort();
  }, [account, reference]);

  if (!result) return <p role="status" className="text-sm text-muted-foreground">Chargement du paiement…</p>;
  if ('error' in result) return <Alert role="alert"><CircleAlert /><AlertDescription>{result.error}</AlertDescription></Alert>;
  const { payment } = result;
  return (
    <dl className="payment-detail" aria-live="polite">
      <div><dt>Statut</dt><dd><PaymentBadge payment={payment} /></dd></div>
      {payment.status === 'REJECTED' && (
        <div>
          <dt>Motif du refus</dt>
          <dd>Le solde disponible au moment du paiement était insuffisant. Aucun montant débité.</dd>
        </div>
      )}
      <div><dt>Montant</dt><dd><Money amount={payment.amount} /></dd></div>
      <div><dt>Date</dt><dd>{formatDate(payment.createdAt)}</dd></div>
      <div><dt>Référence</dt><dd>{payment.reference}</dd></div>
    </dl>
  );
}
