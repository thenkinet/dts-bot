//! fair.rs: the fair price. VAMP = depth-weighted mid, the same math as vampOf() in src/lob.js:
//! walk each side of the book until `depth_usd` of notional is reached, take the volume-weighted
//! average price of each side, and average the two. A thin quote at the touch barely moves it; a
//! wall of size does. The book given here already has our own orders taken out (see lob.rs).

use crate::lob::{Lob, Own};
use crate::sbe::{Side, SCALE};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Vamp {
    pub fair: f64,
    pub bid_vwap: f64,
    pub ask_vwap: f64,
    /// both sides reached depth_usd
    pub filled: bool,
}

fn walk(levels: impl Iterator<Item = (i64, i64)>, depth_usd: f64) -> Option<(f64, f64)> {
    let (mut usd, mut qty) = (0.0f64, 0.0f64);
    for (pm, sm) in levels {
        // the same decimals the JavaScript engine sees (mantissa / 1e8)
        let p = pm as f64 / SCALE;
        let s = sm as f64 / SCALE;
        let take = s.min((depth_usd - usd) / p);
        usd += take * p;
        qty += take;
        if usd >= depth_usd - 1e-9 {
            break;
        }
    }
    if qty > 0.0 { Some((usd / qty, usd)) } else { None }
}

/// VAMP of two sides given best first. None while either side is empty.
pub fn vamp_of(bids: impl Iterator<Item = (i64, i64)>, asks: impl Iterator<Item = (i64, i64)>, depth_usd: f64) -> Option<Vamp> {
    let (bv, bu) = walk(bids, depth_usd)?;
    let (av, au) = walk(asks, depth_usd)?;
    Some(Vamp { fair: (bv + av) / 2.0, bid_vwap: bv, ask_vwap: av, filled: bu.min(au) >= depth_usd - 1e-6 })
}

pub fn vamp(lob: &Lob, depth_usd: f64, own: &[Own]) -> Option<Vamp> {
    vamp_of(lob.levels(Side::Buy, own), lob.levels(Side::Sell, own), depth_usd)
}

#[cfg(test)]
mod tests {
    use super::*;
    const M: f64 = 1e8;
    fn lv(v: &[(f64, f64)]) -> Vec<(i64, i64)> { v.iter().map(|(p, s)| ((p * M).round() as i64, (s * M).round() as i64)).collect() }

    #[test]
    fn thin_touch_barely_moves_it_a_wall_does() {
        // 1 BTC at 100 each side, depth 100 USD: fair = mid
        let v = vamp_of(lv(&[(100.0, 1.0)]).into_iter(), lv(&[(102.0, 1.0)]).into_iter(), 100.0).unwrap();
        assert!((v.fair - 101.0).abs() < 1e-9);
        assert!(v.filled);
        // a tiny bid at 101.5 above a wall at 100: the bid side VWAP stays near 100
        let v = vamp_of(lv(&[(101.5, 0.001), (100.0, 10.0)]).into_iter(), lv(&[(102.0, 10.0)]).into_iter(), 500.0).unwrap();
        assert!(v.bid_vwap < 100.01 && v.bid_vwap > 100.0);
    }

    #[test]
    fn empty_side_gives_none_and_short_book_is_not_filled() {
        assert!(vamp_of(lv(&[]).into_iter(), lv(&[(1.0, 1.0)]).into_iter(), 10.0).is_none());
        let v = vamp_of(lv(&[(100.0, 0.1)]).into_iter(), lv(&[(101.0, 0.1)]).into_iter(), 25_000.0).unwrap();
        assert!(!v.filled);
    }
}
