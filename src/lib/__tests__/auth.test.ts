import { describe, it, expect } from 'vitest';
import {
  hashPassword, verifyPassword, signSession, verifySessionToken, getSessionUser,
  clearSessionCookie, ROLE_ADMIN, ROLE_VIEWER, isAdmin,
} from '@/lib/auth';
import { NextResponse } from 'next/server';

describe('password hashing', () => {
  it('accepts the correct password and rejects a wrong one', () => {
    const hash = hashPassword('correct horse battery staple');
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(verifyPassword('wrong password', hash)).toBe(false);
  });

  it('uses a unique salt per hash', () => {
    expect(hashPassword('same-password')).not.toBe(hashPassword('same-password'));
  });

  it('never accepts legacy demo or plaintext hashes', () => {
    expect(verifyPassword('anything', 'demo-hash')).toBe(false);
    expect(verifyPassword('demo-hash', 'demo-hash')).toBe(false);
    expect(verifyPassword('secret', 'secret')).toBe(false);
    expect(verifyPassword('', '')).toBe(false);
  });

  it('never accepts locked accounts', () => {
    expect(verifyPassword('', 'locked:admin-001')).toBe(false);
    expect(verifyPassword('anything', 'locked:user-1')).toBe(false);
    expect(verifyPassword('locked', 'locked:locked')).toBe(false);
  });
});

describe('session tokens', () => {
  const user = { id: 'u1', email: 'a@example.com', role: ROLE_ADMIN };

  it('round-trips a signed session', () => {
    const token = signSession(user);
    expect(token.split('.')).toHaveLength(2);
    expect(verifySessionToken(token)).toMatchObject(user);
  });

  it('rejects tampered payloads and signatures', () => {
    const token = signSession(user);
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...user, role: 'viewer', exp: 9999999999 })).toString('base64url');
    expect(verifySessionToken(`${forged}.${sig}`)).toBeNull();
    expect(verifySessionToken(`${body}.${sig.slice(0, -2)}xx`)).toBeNull();
  });

  it('rejects malformed and expired tokens', () => {
    expect(verifySessionToken(undefined)).toBeNull();
    expect(verifySessionToken('')).toBeNull();
    expect(verifySessionToken('not-a-token')).toBeNull();
    const expired = `${Buffer.from(JSON.stringify({ sub: 'u1', email: 'a@example.com', exp: 1 })).toString('base64url')}.sig`;
    expect(verifySessionToken(expired)).toBeNull();
  });

  it('reads the session cookie from a request', () => {
    const token = signSession(user);
    const req = new Request('http://localhost/api/test', { headers: { cookie: `other=1; session=${token}; x=y` } });
    expect(getSessionUser(req)).toMatchObject(user);
    expect(getSessionUser(new Request('http://localhost/api/test'))).toBeNull();
    expect(getSessionUser(new Request('http://localhost/api/test', { headers: { cookie: 'session=garbage' } }))).toBeNull();
  });

  it('clears the session cookie with an expired Set-Cookie', () => {
    const res = clearSessionCookie(NextResponse.json({ ok: true }));
    const setCookie = res.headers.get('set-cookie') || '';
    expect(setCookie).toContain('session=');
    expect(setCookie).toMatch(/Max-Age=0/i);
  });
});

describe('role helper', () => {
  it('recognises admin users only', () => {
    expect(isAdmin({ role: ROLE_ADMIN })).toBe(true);
    expect(isAdmin({ role: ROLE_VIEWER })).toBe(false);
    expect(isAdmin(null)).toBe(false);
  });
});
