import { NextResponse } from 'next/server';
import { queryOne, execute } from '@/database/connection';
import type { User } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { getSessionUser, hashPassword, verifyPassword } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

const MIN_PASSWORD_LENGTH = 8;

export async function POST(request: Request) {
  try {
    const session = getSessionUser(request);
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { currentPassword, newPassword } = (await request.json()) as { currentPassword?: string; newPassword?: string };
    if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
      return NextResponse.json({ error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` }, { status: 400 });
    }
    if (!currentPassword) {
      return NextResponse.json({ error: 'Current password is required' }, { status: 400 });
    }
    if (currentPassword === newPassword) {
      return NextResponse.json({ error: 'New password must be different from the current password' }, { status: 400 });
    }

    const dbUser = await queryOne<User>('SELECT * FROM users WHERE id = ?', [session.id]);
    if (!dbUser) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }

    if (!verifyPassword(currentPassword, dbUser.password_hash)) {
      return NextResponse.json({ error: 'Current password is incorrect' }, { status: 400 });
    }

    await execute('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), dbUser.id]);

    await logAudit({
      userId: dbUser.id,
      userName: dbUser.email,
      action: 'CHANGE_PASSWORD',
      recordType: 'user',
      recordId: dbUser.id,
    });

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
