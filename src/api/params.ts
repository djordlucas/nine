// Ported from internal/api/params.go — pagination bounds and the page slice.

// Pagination bounds (spec/contracts/api.md API-HTTP-6).

/** DefaultPageLimit is the page size applied when a request omits `limit`. */
export const DefaultPageLimit = 50;

/**
 * MaxPageLimit caps `limit` so one request cannot ask the daemon to
 * materialise an unbounded result set.
 */
export const MaxPageLimit = 1000;

/**
 * Pagination is the hand-written stand-in for apigen.Pagination (the generated
 * module is not ported). Wire field names are the Go json tags verbatim.
 */
export interface Pagination {
  has_more: boolean;
  limit: number;
  offset: number;
  total: number;
}

/**
 * pageParams is the validated limit/offset pair for a list request. The router
 * parses the values; page() in strict.ts bounds them. Offset paging is the
 * whole of it: the daemon hands back a fully materialised slice on every
 * call, so there is no server-side stream for an opaque cursor to point into,
 * and one would only encode the offset by another name while implying a
 * stability the underlying slice does not have.
 */
export interface pageParams {
  limit: number;
  offset: number;
}

/**
 * paginate slices items to the requested page and describes it. An offset past
 * the end yields an empty page rather than an error: a client walking offsets
 * to exhaustion should see the list run out, not a failure.
 */
export function paginate<T>(items: T[] | null | undefined, p: pageParams): [T[], Pagination] {
  // Go's nil slice has len 0 and slices to nil, which the check below turns
  // into []; accept null/undefined for the same shape.
  const total = items?.length ?? 0;

  const start = Math.min(p.offset, total);
  const end = Math.min(start + p.limit, total);
  const page = (items ?? []).slice(start, end);

  // Guarantee `[]` rather than `null` in JSON for an empty page, so clients
  // can iterate the field without a nil check.
  return [
    page ?? [],
    {
      limit: p.limit,
      offset: p.offset,
      total,
      has_more: end < total,
    },
  ];
}
