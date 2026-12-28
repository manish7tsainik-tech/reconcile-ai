'use client';

import { useState, useCallback, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useDropzone } from 'react-dropzone';
import { FileText, CheckCircle, AlertTriangle, ArrowRight, X, FileSpreadsheet, Image as ImageIcon, CreditCard, RefreshCw } from 'lucide-react';
import Card from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import Select from '@/components/ui/Select';
import { errorMessage } from '@/lib/api';
import { AUTO_MAP, buildImportPayload, detectType, isCsv, isImage, isPdf, parseCSV, parseOcrText } from '@/lib/importer';

type Step = 'upload' | 'preview' | 'mapping' | 'validate' | 'import';
type FileType = 'invoices' | 'bank' | 'payments';

interface UploadedFile {
  id: string;
  file: File;
  name: string;
  headers: string[];
  rows: Record<string, string>[];
  type: FileType;
  mapping: { source: string; target: string }[];
  ocrError?: string;
}

const MAX_OCR_PAGES = 5;

const ocrImageToText = async (blob: Blob): Promise<{ psm4: string; psm11: string | null }> => {
  const { createWorker, PSM } = await import('tesseract.js');
  // Use the OCR assets bundled in /public/ocr so PDF/image reading works offline
  // without depending on third-party CDNs. The worker must be loaded from a
  // same-origin URL (not a blob) so the core's .wasm and language files resolve
  // relative to it.
  const origin = window.location.origin;
  const worker = await createWorker('eng', 1, {
    workerPath: `${origin}/ocr/worker.min.js`,
    workerBlobURL: false,
    corePath: `${origin}/ocr`,
    langPath: `${origin}/ocr`,
    gzip: true,
  });
  try {
    // PSM 4 (single column of variable-size text) reads bordered invoice tables
    // reliably, where the default auto layout sometimes drops the totals table.
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_COLUMN });
    const first = await worker.recognize(blob);
    let sparse: string | null = null;
    const parsedFirst = parseOcrText(first.data.text);
    if (!parsedFirst.row['total']) {
      // Fallback: sparse-text mode picks up isolated amounts/tables.
      try {
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
        const second = await worker.recognize(blob);
        sparse = second.data.text;
      } catch {
        sparse = null;
      }
    }
    return { psm4: first.data.text, psm11: sparse };
  } finally {
    await worker.terminate();
  }
};

/** Pick whichever OCR pass produced the most usable invoice fields. */
const parseBestOcr = (result: { psm4: string; psm11: string | null }) => {
  const primary = parseOcrText(result.psm4);
  if (primary.row['total'] || !result.psm11) return { text: result.psm4, parsed: primary };
  const secondary = parseOcrText(result.psm11);
  if (secondary.row['total']) return { text: result.psm11, parsed: secondary };
  return { text: result.psm4, parsed: primary };
};

/**
 * Extract invoice text per page from a PDF. Text-based PDFs return their combined
 * text layer; scanned PDFs (no text layer) are rendered and OCR'd page by page, up
 * to MAX_OCR_PAGES pages, so a multi-page scan yields one invoice row per page.
 */
const pdfToPageTexts = async (file: File): Promise<string[]> => {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/ocr/pdf.worker.min.mjs';
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data }).promise;
  let text = '';
  for (let p = 1; p <= Math.min(doc.numPages, 3); p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    text += tc.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
    if (text.trim().length > 80) break;
  }
  if (text.trim().length >= 20) return [text];

  // No text layer → scanned PDF. OCR each page separately.
  const pageCount = Math.min(doc.numPages, MAX_OCR_PAGES);
  const pages: string[] = [];
  for (let p = 1; p <= pageCount; p++) {
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 2.5 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) { pages.push(''); continue; }
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, viewport }).promise;
    const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    pages.push(blob ? parseBestOcr(await ocrImageToText(blob)).text : '');
  }
  return pages;
};

