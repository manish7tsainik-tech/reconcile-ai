import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { queryOne } from '@/database/connection';
import type { User } from '@/lib/types';

const COOKIE_NAME = 'session';
const SESSION_DAYS = 7;
const DEV_SECRET = 'reconcile-ai-dev-secret-change-me';

export const ROLE_ADMIN = 'admin';
export const ROLE_VIEWER = 'viewer';

export interface SessionUser {
  id: string;
  email: string;
  role: string;
}

/**
 * Resolve the cookie-signing secret. Production must provide AUTH_SECRET through
 * the environment; the well-known development fallback is never accepted there.
 */
function getSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (secret && secret.length >= 16) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_SECRET must be set to a string of at least 16 characters in production.');
  }
  return secret || DEV_SECRET;
}

function hmac(data: string): string {
  return createHmac('sha256', getSecret()).update(data).digest('base64url');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  // Locked / legacy placeholder hashes (anything without a salt:hash pair) can never verify.
  const [salt, hash] = stored.split(':');
  if (!salt || !hash || salt === 'locked') return false;
  const derived = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function signSession(user: SessionUser): string {
  const payload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmac(body)}`;
}

export function verifySessionToken(token: string | undefined | null): SessionUser | null {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  let expected: string;
  try {
    expected = hmac(body);
  } catch {
    return null;
  }
  const provided = Buffer.from(sig, 'utf8');
  if (provided.length !== expected.length || !timingSafeEqual(provided, Buffer.from(expected, 'utf8'))) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      sub?: string; email?: string; role?: string; exp?: number;
    };
    if (!payload.sub || !payload.email || typeof payload.exp !== 'number' || payload.exp < Date.now() / 1000) {
      return null;
    }
    return { id: payload.sub, email: payload.email, role: payload.role || ROLE_VIEWER };
  } catch {
    return null;
  }
}

export function getSessionUser(request: Request): SessionUser | null {
  const cookies = request.headers.get('cookie');
  if (!cookies) return null;
  const token = cookies
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(COOKIE_NAME + '='))
    ?.slice(COOKIE_NAME.length + 1);
  return verifySessionToken(token);
}

export function setSessionCookie(res: NextResponse, user: SessionUser): NextResponse {
  res.cookies.set(COOKIE_NAME, signSession(user), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_DAYS * 86400,
  });
  return res;
}

export function clearSessionCookie(res: NextResponse): NextResponse {
  res.cookies.set(COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  });
  return res;
}

export function requireUser(request: Request): SessionUser | null {
  return getSessionUser(request);
}

export function isAdmin(user: Pick<User, 'role'> | Pick<SessionUser, 'role'> | null | undefined): boolean {
  return user?.role === ROLE_ADMIN;
}

/** Load the current user from the database so role changes take effect immediately. */
export async function getCurrentUser(request: Request): Promise<User | null> {
  const session = getSessionUser(request);
  if (!session) return null;
  const user = await queryOne<User>('SELECT * FROM users WHERE id = ?', [session.id]);
  return user ?? null;
}

/**
 * Guard for write endpoints. Returns either the database user or a ready-made
 * 401/403 response that the route handler should return directly.
 */
export async function requireAdmin(request: Request): Promise<NextResponse | { user: User }> {
  const session = getSessionUser(request);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const user = await queryOne<User>('SELECT * FROM users WHERE id = ?', [session.id]);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (user.role !== ROLE_ADMIN) {
    return NextResponse.json(
      { error: 'Forbidden: this action requires an administrator account.' },
      { status: 403 },
    );
  }
  return { user };
}
