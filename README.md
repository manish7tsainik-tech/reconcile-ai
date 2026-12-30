# ReconcileAI

Invoice ↔ payment gateway ↔ bank statement reconciliation dashboard built with Next.js 16 (App Router), React 19, Tailwind CSS 4 and PostgreSQL.

## Features

- **Upload** invoices (CSV, text PDF, or scanned PDF/JPG/PNG read with on-device OCR), bank statements (CSV) and payment gateway statements (CSV). Column mapping, preview, validation and duplicate-safe import.
- **Reconciliation engine** (`src/lib/reconciliation-engine.ts`, pure and unit-tested):
  1. Detects duplicate gateway payments / bank credits (parked for review).
  2. Links each completed gateway payment to the bank credit that settles it — the pair forms one **receipt**, so the same money can never pay two invoices.
  3. Globally assigns receipts to invoices, best score first, supporting **partial payments** (several receipts → one invoice) and **bulk payments** (one receipt → several invoices). Amounts left over are flagged as **overpayments**.
  4. Scores every candidate on reference, amount, customer, date and description; only pairs at or above the review threshold are proposed and only full settlements at or above the auto-match threshold are auto-approved. Currency must match.
  5. Raises exceptions on every side: `unmatched_invoice`, `partial_payment`, `unmatched_payment`, `unmatched_bank_credit`, `missing_bank_settlement`, `overpayment`, `duplicate_payment`, `duplicate_bank_credit`.
- **Non-destructive runs**: every run stores its own results/exceptions; old runs and results are kept, open exceptions from the previous run are marked `superseded`, investigating/resolved ones are preserved, and manual approve/reject/flag decisions carry over into future runs (rejected pairs stay rejected unless approved again; dismissed duplicates are not re-flagged).
- **Review UI**: reconciliation results show allocated amounts, manual markers, score breakdowns and explanations; approve/reject/flag individually or in bulk; exception centre with priority counts and status workflow; audit log records the real session user.
- **Auth & roles**: cookie-based sessions signed with `AUTH_SECRET`, password hashing with per-user salts, first-run administrator bootstrap, open self-registration (new accounts join as read-only viewers), admin-managed team accounts, and `admin` (full access) / `viewer` (read-only) roles enforced on the server for every write endpoint.
- **Dashboard, reports, search & notifications**: SQL-aggregated dashboard, JSON/CSV reports generated server-side (exceptions exclude superseded rows by default), global search across invoices/bank transactions/payments, persistent per-user notifications with read state, and a currency setting that formats amounts consistently across the UI.
- **Settings** (tolerances, thresholds, currency) and exception updates are validated and audited.

## Getting started

Requirements: Node.js 24+ and a PostgreSQL database (Neon, Supabase, local, etc.).

```bash
npm install
cp .env.example .env.local   # then fill in the values
npm run dev
```

Environment variables (`.env.local`):

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string. Non-local hosts use SSL automatically. Tables and indexes are created on first query. |
| `AUTH_SECRET` | yes in production | Secret used to sign the session cookie (at least 16 characters). Production refuses to sign or verify sessions without it; a development-only fallback is used by `npm run dev` when it is unset. |

### First-run setup and accounts

1. Open http://localhost:3000 — you are redirected to `/login`.
2. When no active administrator exists, **Sign up** (`/signup`) sets up the app: the first account created becomes the `admin` and is signed in automatically.
3. After that, anyone can still self-register from the **Register now** link on the login page or `/signup`. Self-registered accounts always receive the read-only `viewer` role and are signed in automatically; duplicate emails are rejected with `409`.
4. Administrators manage all accounts from **Settings → Team**: add members directly, promote a viewer to `admin` (full access) or demote an admin, reset passwords, or remove accounts. The last administrator cannot be demoted or deleted, and you cannot delete your own account.
5. Every user can change their own password in **Settings → Change Password**; the current password is required.
6. Use **Load Demo Data** (administrators only) to seed sample invoices, bank transactions and gateway payments, then open **Reconciliation → Run Reconciliation**.

Legacy accounts created by older builds are locked and cannot log in until an administrator resets their password from Settings → Team or the owner claims the account through first-run sign-up with the same email.

## Scripts

