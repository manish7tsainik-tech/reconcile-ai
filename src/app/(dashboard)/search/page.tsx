'use client';

import { Suspense, useEffect, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Search as SearchIcon, FileText, Building2, CreditCard } from 'lucide-react';
import Card from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import StatusBadge from '@/components/ui/StatusBadge';
import EmptyState from '@/components/ui/EmptyState';
import { useCurrency } from '@/components/providers/CurrencyProvider';

interface InvoiceHit {
  id: string; invoice_id: string; customer_name: string; invoice_date: string | null;
  total_amount: number; currency: string; match_status: string;
}
interface BankHit {
  id: string; transaction_id: string | null; transaction_date: string | null; description: string;
  payer_name: string | null; amount: number; currency: string; match_status: string;
}
interface PaymentHit {
  id: string; payment_id: string | null; order_id: string | null; transaction_id: string | null;
  customer_name: string | null; payment_date: string | null; gateway: string; amount: number;
  currency: string; match_status: string;
}
interface SearchResults {
  query: string;
  invoices: InvoiceHit[];
  bankTransactions: BankHit[];
  paymentTransactions: PaymentHit[];
}

interface SearchState {
  query: string;
  data: SearchResults | null;
  error: string;
}

function SearchInner({ q }: { q: string }) {
  const router = useRouter();
  const { format } = useCurrency();
  const [text, setText] = useState(q);
  const [result, setResult] = useState<SearchState | null>(null);
  // The state is tagged with the query it belongs to, so the loading flag is
  // derived instead of being set synchronously from an effect.
  const term = q.trim();
  const loading = term !== '' && result?.query !== term;
  const data = result && result.query === term ? result.data : null;
  const error = result && result.query === term ? result.error : '';

  useEffect(() => {
    const t = q.trim();
    if (!t) return;
    let active = true;
    fetch(`/api/search?q=${encodeURIComponent(t)}`)
      .then(async (res) => ({ ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) }))
      .then(({ ok, status, json }) => {
        if (!active) return;
        if (!ok) setResult({ query: t, data: null, error: json.error || `Search failed (${status}).` });
        else setResult({ query: t, data: json as SearchResults, error: '' });
      })
      .catch((e) => {
        if (active) setResult({ query: t, data: null, error: e instanceof Error ? e.message : 'Search failed.' });
      });
    return () => { active = false; };
  }, [q]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const term = text.trim();
    if (!term) return;
    router.push(`/search?q=${encodeURIComponent(term)}`);
  };

  const total = data ? data.invoices.length + data.bankTransactions.length + data.paymentTransactions.length : 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Search</h1>
        <p className="text-sm text-gray-500">Find invoices, bank transactions and gateway payments by number, customer, payer, gateway or reference.</p>
      </div>

      <form onSubmit={submit} className="flex gap-2 max-w-2xl">
        <div className="relative flex-1">
          <SearchIcon className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="e.g. INV-00101, Global Solutions, TXN-00101"
            className="w-full pl-10 pr-4 py-2.5 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
            aria-label="Search query"
          />
        </div>
        <Button type="submit" variant="primary" loading={loading}>Search</Button>
      </form>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">{error}</div>
      )}

      {!q && !loading && (
        <EmptyState icon={<SearchIcon className="w-12 h-12 text-gray-400" />} title="Start typing to search" description="Search across invoices, bank transactions and payment gateway records." />
      )}

      {q && data && !loading && total === 0 && (
        <EmptyState icon={<SearchIcon className="w-12 h-12 text-gray-400" />} title={`No matches for “${q}”`} description="Try a different invoice number, customer name, transaction id or reference." />
      )}

      {q && data && !loading && total > 0 && (
        <>
          <p className="text-sm text-gray-500">{total} result{total === 1 ? '' : 's'} for “{data.query}”</p>

          {data.invoices.length > 0 && (
            <Card title={`Invoices (${data.invoices.length})`} action={<Link href={`/invoices?search=${encodeURIComponent(q)}`} className="text-sm text-indigo-600 hover:text-indigo-800">Open in Invoices →</Link>}>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100 text-left text-gray-600">
                      <th className="py-2 px-3 font-medium">Invoice</th>
                      <th className="py-2 px-3 font-medium">Customer</th>
                      <th className="py-2 px-3 font-medium">Date</th>
                      <th className="py-2 px-3 font-medium text-right">Total</th>
                      <th className="py-2 px-3 font-medium text-center">Match</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.invoices.map((inv) => (
                      <tr key={inv.id} className="border-b border-gray-50">
                        <td className="py-2 px-3 font-medium flex items-center gap-2"><FileText className="w-4 h-4 text-indigo-500" />{inv.invoice_id}</td>
                        <td className="py-2 px-3 text-gray-600">{inv.customer_name}</td>
                        <td className="py-2 px-3 text-gray-500">{inv.invoice_date || '-'}</td>
                        <td className="py-2 px-3 text-right">{format(inv.total_amount, inv.currency)}</td>
                        <td className="py-2 px-3 text-center"><StatusBadge status={inv.match_status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {data.bankTransactions.length > 0 && (
            <Card title={`Bank transactions (${data.bankTransactions.length})`} action={<Link href={`/bank-transactions?search=${encodeURIComponent(q)}`} className="text-sm text-indigo-600 hover:text-indigo-800">Open in Bank Transactions →</Link>}>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100 text-left text-gray-600">
                      <th className="py-2 px-3 font-medium">Transaction</th>
                      <th className="py-2 px-3 font-medium">Description / Payer</th>
                      <th className="py-2 px-3 font-medium">Date</th>
                      <th className="py-2 px-3 font-medium text-right">Amount</th>
                      <th className="py-2 px-3 font-medium text-center">Match</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.bankTransactions.map((t) => (
                      <tr key={t.id} className="border-b border-gray-50">
                        <td className="py-2 px-3 font-medium flex items-center gap-2"><Building2 className="w-4 h-4 text-blue-500" />{t.transaction_id || '-'}</td>
                        <td className="py-2 px-3 text-gray-600">{t.payer_name || t.description}</td>
                        <td className="py-2 px-3 text-gray-500">{t.transaction_date || '-'}</td>
                        <td className="py-2 px-3 text-right">{format(t.amount, t.currency)}</td>
                        <td className="py-2 px-3 text-center"><StatusBadge status={t.match_status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {data.paymentTransactions.length > 0 && (
            <Card title={`Payment gateway (${data.paymentTransactions.length})`} action={<Link href={`/payment-gateway?search=${encodeURIComponent(q)}`} className="text-sm text-indigo-600 hover:text-indigo-800">Open in Payment Gateway →</Link>}>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100 text-left text-gray-600">
                      <th className="py-2 px-3 font-medium">Payment</th>
                      <th className="py-2 px-3 font-medium">Customer / Gateway</th>
                      <th className="py-2 px-3 font-medium">Date</th>
                      <th className="py-2 px-3 font-medium text-right">Amount</th>
                      <th className="py-2 px-3 font-medium text-center">Match</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.paymentTransactions.map((p) => (
                      <tr key={p.id} className="border-b border-gray-50">
                        <td className="py-2 px-3 font-medium flex items-center gap-2"><CreditCard className="w-4 h-4 text-emerald-500" />{p.payment_id || p.transaction_id || '-'}</td>
                        <td className="py-2 px-3 text-gray-600">{[p.customer_name, p.gateway].filter(Boolean).join(' · ')}</td>
                        <td className="py-2 px-3 text-gray-500">{p.payment_date || '-'}</td>
                        <td className="py-2 px-3 text-right">{format(p.amount, p.currency)}</td>
                        <td className="py-2 px-3 text-center"><StatusBadge status={p.match_status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

function SearchPageInner() {
  const params = useSearchParams();
  const q = params.get('q') || '';
  // Keying by q resets the input and result state whenever the query changes.
  return <SearchInner key={q} q={q} />;
}

export default function SearchPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-gray-500">Loading search…</div>}>
      <SearchPageInner />
    </Suspense>
  );
}
