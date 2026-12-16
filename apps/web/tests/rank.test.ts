import { describe, expect, it } from 'vitest';
import { between, valid } from '../src/lib/logic/rank';

// Same vectors as crates/pingo-server/src/rank.rs.
const VECTORS: [string | undefined, string | undefined, string][] = [
  [undefined, undefined, 'V'],
  ['V', undefined, 'W'],
  [undefined, 'V', 'U'],
  ['a', 'b', 'aV'],
  ['az', 'b', 'azV'],
  ['a0V', 'a1', 'a0k'],
  [undefined, '1', '0V'],
  [undefined, '0V', '0U'],
  ['z', undefined, 'z1'],
  ['zz', undefined, 'zz1'],
];

describe('spike rank', () => {
  it('matches the Rust vectors', () => {
    for (const [a, b, want] of VECTORS) expect(between(a, b)).toBe(want);
  });
  it('rejects stale or malformed bounds', () => {
    expect(between('b', 'a')).toBeNull();
    expect(between('a', 'a')).toBeNull();
    expect(between('a0')).toBeNull();
  });
  it('keeps random inserts ordered', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
    const col: string[] = [];
    for (let i = 0; i < 3000; i++) {
      const at = rand() % (col.length + 1);
      const r = between(col[at - 1], col[at])!;
      expect(valid(r)).toBe(true);
      col.splice(at, 0, r);
    }
    expect(col.every((r, i) => i === 0 || col[i - 1] < r)).toBe(true);
  });
});
