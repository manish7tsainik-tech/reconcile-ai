import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execute, getDb, query, queryOne } from '@/database/connection';
import type { Exception, ReconciliationResult, Settings, User } from '@/lib/types';

import * as signupRoute from '@/app/api/auth/signup/route';
import * as loginRoute from '@/app/api/auth/login/route';
import * as meRoute from '@/app/api/auth/me/route';
import * as passwordRoute from '@/app/api/auth/password/route';
import * as usersRoute from '@/app/api/users/route';
import * as dashboardRoute from '@/app/api/dashboard/route';
import * as demoRoute from '@/app/api/demo/route';
import * as resetRoute from '@/app/api/reset/route';
import * as reconciliationRoute from '@/app/api/reconciliation/route';
import * as actionRoute from '@/app/api/reconciliation/action/route';
import * as reportsRoute from '@/app/api/reports/route';
import * as searchRoute from '@/app/api/search/route';
import * as notificationsRoute from '@/app/api/notifications/route';
import * as settingsRoute from '@/app/api/settings/route';
import * as exceptionsRoute from '@/app/api/exceptions/route';
import * as invoicesRoute from '@/app/api/invoices/route';

/**
 * DB-backed integration tests. They call the real route handlers against a
 * throwaway PostgreSQL database and are skipped unless TEST_DATABASE_URL points
 * at a database whose name contains "test" (or at a localhost database).
 */
const TEST_URL = process.env.TEST_DATABASE_URL || '';

function isTestDatabase(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const dbName = parsed.pathname.replace(/^\//, '');
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/.test(parsed.hostname);
    return /test/i.test(dbName) || isLocal;
  } catch {
    return false;
  }
}

const enabled = isTestDatabase(TEST_URL);

const ADMIN_EMAIL = 'admin@example.com';
const ADMIN_PASSWORD = 'admin-pass-123';
const VIEWER_EMAIL = 'viewer@example.com';
const VIEWER_PASSWORD = 'viewer-pass-123';
const SELFREG_EMAIL = 'selfreg@example.com';
const SELFREG_PASSWORD = 'selfreg-pass-123';

let adminCookie = '';
let viewerCookie = '';
let adminId = '';
let viewerId = '';
let selfregId = '';

