import { NextResponse } from 'next/server';
import { queryOne } from '@/database/connection';
import type { User } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { verifyPassword, setSessionCookie } from '@/lib/auth';

export async function POST(request: Request) {
  try {
    const { email, password } = (await request.json()) as { email?: string; password?: string };
    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    const user = await queryOne<User>('SELECT * FROM users WHERE lower(email) = lower(?)', [email.trim()]);
    // Use one generic message for unknown email and wrong password so the endpoint
    // does not reveal which accounts exist.
    const invalid = NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    if (!user) return invalid;

    if (!verifyPassword(password, user.password_hash)) {
      return invalid;
    }

    const safeUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      created_at: user.created_at,
    };

    const res = NextResponse.json({ user: safeUser });
    return setSessionCookie(res, { id: user.id, email: user.email, role: user.role });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
