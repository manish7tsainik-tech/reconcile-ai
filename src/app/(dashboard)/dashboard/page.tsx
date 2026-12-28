'use client';

import { useState, useEffect, useCallback } from 'react';
import { 
  FileText, CreditCard, GitMerge, AlertTriangle, TrendingUp, TrendingDown,
  DollarSign, BarChart3, RefreshCw, Upload
} from 'lucide-react';
import { 
  PieChart, Pie, Cell, LineChart, Line, BarChart, Bar, 
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer 
} from 'recharts';
import Link from 'next/link';
import KPICard from '@/components/ui/KPICard';
import Card from '@/components/ui/Card';
import StatusBadge from '@/components/ui/StatusBadge';
import ConfidenceScore from '@/components/ui/ConfidenceScore';
import Button from '@/components/ui/Button';
import EmptyState from '@/components/ui/EmptyState';
import { useCurrency } from '@/components/providers/CurrencyProvider';
import type { ReconciliationRun, ReconciliationResultRow } from '@/lib/types';

const COLORS = { matched: '#10b981', partial: '#3b82f6', review: '#f59e0b', unmatched: '#ef4444', duplicate: '#8b5cf6' };

interface DashboardData {
  currency: string;
  hasData: boolean;
  counts: { invoices: number; bankTransactions: number; payments: number };
  amounts: { invoiceTotal: number; invoiceOutstanding: number; paymentTotal: number; bankCreditTotal: number };
  exceptions: { open: number; active: number; highPriority: number; byType: { type: string; count: number }[] };
  latestRun: ReconciliationRun | null;
  runs: ReconciliationRun[];
  resultStats: {
    total: number; exact: number; fuzzy: number; partial: number; overpayment: number;
    duplicate: number; unmatched: number; review: number; matched: number; settled: number; matchRate: number;
  };
  recentResults: ReconciliationResultRow[];
}