```bash
npm run dev               # development server
npm run build             # production build
npm run start             # serve the production build
npm run lint              # eslint
npm run typecheck         # tsc --noEmit
npm run test:unit         # vitest unit tests (npm test is an alias)
npm run test:integration  # DB-backed API tests (needs TEST_DATABASE_URL)
```

### Tests

- **Unit tests** (`src/lib/__tests__/*.test.ts`): reconciliation engine, importer/OCR parsing, auth hashing, currency formatting and CSV helpers. They need no database.
- **Integration tests** (`src/test/*.integration.test.ts`): call the real route handlers against PostgreSQL and cover first-run signup, login, team management, RBAC, demo data, reconciliation, bulk decisions, dashboard aggregates, reports (JSON + CSV), search, notifications, settings, exceptions and reset. They are skipped unless `TEST_DATABASE_URL` is set, and refuse to run unless the database name contains `test` or the host is localhost.

```bash
# never point TEST_DATABASE_URL at a database with real data — the tests wipe tables
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/reconcile_test npm run test:integration
```

On PowerShell: `$env:TEST_DATABASE_URL='postgresql://postgres:postgres@localhost:5432/reconcile_test'; npm run test:integration`.

### Continuous integration

`.github/workflows/ci.yml` runs on pushes to `main`/`master` and on pull requests: it starts a `postgres:17` service, installs with `npm ci`, then runs lint, typecheck, unit tests, integration tests and a production build.

## Deployment (e.g. Vercel + Neon)

1. Push the repository, including `public/ocr/` (browser OCR/PDF assets are served locally, no third-party CDNs).
2. Create a Postgres database (Neon works) and set `DATABASE_URL` and a long random `AUTH_SECRET` (e.g. `openssl rand -base64 48`) in the hosting project's environment variables.
3. Deploy and open the app. Sign up to create the first administrator, then invite the team from **Settings → Team**.
4. Optional smoke test after deploying: log in as admin → **Load Demo Data** → **Reconciliation → Run Reconciliation** → check Dashboard, Reports (JSON/CSV), Search and Exceptions.

## OCR / PDF assets

The browser OCR and PDF workers are served locally from `public/ocr/` (pdf.js worker, tesseract.js worker, LSTM WASM cores, `eng.traineddata.gz`), so scans are read without third-party CDNs. Keep this folder in the repository so deployments (e.g. Vercel) include it. The root `eng.traineddata` file is the uncompressed source used to build `public/ocr/eng.traineddata.gz` and is not needed at runtime.

Scanned PDFs are OCR'd page by page (up to 5 pages per upload); each page containing invoice fields becomes its own invoice, and pages without fields are skipped. Scanned invoices are recognised with Tesseract in single-column mode, falling back to sparse-text mode when no total is found; when an invoice shows a subtotal and total but no explicit amount/tax, the amount is derived as `total − tax`. Only positive amounts are emitted, so an unreadable scan fails with a clear message instead of creating a `0` invoice.

## Project layout

- `src/lib/reconciliation-engine.ts` — pure matching engine (receipt linking, allocation, duplicates, manual decisions, exceptions, summary).
- `src/lib/reconciliation-decisions.ts` — shared approve/reject/flag handling (single and bulk) and invoice/transaction status recomputation.
- `src/lib/auth.ts`, `src/proxy.ts` — session signing/verification, password hashing, `getCurrentUser`/`requireAdmin`, and the route-protection proxy.
- `src/lib/format.ts`, `src/lib/csv.ts`, `src/lib/audit.ts`, `src/lib/dedup.ts`, `src/lib/types.ts` — currency formatting, CSV encoding, audit helper, dedup keys and shared types.
- `src/app/api/` — auth (`signup`, `login`, `logout`, `me`, `password`), `users`, `dashboard`, `reconciliation` (+ `action`), `invoices`, `bank-transactions`, `payment-transactions`, `exceptions`, `settings`, `reports`, `search`, `notifications`, `demo`, `reset`, `ai`, `audit-logs`.
- `src/lib/importer.ts` — CSV parsing, column mapping, OCR text parsing, payload building.
- `src/database/connection.ts` — pg pool, schema + idempotent migrations, bulk helpers.
- `src/lib/__tests__/` — unit tests; `src/test/` — DB-backed integration tests and setup.
