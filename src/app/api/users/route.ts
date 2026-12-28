import { NextResponse } from 'next/server';
import { query, queryOne, execute } from '@/database/connection';
import { v4 as uuidv4 } from 'uuid';
import type { User } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { hashPassword, requireAdmin, ROLE_ADMIN, ROLE_VIEWER } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

const MIN_PASSWORD_LENGTH = 8;
const ROLES = new Set([ROLE_ADMIN, ROLE_VIEWER]);
type SafeUser = Omit<User, 'password_hash'>;

const toSafe = (u: User): SafeUser => ({
  id: u.id, email: u.email, name: u.name, role: u.role, created_at: u.created_at,
});

async function adminCount(): Promise<number> {
  const rows = await query<Pick<User, 'id' | 'password_hash'>>("SELECT id, password_hash FROM users WHERE role = 'admin'");
  return rows.filter((r) => !r.password_hash.startsWith('locked')).length;
}

export async function GET(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;

    const users = await query<User>('SELECT * FROM users ORDER BY created_at ASC, email ASC');
    return NextResponse.json({ users: users.map(toSafe) });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const actor = auth.user;

    const body = (await request.json()) as { email?: string; name?: string; password?: string; role?: string };
    const email = (body.email || '').trim();
    const role = body.role === ROLE_ADMIN ? ROLE_ADMIN : ROLE_VIEWER;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 });
    }
    if (!body.password || body.password.length < MIN_PASSWORD_LENGTH) {
      return NextResponse.json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` }, { status: 400 });
    }
    if (body.role && !ROLES.has(body.role)) {
      return NextResponse.json({ error: 'Role must be admin or viewer' }, { status: 400 });
    }

    const existing = await queryOne<{ id: string }>('SELECT id FROM users WHERE lower(email) = lower(?)', [email]);
    if (existing) {
      return NextResponse.json({ error: 'A user with this email already exists' }, { status: 409 });
    }

    const id = uuidv4();
    const name = body.name?.trim() || email.split('@')[0];
    await execute('INSERT INTO users (id, email, name, password_hash, role) VALUES (?, ?, ?, ?, ?)', [
      id, email, name, hashPassword(body.password), role,
    ]);

    const user = await queryOne<User>('SELECT * FROM users WHERE id = ?', [id]);
    await logAudit({
      userId: actor.id,
      userName: actor.email,
      action: 'CREATE_USER',
      recordType: 'user',
      recordId: id,
      newValue: `${email} (${role})`,
    });
    return NextResponse.json({ user: toSafe(user!) }, { status: 201 });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const actor = auth.user;

    const body = (await request.json()) as { id?: string; name?: string; role?: string; password?: string };
    if (!body.id) return NextResponse.json({ error: 'Missing user id' }, { status: 400 });

    const target = await queryOne<User>('SELECT * FROM users WHERE id = ?', [body.id]);
    if (!target) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    const sets: string[] = [];
    const params: unknown[] = [];
    const changes: Record<string, string> = {};

    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name) return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 });
      sets.push('name = ?'); params.push(name); changes.name = name;
    }
    if (body.role !== undefined) {
      if (!ROLES.has(body.role)) {
        return NextResponse.json({ error: 'Role must be admin or viewer' }, { status: 400 });
      }
      if (target.role === ROLE_ADMIN && body.role !== ROLE_ADMIN && (await adminCount()) <= 1) {
        return NextResponse.json({ error: 'Cannot demote the last administrator' }, { status: 400 });
      }
      sets.push('role = ?'); params.push(body.role); changes.role = body.role;
    }
    if (body.password !== undefined) {
      if (body.password.length < MIN_PASSWORD_LENGTH) {
        return NextResponse.json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` }, { status: 400 });
      }
      sets.push('password_hash = ?'); params.push(hashPassword(body.password)); changes.password = 'reset';
    }
    if (sets.length === 0) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
    }

    params.push(target.id);
    await execute(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);

    await logAudit({
      userId: actor.id,
      userName: actor.email,
      action: 'UPDATE_USER',
      recordType: 'user',
      recordId: target.id,
      oldValue: JSON.stringify({ name: target.name, role: target.role }),
      newValue: JSON.stringify(changes),
    });

    const updated = await queryOne<User>('SELECT * FROM users WHERE id = ?', [target.id]);
    return NextResponse.json({ user: toSafe(updated!) });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const actor = auth.user;

    const url = new URL(request.url);
    let id = url.searchParams.get('id') || '';
    if (!id) {
      const body = (await request.json().catch(() => ({}))) as { id?: string };
      id = body.id || '';
    }
    if (!id) return NextResponse.json({ error: 'Missing user id' }, { status: 400 });
    if (id === actor.id) {
      return NextResponse.json({ error: 'You cannot delete your own account' }, { status: 400 });
    }

    const target = await queryOne<User>('SELECT * FROM users WHERE id = ?', [id]);
    if (!target) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    if (target.role === ROLE_ADMIN && (await adminCount()) <= 1) {
      return NextResponse.json({ error: 'Cannot delete the last administrator' }, { status: 400 });
    }

    await execute('DELETE FROM users WHERE id = ?', [id]);
    await logAudit({
      userId: actor.id,
      userName: actor.email,
      action: 'DELETE_USER',
      recordType: 'user',
      recordId: id,
      oldValue: `${target.email} (${target.role})`,
    });
    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