const DropZoneBox = ({ dz, title, desc, icon, activeColor }: { dz: { getRootProps: () => unknown; getInputProps: () => unknown; isDragActive: boolean }; title: string; desc: ReactNode; icon: ReactNode; activeColor: string }) => {
  const { getRootProps, getInputProps, isDragActive } = dz;
  return (
    <div {...(getRootProps() as object)} className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors ${isDragActive ? 'border-indigo-400 bg-indigo-50' : activeColor}`}>
      <input {...(getInputProps() as object)} />
      {icon}
      <p className="text-base font-medium text-gray-700">{isDragActive ? 'Drop your files here' : title}</p>
      <p className="text-xs text-gray-500 mt-1">{desc}</p>
    </div>
  );
};

export default function UploadPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>('upload');
  const [files, setFiles] = useState<UploadedFile[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [importing, setImporting] = useState(false);
  const [importResults, setImportResults] = useState<{ name: string; type: string; count: number; skipped: number }[]>([]);
  const [error, setError] = useState('');

  const TARGET_FIELDS: Record<string, { value: string; label: string }[]> = {
    invoices: [
      { value: 'invoice_id', label: 'Invoice ID' },
      { value: 'customer_name', label: 'Customer Name' },
      { value: 'invoice_date', label: 'Invoice Date' },
      { value: 'due_date', label: 'Due Date' },
      { value: 'invoice_amount', label: 'Amount' },
      { value: 'tax', label: 'Tax' },
      { value: 'total_amount', label: 'Total Amount' },
      { value: 'currency', label: 'Currency' },
      { value: 'reference_number', label: 'Reference Number' },
      { value: 'status', label: 'Status' },
    ],
    bank: [
      { value: 'transaction_id', label: 'Transaction ID' },
      { value: 'transaction_date', label: 'Transaction Date' },
      { value: 'description', label: 'Description' },
      { value: 'reference_number', label: 'Reference Number' },
      { value: 'payer_name', label: 'Payer Name' },
      { value: 'amount', label: 'Amount' },
      { value: 'debit_amount', label: 'Debit Amount' },
      { value: 'credit_amount', label: 'Credit Amount' },
      { value: 'currency', label: 'Currency' },
      { value: 'transaction_type', label: 'Transaction Type' },
      { value: 'bank_account', label: 'Bank Account' },
    ],
    payments: [
      { value: 'payment_id', label: 'Payment ID' },
      { value: 'order_id', label: 'Order ID' },
      { value: 'transaction_id', label: 'Transaction ID' },
      { value: 'customer_name', label: 'Customer Name' },
      { value: 'payment_date', label: 'Payment Date' },
      { value: 'amount', label: 'Amount' },
      { value: 'currency', label: 'Currency' },
      { value: 'payment_method', label: 'Payment Method' },
      { value: 'gateway', label: 'Gateway' },
      { value: 'reference_number', label: 'Reference Number' },
      { value: 'status', label: 'Status' },
    ],
  };

  const [reading, setReading] = useState<string[]>([]);

  const onDrop = useCallback((acceptedFiles: File[], forcedType?: FileType) => {
    if (acceptedFiles.length === 0) return;
    setError('');
    setReading(acceptedFiles.map(f => f.name));
    const readers = acceptedFiles.map(f => new Promise<UploadedFile>(async (resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      try {
        if (isCsv(f.name)) {
          const text = await f.text().catch(() => '');
          const { headers, rows } = parseCSV(text);
          const type = forcedType || detectType(headers);
          const autoMapping = headers.map(h => ({
            source: h,
            target: AUTO_MAP[h.toLowerCase().trim()] || '',
          }));
          resolve({ id, file: f, name: f.name, headers, rows, type, mapping: autoMapping });
          return;
        }

        const pageTexts: string[] = [];
        let ocrErr = '';
        try {
          if (isPdf(f.name)) {
            pageTexts.push(...await pdfToPageTexts(f));
          } else if (isImage(f.name)) {
            pageTexts.push(parseBestOcr(await ocrImageToText(f)).text);
          } else {
            resolve({ id, file: f, name: f.name, headers: [], rows: [], type: 'invoices', mapping: [], ocrError: 'Unsupported file type. Use CSV for statements, or PDF/JPG/PNG for invoices.' });
            return;
          }
        } catch (e) {
          ocrErr = e instanceof Error ? e.message : String(e);
        }

        const nonEmptyPages = pageTexts.filter((t) => t.trim().length > 0);
        if (nonEmptyPages.length === 0) {
          resolve({ id, file: f, name: f.name, headers: [], rows: [], type: 'invoices', mapping: [], ocrError: ocrErr || 'No text could be extracted from this file.' });
          return;
        }

        // Parse every page separately: a multi-page scanned PDF yields one invoice
        // row per page that contains recognizable invoice fields.
        const parsedPages = nonEmptyPages.map((t) => parseOcrText(t));
        const headerOrder = ['invoice number', 'invoice date', 'due date', 'customer', 'amount', 'tax', 'total', 'currency'];
        const headers = headerOrder.filter((h) => parsedPages.some((p) => p.headers.includes(h)));
        const rows = parsedPages.filter((p) => p.headers.length > 0).map((p) => p.row);
        if (rows.length === 0) {
          const pageNote = nonEmptyPages.length > 1 ? ` (${nonEmptyPages.length} pages read)` : '';
          resolve({ id, file: f, name: f.name, headers: [], rows: [], type: 'invoices', mapping: [], ocrError: ocrErr || `Text was read${pageNote}, but no invoice fields (number, date, amount) could be detected. Make sure the scan is clear and shows an invoice number and total.` });
          return;
        }
        const autoMapping = headers.map(h => ({
          source: h,
          target: AUTO_MAP[h.toLowerCase().trim()] || '',
        }));
        // PDF/image invoices always upload as invoices, regardless of which dropzone was used.
        resolve({ id, file: f, name: f.name, headers, rows, type: 'invoices', mapping: autoMapping });
      } catch (e) {
        resolve({ id, file: f, name: f.name, headers: [], rows: [], type: 'invoices', mapping: [], ocrError: e instanceof Error ? e.message : String(e) });
      }
    }));

    Promise.all(readers).then(fs => {
      setReading([]);
      const valid = fs.filter(f => f.headers.length > 0);
      if (valid.length === 0) {
        const failed = fs.find(f => f.ocrError);
        if (failed) {
          setError(`Could not read ${failed.name}: ${failed.ocrError}`);
        } else if (acceptedFiles.length === 0) {
          setError('No files were received by the uploader. Check the file dialog or drag-and-drop permissions.');
        } else {
          setError(`None of the files could be read. Received: ${acceptedFiles.map(f => `${f.name} (${f.type || 'no type'})`).join(', ') || 'none'}`);
        }
        return;
      }
      setFiles(prev => [...prev, ...valid]);
      setError('');
    });
  }, []);

  const ACCEPT_STATEMENT = {
    'text/csv': ['.csv'],
    'application/vnd.ms-excel': ['.csv'],
    'text/plain': ['.csv'],
  };
  const ACCEPT_INVOICE = {
    'text/csv': ['.csv'],
    'application/vnd.ms-excel': ['.csv'],
    'text/plain': ['.csv'],
    'application/pdf': ['.pdf'],
    'image/jpeg': ['.jpg', '.jpeg'],
    'image/png': ['.png'],
  };
  const onDropRejected = (rejections: { file: File }[]) => {
    if (rejections.length > 0) {
      setError(`Unsupported file${rejections.length > 1 ? 's' : ''}: ${rejections.map(r => r.file.name).join(', ')}. Use CSV for statements and CSV/PDF/JPG/PNG for invoices.`);
    }
  };
  const dropInv = useDropzone({ onDrop: (f: File[]) => onDrop(f, 'invoices'), onDropRejected, accept: ACCEPT_INVOICE, multiple: true });
  const dropBank = useDropzone({ onDrop: (f: File[]) => onDrop(f, 'bank'), onDropRejected, accept: ACCEPT_STATEMENT, multiple: true });
  const dropPay = useDropzone({ onDrop: (f: File[]) => onDrop(f, 'payments'), onDropRejected, accept: ACCEPT_STATEMENT, multiple: true });

  const removeFile = (id: string) => {
    const next = files.filter(f => f.id !== id);
    setFiles(next);
    setActiveIndex(0);
    if (next.length === 0) { setStep('upload'); setError(''); }
  };

  const downloadSample = (type: 'invoices' | 'bank' | 'payments') => {
    const samples: Record<string, string> = {
      invoices: `invoice_id,customer_name,invoice_date,due_date,invoice_amount,tax,total_amount,currency,reference_number,status\nINV-1001,Acme Corp,2026-08-01,2026-08-31,10000,1800,11800,INR,REF-1001,pending\nINV-1002,Globex Inc,2026-08-02,2026-09-01,25000,4500,29500,INR,REF-1002,pending`,
      bank: `transaction_id,transaction_date,description,reference_number,payer_name,amount,currency,transaction_type,bank_account\nTXN-9001,2026-08-03,Payment for invoice,REF-1001,Acme Corp,11800,INR,credit,primary\nTXN-9002,2026-08-04,Payment received,REF-1002,Globex Inc,29500,INR,credit,primary`,
      payments: `payment_id,order_id,transaction_id,customer_name,payment_date,amount,currency,payment_method,gateway,reference_number,status\nPAY-5001,ORD-2001,TXN-7001,Acme Corp,2026-08-03,11800,INR,UPI,Razorpay,REF-1001,completed\nPAY-5002,ORD-2002,TXN-7002,Globex Inc,2026-08-04,29500,INR,card,Stripe,REF-1002,completed`,
    };
    const content = samples[type];
    const blob = new Blob([content], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sample-${type}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const applyAutoMap = (index: number) => {
    const f = files[index];
    const autoMapping = f.headers.map(h => ({
      source: h,
      target: AUTO_MAP[h.toLowerCase().trim()] || '',
    }));
    updateFile(index, { mapping: autoMapping });
  };

  const updateFile = (index: number, patch: Partial<UploadedFile>) => {
    setFiles(prev => prev.map((f, i) => i === index ? { ...f, ...patch } : f));
  };

  const buildPayload = (f: UploadedFile): { endpoint: string; payload: Record<string, unknown>[] } =>
    buildImportPayload({ type: f.type, rows: f.rows, mapping: f.mapping });

  const importData = async () => {
    setImporting(true);
    setError('');
    try {
      const results: { name: string; type: string; count: number; skipped: number }[] = [];
      for (const f of files) {
        const { endpoint, payload } = buildPayload(f);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ invoices: payload, transactions: payload }),
        });
        if (!res.ok) throw new Error(`Import failed for ${f.name}: ${res.status}`);
        const json = await res.json();
        results.push({ name: f.name, type: f.type, count: json.imported ?? payload.length, skipped: json.skipped ?? 0 });
      }
      setImportResults(results);
      setStep('import');
    } catch (e) {
      setError(errorMessage(e) || 'Import failed. Please check your files and try again.');
    }
    setImporting(false);
  };

  const STEPS = ['upload', 'preview', 'mapping', 'validate', 'import'];
  const stepIndex = STEPS.indexOf(step);
  const totalRows = files.reduce((s, f) => s + f.rows.length, 0);
  const TYPE_LABEL: Record<string, string> = {
    invoices: 'Invoices',
    bank: 'Bank Transactions',
    payments: 'Payment Gateway',
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Upload Data</h1>
        <p className="text-sm text-gray-500">Upload your invoice, accounting ledger (bank statement), and payment gateway statement together, then reconcile them</p>
      </div>

      {error && (
        <div className="flex items-center gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Progress Steps */}
      <div className="flex items-center gap-2 flex-wrap">
        {STEPS.map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            <div className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium ${i <= stepIndex ? 'bg-indigo-600 text-white' : 'bg-gray-200 text-gray-500'}`}>
              {i < stepIndex ? <CheckCircle className="w-4 h-4" /> : i + 1}
            </div>
            <span className={`text-sm ${i <= stepIndex ? 'text-gray-900 font-medium' : 'text-gray-400'}`}>{s.charAt(0).toUpperCase() + s.slice(1)}</span>
            {i < STEPS.length - 1 && <ArrowRight className="w-4 h-4 text-gray-300" />}
          </div>
        ))}
      </div>

      {/* Upload Step */}
      {step === 'upload' && (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Card className="border-t-4 border-t-indigo-500" title="1 · Invoices">
              <DropZoneBox dz={dropInv} title="Drop invoice CSVs or PDF/JPG/PNG documents" desc={<>Text PDFs and JPG/PNG invoices are auto-read (OCR) as one invoice row each. Multi-page scanned PDFs are OCR&apos;d page by page (up to {MAX_OCR_PAGES} pages), one row per invoice page.</>} icon={<FileText className="w-8 h-8 text-indigo-500 mx-auto mb-2" />} activeColor="border-gray-200 hover:border-indigo-300" />
              <Button variant="ghost" size="sm" className="mt-3" onClick={() => downloadSample('invoices')}>Download invoice sample</Button>
            </Card>
            <Card className="border-t-4 border-t-blue-500" title="2 · Accounting Ledger (Bank Statement)">
              <DropZoneBox dz={dropBank} title="Drop your bank statement CSV" desc="Credit/debit transactions from your bank — the ledger to match invoices against." icon={<FileSpreadsheet className="w-8 h-8 text-blue-500 mx-auto mb-2" />} activeColor="border-gray-200 hover:border-blue-300" />
              <Button variant="ghost" size="sm" className="mt-3" onClick={() => downloadSample('bank')}>Download bank statement sample</Button>
            </Card>
            <Card className="border-t-4 border-t-emerald-500" title="3 · Payment Statement (Gateway)">
              <DropZoneBox dz={dropPay} title="Drop your payment/gateway statement CSV" desc="Payment gateway settlements and settlements (Razorpay, Stripe, etc.)." icon={<CreditCard className="w-8 h-8 text-emerald-500 mx-auto mb-2" />} activeColor="border-gray-200 hover:border-emerald-300" />
              <Button variant="ghost" size="sm" className="mt-3" onClick={() => downloadSample('payments')}>Download payment gateway sample</Button>
            </Card>
          </div>

          {reading.length > 0 && (
            <div className="flex items-center gap-2 p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-700">
              <RefreshCw className="w-4 h-4 flex-shrink-0 animate-spin" />
              <span>Reading {reading.join(', ')}… {reading.some(n => !isCsv(n)) ? 'Running OCR on scanned pages, this can take a few seconds.' : ''}</span>
            </div>
          )}

          <Card title="How it works">
            <p className="text-xs text-gray-500">Tip: Upload all three source documents for one period, then run reconciliation. Each CSV is auto-classified by its columns, but you can change a file&apos;s type (Invoice / Bank / Payment Gateway) on the next screen if needed.</p>
          </Card>

          {files.length > 0 && (
            <Card>
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-2 text-sm text-gray-600">
                  <CheckCircle className="w-4 h-4 text-emerald-500" />
                  <span><strong>{files.length}</strong> file{files.length > 1 ? 's' : ''} added{files.length > 1 ? ' — drop more if needed, then continue' : ''}</span>
                </div>
                <Button variant="primary" iconRight={<ArrowRight className="w-4 h-4" />} onClick={() => { setActiveIndex(0); setStep('preview'); }}>Preview Files</Button>
              </div>
            </Card>
          )}
        </>
      )}

      {/* Preview Step */}
      {step === 'preview' && files.length > 0 && (
        <>
          {/* File list */}
          <Card>
            <h3 className="text-sm font-medium text-gray-900 mb-3">Your files ({files.length})</h3>
            <div className="space-y-2">
              {files.map((f, i) => (
                <div key={f.id} className={`flex items-center gap-3 p-3 rounded-lg border ${i === activeIndex ? 'border-indigo-300 bg-indigo-50' : 'border-gray-200'}`}>
                  {isPdf(f.name) ? <FileText className="w-5 h-5 text-indigo-600 flex-shrink-0" /> : isImage(f.name) ? <ImageIcon className="w-5 h-5 text-indigo-600 flex-shrink-0" /> : <FileSpreadsheet className="w-5 h-5 text-indigo-600 flex-shrink-0" />}
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-900 truncate">{f.name}</p>
                    <p className="text-xs text-gray-500">{f.rows.length} rows · {f.headers.length} columns</p>
                  </div>
                  <Select
                    value={f.type}
                    onChange={(e) => updateFile(i, { type: e.target.value as 'invoices' | 'bank' | 'payments' })}
                    className="w-44"
                    options={[
                      { value: 'invoices', label: 'Invoices' },
                      { value: 'bank', label: 'Bank Transactions' },
                      { value: 'payments', label: 'Payment Gateway' },
                    ]}
                  />
                  <button onClick={() => removeFile(f.id)} className="p-1 rounded hover:bg-red-50 text-gray-400 hover:text-red-600">
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
            {files.length > 1 && (
              <div className="flex items-center gap-2 mt-3 text-sm text-emerald-600">
                <CheckCircle className="w-4 h-4" />
                <span>Multiple sources detected — they&apos;ll all be imported so you can reconcile them together.</span>
              </div>
            )}
          </Card>

          {/* Active file preview */}
          <Card title={`Preview: ${files[activeIndex].name}`}>
            <p className="text-sm text-gray-500 mb-4">{files[activeIndex].rows.length} rows, {files[activeIndex].headers.length} columns</p>
            <div className="overflow-x-auto max-h-64">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200">{files[activeIndex].headers.map(h => <th key={h} className="px-3 py-2 text-left font-medium text-gray-600">{h}</th>)}</tr>
                </thead>
                <tbody>
                  {files[activeIndex].rows.slice(0, 5).map((row, i) => (
                    <tr key={i} className="border-b border-gray-50">{files[activeIndex].headers.map(h => <td key={h} className="px-3 py-2 text-gray-500">{row[h]}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex justify-end gap-2 mt-4">
              <Button variant="ghost" onClick={() => { setStep('upload'); setFiles([]); }}>Back</Button>
              <Button variant="primary" onClick={() => { files.forEach((_, i) => applyAutoMap(i)); setActiveIndex(0); setStep('mapping'); }}>Map Columns</Button>
            </div>
          </Card>
        </>
      )}

      {/* Mapping Step */}
      {step === 'mapping' && (
        <Card title={`Column Mapping — ${files[activeIndex].name}`}>
          <p className="text-sm text-gray-500 mb-4">Map source columns to target fields for {TYPE_LABEL[files[activeIndex].type]}</p>
          <div className="space-y-3">
            {files[activeIndex].mapping.map((m, i) => (
              <div key={i} className="flex items-center gap-3">
                <span className="w-48 text-sm font-mono bg-gray-50 px-3 py-2 rounded truncate">{m.source}</span>
                <ArrowRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                <Select
                  value={m.target}
                  onChange={(e) => {
                    const newMapping = [...files[activeIndex].mapping];
                    newMapping[i].target = e.target.value;
                    const idx = activeIndex;
                    setFiles(prev => prev.map((f, j) => j === idx ? { ...f, mapping: newMapping } : f));
                  }}
                  options={[
                    { value: '', label: '-- Skip --' },
                    ...TARGET_FIELDS[files[activeIndex].type],
                  ]}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-between items-center gap-2 mt-4">
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => applyAutoMap(activeIndex)}>Auto Map</Button>
            </div>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setStep('preview')}>Back</Button>
              <Button variant="primary" onClick={() => {
                if (activeIndex < files.length - 1) {
                  setActiveIndex(activeIndex + 1);
                } else {
                  setStep('validate');
                }
              }}>
                {activeIndex < files.length - 1 ? `Next File (${files.length - activeIndex - 1} left)` : 'Validate'}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* Validate Step */}
      {step === 'validate' && (
        <Card title="Validation Results">
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-emerald-600">
              <CheckCircle className="w-5 h-5" />
              <span>{totalRows} total records ready across {files.length} file(s)</span>
            </div>
            <div className="space-y-1">
              {files.map((f) => (
                <div key={f.id} className="flex items-center gap-2 text-gray-500 text-sm">
                  <FileText className="w-4 h-4" />
                  <span>{f.name} → {TYPE_LABEL[f.type]} ({f.rows.length} rows, {f.mapping.filter(m => m.target).length} columns mapped)</span>
                </div>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => setStep('mapping')}>Back</Button>
            <Button variant="primary" onClick={importData} loading={importing}>Import All Files</Button>
          </div>
        </Card>
      )}

      {/* Import Complete Step */}
      {step === 'import' && (
        <Card>
          <div className="text-center py-8">
            <CheckCircle className="w-16 h-16 text-emerald-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold text-gray-900 mb-2">Import Complete!</h2>
            <p className="text-gray-500 mb-4">{totalRows} records imported.</p>
            <div className="max-w-md mx-auto space-y-2 text-left">
              {importResults.map((r, i) => (
                <div key={i} className="flex items-center justify-between p-3 rounded-lg bg-gray-50 border border-gray-100 text-sm">
                  <span className="text-gray-700 truncate">{r.name}</span>
                  <span className="text-gray-500 ml-2">{TYPE_LABEL[r.type]}: <strong>{r.count}</strong>{r.skipped > 0 && <span className="text-amber-600"> ({r.skipped} duplicate{ r.skipped === 1 ? '' : 's'} skipped)</span>}</span>
                </div>
              ))}
            </div>
            <div className="flex justify-center gap-2 mt-6">
              <Button variant="secondary" onClick={() => { setStep('upload'); setFiles([]); setImportResults([]); }}>Upload More</Button>
              <Button variant="primary" onClick={() => router.push('/reconciliation')}>Run Reconciliation Now</Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
