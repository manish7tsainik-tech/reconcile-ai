import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

const COOKIE = 'session';
const DEV_SECRET = 'reconcile-ai-dev-secret-change-me';

/** The cookie secret; in production a real AUTH_SECRET is mandatory (fail closed). */
function getSecret(): string | null {
  const secret = process.env.AUTH_SECRET;
  if (secret && secret.length >= 16) return secret;
  if (process.env.NODE_ENV === 'production') return null;
  return secret || DEV_SECRET;
}

const PROTECTED_PATHS = [
  '/dashboard', '/upload', '/invoices', '/bank-transactions', '/payment-gateway',
  '/reconciliation', '/exceptions', '/reports', '/ai-insights', '/audit-logs', '/settings', '/search',
];
const AUTH_PATHS = ['/login', '/signup'];

function isProtected(path: string): boolean {
  return PROTECTED_PATHS.some((p) => path === p || path.startsWith(p + '/'));
}

async function isValidSession(token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  const secret = getSecret();
  if (!secret) {
    console.error('AUTH_SECRET is not configured; refusing to validate sessions.');
    return false;
  }
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
    );
    const sigBytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, enc.encode(body));
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { exp?: number };
    return typeof payload.exp === 'number' && payload.exp >= Date.now() / 1000;
  } catch {
    return false;
  }
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const path = pathname.toLowerCase();

  const isStatic = path.startsWith('/_next/static') || path === '/favicon.ico';
  const isAsset = path.startsWith('/_next/') || /\/[^/]+\.[a-z0-9]+$/i.test(path);

  if (!isStatic && !isAsset) {
    const authed = await isValidSession(request.cookies.get(COOKIE)?.value);

    if (!authed && isProtected(path)) {
      const url = new URL('/login', request.url);
      url.searchParams.set('next', pathname);
      return NextResponse.redirect(url);
    }
    if (authed && AUTH_PATHS.some((p) => path === p)) {
      return NextResponse.redirect(new URL('/dashboard', request.url));
    }
  }

  const headers = new Headers(request.headers);
  if (!isStatic) {
    headers.set('Cache-Control', 'no-store, max-age=0, must-revalidate');
  }
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ['/((?!_next/static|favicon.ico).*)'],
};