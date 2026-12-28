'use client';

import { useState } from 'react';
import { Download, FileText, CreditCard, AlertTriangle, TrendingUp, Printer, FileJson } from 'lucide-react';
import Card from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import { useCurrency } from '@/components/providers/CurrencyProvider';

const REPORT_TYPES = [
  { id: 'reconciliation_summary', label: 'Reconciliation Summary', icon: TrendingUp, description: 'Overview of reconciliation runs and match statistics' },
  { id: 'outstanding_invoices', label: 'Outstanding Invoices', icon: FileText, description: 'All invoices with pending payments' },
  { id: 'unmatched_transactions', label: 'Unmatched Transactions', icon: AlertTriangle, description: 'Invoices, bank transactions and payments that could not be matched' },
  { id: 'exception_report', label: 'Exception Report', icon: AlertTriangle, description: 'Active exceptions with status and priority' },
  { id: 'payment_report', label: 'Payment Report', icon: CreditCard, description: 'All payment gateway transactions' },
];

interface ReportColumn { key: string; label: string }
interface ReportTable { key: string; title: string; columns: ReportColumn[]; rows: Record<string, unknown>[] }
interface ReportSummaryItem { label: string; value: string | number }
interface ReportResponse {
  type: string;
  label: string;
  generated_at: string;
  currency: string;
  summary: ReportSummaryItem[];
  tables: ReportTable[];
}

const PREVIEW_ROWS = 100;

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function ReportsPage() {
  const { currency, format: fmt } = useCurrency();
  const [selectedReport, setSelectedReport] = useState<string | null>(null);
  const [report, setReport] = useState<ReportResponse | null>(null);
  const [includeSuperseded, setIncludeSuperseded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyTable, setBusyTable] = useState('');
  const [error, setError] = useState('');

  const generateReport = async (type: string, includeOld = includeSuperseded) => {
    setSelectedReport(type);
    setLoading(true);
    setError('');
    setReport(null);
    try {
      const res = await fetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, include_superseded: includeOld }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || `Could not generate the report (${res.status})`);
      } else {
        setReport(data as ReportResponse);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not generate the report.');
    } finally {
      setLoading(false);
    }
  };

  const exportTableCsv = async (tableKey: string) => {
    if (!selectedReport) return;
    setBusyTable(tableKey);
    setError('');
    try {
      const res = await fetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: selectedReport, format: 'csv', table: tableKey, include_superseded: includeSuperseded }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || `Could not export CSV (${res.status})`);
        return;
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const filename = /filename="([^"]+)"/.exec(cd)?.[1] || `${selectedReport}-${tableKey}.csv`;
      downloadBlob(filename, blob);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not export CSV.');
    } finally {
      setBusyTable('');
    }
  };

  const exportJson = () => {
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    downloadBlob(`${report.type}-${new Date().toISOString().slice(0, 10)}.json`, blob);
  };

  const isMoneyColumn = (key: string) => /(amount|total|outstanding|paid)/i.test(key);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Reports</h1>
        <p className="text-sm text-gray-500">Generate, preview and download financial reports (amounts shown in {currency})</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 print:hidden">
        {REPORT_TYPES.map(r => (
          <Card key={r.id} className={`cursor-pointer hover:shadow-md transition-shadow ${selectedReport === r.id ? 'ring-2 ring-indigo-500' : ''}`} onClick={() => generateReport(r.id)}>
            <div className="flex items-start gap-3">
              <div className="p-2 bg-indigo-50 rounded-lg">
                <r.icon className="w-5 h-5 text-indigo-600" />
              </div>
              <div>
                <h3 className="font-medium text-gray-900">{r.label}</h3>
                <p className="text-sm text-gray-500 mt-1">{r.description}</p>
              </div>
            </div>
          </Card>
        ))}
      </div>

      {selectedReport === 'exception_report' && (
        <label className="flex items-center gap-2 text-sm text-gray-600 print:hidden">
          <input
            type="checkbox"
            checked={includeSuperseded}
            onChange={(e) => {
              setIncludeSuperseded(e.target.checked);
              generateReport('exception_report', e.target.checked);
            }}
          />
          Include exceptions superseded by newer runs (historical)
        </label>
      )}

      {error && (
        <div className="flex items-center gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && (
        <Card>
          <div className="flex items-center justify-center py-12">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600" />
            <span className="ml-3 text-gray-600">Generating report...</span>
          </div>
        </Card>
      )}

      {report && !loading && (
        <div className="space-y-6">
          <Card>
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <h2 className="text-lg font-semibold text-gray-900">{report.label}</h2>
                <p className="text-xs text-gray-500 mt-1">
                  Generated {new Date(report.generated_at).toLocaleString()} · currency {report.currency}
                </p>
              </div>
              <div className="flex gap-2 print:hidden">
                <Button variant="secondary" size="sm" icon={<FileJson className="w-4 h-4" />} onClick={exportJson}>Download JSON</Button>
                <Button variant="primary" size="sm" icon={<Printer className="w-4 h-4" />} onClick={() => window.print()}>Print / PDF</Button>
              </div>
            </div>
            {report.summary.length > 0 && (
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 mt-5">
                {report.summary.map((s) => (
                  <div key={s.label} className="p-3 rounded-lg bg-gray-50 border border-gray-100">
                    <p className="text-xs text-gray-500">{s.label}</p>
                    <p className="text-base font-semibold text-gray-900 mt-1 break-words">{s.value}</p>
                  </div>
                ))}
              </div>
            )}
          </Card>

          {report.tables.map((table) => (
            <Card
              key={table.key}
              title={`${table.title} (${table.rows.length})`}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Download className="w-4 h-4" />}
                  onClick={() => exportTableCsv(table.key)}
                  loading={busyTable === table.key}
                  disabled={busyTable !== ''}
                >
                  Export CSV
                </Button>
              }
            >
              {table.rows.length === 0 ? (
                <p className="text-sm text-gray-500 py-6 text-center">No rows for this table.</p>
              ) : (
                <>
                  <div className="overflow-x-auto max-h-[480px]">
                    <table className="w-full text-sm">
                      <thead className="sticky top-0 bg-white">
                        <tr className="border-b border-gray-200">
                          {table.columns.map((c) => (
                            <th key={c.key} className={`py-2 px-3 font-medium text-gray-600 whitespace-nowrap ${isMoneyColumn(c.key) ? 'text-right' : 'text-left'}`}>
                              {c.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {table.rows.slice(0, PREVIEW_ROWS).map((row, i) => (
                          <tr key={i} className="border-b border-gray-50 hover:bg-gray-50">
                            {table.columns.map((c) => {
                              const value = row[c.key];
                              const display = value === null || value === undefined || value === ''
                                ? '-'
                                : isMoneyColumn(c.key) && Number.isFinite(Number(value)) && typeof value !== 'string'
                                  ? fmt(Number(value), String(row.currency || report.currency))
                                  : typeof value === 'object'
                                    ? JSON.stringify(value)
                                    : String(value);
                              return (
                                <td key={c.key} className={`py-2 px-3 ${isMoneyColumn(c.key) ? 'text-right whitespace-nowrap' : 'text-gray-600'}`}>
                                  {display}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {table.rows.length > PREVIEW_ROWS && (
                    <p className="text-xs text-gray-500 mt-3">
                      Showing the first {PREVIEW_ROWS} of {table.rows.length} rows. Export CSV to get the full table.
                    </p>
                  )}
                </>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
