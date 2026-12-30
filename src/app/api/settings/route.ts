import { NextResponse } from 'next/server';
import { execute, queryOne } from '@/database/connection';
import type { Settings } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { getCurrentUser, requireAdmin } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

const SUPPORTED_CURRENCIES = new Set(['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'AUD', 'CAD']);

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const settings = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
    return NextResponse.json({ settings });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const updates = (await request.json()) as Partial<Settings>;
    const current = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
    if (!current) {
      return NextResponse.json({ error: 'Settings not initialised' }, { status: 404 });
    }

    const dateTolerance = Number(updates.date_tolerance_days ?? current.date_tolerance_days);
    const amountTolerance = Number(updates.amount_tolerance ?? current.amount_tolerance);
    const autoThreshold = Number(updates.auto_match_threshold ?? current.auto_match_threshold);
    const reviewThreshold = Number(updates.review_threshold ?? current.review_threshold);
    const currency = String(updates.currency ?? current.currency).trim().toUpperCase();

    const errors: string[] = [];
    if (!Number.isInteger(dateTolerance) || dateTolerance < 0 || dateTolerance > 365) {
      errors.push('Date tolerance must be a whole number of days between 0 and 365.');
    }
    if (!Number.isFinite(amountTolerance) || amountTolerance < 0 || amountTolerance > 1_000_000_000) {
      errors.push('Amount tolerance must be between 0 and 1,000,000,000.');
    }
    if (!Number.isFinite(autoThreshold) || autoThreshold < 0 || autoThreshold > 100) {
      errors.push('Auto-match threshold must be between 0 and 100.');
    }
    if (!Number.isFinite(reviewThreshold) || reviewThreshold < 0 || reviewThreshold > 100) {
      errors.push('Review threshold must be between 0 and 100.');
    }
    if (Number.isFinite(autoThreshold) && Number.isFinite(reviewThreshold) && reviewThreshold > autoThreshold) {
      errors.push('Review threshold cannot be higher than the auto-match threshold.');
    }
    if (!SUPPORTED_CURRENCIES.has(currency)) {
      errors.push(`Currency must be one of: ${[...SUPPORTED_CURRENCIES].join(', ')}.`);
    }
    if (errors.length > 0) {
      return NextResponse.json({ error: errors.join(' ') }, { status: 400 });
    }

    await execute(
      `UPDATE settings SET
        date_tolerance_days = ?,
        amount_tolerance = ?,
        auto_match_threshold = ?,
        review_threshold = ?,
        currency = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
      [dateTolerance, amountTolerance, autoThreshold, reviewThreshold, currency, current.id]
    );

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'UPDATE_SETTINGS',
      recordType: 'settings',
      recordId: current.id,
      oldValue: JSON.stringify({
        date_tolerance_days: current.date_tolerance_days,
        amount_tolerance: current.amount_tolerance,
        auto_match_threshold: current.auto_match_threshold,
        review_threshold: current.review_threshold,
        currency: current.currency,
      }),
      newValue: JSON.stringify({
        date_tolerance_days: dateTolerance,
        amount_tolerance: amountTolerance,
        auto_match_threshold: autoThreshold,
        review_threshold: reviewThreshold,
        currency,
      }),
    });

    const settings = await queryOne<Settings>('SELECT * FROM settings WHERE id = ?', [current.id]);
    return NextResponse.json({ success: true, settings });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
