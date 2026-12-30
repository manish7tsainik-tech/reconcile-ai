export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

/** Parse an integer query param, falling back on missing/invalid input and clamping to [min, max]. */
export function intParam(value: string | null, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  const n = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(max, Math.max(min, n));
}

/** Standard page/limit pagination parsing shared by list endpoints. */
export function parsePagination(searchParams: URLSearchParams, defaultLimit = 50, maxLimit = 200) {
  const page = intParam(searchParams.get('page'), 1, 1, 100_000);
  const limit = intParam(searchParams.get('limit'), defaultLimit, 1, maxLimit);
  return { page, limit, offset: (page - 1) * limit };
}
