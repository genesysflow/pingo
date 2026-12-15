//! Fractional ranks: order keys you can always insert between, so a drag writes one row and never
//! renumbers a column. Base-62 digits in ASCII order; a rank never ends in '0', so there's always room before it.
//!
//! The TypeScript twin is `apps/web/src/lib/logic/rank.ts`; both check the same vectors.

const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

fn value(c: u8) -> Option<usize> {
    DIGITS.iter().position(|d| *d == c)
}

/// Whether `s` is a well-formed rank.
pub fn valid(s: &str) -> bool {
    !s.is_empty() && !s.ends_with('0') && s.bytes().all(|c| value(c).is_some())
}

/// A rank strictly between `before` and `after` (`None` = the start or the end of the column).
/// Returns `None` when the bounds are malformed or out of order (a stale view on the client).
///
/// Inserting between two cards bisects. Appending and prepending, the common cases, step by one digit
/// instead, so a column filled from one end grows its keys by a character only every ~60 inserts.
pub fn between(before: Option<&str>, after: Option<&str>) -> Option<String> {
    if before.is_some_and(|s| !valid(s)) || after.is_some_and(|s| !valid(s)) {
        return None;
    }
    let (a, b) = match (before, after) {
        (None, None) => return Some("V".into()),
        (Some(a), Some(b)) if a >= b => return None,
        (a, b) => (a.unwrap_or("").as_bytes(), b.map(str::as_bytes)),
    };
    let top = DIGITS.len() - 1;
    let mut out = Vec::new();
    let mut bounded = b.is_some();
    // Appending: no upper bound from the start.
    let appending = b.is_none();
    for i in 0.. {
        let lo = a.get(i).map_or(0, |c| value(*c).unwrap());
        if !bounded {
            if appending && lo < top {
                out.push(DIGITS[lo + 1]);
                break;
            }
            if !appending {
                // Only reached after adjacent digits while bisecting.
                out.push(DIGITS[(lo + DIGITS.len()) / 2]);
                if (lo + DIGITS.len()) / 2 > lo {
                    break;
                }
                continue;
            }
            out.push(DIGITS[lo]);
            continue;
        }
        let hi = b.and_then(|b| b.get(i)).map_or(0, |c| value(*c).unwrap());
        if lo == hi {
            out.push(DIGITS[lo]);
            continue;
        }
        // Prepending: step down from the first card.
        if before.is_none() && hi > lo + 1 {
            out.push(DIGITS[hi - 1]);
            break;
        }
        let mid = (lo + hi) / 2;
        if mid > lo {
            out.push(DIGITS[mid]);
            break;
        }
        // Adjacent digits: keep `lo`, and anything after it is below `after`.
        out.push(DIGITS[lo]);
        bounded = false;
    }
    Some(String::from_utf8(out).expect("ASCII digits"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared with rank.test.ts.
    pub const VECTORS: &[(Option<&str>, Option<&str>, &str)] = &[
        (None, None, "V"),
        (Some("V"), None, "W"),
        (None, Some("V"), "U"),
        (Some("a"), Some("b"), "aV"),
        (Some("az"), Some("b"), "azV"),
        (Some("a0V"), Some("a1"), "a0k"),
        (None, Some("1"), "0V"),
        (None, Some("0V"), "0U"),
        (Some("z"), None, "z1"),
        (Some("zz"), None, "zz1"),
    ];

    #[test]
    fn vectors() {
        for (a, b, want) in VECTORS {
            assert_eq!(between(*a, *b).as_deref(), Some(*want), "{a:?} {b:?}");
        }
    }

    #[test]
    fn rejects_stale_or_malformed_bounds() {
        assert_eq!(between(Some("b"), Some("a")), None);
        assert_eq!(between(Some("a"), Some("a")), None);
        assert_eq!(between(Some("a0"), None), None);
        assert_eq!(between(Some("a-"), None), None);
    }

    /// Thousands of random inserts keep the column ordered and the keys short.
    #[test]
    fn random_inserts_stay_ordered_and_short() {
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut col: Vec<String> = Vec::new();
        for _ in 0..5000 {
            let at = (next() % (col.len() as u64 + 1)) as usize;
            let r = between(
                at.checked_sub(1).map(|i| col[i].as_str()),
                col.get(at).map(String::as_str),
            )
            .unwrap();
            assert!(valid(&r));
            col.insert(at, r);
        }
        assert!(col.windows(2).all(|w| w[0] < w[1]));
        let longest = col.iter().map(String::len).max().unwrap();
        assert!(longest <= 12, "longest rank {longest}");
        // Filling a column from either end, the common cases, stays short.
        let mut last: Option<String> = None;
        let mut first: Option<String> = None;
        for _ in 0..1000 {
            let next = between(last.as_deref(), None).unwrap();
            assert!(last.as_deref().is_none_or(|l| l < next.as_str()));
            last = Some(next);
            let prev = between(None, first.as_deref()).unwrap();
            assert!(first.as_deref().is_none_or(|f| prev.as_str() < f));
            first = Some(prev);
        }
        assert!(last.unwrap().len() <= 20);
        assert!(first.unwrap().len() <= 40);
    }
}
