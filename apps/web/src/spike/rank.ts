// Fractional ranks, the TypeScript twin of crates/pingo-server/src/spike_rank.rs (same vectors in tests).
// Clients use it to place a dropped card optimistically before the server confirms the same rank.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const value = (c: string) => DIGITS.indexOf(c);

export function valid(s: string): boolean {
  return s.length > 0 && !s.endsWith('0') && [...s].every((c) => value(c) >= 0);
}

/** A rank strictly between `before` and `after` (undefined = column start/end), or null for stale bounds. */
export function between(before?: string, after?: string): string | null {
  if ((before !== undefined && !valid(before)) || (after !== undefined && !valid(after))) return null;
  if (before === undefined && after === undefined) return 'V';
  if (before !== undefined && after !== undefined && before >= after) return null;
  const a = before ?? '';
  const top = DIGITS.length - 1;
  const appending = after === undefined;
  let bounded = !appending;
  let out = '';
  for (let i = 0; ; i++) {
    const lo = i < a.length ? value(a[i]) : 0;
    if (!bounded) {
      if (appending && lo < top) return out + DIGITS[lo + 1];
      if (!appending) {
        const mid = Math.floor((lo + DIGITS.length) / 2);
        out += DIGITS[mid];
        if (mid > lo) return out;
        continue;
      }
      out += DIGITS[lo];
      continue;
    }
    const hi = i < after!.length ? value(after![i]) : 0;
    if (lo === hi) {
      out += DIGITS[lo];
      continue;
    }
    if (before === undefined && hi > lo + 1) return out + DIGITS[hi - 1];
    const mid = Math.floor((lo + hi) / 2);
    if (mid > lo) return out + DIGITS[mid];
    out += DIGITS[lo];
    bounded = false;
  }
}