export default function DashboardPage() {
  const { format: fmt } = useCurrency();
  const [loading, setLoading] = useState(true);
  const [loadingDemo, setLoadingDemo] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<DashboardData | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => { if (active) setIsAdmin(json?.user?.role === 'admin'); })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/dashboard');
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || `Could not load the dashboard (${res.status})`);
        return;
      }
      setData(json as DashboardData);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the dashboard.');
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/dashboard')
      .then(async (res) => ({ ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) }))
      .then(({ ok, status, json }) => {
        if (!active) return;
        if (!ok) {
          setError(json.error || `Could not load the dashboard (${status})`);
          return;
        }
        setData(json as DashboardData);
        setError('');
      })
      .catch((e) => { if (active) setError(e instanceof Error ? e.message : 'Could not load the dashboard.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const loadDemo = async () => {
    setLoadingDemo(true);
    setError('');
    try {
      const demo = await fetch('/api/demo', { method: 'POST' });
      const demoJson = await demo.json().catch(() => ({}));
      if (!demo.ok) {
        setError(demoJson.error || `Could not load demo data (${demo.status})`);
        return;
      }
      const run = await fetch('/api/reconciliation', { method: 'POST' });
      const runJson = await run.json().catch(() => ({}));
      if (!run.ok) {
        setError(runJson.error || `Demo data was loaded, but reconciliation failed (${run.status})`);
      }
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load demo data.');
    } finally {
      setLoadingDemo(false);
    }
  };

  const clearAll = async () => {
    const typed = window.prompt('This permanently deletes ALL invoices, bank transactions, payments, results and exceptions.\n\nType DELETE to continue.');
    if (typed !== 'DELETE') return;
    setClearing(true);
    setError('');
    try {
      const res = await fetch('/api/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error || `Could not clear data (${res.status})`);
        return;
      }
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not clear data.');
    } finally {
      setClearing(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {[...Array(8)].map((_, i) => (
            <div key={i} className="h-28 bg-white rounded-xl border border-gray-200 animate-pulse" />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-80 bg-white rounded-xl border border-gray-200 animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  const errorBanner = error ? (
    <div className="flex items-center gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
      <AlertTriangle className="w-4 h-4 flex-shrink-0" />
      <span>{error}</span>
    </div>
  ) : null;

  if (!data || !data.hasData) {
    return (
      <div className="space-y-4">
        {errorBanner}
        <div className="flex items-center justify-center min-h-[60vh]">
          <EmptyState
            icon={<BarChart3 className="w-12 h-12 text-gray-400" />}
            title="No data yet"
            description={isAdmin
              ? 'Load demo data to see the dashboard in action with real reconciliation results, or upload your own files.'
              : 'Ask an administrator to load or upload data. Your account has read-only access.'}
            actionLabel={isAdmin ? (loadingDemo ? 'Loading...' : 'Load Demo Data') : undefined}
            onAction={isAdmin ? loadDemo : undefined}
          />
        </div>
      </div>
    );
  }

  const stats = data.resultStats;
  const recent = data.recentResults || [];
  const runs = data.runs || [];

  // Chart data
  const pieData = [
    { name: 'Matched', value: stats.matched, color: COLORS.matched },
    { name: 'Partial', value: stats.partial, color: COLORS.partial },
    { name: 'Review', value: stats.review, color: COLORS.review },
    { name: 'Unmatched', value: stats.unmatched, color: COLORS.unmatched },
    { name: 'Duplicate', value: stats.duplicate, color: COLORS.duplicate },
  ].filter(d => d.value > 0);

  const trendData = runs.length > 1
    ? [...runs].reverse().map((r) => ({
      date: r.run_date?.split(' ')[0]?.split('T')[0] || r.created_at?.split('T')[0] || r.id.slice(0, 8),
      matched: r.matches_found,
      unmatched: r.unmatched_count,
      total: r.records_processed,
    }))
    : [{ date: 'Current', matched: stats.settled, unmatched: stats.unmatched, total: stats.total }];

  const amountData = [{
    category: 'Amounts',
    Invoice: data.amounts.invoiceTotal,
    Payments: data.amounts.paymentTotal,
    'Bank Credits': data.amounts.bankCreditTotal,
    Outstanding: data.amounts.invoiceOutstanding,
  }];

  const excChartData = (data.exceptions.byType || []).map((row) => ({
    type: row.type.replace(/_/g, ' '),
    count: row.count,
  }));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>
          <p className="text-sm text-gray-500">Financial reconciliation overview</p>
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" icon={<RefreshCw className="w-4 h-4" />} onClick={refresh}>Refresh</Button>
          {isAdmin && (
            <>
              <Button variant="danger" size="sm" icon={<AlertTriangle className="w-4 h-4" />} onClick={clearAll} loading={clearing}>Clear All Data</Button>
              <Button variant="primary" size="sm" icon={<Upload className="w-4 h-4" />} onClick={loadDemo} loading={loadingDemo}>Load Demo Data</Button>
            </>
          )}
        </div>
      </div>

      {errorBanner}

      {/* KPI Row 1 */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <KPICard label="Total Invoices" value={data.counts.invoices} icon={<FileText className="w-5 h-5" />} borderColor="border-l-indigo-500" />
        <KPICard label="Total Payments" value={data.counts.payments} icon={<CreditCard className="w-5 h-5" />} borderColor="border-l-blue-500" />
        <KPICard label="Match Rate" value={`${stats.matchRate}%`} icon={<GitMerge className="w-5 h-5" />} borderColor="border-l-emerald-500" />
        <KPICard label="Open Exceptions" value={data.exceptions.open} icon={<AlertTriangle className="w-5 h-5" />} borderColor="border-l-red-500" />
      </div>

      {/* KPI Row 2 */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <KPICard label="Matched" value={stats.matched} icon={<TrendingUp className="w-5 h-5 text-emerald-500" />} borderColor="border-l-emerald-500" />
        <KPICard label="Partial Matches" value={stats.partial} icon={<DollarSign className="w-5 h-5 text-amber-500" />} borderColor="border-l-amber-500" />
        <KPICard label="Duplicates Detected" value={stats.duplicate} icon={<AlertTriangle className="w-5 h-5 text-purple-500" />} borderColor="border-l-purple-500" />
        <KPICard label="Outstanding" value={fmt(data.amounts.invoiceOutstanding)} icon={<TrendingDown className="w-5 h-5 text-red-500" />} borderColor="border-l-red-500" />
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Reconciliation Status Donut */}
        <Card title="Reconciliation Status">
          <div className="h-72">
            {pieData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={pieData} cx="50%" cy="50%" innerRadius={60} outerRadius={100} dataKey="value" paddingAngle={3}>
                    {pieData.map((entry, i) => <Cell key={i} fill={entry.color} />)}
                  </Pie>
                  <Tooltip formatter={(v) => [v, 'Count']} />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex items-center justify-center h-full text-gray-400">No reconciliation data</div>
            )}
          </div>
        </Card>

        {/* Reconciliation Trend */}
        <Card title="Reconciliation Trend">
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={trendData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="date" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} />
                <Tooltip />
                <Legend />
                <Line type="monotone" dataKey="matched" stroke="#10b981" strokeWidth={2} name="Matched" />
                <Line type="monotone" dataKey="unmatched" stroke="#ef4444" strokeWidth={2} name="Unmatched" />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </Card>

        {/* Amount Reconciliation */}
        <Card title="Amount Overview">
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={amountData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="category" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} tickFormatter={(v) => fmt(Number(v), data.currency).replace(/\.\d+$/, '')} width={90} />
                <Tooltip formatter={(v) => fmt(Number(v), data.currency)} />
                <Legend />
                <Bar dataKey="Invoice" fill="#6366f1" radius={[4,4,0,0]} />
                <Bar dataKey="Payments" fill="#10b981" radius={[4,4,0,0]} />
                <Bar dataKey="Bank Credits" fill="#0ea5e9" radius={[4,4,0,0]} />
                <Bar dataKey="Outstanding" fill="#ef4444" radius={[4,4,0,0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>

        {/* Exception Breakdown */}
        <Card title="Exception Breakdown (active)">
          <div className="h-72">
            {excChartData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={excChartData} layout="vertical">
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis type="number" tick={{ fontSize: 12 }} allowDecimals={false} />
                  <YAxis dataKey="type" type="category" tick={{ fontSize: 11 }} width={150} />
                  <Tooltip />
                  <Bar dataKey="count" fill="#f59e0b" radius={[0,4,4,0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex items-center justify-center h-full text-gray-400">No active exceptions</div>
            )}
          </div>
        </Card>
      </div>

      {/* Recent Results */}
      {recent.length > 0 && (
        <Card title="Recent Reconciliation Results" action={
          <Link href="/reconciliation" className="text-sm text-indigo-600 hover:text-indigo-800">View All →</Link>
        }>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100">
                  <th className="text-left py-3 px-4 font-medium text-gray-600">Invoice</th>
                  <th className="text-left py-3 px-4 font-medium text-gray-600">Customer</th>
                  <th className="text-right py-3 px-4 font-medium text-gray-600">Amount</th>
                  <th className="text-center py-3 px-4 font-medium text-gray-600">Confidence</th>
                  <th className="text-center py-3 px-4 font-medium text-gray-600">Type</th>
                  <th className="text-center py-3 px-4 font-medium text-gray-600">Status</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((r: ReconciliationResultRow) => (
                  <tr key={r.id} className="border-b border-gray-50 hover:bg-gray-50">
                    <td className="py-3 px-4 font-medium">{r.invoice_id || r.pay_id || r.bank_txn_id || '-'}</td>
                    <td className="py-3 px-4 text-gray-600">{r.inv_customer || r.pay_customer || r.bank_payer || '-'}</td>
                    <td className="py-3 px-4 text-right">{fmt(r.inv_amount || r.allocated_amount || 0)}</td>
                    <td className="py-3 px-4 text-center"><ConfidenceScore score={r.confidence_score} /></td>
                    <td className="py-3 px-4 text-center"><StatusBadge status={r.match_type} /></td>
                    <td className="py-3 px-4 text-center"><StatusBadge status={r.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
