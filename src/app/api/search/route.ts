import { NextResponse } from 'next/server';
import { query } from '@/database/connection';
import { errorMessage } from '@/lib/api';
import { getSessionUser } from '@/lib/auth';

/**
 * Global quick search used by the top bar: matches invoices, bank transactions
 * and gateway payments on the fields a user is most likely to type.
 */
export async function GET(request: Request) {
  try {
    const user = getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const q = (searchParams.get('q') || '').trim();
    if (!q) {
      return NextResponse.json({ query: '', invoices: [], bankTransactions: [], paymentTransactions: [] });
    }
    if (q.length > 200) {
      return NextResponse.json({ error: 'Search query is too long' }, { status: 400 });
    }
    const limit = Math.min(25, Math.max(1, parseInt(searchParams.get('limit') || '10')));
    const like = `%${q}%`;

    const [invoices, bankTransactions, paymentTransactions] = await Promise.all([
      query(
        `SELECT id, invoice_id, customer_name, invoice_date, total_amount, currency, match_status
         FROM invoices
         WHERE invoice_id ILIKE ? OR customer_name ILIKE ? OR reference_number ILIKE ?
         ORDER BY created_at DESC, invoice_id LIMIT ?`,
        [like, like, like, limit],
      ),
      query(
        `SELECT id, transaction_id, transaction_date, description, payer_name, amount, currency, match_status
         FROM bank_transactions
         WHERE transaction_id ILIKE ? OR description ILIKE ? OR payer_name ILIKE ? OR reference_number ILIKE ?
         ORDER BY created_at DESC, transaction_id LIMIT ?`,
        [like, like, like, like, limit],
      ),
      query(
        `SELECT id, payment_id, order_id, transaction_id, customer_name, payment_date, gateway, amount, currency, match_status
         FROM payment_transactions
         WHERE payment_id ILIKE ? OR transaction_id ILIKE ? OR order_id ILIKE ? OR customer_name ILIKE ? OR reference_number ILIKE ?
         ORDER BY created_at DESC, payment_id LIMIT ?`,
        [like, like, like, like, like, limit],
      ),
    ]);

    return NextResponse.json({ query: q, invoices, bankTransactions, paymentTransactions });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
