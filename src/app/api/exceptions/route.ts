import { NextResponse } from 'next/server';
import { execute, query, queryOne } from '@/database/connection';
import type { Exception, CountRow } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { getSessionUser, requireAdmin } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

const VALID_STATUSES = new Set(['open', 'investigating', 'waiting', 'resolved', 'rejected']);

interface ExceptionCounts {
  open: number;
  investigating: number;
  waiting: number;
  resolved: number;
  rejected: number;
  superseded: number;
  high_priority: number;
}

export async function GET(request: Request) {
  try {
    const user = getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type') || '';
    const status = searchParams.get('status') || '';
    const priority = searchParams.get('priority') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
    const limit = Math.min(200, Math.max(1, parseInt(searchParams.get('limit') || '50')));
    const offset = (page - 1) * limit;

    // Exceptions superseded by a newer reconciliation run are hidden by default.
    let where = "WHERE status <> 'superseded'";
    const params: (string | number)[] = [];
    if (type) { where += ' AND type = ?'; params.push(type); }
    if (status) { where += ' AND status = ?'; params.push(status); }
    if (priority) { where += ' AND priority = ?'; params.push(priority); }

    const total = await queryOne<CountRow>(`SELECT COUNT(*) as count FROM exceptions ${where}`, params);
    const exceptions = await query<Exception>(
      `SELECT * FROM exceptions ${where} ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    // Counts for the summary cards, respecting the type/priority filter but not the status filter.
    let countWhere = "WHERE status <> 'superseded'";
    const countParams: (string | number)[] = [];
    if (type) { countWhere += ' AND type = ?'; countParams.push(type); }
    if (priority) { countWhere += ' AND priority = ?'; countParams.push(priority); }

    const grouped = await query<{ status: string; count: number }>(
      `SELECT status, COUNT(*) as count FROM exceptions ${countWhere} GROUP BY status`,
      countParams
    );
    const highRow = await queryOne<CountRow>(
      `SELECT COUNT(*) as count FROM exceptions ${countWhere} AND priority = 'high'`,
      countParams
    );

    const counts: ExceptionCounts = {
      open: 0,
      investigating: 0,
      waiting: 0,
      resolved: 0,
      rejected: 0,
      superseded: 0,
      high_priority: highRow?.count ?? 0,
    };
    for (const row of grouped) {
      if (row.status === 'open') counts.open = row.count;
      else if (row.status === 'investigating') counts.investigating = row.count;
      else if (row.status === 'waiting') counts.waiting = row.count;
      else if (row.status === 'resolved') counts.resolved = row.count;
      else if (row.status === 'rejected') counts.rejected = row.count;
    }

    return NextResponse.json({ exceptions, total: total?.count ?? 0, page, limit, counts });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { id, status, owner } = (await request.json()) as { id?: string; status?: string; owner?: string };
    if (!id) {
      return NextResponse.json({ error: 'Missing exception id' }, { status: 400 });
    }
    if (status !== undefined && !VALID_STATUSES.has(status)) {
      return NextResponse.json(
        { error: `Invalid status. Use one of: ${[...VALID_STATUSES].join(', ')}` },
        { status: 400 }
      );
    }

    const existing = await queryOne<Exception>('SELECT * FROM exceptions WHERE id = ?', [id]);
    if (!existing) {
      return NextResponse.json({ error: 'Exception not found' }, { status: 404 });
    }

    if (status) {
      await execute("UPDATE exceptions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [status, id]);
    }
    if (owner !== undefined) {
      await execute("UPDATE exceptions SET owner = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [owner.slice(0, 200), id]);
    }

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: status ? 'UPDATE_EXCEPTION_STATUS' : 'UPDATE_EXCEPTION_OWNER',
      recordType: 'exception',
      recordId: id,
      oldValue: status ? existing.status : existing.owner,
      newValue: status ? status : (owner ?? ''),
    });

    return NextResponse.json({ success: true, status: status ?? existing.status });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
