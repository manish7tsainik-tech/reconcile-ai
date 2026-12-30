import { describe, expect, it } from 'vitest';
import { intParam, parsePagination } from '@/lib/api';

describe('intParam', () => {
  it('falls back on missing or non-numeric input', () => {
    expect(intParam(null, 10, 1, 25)).toBe(10);
    expect(intParam('abc', 10, 1, 25)).toBe(10);
  });

  it('clamps to the allowed range', () => {
    expect(intParam('-5', 10, 1, 25)).toBe(1);
    expect(intParam('9999', 10, 1, 25)).toBe(25);
    expect(intParam('7', 10, 1, 25)).toBe(7);
  });
});

describe('parsePagination', () => {
  it('returns safe defaults for invalid values', () => {
    expect(parsePagination(new URLSearchParams('page=abc&limit=-1'))).toEqual({ page: 1, limit: 1, offset: 0 });
    expect(parsePagination(new URLSearchParams(''))).toEqual({ page: 1, limit: 50, offset: 0 });
  });

  it('caps the limit and computes the offset', () => {
    expect(parsePagination(new URLSearchParams('page=3&limit=1000000'))).toEqual({ page: 3, limit: 200, offset: 400 });
  });
});
