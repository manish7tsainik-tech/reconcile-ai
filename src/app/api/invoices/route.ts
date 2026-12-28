import { NextResponse } from 'next/server';
import { insertMany, query, queryOne, transaction } from '@/database/connection';
import type { Invoice, InvoiceInput, CountRow } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { getSessionUser, requireAdmin } from '@/lib/auth';
import { filterExisting } from '@/lib/dedup';
import { logAudit } from '@/lib/audit';

export async function GET(request: Request) {
  try {
    const user = getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const matchStatus = searchParams.get('match_status') || '';
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const offset = (page - 1) * limit;

    let where = 'WHERE 1=1';
    const params: (string | number)[] = [];

    if (search) {
      where += ` AND (invoice_id LIKE ? OR customer_name LIKE ? OR reference_number LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (status) {
      where += ` AND status = ?`;
      params.push(status);
    }
    if (matchStatus) {
      where += ` AND match_status = ?`;
      params.push(matchStatus);
    }

    const total = await queryOne<CountRow>(`SELECT COUNT(*) as count FROM invoices ${where}`, params);
    const invoices = await query<Invoice>(
      `SELECT * FROM invoices ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return NextResponse.json({ invoices, total: total?.count ?? 0, page, limit });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { invoices } = (await request.json()) as { invoices: InvoiceInput[] };
    const { v4: uuidv4 } = await import('uuid');

    const keyed = invoices.filter((inv) => !!inv.invoice_id);
    const keyless = invoices.filter((inv) => !inv.invoice_id);
    const { toInsert } = await filterExisting('invoices', 'invoice_id', keyed.map((inv) => inv.invoice_id));
    const toInsertSet = new Set(toInsert);
    const finalInvoices = [...keyless, ...keyed.filter((inv) => toInsertSet.has(inv.invoice_id))];
    const skipped = invoices.length - finalInvoices.length;

    const rows: unknown[][] = finalInvoices.map((inv) => {
      const amount = Number(inv.invoice_amount) || 0;
      const tax = Number(inv.tax) || 0;
      const paid = Number(inv.paid_amount) || 0;
      const totalAmount = Number(inv.total_amount) || amount + tax;
      return [
        inv.id || uuidv4(), inv.invoice_id ?? null, inv.customer_name ?? null, inv.invoice_date ?? null,
        inv.due_date ?? null, amount, tax, totalAmount,
        inv.currency || 'INR', inv.reference_number || '', inv.status || 'pending',
        'unmatched', paid, totalAmount - paid,
      ];
    });

    await transaction(async (sql) => {
      await insertMany(
        sql,
        'invoices',
        ['id', 'invoice_id', 'customer_name', 'invoice_date', 'due_date', 'invoice_amount', 'tax', 'total_amount', 'currency', 'reference_number', 'status', 'match_status', 'paid_amount', 'outstanding'],
        rows
      );
    });

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'IMPORT',
      recordType: 'invoice',
      recordId: 'batch',
      newValue: `${finalInvoices.length} imported, ${skipped} duplicate(s) skipped`,
    });

    return NextResponse.json({ success: true, imported: finalInvoices.length, skipped });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export const maxDuration = 60;
