import { NextResponse } from 'next/server';
import { execute, queryOne } from '@/database/connection';
import type { BankTransaction } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { requireAdmin } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { id } = await params;
    const existing = await queryOne<BankTransaction>('SELECT * FROM bank_transactions WHERE id = ?', [id]);
    if (!existing) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
    }

    await execute('DELETE FROM reconciliation_results WHERE bank_transaction_id = ?', [id]);
    await execute('DELETE FROM bank_transactions WHERE id = ?', [id]);

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'DELETE',
      recordType: 'bank_transaction',
      recordId: existing.transaction_id || id,
      oldValue: JSON.stringify({ transaction_id: existing.transaction_id, amount: existing.amount, description: existing.description }),
    });

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}