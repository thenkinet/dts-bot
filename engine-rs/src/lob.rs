//! lob.rs: the Paradex order book, kept in memory. Read-only market data.
//!
//! Same rules as src/lob.js: a snapshot replaces the book, a change sets a level, size 0 removes it.
//! Prices and sizes are whole mantissas (1 = 0.00000001), so a price is an exact key and the book is
//! always sorted (BTreeMap): no sorting on every read.

use crate::sbe::{BookMsg, Side};
use std::collections::BTreeMap;

/// One of our own resting orders, taken out of the book before the fair price (none yet: read-only).
#[derive(Debug, Clone, Copy)]
pub struct Own {
    pub side: Side,
    pub price: i64,
    pub remaining: i64,
}

#[derive(Debug, Default)]
pub struct Lob {
    pub bids: BTreeMap<i64, i64>,
    pub asks: BTreeMap<i64, i64>,
    pub seq: Option<i64>,
    /// Paradex's own stamp (µs)
    pub updated_us: Option<i64>,
    /// our clock when it arrived (ms)
    pub received_ms: Option<f64>,
    pub snapshots: u64,
    pub changes: u64,
}

impl Lob {
    pub fn apply(&mut self, m: &BookMsg, received_ms: f64) {
        if m.snapshot {
            self.bids.clear();
            self.asks.clear();
            self.snapshots += 1;
        } else {
            self.changes += 1;
        }
        for l in &m.levels {
            if l.price <= 0 {
                continue;
            }
            let side = match l.side { Side::Buy => &mut self.bids, Side::Sell => &mut self.asks };
            if l.size > 0 { side.insert(l.price, l.size); } else { side.remove(&l.price); }
        }
        self.seq = Some(m.seq);
        if m.ts_us.is_some() {
            self.updated_us = m.ts_us;
        }
        self.received_ms = Some(received_ms);
    }

    /// Levels best first, with our own resting size taken out.
    pub fn levels<'a>(&'a self, side: Side, own: &'a [Own]) -> Box<dyn Iterator<Item = (i64, i64)> + 'a> {
        let mine = move |p: i64| -> i64 { own.iter().filter(|o| o.side == side && o.price == p).map(|o| o.remaining).sum() };
        let it: Box<dyn Iterator<Item = (&i64, &i64)>> = match side {
            Side::Buy => Box::new(self.bids.iter().rev()),
            Side::Sell => Box::new(self.asks.iter()),
        };
        if own.is_empty() {
            return Box::new(it.map(|(p, s)| (*p, *s)));
        }
        Box::new(it.filter_map(move |(p, s)| {
            let left = s - mine(*p);
            if left > 0 { Some((*p, left)) } else { None }
        }))
    }

    pub fn best(&self, own: &[Own]) -> (Option<(i64, i64)>, Option<(i64, i64)>) {
        (self.levels(Side::Buy, own).next(), self.levels(Side::Sell, own).next())
    }

    pub fn depth(&self) -> (usize, usize) {
        (self.bids.len(), self.asks.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sbe::{decode, tests::book, Event};

    fn msg(f: Vec<u8>) -> BookMsg {
        match decode(&f).unwrap() { Some(Event::Book(b)) => b, _ => panic!() }
    }

    #[test]
    fn snapshot_then_changes() {
        let mut l = Lob::default();
        l.apply(&msg(book(true, &[(100.0, 1.0), (99.0, 2.0)], &[(101.0, 1.0)])), 1.0);
        assert_eq!(l.best(&[]), (Some((10_000_000_000, 100_000_000)), Some((10_100_000_000, 100_000_000))));
        // a change: the 100 bid removed, a new 100.5 ask
        l.apply(&msg(book(false, &[(100.0, 0.0)], &[(100.5, 3.0)])), 2.0);
        assert_eq!(l.best(&[]).0, Some((9_900_000_000, 200_000_000)));
        assert_eq!(l.best(&[]).1, Some((10_050_000_000, 300_000_000)));
        // a snapshot replaces everything
        l.apply(&msg(book(true, &[(98.0, 1.0)], &[(99.0, 1.0)])), 3.0);
        assert_eq!(l.depth(), (1, 1));
    }

    #[test]
    fn own_orders_are_taken_out() {
        let mut l = Lob::default();
        l.apply(&msg(book(true, &[(100.0, 1.0), (99.0, 2.0)], &[(101.0, 1.0)])), 1.0);
        let own = [Own { side: Side::Buy, price: 10_000_000_000, remaining: 100_000_000 }];
        assert_eq!(l.best(&own).0, Some((9_900_000_000, 200_000_000)), "our whole 100 bid is ours: skipped");
    }
}
