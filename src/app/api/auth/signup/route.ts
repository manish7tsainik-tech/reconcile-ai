import { NextResponse } from 'next/server';
import { execute, query, queryOne } from '@/database/connection';
import { v4 as uuidv4 } from 'uuid';
import type { User } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { hashPassword, setSessionCookie, ROLE_ADMIN, ROLE_VIEWER } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

const MIN_PASSWORD_LENGTH = 8;

/**
 * An administrator is considered active when at least one admin account has a
 * real password hash (legacy accounts locked at startup do not count).
 */
async function hasActiveAdmin(): Promise<boolean> {
  const admins = await query<Pick<User, 'password_hash'>>(
    "SELECT password_hash FROM users WHERE role = 'admin'",
  );
  return admins.some((u) => !u.password_hash.startsWith('locked'));
}

/**
 * Public registration.
 * - While no active administrator exists, the first account to register becomes
 *   the administrator (it may also claim a legacy locked account by email).
 * - Once an administrator exists, new registrations are welcome and receive the
 *   read-only `viewer` role; administrators can promote them from Settings → Team.
 */
export async function POST(request: Request) {
  try {
    const { email, name, password } = (await request.json()) as { email?: string; name?: string; password?: string };
    const trimmedEmail = (email || '').trim();
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 });
    }
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
      return NextResponse.json(
        { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` },
        { status: 400 },
      );
    }

    const bootstrap = !(await hasActiveAdmin());
    const existing = await queryOne<User>('SELECT * FROM users WHERE lower(email) = lower(?)', [trimmedEmail]);
    const displayName = (name || '').trim();

    let userId: string;
    let created = false;

    if (bootstrap && existing && existing.password_hash.startsWith('locked')) {
      // Claim a legacy locked account (e.g. the old demo admin) as the first administrator.
      userId = existing.id;
      await execute(
        'UPDATE users SET name = ?, password_hash = ?, role = ? WHERE id = ?',
        [
          displayName || existing.name || trimmedEmail.split('@')[0],
          hashPassword(password),
          ROLE_ADMIN,
          userId,
        ],
      );
    } else if (existing) {
      return NextResponse.json(
        { error: 'An account with this email already exists. Try signing in instead.' },
        { status: 409 },
      );
    } else {
      userId = uuidv4();
      const role = bootstrap ? ROLE_ADMIN : ROLE_VIEWER;
      await execute('INSERT INTO users (id, email, name, password_hash, role) VALUES (?, ?, ?, ?, ?)', [
        userId,
        trimmedEmail,
        displayName || trimmedEmail.split('@')[0],
        hashPassword(password),
        role,
      ]);
      created = true;
    }

    const user = await queryOne<User>('SELECT * FROM users WHERE id = ?', [userId]);
    const safeUser = {
      id: user!.id,
      email: user!.email,
      name: user!.name,
      role: user!.role,
      created_at: user!.created_at,
    };

    await logAudit({
      userId: user!.id,
      userName: user!.email,
      action: 'REGISTER_ACCOUNT',
      recordType: 'user',
      recordId: user!.id,
      newValue: `${user!.email} (${user!.role})`,
    });

    const res = NextResponse.json({ user: safeUser }, { status: created ? 201 : 200 });
    return setSessionCookie(res, { id: user!.id, email: user!.email, role: user!.role });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function GET() {
  try {
    const needsSetup = !(await hasActiveAdmin());
    return NextResponse.json({
      needsSetup,
      registrationOpen: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
    });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
