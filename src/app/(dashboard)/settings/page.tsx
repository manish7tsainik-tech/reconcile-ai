'use client';

import { useState, useEffect, useCallback } from 'react';
import { Save, KeyRound, UserPlus, Trash2 } from 'lucide-react';
import Card from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Select from '@/components/ui/Select';
import { useCurrency } from '@/components/providers/CurrencyProvider';

interface TeamUser {
  id: string;
  email: string;
  name: string;
  role: string;
  created_at: string;
}

const MIN_PASSWORD_LENGTH = 8;

export default function SettingsPage() {
  const { setCurrency } = useCurrency();
  const [settings, setSettings] = useState({
    date_tolerance_days: 7,
    amount_tolerance: 10,
    auto_match_threshold: 95,
    review_threshold: 70,
    currency: 'INR',
  });
  const [saving, setSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [settingsSaved, setSettingsSaved] = useState(false);
  const [pwForm, setPwForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [pwSaving, setPwSaving] = useState(false);
  const [pwError, setPwError] = useState('');
  const [pwSuccess, setPwSuccess] = useState(false);

  // Team management (administrators only)
  const [me, setMe] = useState<{ id: string; role: string } | null>(null);
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [usersError, setUsersError] = useState('');
  const [usersNotice, setUsersNotice] = useState('');
  const [userBusy, setUserBusy] = useState(false);
  const [newUser, setNewUser] = useState({ name: '', email: '', password: '', role: 'viewer' });

  useEffect(() => {
    let active = true;
    fetch('/api/settings')
      .then(r => r.json())
      .then(data => {
        if (active && data.settings) setSettings(data.settings);
      })
      .catch(() => {});
    fetch('/api/auth/me')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!active || !data?.user) return;
        setMe({ id: data.user.id, role: data.user.role });
        if (data.user.role === 'admin') {
          return fetch('/api/users')
            .then(r => (r.ok ? r.json() : null))
            .then(json => {
              if (active && json?.users) setUsers(json.users);
            });
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const loadUsers = useCallback(async () => {
    try {
      const res = await fetch('/api/users');
      if (res.status === 403 || res.status === 401) {
        setUsers([]);
        return;
      }
      const data = await res.json();
      if (res.ok) setUsers(data.users || []);
      else setUsersError(data.error || 'Could not load users.');
    } catch (e) {
      setUsersError(e instanceof Error ? e.message : 'Could not load users.');
    }
  }, []);

  const saveSettings = async () => {
    setSaving(true);
    setSettingsError('');
    setSettingsSaved(false);
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      const data = await res.json();
      if (!res.ok) {
        setSettingsError(data.error || 'Could not save settings.');
      } else {
        if (data.settings) {
          setSettings(data.settings);
          setCurrency(data.settings.currency);
        }
        setSettingsSaved(true);
      }
    } catch (e) {
      console.error(e);
      setSettingsError('Could not save settings.');
    }
    setSaving(false);
  };

  const changePassword = async () => {
    setPwError('');
    setPwSuccess(false);
    if (pwForm.newPassword.length < MIN_PASSWORD_LENGTH) {
      setPwError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (pwForm.newPassword !== pwForm.confirmPassword) {
      setPwError('New passwords do not match.');
      return;
    }
    setPwSaving(true);
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: pwForm.currentPassword, newPassword: pwForm.newPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPwError(data.error || 'Could not change password.');
      } else {
        setPwSuccess(true);
        setPwForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
      }
    } catch (e) { setPwError('Could not change password.'); console.error(e); }
    setPwSaving(false);
  };

  const addUser = async () => {
    setUsersError('');
    setUsersNotice('');
    if (newUser.password.length < MIN_PASSWORD_LENGTH) {
      setUsersError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    setUserBusy(true);
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newUser),
      });
      const data = await res.json();
      if (!res.ok) {
        setUsersError(data.error || 'Could not create the user.');
      } else {
        setUsersNotice(`Account created for ${data.user.email}.`);
        setNewUser({ name: '', email: '', password: '', role: 'viewer' });
        await loadUsers();
      }
    } catch (e) {
      setUsersError(e instanceof Error ? e.message : 'Could not create the user.');
    } finally {
      setUserBusy(false);
    }
  };

  const patchUser = async (id: string, patch: { role?: string; password?: string }) => {
    setUsersError('');
    setUsersNotice('');
    setUserBusy(true);
    try {
      const res = await fetch('/api/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...patch }),
      });
      const data = await res.json();
      if (!res.ok) {
        setUsersError(data.error || 'Could not update the user.');
      } else {
        if (patch.password) setUsersNotice(`Password reset for ${data.user.email}.`);
        await loadUsers();
      }
    } catch (e) {
      setUsersError(e instanceof Error ? e.message : 'Could not update the user.');
    } finally {
      setUserBusy(false);
    }
  };

  const deleteUser = async (user: TeamUser) => {
    if (!window.confirm(`Delete the account ${user.email}? They will no longer be able to sign in.`)) return;
    setUsersError('');
    setUsersNotice('');
    setUserBusy(true);
    try {
      const res = await fetch('/api/users', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: user.id }),
      });
      const data = await res.json();
      if (!res.ok) {
        setUsersError(data.error || 'Could not delete the user.');
      } else {
        setUsersNotice(`${user.email} was removed.`);
        await loadUsers();
      }
    } catch (e) {
      setUsersError(e instanceof Error ? e.message : 'Could not delete the user.');
    } finally {
      setUserBusy(false);
    }
  };

  const resetPassword = (user: TeamUser) => {
    const password = window.prompt(`Enter a new password for ${user.email} (at least ${MIN_PASSWORD_LENGTH} characters):`);
    if (!password) return;
    if (password.length < MIN_PASSWORD_LENGTH) {
      setUsersError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    patchUser(user.id, { password });
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Settings</h1>
        <p className="text-sm text-gray-500">Configure reconciliation parameters</p>
      </div>

      <Card title="Reconciliation Settings">
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <Input
              label="Date Tolerance (days)"
              type="number"
              value={String(settings.date_tolerance_days)}
              onChange={(e) => setSettings({ ...settings, date_tolerance_days: parseInt(e.target.value) || 0 })}
              helperText="Maximum days between invoice and payment dates for a match"
            />
            <Input
              label="Amount Tolerance"
              type="number"
              value={String(settings.amount_tolerance)}
              onChange={(e) => setSettings({ ...settings, amount_tolerance: parseFloat(e.target.value) || 0 })}
              helperText="Maximum amount difference allowed for a match"
            />
            <Input
              label="Auto-Match Threshold (%)"
              type="number"
              value={String(settings.auto_match_threshold)}
              onChange={(e) => setSettings({ ...settings, auto_match_threshold: parseFloat(e.target.value) || 0 })}
              helperText="Confidence score at or above which full settlements are auto-approved"
            />
            <Input
              label="Review Threshold (%)"
              type="number"
              value={String(settings.review_threshold)}
              onChange={(e) => setSettings({ ...settings, review_threshold: parseFloat(e.target.value) || 0 })}
              helperText="Minimum confidence score for a proposed match (cannot exceed auto-match threshold)"
            />
          </div>
          <Select
            label="Default Currency"
            value={settings.currency}
            onChange={(e) => setSettings({ ...settings, currency: e.target.value })}
            options={[
              { value: 'INR', label: 'INR (Indian Rupee)' },
              { value: 'USD', label: 'USD (US Dollar)' },
              { value: 'EUR', label: 'EUR (Euro)' },
              { value: 'GBP', label: 'GBP (British Pound)' },
              { value: 'AED', label: 'AED (UAE Dirham)' },
              { value: 'SGD', label: 'SGD (Singapore Dollar)' },
              { value: 'AUD', label: 'AUD (Australian Dollar)' },
              { value: 'CAD', label: 'CAD (Canadian Dollar)' },
            ]}
          />
          <p className="text-xs text-gray-500">The default currency is used to display amounts and as the default for new invoices.</p>
          {settingsError && <p className="text-sm text-red-600">{settingsError}</p>}
          {settingsSaved && <p className="text-sm text-emerald-600">Settings saved. They apply to the next reconciliation run.</p>}
          <div className="flex justify-end">
            <Button variant="primary" icon={<Save className="w-4 h-4" />} onClick={saveSettings} loading={saving}>Save Settings</Button>
          </div>
        </div>
      </Card>

      <Card title="Change Password">
        <div className="space-y-4">
          <Input
            label="Current Password"
            type="password"
            value={pwForm.currentPassword}
            onChange={(e) => setPwForm({ ...pwForm, currentPassword: e.target.value })}
          />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Input
              label="New Password"
              type="password"
              value={pwForm.newPassword}
              onChange={(e) => setPwForm({ ...pwForm, newPassword: e.target.value })}
              helperText={`At least ${MIN_PASSWORD_LENGTH} characters`}
            />
            <Input
              label="Confirm New Password"
              type="password"
              value={pwForm.confirmPassword}
              onChange={(e) => setPwForm({ ...pwForm, confirmPassword: e.target.value })}
            />
          </div>
          {pwError && <p className="text-sm text-red-600">{pwError}</p>}
          {pwSuccess && <p className="text-sm text-emerald-600">Password updated successfully. Please use your new password next time you log in.</p>}
          <div className="flex justify-end">
            <Button variant="primary" icon={<KeyRound className="w-4 h-4" />} onClick={changePassword} loading={pwSaving}>Change Password</Button>
          </div>
        </div>
      </Card>

      {me?.role === 'admin' && (
        <Card title="Team">
          <div className="space-y-5">
            <p className="text-sm text-gray-500">
              Administrators can import, reconcile, approve matches, change settings and manage data. Viewers have read-only access.
            </p>

            <div className="divide-y divide-gray-100 border border-gray-100 rounded-lg">
              {users.length === 0 && <p className="p-3 text-sm text-gray-500">No users loaded.</p>}
              {users.map((u) => (
                <div key={u.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                  <div className="flex-1 min-w-[180px]">
                    <p className="font-medium text-gray-900">{u.name} {u.id === me?.id && <span className="text-xs text-indigo-600">(you)</span>}</p>
                    <p className="text-xs text-gray-500">{u.email}</p>
                  </div>
                  <Select
                    value={u.role}
                    onChange={(e) => patchUser(u.id, { role: e.target.value })}
                    className="w-36"
                    options={[
                      { value: 'admin', label: 'Administrator' },
                      { value: 'viewer', label: 'Viewer' },
                    ]}
                  />
                  <Button variant="ghost" size="sm" onClick={() => resetPassword(u)} disabled={userBusy}>Reset password</Button>
                  <Button variant="ghost" size="sm" icon={<Trash2 className="w-4 h-4" />} onClick={() => deleteUser(u)} disabled={userBusy || u.id === me?.id} className="text-red-600 hover:bg-red-50">Delete</Button>
                </div>
              ))}
            </div>

            <div className="p-4 rounded-lg bg-gray-50 border border-gray-100 space-y-3">
              <h4 className="text-sm font-medium text-gray-900">Add a user</h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Input label="Name" value={newUser.name} onChange={(e) => setNewUser({ ...newUser, name: e.target.value })} />
                <Input label="Email" type="email" value={newUser.email} onChange={(e) => setNewUser({ ...newUser, email: e.target.value })} />
                <Input label="Temporary password" type="password" value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} helperText={`At least ${MIN_PASSWORD_LENGTH} characters`} />
                <Select
                  label="Role"
                  value={newUser.role}
                  onChange={(e) => setNewUser({ ...newUser, role: e.target.value })}
                  options={[
                    { value: 'viewer', label: 'Viewer (read-only)' },
                    { value: 'admin', label: 'Administrator' },
                  ]}
                />
              </div>
              <div className="flex justify-end">
                <Button variant="primary" size="sm" icon={<UserPlus className="w-4 h-4" />} onClick={addUser} loading={userBusy}>Add User</Button>
              </div>
            </div>

            {usersError && <p className="text-sm text-red-600">{usersError}</p>}
            {usersNotice && <p className="text-sm text-emerald-600">{usersNotice}</p>}
          </div>
        </Card>
      )}

      {me && me.role !== 'admin' && (
        <Card title="Team">
          <p className="text-sm text-gray-500">You are signed in with read-only access. Contact an administrator to change your role or reset your password.</p>
        </Card>
      )}

      <Card title="About ReconcileAI">
        <div className="space-y-2 text-sm text-gray-600">
          <p><strong>Version:</strong> 1.1.0</p>
          <p>ReconcileAI links each payment gateway payment to its bank credit, then globally allocates receipts to invoices with a deterministic, unit-tested scoring engine. AI-style explanations describe why each pair scored the way it did.</p>
        </div>
      </Card>
    </div>
  );
}