function req(
  path: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Request {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://localhost${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function sessionCookieFrom(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  const found = cookies.find((c) => c.startsWith('session='));
  if (!found) throw new Error('No session cookie was set on the response');
  return found.split(';')[0];
}

async function jsonBody<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

describe.skipIf(!enabled)('API integration (PostgreSQL)', () => {
  beforeAll(async () => {
    // Start from a clean slate: truncate every data table used by the app.
    await execute(`DELETE FROM notifications`);
    await execute(`DELETE FROM audit_logs`);
    await execute(`DELETE FROM ai_insights`);
    await execute(`DELETE FROM exceptions`);
    await execute(`DELETE FROM reconciliation_results`);
    await execute(`DELETE FROM reconciliation_runs`);
    await execute(`DELETE FROM invoices`);
    await execute(`DELETE FROM bank_transactions`);
    await execute(`DELETE FROM payment_transactions`);
    await execute(`DELETE FROM users`);
    await execute(`UPDATE settings SET date_tolerance_days = 7, amount_tolerance = 10, auto_match_threshold = 95, review_threshold = 70, currency = 'INR'`);
  });

  afterAll(async () => {
    try {
      await getDb().end();
    } catch {
      // Pool may never have been created if every test was skipped.
    }
  });

  describe('first-run setup and login', () => {
    it('reports that setup is needed when no active admin exists', async () => {
      const res = await signupRoute.GET();
      expect(res.status).toBe(200);
      expect(await jsonBody(res)).toMatchObject({ needsSetup: true, registrationOpen: true });
    });

    it('rejects a weak password and an invalid email', async () => {
      const weak = await signupRoute.POST(req('/api/auth/signup', {
        method: 'POST', body: { name: 'Admin', email: ADMIN_EMAIL, password: 'short' },
      }));
      expect(weak.status).toBe(400);
      const badEmail = await signupRoute.POST(req('/api/auth/signup', {
        method: 'POST', body: { name: 'Admin', email: 'not-an-email', password: ADMIN_PASSWORD },
      }));
      expect(badEmail.status).toBe(400);
    });

    it('creates the first administrator via sign-up and signs them in', async () => {
      const res = await signupRoute.POST(req('/api/auth/signup', {
        method: 'POST',
        body: { name: 'Test Admin', email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      }));
      expect(res.status).toBe(201);
      const body = await jsonBody<{ user: User }>(res);
      expect(body.user).toMatchObject({ email: ADMIN_EMAIL, name: 'Test Admin', role: 'admin' });
      expect(body.user).not.toHaveProperty('password_hash');
      adminId = body.user.id;
      adminCookie = sessionCookieFrom(res);
      expect(adminCookie).toMatch(/^session=/);
    });

    it('registers new accounts as read-only viewers once an administrator exists', async () => {
      const status = await jsonBody<{ needsSetup: boolean; registrationOpen: boolean }>(await signupRoute.GET());
      expect(status.needsSetup).toBe(false);
      expect(status.registrationOpen).toBe(true);

      const res = await signupRoute.POST(req('/api/auth/signup', {
        method: 'POST', body: { name: 'Self Registered', email: SELFREG_EMAIL, password: SELFREG_PASSWORD },
      }));
      expect(res.status).toBe(201);
      const body = await jsonBody<{ user: User }>(res);
      expect(body.user).toMatchObject({ email: SELFREG_EMAIL, name: 'Self Registered', role: 'viewer' });
      expect(body.user).not.toHaveProperty('password_hash');
      expect(sessionCookieFrom(res)).toMatch(/^session=/);
      selfregId = body.user.id;

      // The registration is audited and can sign in afterwards.
      const audit = await queryOne<{ user_id: string; new_value: string }>(
        "SELECT user_id, new_value FROM audit_logs WHERE action = 'REGISTER_ACCOUNT' AND record_id = ?",
        [selfregId],
      );
      expect(audit).toEqual({ user_id: selfregId, new_value: `${SELFREG_EMAIL} (viewer)` });
      const login = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: SELFREG_EMAIL, password: SELFREG_PASSWORD },
      }));
      expect(login.status).toBe(200);
      const cookie = sessionCookieFrom(login);
      expect((await dashboardRoute.GET(req('/api/dashboard', { cookie }))).status).toBe(200);
      expect((await usersRoute.GET(req('/api/users', { cookie }))).status).toBe(403);
      expect((await demoRoute.POST(req('/api/demo', { method: 'POST', cookie }))).status).toBe(403);
    });

    it('refuses duplicate registration and never turns a registration into an admin', async () => {
      const duplicate = await signupRoute.POST(req('/api/auth/signup', {
        method: 'POST', body: { name: 'Again', email: SELFREG_EMAIL, password: SELFREG_PASSWORD },
      }));
      expect(duplicate.status).toBe(409);

      // Even an explicit admin hint in the body is ignored: only the bootstrap account is an admin.
      const res = await signupRoute.POST(req('/api/auth/signup', {
        method: 'POST',
        body: { name: 'Wannabe', email: 'wannabe@example.com', password: 'wannabe-pass-123', role: 'admin' },
      }));
      expect(res.status).toBe(201);
      const body = await jsonBody<{ user: User }>(res);
      expect(body.user.role).toBe('viewer');
      const row = await queryOne<{ role: string }>('SELECT role FROM users WHERE id = ?', [body.user.id]);
      expect(row?.role).toBe('viewer');
    });

    it('returns the same generic error for wrong passwords and unknown emails', async () => {
      const wrong = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: 'wrong-password' },
      }));
      const unknown = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: 'nobody@example.com', password: 'whatever-123' },
      }));
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      const a = await jsonBody<{ error: string }>(wrong);
      const b = await jsonBody<{ error: string }>(unknown);
      expect(a.error).toBe(b.error);
    });

    it('logs in with the right password and exposes the user from /api/auth/me', async () => {
      const res = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      }));
      expect(res.status).toBe(200);
      const cookie = sessionCookieFrom(res);
      const me = await meRoute.GET(req('/api/auth/me', { cookie }));
      expect(me.status).toBe(200);
      const body = await jsonBody<{ user: User }>(me);
      expect(body.user).toMatchObject({ id: adminId, email: ADMIN_EMAIL, role: 'admin' });
      expect(body.user).not.toHaveProperty('password_hash');
    });

    it('rejects unauthenticated access to /api/auth/me', async () => {
      const me = await meRoute.GET(req('/api/auth/me'));
      expect(me.status).toBe(401);
    });
  });

  describe('team management and RBAC', () => {
    it('lets an administrator create a viewer account and refuses duplicates', async () => {
      const created = await usersRoute.POST(req('/api/users', {
        method: 'POST', cookie: adminCookie,
        body: { name: 'Read Only', email: VIEWER_EMAIL, password: VIEWER_PASSWORD, role: 'viewer' },
      }));
      expect(created.status).toBe(201);
      const body = await jsonBody<{ user: User }>(created);
      expect(body.user).toMatchObject({ email: VIEWER_EMAIL, role: 'viewer' });
      expect(body.user).not.toHaveProperty('password_hash');
      viewerId = body.user.id;

      const duplicate = await usersRoute.POST(req('/api/users', {
        method: 'POST', cookie: adminCookie,
        body: { name: 'Again', email: VIEWER_EMAIL, password: VIEWER_PASSWORD, role: 'viewer' },
      }));
      expect(duplicate.status).toBe(409);
    });

    it('protects the last administrator and prevents self-deletion', async () => {
      const demote = await usersRoute.PATCH(req('/api/users', {
        method: 'PATCH', cookie: adminCookie, body: { id: adminId, role: 'viewer' },
      }));
      expect(demote.status).toBe(400);
      const selfDelete = await usersRoute.DELETE(req('/api/users', {
        method: 'DELETE', cookie: adminCookie, body: { id: adminId },
      }));
      expect(selfDelete.status).toBe(400);

      // With a second admin present, demotion of that second admin is allowed.
      const second = await usersRoute.POST(req('/api/users', {
        method: 'POST', cookie: adminCookie,
        body: { name: 'Second Admin', email: 'admin2@example.com', password: 'admin2-pass-123', role: 'admin' },
      }));
      expect(second.status).toBe(201);
      const secondId = (await jsonBody<{ user: User }>(second)).user.id;
      const demoted = await usersRoute.PATCH(req('/api/users', {
        method: 'PATCH', cookie: adminCookie, body: { id: secondId, role: 'viewer' },
      }));
      expect(demoted.status).toBe(200);
      const removed = await usersRoute.DELETE(req('/api/users', {
        method: 'DELETE', cookie: adminCookie, body: { id: secondId },
      }));
      expect(removed.status).toBe(200);
    });

    it('blocks non-admins from the users API', async () => {
      const viewerLogin = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: VIEWER_EMAIL, password: VIEWER_PASSWORD },
      }));
      expect(viewerLogin.status).toBe(200);
      viewerCookie = sessionCookieFrom(viewerLogin);

      const list = await usersRoute.GET(req('/api/users', { cookie: viewerCookie }));
      expect(list.status).toBe(403);
      expect((await jsonBody<{ error: string }>(list)).error).toMatch(/administrator/i);
    });

    it('keeps read endpoints available to a viewer but rejects writes with 403', async () => {
      expect((await dashboardRoute.GET(req('/api/dashboard', { cookie: viewerCookie }))).status).toBe(200);
      expect((await settingsRoute.GET(req('/api/settings', { cookie: viewerCookie }))).status).toBe(200);

      const writeChecks: Response[] = [
        await invoicesRoute.POST(req('/api/invoices', {
          method: 'POST', cookie: viewerCookie,
          body: { invoices: [{ invoice_id: 'NOPE-1', customer_name: 'X', invoice_amount: 10, tax: 0, total_amount: 10 }] },
        })),
        await demoRoute.POST(req('/api/demo', { method: 'POST', cookie: viewerCookie })),
        await resetRoute.POST(req('/api/reset', { method: 'POST', cookie: viewerCookie, body: { confirm: 'DELETE' } })),
        await settingsRoute.PUT(req('/api/settings', { method: 'PUT', cookie: viewerCookie, body: { currency: 'USD' } })),
        await reconciliationRoute.POST(req('/api/reconciliation', { method: 'POST', cookie: viewerCookie })),
        await exceptionsRoute.PUT(req('/api/exceptions', {
          method: 'PUT', cookie: viewerCookie, body: { id: 'whatever', status: 'resolved' },
        })),
        await actionRoute.POST(req('/api/reconciliation/action', {
          method: 'POST', cookie: viewerCookie, body: { result_id: 'whatever', action: 'approve' },
        })),
        await usersRoute.POST(req('/api/users', {
          method: 'POST', cookie: viewerCookie,
          body: { email: 'x@example.com', password: 'password123', role: 'admin' },
        })),
      ];
      for (const res of writeChecks) {
        expect(res.status).toBe(403);
      }
      // Nothing was written by the rejected requests.
      expect(await queryOne<{ count: number }>('SELECT COUNT(*)::int AS count FROM invoices')).toEqual({ count: 0 });
      const settings = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
      expect(settings?.currency).toBe('INR');
    });

    it('returns 401 for unauthenticated read and write calls', async () => {
      expect((await dashboardRoute.GET(req('/api/dashboard'))).status).toBe(401);
      expect((await demoRoute.POST(req('/api/demo', { method: 'POST' }))).status).toBe(401);
      expect((await invoicesRoute.GET(req('/api/invoices'))).status).toBe(401);
    });

    it('lets a logged-in user change their own password only with the current one', async () => {
      const wrong = await passwordRoute.POST(req('/api/auth/password', {
        method: 'POST', cookie: viewerCookie,
        body: { currentPassword: 'not-the-password', newPassword: 'viewer-pass-456' },
      }));
      expect(wrong.status).toBe(400);

      const ok = await passwordRoute.POST(req('/api/auth/password', {
        method: 'POST', cookie: viewerCookie,
        body: { currentPassword: VIEWER_PASSWORD, newPassword: 'viewer-pass-456' },
      }));
      expect(ok.status).toBe(200);

      const oldLogin = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: VIEWER_EMAIL, password: VIEWER_PASSWORD },
      }));
      expect(oldLogin.status).toBe(401);
      const newLogin = await loginRoute.POST(req('/api/auth/login', {
        method: 'POST', body: { email: VIEWER_EMAIL, password: 'viewer-pass-456' },
      }));
      expect(newLogin.status).toBe(200);
      viewerCookie = sessionCookieFrom(newLogin);
    });
  });

  describe('demo data, reconciliation and aggregates', () => {
    beforeAll(async () => {
      const demo = await demoRoute.POST(req('/api/demo', { method: 'POST', cookie: adminCookie }));
      expect(demo.status).toBe(200);
      const counts = (await jsonBody<{ counts: { invoices: number; bankTransactions: number; paymentTransactions: number } }>(demo)).counts;
      expect(counts.invoices).toBeGreaterThan(0);
      expect(counts.bankTransactions).toBeGreaterThan(0);
      expect(counts.paymentTransactions).toBeGreaterThan(0);

      const run = await reconciliationRoute.POST(req('/api/reconciliation', { method: 'POST', cookie: adminCookie }));
      expect(run.status).toBe(200);
    });

    it('records the demo load in the audit log under the real administrator', async () => {
      const audit = await queryOne<{ user_id: string; user_name: string }>(
        "SELECT user_id, user_name FROM audit_logs WHERE action = 'Load Demo Data' ORDER BY timestamp DESC LIMIT 1",
      );
      expect(audit).toEqual({ user_id: adminId, user_name: ADMIN_EMAIL });
    });

    it('serves dashboard aggregates computed in SQL', async () => {
      const res = await dashboardRoute.GET(req('/api/dashboard', { cookie: adminCookie }));
      expect(res.status).toBe(200);
      const data = await jsonBody<{
        hasData: boolean;
        counts: { invoices: number };
        latestRun: { id: string } | null;
        resultStats: { total: number; matched: number; unmatched: number };
        recentResults: unknown[];
        exceptions: { active: number };
      }>(res);
      expect(data.hasData).toBe(true);
      expect(data.counts.invoices).toBeGreaterThan(0);
      expect(data.latestRun?.id).toBeTruthy();
      expect(data.resultStats.total).toBeGreaterThan(0);
      expect(data.recentResults.length).toBeLessThanOrEqual(10);
      expect(data.exceptions.active).toBeGreaterThanOrEqual(0);

      // Cross-check the totals against direct SQL.
      const inv = await queryOne<{ count: number }>('SELECT COUNT(*)::int AS count FROM invoices');
      expect(data.counts.invoices).toBe(inv?.count);
    });

    it('keeps paid + outstanding equal to total on every invoice after a run', async () => {
      const rows = await query<{ invoice_id: string; total_amount: number; paid_amount: number; outstanding: number }>(
        'SELECT invoice_id, total_amount, paid_amount, outstanding FROM invoices',
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        const sum = Number(r.paid_amount) + Number(r.outstanding);
        expect(Math.abs(sum - Number(r.total_amount))).toBeLessThan(0.01);
        expect(Number(r.paid_amount)).toBeGreaterThanOrEqual(0);
        expect(Number(r.outstanding)).toBeGreaterThanOrEqual(0);
      }
    });

    it('supports single and bulk reconciliation decisions with admin checks', async () => {
      const latest = await queryOne<{ id: string }>(
        'SELECT id FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 1',
      );
      const proposals = await query<Pick<ReconciliationResult, 'id' | 'match_type' | 'status'>>(
        `SELECT id, match_type, status FROM reconciliation_results
         WHERE run_id = ? AND status = 'pending' AND match_type IN ('exact','fuzzy','partial','overpayment')
         ORDER BY confidence_score DESC LIMIT 3`,
        [latest!.id],
      );
      expect(proposals.length).toBeGreaterThan(0);

      // Viewer is refused.
      const denied = await actionRoute.POST(req('/api/reconciliation/action', {
        method: 'POST', cookie: viewerCookie,
        body: { result_ids: proposals.map((p) => p.id), action: 'approve' },
      }));
      expect(denied.status).toBe(403);

      // Bulk approve.
      const bulk = await actionRoute.POST(req('/api/reconciliation/action', {
        method: 'POST', cookie: adminCookie,
        body: { result_ids: proposals.map((p) => p.id), action: 'approve' },
      }));
      expect(bulk.status).toBe(200);
      const bulkBody = await jsonBody<{ updated: number; status: string }>(bulk);
      expect(bulkBody.updated).toBe(proposals.length);
      expect(bulkBody.status).toBe('approved');
      const after = await query<Pick<ReconciliationResult, 'status' | 'is_manual'>>(
        'SELECT status, is_manual FROM reconciliation_results WHERE id IN (SELECT UNNEST(?::text[]))',
        [proposals.map((p) => p.id)],
      );
      expect(after.every((r) => r.status === 'approved' && r.is_manual === true)).toBe(true);

      // Invalid action and missing ids.
      expect((await actionRoute.POST(req('/api/reconciliation/action', {
        method: 'POST', cookie: adminCookie, body: { result_ids: [proposals[0].id], action: 'explode' },
      }))).status).toBe(400);
      expect((await actionRoute.POST(req('/api/reconciliation/action', {
        method: 'POST', cookie: adminCookie, body: { result_id: 'missing-id', action: 'approve' },
      }))).status).toBe(404);
      expect((await actionRoute.POST(req('/api/reconciliation/action', {
        method: 'POST', cookie: adminCookie, body: { result_ids: ['missing-id'], action: 'approve' },
      }))).status).toBe(404);

      // Single flag decision writes an audit entry under the real admin.
      const flag = await actionRoute.POST(req('/api/reconciliation/action', {
        method: 'POST', cookie: adminCookie, body: { result_id: proposals[0].id, action: 'flag' },
      }));
      expect(flag.status).toBe(200);
      const audit = await queryOne<{ user_id: string }>(
        "SELECT user_id FROM audit_logs WHERE action = 'FLAG_MATCH' AND record_id = ? ORDER BY timestamp DESC LIMIT 1",
        [proposals[0].id],
      );
      expect(audit?.user_id).toBe(adminId);
    });

    it('builds reports as JSON and as server-generated CSV', async () => {
      const jsonRes = await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie, body: { type: 'reconciliation_summary' },
      }));
      expect(jsonRes.status).toBe(200);
      const report = await jsonBody<{
        type: string; label: string; summary: unknown[]; tables: { key: string; columns: { key: string }[]; rows: unknown[] }[];
      }>(jsonRes);
      expect(report.type).toBe('reconciliation_summary');
      expect(report.summary.length).toBeGreaterThan(0);
      expect(report.tables.length).toBeGreaterThan(0);
      expect(report.tables[0].rows.length).toBeGreaterThan(0);
      expect(report.tables[0].columns[0]).toHaveProperty('key');

      const csvRes = await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie,
        body: { type: 'reconciliation_summary', format: 'csv', table: 'runs' },
      }));
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers.get('content-type')).toContain('text/csv');
      expect(csvRes.headers.get('content-disposition')).toMatch(/attachment; filename="reconciliation_summary-runs-\d{4}-\d{2}-\d{2}\.csv"/);
      const bytes = new Uint8Array(await csvRes.arrayBuffer());
      // UTF-8 BOM so Excel opens the file with the right encoding.
      expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csv = new TextDecoder('utf-8').decode(bytes);
      expect(csv).toContain('Run Date');
      expect(csv.split('\r\n').length).toBeGreaterThan(1);

      // Exceptions exclude superseded rows by default.
      const excJson = await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie, body: { type: 'exception_report' },
      }));
      const excReport = await jsonBody<{ tables: { key: string; rows: Record<string, unknown>[] }[] }>(excJson);
      const excRows = excReport.tables.find((t) => t.key === 'exceptions')!.rows;
      expect(excRows.length).toBeGreaterThan(0);
      expect(excRows.every((r) => r.status !== 'superseded')).toBe(true);

      const csvDefault = await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie, body: { type: 'outstanding_invoices', format: 'csv' },
      }));
      expect(csvDefault.status).toBe(200);
      expect(await csvDefault.text()).toContain('Invoice');

      // Validation errors.
      expect((await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie, body: { type: 'nope' },
      }))).status).toBe(400);
      expect((await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie, body: { type: 'reconciliation_summary', format: 'xml' },
      }))).status).toBe(400);
      expect((await reportsRoute.POST(req('/api/reports', {
        method: 'POST', cookie: adminCookie, body: { type: 'reconciliation_summary', format: 'csv', table: 'nope' },
      }))).status).toBe(400);
      expect((await reportsRoute.POST(req('/api/reports', {
        method: 'POST', body: { type: 'reconciliation_summary' },
      }))).status).toBe(401);
    });

    it('searches invoices, bank transactions and payments', async () => {
      const sample = await queryOne<{ invoice_id: string }>('SELECT invoice_id FROM invoices ORDER BY invoice_id LIMIT 1');
      const id = sample!.invoice_id;

      const res = await searchRoute.GET(req(`/api/search?q=${encodeURIComponent(id)}`, { cookie: viewerCookie }));
      expect(res.status).toBe(200);
      const body = await jsonBody<{ query: string; invoices: { invoice_id: string }[]; bankTransactions: unknown[]; paymentTransactions: unknown[] }>(res);
      expect(body.query).toBe(id);
      expect(body.invoices.some((i) => i.invoice_id === id)).toBe(true);

      const empty = await jsonBody<{ invoices: unknown[]; bankTransactions: unknown[]; paymentTransactions: unknown[] }>(
        await searchRoute.GET(req('/api/search', { cookie: viewerCookie })),
      );
      expect(empty.invoices).toEqual([]);
      expect((await searchRoute.GET(req('/api/search?q=x'))).status).toBe(401);
      const long = await searchRoute.GET(req(`/api/search?q=${'a'.repeat(201)}`, { cookie: viewerCookie }));
      expect(long.status).toBe(400);

      const invoiceHit = await queryOne<{ customer_name: string }>('SELECT customer_name FROM invoices ORDER BY invoice_id LIMIT 1');
      const byCustomer = await jsonBody<{ invoices: unknown[] }>(
        await searchRoute.GET(req(`/api/search?q=${encodeURIComponent(invoiceHit!.customer_name)}`, { cookie: viewerCookie })),
      );
      expect(byCustomer.invoices.length).toBeGreaterThan(0);
    });

    it('persists notifications and keeps read state across fetches', async () => {
      const first = await notificationsRoute.GET(req('/api/notifications', { cookie: viewerCookie }));
      expect(first.status).toBe(200);
      const list = (await jsonBody<{ notifications: { id: string; read: number }[] }>(first)).notifications;
      expect(list.length).toBeGreaterThan(0);
      expect(list.every((n) => n.id.includes(viewerId))).toBe(true);
      const unread = list.filter((n) => n.read === 0);
      expect(unread.length).toBeGreaterThan(0);

      // Mark one as read; a refetch must keep it read.
      const markOne = await notificationsRoute.POST(req('/api/notifications', {
        method: 'POST', cookie: viewerCookie, body: { id: unread[0].id },
      }));
      expect(markOne.status).toBe(200);
      const second = await jsonBody<{ notifications: { id: string; read: number }[] }>(
        await notificationsRoute.GET(req('/api/notifications', { cookie: viewerCookie })),
      );
      expect(second.notifications.find((n) => n.id === unread[0].id)?.read).toBe(1);

      // Mark all as read.
      const all = await notificationsRoute.POST(req('/api/notifications', {
        method: 'POST', cookie: viewerCookie, body: { all: true },
      }));
      expect(all.status).toBe(200);
      const third = await jsonBody<{ notifications: { read: number }[] }>(
        await notificationsRoute.GET(req('/api/notifications', { cookie: viewerCookie })),
      );
      expect(third.notifications.every((n) => n.read === 1)).toBe(true);

      // Another user's notifications cannot be touched.
      const cross = await notificationsRoute.POST(req('/api/notifications', {
        method: 'POST', cookie: adminCookie, body: { id: unread[0].id },
      }));
      expect(cross.status).toBe(404);
      // Admins have their own independent alert rows.
      const adminList = await jsonBody<{ notifications: { id: string }[] }>(
        await notificationsRoute.GET(req('/api/notifications', { cookie: adminCookie })),
      );
      expect(adminList.notifications.length).toBeGreaterThan(0);
      expect(adminList.notifications.every((n) => n.id.includes(adminId) && !n.id.includes(viewerId))).toBe(true);
      expect((await notificationsRoute.GET(req('/api/notifications'))).status).toBe(401);
    });
  });

  describe('settings, exceptions and reset', () => {
    it('validates settings, saves valid values and audits the change', async () => {
      const invalid = await settingsRoute.PUT(req('/api/settings', {
        method: 'PUT', cookie: adminCookie,
        body: { review_threshold: 99, auto_match_threshold: 90, currency: 'XYZ' },
      }));
      expect(invalid.status).toBe(400);

      const valid = await settingsRoute.PUT(req('/api/settings', {
        method: 'PUT', cookie: adminCookie,
        body: { review_threshold: 65, auto_match_threshold: 92, amount_tolerance: 5, date_tolerance_days: 5, currency: 'USD' },
      }));
      expect(valid.status).toBe(200);
      const saved = await jsonBody<{ settings: Settings }>(valid);
      expect(saved.settings).toMatchObject({ review_threshold: 65, auto_match_threshold: 92, currency: 'USD' });

      const audit = await queryOne<{ user_id: string }>(
        "SELECT user_id FROM audit_logs WHERE action = 'UPDATE_SETTINGS' ORDER BY timestamp DESC LIMIT 1",
      );
      expect(audit?.user_id).toBe(adminId);

      const fetched = await jsonBody<{ settings: Settings }>(
        await settingsRoute.GET(req('/api/settings', { cookie: adminCookie })),
      );
      expect(fetched.settings.currency).toBe('USD');
    });

    it('validates and updates exceptions', async () => {
      const list = await jsonBody<{ exceptions: Exception[] }>(
        await exceptionsRoute.GET(req('/api/exceptions?limit=5', { cookie: viewerCookie })),
      );
      expect(list.exceptions.length).toBeGreaterThan(0);
      const exc = list.exceptions[0];

      expect((await exceptionsRoute.PUT(req('/api/exceptions', {
        method: 'PUT', cookie: adminCookie, body: { id: exc.id },
      }))).status).toBe(200);

      expect((await exceptionsRoute.PUT(req('/api/exceptions', {
        method: 'PUT', cookie: adminCookie, body: { id: exc.id, status: 'bogus' },
      }))).status).toBe(400);
      expect((await exceptionsRoute.PUT(req('/api/exceptions', {
        method: 'PUT', cookie: adminCookie, body: { id: 'missing-exception', status: 'resolved' },
      }))).status).toBe(404);
      expect((await exceptionsRoute.PUT(req('/api/exceptions', {
        method: 'PUT', cookie: adminCookie, body: { status: 'resolved' },
      }))).status).toBe(400);

      const updated = await exceptionsRoute.PUT(req('/api/exceptions', {
        method: 'PUT', cookie: adminCookie, body: { id: exc.id, status: 'investigating', owner: 'Test Admin' },
      }));
      expect(updated.status).toBe(200);
      const row = await queryOne<Exception>('SELECT * FROM exceptions WHERE id = ?', [exc.id]);
      expect(row).toMatchObject({ status: 'investigating', owner: 'Test Admin' });
      const audit = await queryOne<{ user_id: string }>(
        "SELECT user_id FROM audit_logs WHERE action = 'UPDATE_EXCEPTION_STATUS' AND record_id = ? ORDER BY timestamp DESC LIMIT 1",
        [exc.id],
      );
      expect(audit?.user_id).toBe(adminId);
    });

    it('requires explicit confirmation and an admin for reset', async () => {
      const noConfirm = await resetRoute.POST(req('/api/reset', {
        method: 'POST', cookie: adminCookie, body: {},
      }));
      expect(noConfirm.status).toBe(400);
      const stillThere = await queryOne<{ count: number }>('SELECT COUNT(*)::int AS count FROM invoices');
      expect(stillThere!.count).toBeGreaterThan(0);

      const reset = await resetRoute.POST(req('/api/reset', {
        method: 'POST', cookie: adminCookie, body: { confirm: 'DELETE' },
      }));
      expect(reset.status).toBe(200);

      const dash = await jsonBody<{ hasData: boolean; counts: { invoices: number } }>(
        await dashboardRoute.GET(req('/api/dashboard', { cookie: adminCookie })),
      );
      expect(dash.hasData).toBe(false);
      expect(dash.counts.invoices).toBe(0);
      const audit = await queryOne<{ user_id: string }>(
        "SELECT user_id FROM audit_logs WHERE action = 'RESET' ORDER BY timestamp DESC LIMIT 1",
      );
      expect(audit?.user_id).toBe(adminId);
    });
  });
});
