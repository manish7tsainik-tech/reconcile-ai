import { handleReconciliationAction } from '@/lib/reconciliation-decisions';

// Kept as an alias of /api/reconciliation/action for backwards compatibility.
export async function POST(request: Request) {
  return handleReconciliationAction(request);
}
