import { NextResponse } from 'next/server';
import { query, queryOne } from '@/database/connection';
import type { AuditLog, CountRow } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { getSessionUser } from '@/lib/auth';

export async function GET(request: Request) {
  try {
    const user = getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const actionFilter = searchParams.get('action') || '';
    const offset = (page - 1) * limit;

    const where = actionFilter ? 'WHERE action = ?' : '';
    const params: unknown[] = actionFilter ? [actionFilter] : [];
    const countParams = params.slice();

    const total = await queryOne<CountRow>(`SELECT COUNT(*) as count FROM audit_logs ${where}`, countParams);
    const logs = await query<AuditLog>(
      `SELECT * FROM audit_logs ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return NextResponse.json({ logs, total: total?.count ?? 0, page, limit, action: actionFilter });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}