import { NextResponse } from 'next/server';
import { execute, query, queryOne } from '@/database/connection';
import { v4 as uuidv4 } from 'uuid';
import type { User } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { hashPassword, setSessionCookie } from '@/lib/auth';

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
 * Public sign-up is only available for bootstrapping the first administrator.
 * Once an administrator exists, further accounts are created from Settings →
 * Team by an administrator (POST /api/users).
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
    if (!bootstrap) {
      return NextResponse.json(
        { error: 'Sign-up is disabled because an administrator account already exists. Ask an administrator to create an account for you from Settings → Team.' },
        { status: 403 },
      );
    }

    const existing = await queryOne<User>('SELECT * FROM users WHERE lower(email) = lower(?)', [trimmedEmail]);
    let userId: string;

    if (existing) {
      if (!existing.password_hash.startsWith('locked')) {
        return NextResponse.json({ error: 'Email already exists' }, { status: 400 });
      }
      // Claim a legacy locked account (e.g. the old demo admin) with a real password.
      userId = existing.id;
      await execute(
        'UPDATE users SET name = ?, password_hash = ?, role = ? WHERE id = ?',
        [name?.trim() || existing.name || trimmedEmail.split('@')[0], hashPassword(password), 'admin', userId],
      );
    } else {
      userId = uuidv4();
      await execute('INSERT INTO users (id, email, name, password_hash, role) VALUES (?, ?, ?, ?, ?)', [
        userId, trimmedEmail, name?.trim() || trimmedEmail.split('@')[0], hashPassword(password), 'admin',
      ]);
    }

    const user = await queryOne<User>('SELECT * FROM users WHERE id = ?', [userId]);
    const safeUser = {
      id: user!.id,
      email: user!.email,
      name: user!.name,
      role: user!.role,
      created_at: user!.created_at,
    };

    const res = NextResponse.json({ user: safeUser });
    return setSessionCookie(res, { id: user!.id, email: user!.email, role: user!.role });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function GET() {
  try {
    const needsSetup = !(await hasActiveAdmin());
    return NextResponse.json({ needsSetup, minPasswordLength: MIN_PASSWORD_LENGTH });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
