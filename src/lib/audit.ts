import { execute } from '@/database/connection';

export interface AuditEntry {
  userId: string;
  userName: string;
  action: string;
  recordType: string;
  recordId?: string;
  oldValue?: string;
  newValue?: string;
}

export async function logAudit(entry: AuditEntry): Promise<void> {
  const { v4: uuidv4 } = await import('uuid');
  await execute(
    `INSERT INTO audit_logs (id, user_id, user_name, action, record_type, record_id, old_value, new_value)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidv4(),
      entry.userId,
      entry.userName,
      entry.action,
      entry.recordType,
      entry.recordId || 'none',
      entry.oldValue || '',
      entry.newValue || '',
    ]
  );
}