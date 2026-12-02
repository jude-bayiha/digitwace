import { useEffect, useRef, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, CircleAlert, FlaskConical, LoaderCircle, Plus, ReceiptText, Search, Wallet } from 'lucide-react';

import { AccountForm, Money, PaymentBadge, PaymentForm, ReferenceDialog } from '@/components/wallet-forms';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ApiError, balanceBreakdown, formatDate, getWallet, listPayments, readSession, saveSession, sendPayment } from '@/lib/wallet';
import type { Account, Payment, Wallet as WalletData, WalletSession } from '@/lib/wallet';

export default function App() {
  const [session, setSession] = useState(readSession);

  function updateSession(next: WalletSession) {
    saveSession(next);
    setSession(next);
  }

  return <WalletScreen key={session?.account.id ?? 'guest'} session={session} updateSession={updateSession} />;
}

function WalletScreen({ session, updateSession }: {
  session: WalletSession | null;
  updateSession: (session: WalletSession) => void;
}) {
  const account = session?.account;
  const pending = session?.pending ?? null;
  const [dashboard, setDashboard] = useState<WalletData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [pageError, setPageError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [paying, setPaying] = useState(false);
  const [paging, setPaging] = useState(false);
  const [paymentError, setPaymentError] = useState('');
  const [result, setResult] = useState<Payment | null>(null);
  const [newAccountOpen, setNewAccountOpen] = useState(false);
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [reference, setReference] = useState<string | null>(null);
  const [section, setSection] = useState(() => location.hash === '#historique' ? 'historique' : 'portefeuille');
  const opener = useRef<HTMLElement | null>(null);
  const paymentLock = useRef(false);
  const pageLock = useRef(false);

  useEffect(() => {
    function syncSection() { setSection(location.hash === '#historique' ? 'historique' : 'portefeuille'); }
    window.addEventListener('hashchange', syncSection);
    return () => window.removeEventListener('hashchange', syncSection);
  }, []);

  useEffect(() => {
    if (!account || reference !== null || newAccountOpen) return;
    function openSearch(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setReference('');
    }
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, [account, newAccountOpen, reference]);

  useEffect(() => {
    if (!account) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    void getWallet(account, signal).then(
      wallet => { if (!controller.signal.aborted) setDashboard(wallet); },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setDashboard(null);
        setLoadError(error instanceof ApiError && error.status === 401
          ? 'Ce compte est indisponible. Vous pouvez créer un nouveau compte.'
          : 'Le solde et les paiements sont indisponibles. Réessayez.');
      },
    );
    return () => controller.abort();
  }, [account, refresh]);

  function reload() {
    setLoadError('');
    setPageError('');
    setRefresh(value => value + 1);
  }

  function onCreated(next: Account) {
    updateSession({ account: next, pending: null });
    requestAnimationFrame(() => document.getElementById('payment-amount')?.focus());
  }

  function showReference(value = '') {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReference(value);
  }

  async function pay(amount: string) {
    if (!account || paymentLock.current) return;
    paymentLock.current = true;
    const attempt = pending ?? { amount, key: crypto.randomUUID() };
    setPaying(true);
    setPaymentError('');
    setResult(null);
    updateSession({ account, pending: attempt });

    try {
      const payment = await sendPayment(account, attempt);
      setResult(payment);
      updateSession({ account, pending: null });
      reload();
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 401 || error.status === 409)) {
        updateSession({ account, pending: null });
        setPaymentError(error.status === 401
          ? 'Ce compte est indisponible. Créez un nouveau compte pour continuer.'
          : 'La demande a été rejetée. Vérifiez le montant avant de réessayer.');
      } else {
        setPaymentError('Le résultat du paiement est inconnu. Réessayez pour vérifier la même demande.');
      }
    } finally {
      paymentLock.current = false;
      setPaying(false);
    }
  }

  async function loadMore() {
    const cursor = dashboard?.nextCursor;
    if (!account || !cursor || pageLock.current) return;
    pageLock.current = true;
    setPaging(true);
    setPageError('');
    try {
      const page = await listPayments(account, cursor);
      setDashboard(previous => previous?.nextCursor === cursor
        ? { ...previous, payments: [...previous.payments, ...page.payments], nextCursor: page.nextCursor }
        : previous);
    } catch {
      setPageError('Impossible de charger les paiements suivants. Réessayez.');
    } finally {
      pageLock.current = false;
      setPaging(false);
    }
  }

  return (
    <div className="app-shell">
      <a href="#portefeuille" className="skip-link">Aller au portefeuille</a>
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href="#portefeuille">
            <span className="brand-mark"><Wallet aria-hidden="true" /></span>
            <span>Digitwace</span>
          </a>
          <nav className="main-nav" aria-label="Navigation principale">
            <a href="#portefeuille" aria-current={section === 'portefeuille' ? 'location' : undefined}>Vue d’ensemble</a>
            <a href="#historique" aria-current={section === 'historique' ? 'location' : undefined}>Historique</a>
          </nav>
          <Button variant="outline" className="top-search" onClick={() => showReference()} disabled={!account}
            aria-label="Rechercher un paiement" aria-keyshortcuts="Control+K Meta+K">
            <Search data-icon="inline-start" /> <span>Rechercher</span> <kbd aria-hidden="true">Ctrl K</kbd>
          </Button>
        </div>
      </header>

      <main className="workspace" id="portefeuille" tabIndex={-1}>
        <div className="page-heading">
          <div>
            <h1>Mon portefeuille</h1>
            <p>Consultez votre solde et effectuez vos paiements en FCFA.</p>
          </div>
          <div className="heading-actions">
            <span className="demo-label"><FlaskConical aria-hidden="true" /> Démonstration</span>
            {account && <Dialog open={newAccountOpen} onOpenChange={open => { if (!creatingAccount) setNewAccountOpen(open); }}>
              <DialogTrigger asChild>
                <Button variant="outline" className="new-account" disabled={paying || Boolean(pending)}>
                  <Plus data-icon="inline-start" /> Nouveau compte
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Nouveau compte</DialogTitle>
                  <DialogDescription>Le nouveau compte remplacera le compte affiché dans cet onglet.</DialogDescription>
                </DialogHeader>
                <AccountForm onCreated={onCreated} onBusy={setCreatingAccount} />
              </DialogContent>
            </Dialog>}
          </div>
        </div>

        <div className="wallet-grid">
          <BalanceCard balance={dashboard?.balance} initial={account?.initialBalance} signedIn={Boolean(account)} />

          <Card className="wallet-card">
            <CardHeader>
              <div className="payment-heading">
                <span className="section-icon"><ArrowUpRight aria-hidden="true" /></span>
                <CardTitle className="section-title" role="heading" aria-level={2}>
                  {account ? 'Nouveau paiement' : 'Créer votre compte'}
                </CardTitle>
              </div>
              {!account && <CardDescription>Choisissez le solde de départ de votre portefeuille.</CardDescription>}
            </CardHeader>
            <CardContent>
              {account
                ? <PaymentForm pending={pending} busy={paying} error={paymentError} result={result} onSubmit={pay} onResult={showReference} />
                : <AccountForm onCreated={onCreated} />}
            </CardContent>
          </Card>
        </div>

        <Card className="history-card" id="historique" aria-labelledby="history-heading">
          <CardHeader className="history-header">
            <div>
              <CardTitle className="section-title" id="history-heading" role="heading" aria-level={2}>Historique des paiements</CardTitle>
              {!!dashboard?.payments.length && <CardDescription>{dashboard.payments.length} paiement{dashboard.payments.length > 1 ? 's affichés' : ' affiché'}</CardDescription>}
            </div>
            <Button variant="outline" className="search-button" onClick={() => showReference()} disabled={!account}>
              <Search data-icon="inline-start" /> Rechercher une référence
            </Button>
          </CardHeader>
          <CardContent>
            {loadError ? (
              <div className="flex flex-col items-start gap-3">
                <Alert variant="destructive" role="alert"><CircleAlert /><AlertDescription>{loadError}</AlertDescription></Alert>
                <Button variant="outline" onClick={reload}>Actualiser le portefeuille</Button>
              </div>
            ) : account && !dashboard ? (
              <div className="history-loading" role="status"><LoaderCircle className="animate-spin" /> Chargement des paiements…</div>
            ) : dashboard?.payments.length ? (
              <>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Référence</TableHead>
                      <TableHead className="hidden sm:table-cell">Date</TableHead>
                      <TableHead>Statut</TableHead>
                      <TableHead className="text-right">Montant</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {dashboard.payments.map(payment => (
                      <TableRow key={payment.reference}>
                        <TableCell>
                          <button className="payment-reference" type="button"
                            onClick={() => showReference(payment.reference)}
                            aria-label={`Voir le paiement ${payment.reference}`}>
                            <span className="payment-row-icon"><ArrowDownLeft aria-hidden="true" /></span>
                            {payment.reference.slice(0, 8)} <ArrowUpRight aria-hidden="true" />
                          </button>
                          <span className="mobile-date sm:hidden">{formatDate(payment.createdAt)}</span>
                        </TableCell>
                        <TableCell className="history-date hidden sm:table-cell">{formatDate(payment.createdAt)}</TableCell>
                        <TableCell><PaymentBadge payment={payment} /></TableCell>
                        <TableCell className="history-amount text-right">
                          {payment.status === 'SUCCEEDED' && '−'}<Money amount={payment.amount} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {pageError && <Alert variant="destructive" role="alert"><CircleAlert /><AlertDescription>{pageError}</AlertDescription></Alert>}
                {dashboard.nextCursor && (
                  <div className="history-more">
                    <Button variant="outline" onClick={loadMore} disabled={paging}>
                      {paging && <LoaderCircle className="animate-spin" data-icon="inline-start" />}
                      {paging ? 'Chargement…' : 'Afficher plus de paiements'}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <Empty className="history-empty">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><ReceiptText aria-hidden="true" /></EmptyMedia>
                  <EmptyTitle>Aucun paiement</EmptyTitle>
                  <EmptyDescription>
                    {account ? 'Vos paiements s’afficheront ici.' : 'Créez un compte pour effectuer votre premier paiement.'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </CardContent>
        </Card>
      </main>
      {account && reference !== null && <ReferenceDialog account={account} reference={reference} opener={opener} onClose={() => setReference(null)} />}
    </div>
  );
}

function BalanceCard({ balance, initial, signedIn }: { balance?: string; initial?: string; signedIn: boolean }) {
  const split = balance === undefined ? null : balanceBreakdown(initial, balance);
  return (
    <section className="balance-card" aria-labelledby="balance-heading">
      <div className="balance-top">
        <h2 id="balance-heading"><Wallet aria-hidden="true" /> Solde disponible</h2>
        <div className="balance-value" aria-live="polite">
          {balance === undefined ? <>— <span className="money-currency">FCFA</span></> : <Money amount={balance} />}
        </div>
      </div>
      {split && balance !== undefined ? (
        <div className="balance-breakdown">
          {split.availablePercent !== null && (
            <div className="balance-track" aria-hidden="true"><div style={{ width: `${split.availablePercent}%` }} /></div>
          )}
          <dl>
            <div><dt>Disponible</dt><dd><Money amount={balance} /></dd></div>
            <div><dt>Débité depuis la création</dt><dd><Money amount={split.debited} /></dd></div>
          </dl>
        </div>
      ) : (
        <p className="balance-caption">{signedIn ? 'Portefeuille de démonstration' : 'Créez un compte pour afficher votre solde.'}</p>
      )}
    </section>
  );
}
