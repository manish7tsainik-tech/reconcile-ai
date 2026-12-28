import { query } from '@/database/connection';

/**
 * Return the subset of `ids` that do not yet exist in `table.keyColumn`,
 * preserving original order (and duplicates). Also returns how many were skipped.
 */
export async function filterExisting(
  table: string,
  keyColumn: string,
  ids: (string | null | undefined)[]
): Promise<{ toInsert: (string | null | undefined)[]; skipped: number }> {
  const distinct = [...new Set(ids.filter((id): id is string => !!id))];
  if (distinct.length === 0) return { toInsert: ids, skipped: 0 };
  const existing = await query<{ key: string }>(
    `SELECT ${keyColumn} AS key FROM ${table} WHERE ${keyColumn} IN (SELECT UNNEST(?::text[]))`,
    [distinct]
  );
  const existingSet = new Set(existing.map((e) => e.key));
  const toInsert = ids.filter((id) => !existingSet.has(id ?? ''));
  return { toInsert, skipped: ids.length - toInsert.length };
}