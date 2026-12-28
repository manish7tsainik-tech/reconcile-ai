import { NextResponse } from 'next/server';
import { execute, queryOne } from '@/database/connection';
import type { Invoice } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { requireAdmin } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { id } = await params;
    const existing = await queryOne<Invoice>('SELECT * FROM invoices WHERE id = ?', [id]);
    if (!existing) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    const body = (await request.json()) as Partial<Invoice>;
    const cleaned: Partial<Invoice> = {};
    for (const key of ['invoice_date', 'due_date', 'customer_name', 'reference_number', 'status'] as const) {
      if (body[key] !== undefined) cleaned[key] = String(body[key]).trim();
    }
    let amount = existing.invoice_amount;
    let tax = existing.tax;
    let total = existing.total_amount;
    if (body.invoice_amount !== undefined) amount = Number(body.invoice_amount) || 0;
    if (body.tax !== undefined) tax = Number(body.tax) || 0;
    if (body.total_amount !== undefined) total = Number(body.total_amount) || amount + tax;
    if (body.invoice_amount !== undefined && body.total_amount === undefined) total = amount + tax;

    const sets: string[] = [];
    const paramsArr: unknown[] = [];
    for (const [key, val] of Object.entries(cleaned)) {
      sets.push(`${key} = ?`);
      paramsArr.push(val === '' ? null : val);
    }
    paramsArr.push(amount, tax, total, total - existing.paid_amount, id);

    await execute(
      `UPDATE invoices SET ${sets.join(', ')}${sets.length ? ', ' : ''}invoice_amount = ?, tax = ?, total_amount = ?, outstanding = ? WHERE id = ?`,
      paramsArr
    );

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'EDIT',
      recordType: 'invoice',
      recordId: existing.invoice_id || id,
      oldValue: JSON.stringify({ amount: existing.invoice_amount, tax: existing.tax, total: existing.total_amount, customer: existing.customer_name, status: existing.status }),
      newValue: JSON.stringify({ amount, tax, total, ...cleaned }),
    });

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { id } = await params;
    const existing = await queryOne<Invoice>('SELECT * FROM invoices WHERE id = ?', [id]);
    if (!existing) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    await execute('DELETE FROM reconciliation_results WHERE invoice_id = ?', [id]);
    await execute('DELETE FROM invoices WHERE id = ?', [id]);

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'DELETE',
      recordType: 'invoice',
      recordId: existing.invoice_id || id,
      oldValue: JSON.stringify({ invoice_id: existing.invoice_id, amount: existing.total_amount, customer: existing.customer_name }),
    });

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}