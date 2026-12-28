import { NextResponse } from 'next/server';
import { transaction } from '@/database/connection';
import { errorMessage } from '@/lib/api';
import { requireAdmin } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

const CLEARED_TABLES = [
  'reconciliation_results',
  'reconciliation_runs',
  'exceptions',
  'ai_insights',
  'invoices',
  'bank_transactions',
  'payment_transactions',
];

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    // Require an explicit confirmation flag so an accidental POST cannot wipe data.
    const body = (await request.json().catch(() => ({}))) as { confirm?: string };
    if (body.confirm !== 'DELETE') {
      return NextResponse.json(
        { error: 'Confirmation required: send { "confirm": "DELETE" } to clear all financial data.' },
        { status: 400 },
      );
    }

    await transaction(async (sql) => {
      for (const table of CLEARED_TABLES) {
        await sql.execute(`DELETE FROM ${table}`);
      }
    });

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'RESET',
      recordType: 'app',
      recordId: 'all-data',
      newValue: 'Cleared invoices, bank transactions, payment transactions, results, runs, exceptions, insights',
    });

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    console.error('Reset data error:', error);
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export const maxDuration = 60;
