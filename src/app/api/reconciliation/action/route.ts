import { handleReconciliationAction } from '@/lib/reconciliation-decisions';

export async function POST(request: Request) {
  return handleReconciliationAction(request);
}
