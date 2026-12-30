import { NextResponse } from 'next/server';
import { execute, query, queryOne } from '@/database/connection';
import { errorMessage } from '@/lib/api';
import { getCurrentUser } from '@/lib/auth';
import { formatCurrency } from '@/lib/format';
import type { Notification, Settings } from '@/lib/types';

interface AlertSeed {
  /** Stable id per user + category so read state survives refetches. */
  id: string;
  title: string;
  message: string;
  type: 'warning' | 'success' | 'info' | 'error';
}

async function upsertAlert(userId: string, alert: AlertSeed): Promise<void> {
  await execute(
    `INSERT INTO notifications (id, user_id, title, message, read, type)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT (id) DO UPDATE SET
       title = EXCLUDED.title,
       message = EXCLUDED.message,
       type = EXCLUDED.type,
       read = CASE WHEN notifications.message IS DISTINCT FROM EXCLUDED.message THEN 0 ELSE notifications.read END`,
    [alert.id, userId, alert.title, alert.message, alert.type],
  );
}

/**
 * Materialise the current alerts into the notifications table for this user.
 * Rows use deterministic ids, so "mark as read" persists across fetches and the
 * alerts only become unread again when their content actually changes.
 */
async function syncAlerts(userId: string): Promise<void> {
  const settings = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
  const currency = settings?.currency || 'INR';

  const openExceptions = await queryOne<{ count: number }>(
    "SELECT COUNT(*)::int as count FROM exceptions WHERE status IN ('open', 'investigating', 'waiting')",
  );
  const excId = `alert:${userId}:exceptions`;
  if ((openExceptions?.count ?? 0) > 0) {
    const n = openExceptions!.count;
    await upsertAlert(userId, {
      id: excId,
      title: `${n} exception${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} attention`,
      message: 'Reconciliation flagged items that are still open or being investigated.',
      type: 'warning',
    });
  } else {
    await execute('DELETE FROM notifications WHERE id = ?', [excId]);
  }

  const unmatched = await queryOne<{ count: number; total: number }>(
    "SELECT COUNT(*)::int as count, COALESCE(SUM(total_amount), 0) as total FROM invoices WHERE match_status = 'unmatched'",
  );
  const unmatchedId = `alert:${userId}:unmatched`;
  if ((unmatched?.count ?? 0) > 0) {
    const n = unmatched!.count;
    await upsertAlert(userId, {
      id: unmatchedId,
      title: `${n} unmatched invoice${n === 1 ? '' : 's'}`,
      message: `${n} invoice${n === 1 ? '' : 's'} totalling ${formatCurrency(Number(unmatched!.total), currency)} have no matching payment.`,
      type: 'info',
    });
  } else {
    await execute('DELETE FROM notifications WHERE id = ?', [unmatchedId]);
  }

  const latestRun = await queryOne<{
    id: string; records_processed: number; matches_found: number; review_required: number; unmatched_count: number;
  }>('SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 1');
  const runPrefix = `run:${userId}:`;
  if (latestRun) {
    const runId = `${runPrefix}${latestRun.id}`;
    await upsertAlert(userId, {
      id: runId,
      title: 'Reconciliation completed',
      message: `Processed ${latestRun.records_processed} records: ${latestRun.matches_found} matched, ${latestRun.review_required} need review, ${latestRun.unmatched_count} unmatched.`,
      type: 'success',
    });
    // Keep only the alert for the latest run so every run does not pile up unread items.
    await execute('DELETE FROM notifications WHERE user_id = ? AND id LIKE ? AND id <> ?', [
      userId, `${runPrefix}%`, runId,
    ]);
  }
}

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await syncAlerts(user.id);
    const notifications = await query<Notification>(
      'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 20',
      [user.id],
    );
    return NextResponse.json({ notifications });
  } catch (error) {
    console.error('Notifications error:', error);
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = (await request.json().catch(() => ({}))) as { id?: string; ids?: string[]; all?: boolean };

    if (body.all === true) {
      await execute('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0', [user.id]);
      return NextResponse.json({ success: true, updated: 'all' });
    }

    if (Array.isArray(body.ids)) {
      const ids = [...new Set(body.ids.filter((id) => typeof id === 'string' && id.length > 0))];
      if (ids.length === 0) return NextResponse.json({ error: 'Missing notification ids' }, { status: 400 });
      await execute(
        'UPDATE notifications SET read = 1 WHERE user_id = ? AND id IN (SELECT UNNEST(?::text[]))',
        [user.id, ids],
      );
      return NextResponse.json({ success: true, updated: ids.length });
    }

    if (!body.id) return NextResponse.json({ error: 'Missing notification id' }, { status: 400 });
    const existing = await queryOne<{ id: string }>(
      'SELECT id FROM notifications WHERE id = ? AND user_id = ?',
      [body.id, user.id],
    );
    if (!existing) {
      return NextResponse.json({ error: 'Notification not found' }, { status: 404 });
    }
    await execute('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?', [body.id, user.id]);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Notifications error:', error);
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
