//! trades.rs: Paradex trades as they print, the last few minutes kept in memory. Read-only.
//! The same trade can arrive twice (on a reconnect): repeated ids are dropped, as in src/trades.js.

use crate::sbe::{Side, Trade};
use std::collections::{HashSet, VecDeque};

#[derive(Debug, Clone)]
pub struct Print {
    /// Paradex's stamp (µs)
    pub t_us: i64,
    /// our clock on arrival (ms)
    pub at_ms: f64,
    pub price: i64,
    pub size: i64,
    pub side: Option<Side>,
    pub rpi: bool,
}

#[derive(Debug)]
pub struct Trades {
    keep_ms: f64,
    pub recent: VecDeque<Print>,
    seen: HashSet<String>,
    seen_order: VecDeque<String>,
    pub total: u64,
    pub duplicates: u64,
}

impl Trades {
    pub fn new(keep_ms: f64) -> Self {
        Trades { keep_ms, recent: VecDeque::new(), seen: HashSet::new(), seen_order: VecDeque::new(), total: 0, duplicates: 0 }
    }

    /// One trade. Returns the kept print, or None (bad price/size or already seen).
    pub fn on_trade(&mut self, t: &Trade, at_ms: f64) -> Option<&Print> {
        let (Some(price), Some(size)) = (t.price, t.size) else { return None };
        if price <= 0 || size <= 0 {
            return None;
        }
        if !self.seen.insert(t.id.clone()) {
            self.duplicates += 1;
            return None;
        }
        self.seen_order.push_back(t.id.clone());
        if self.seen_order.len() > 5000 {
            if let Some(old) = self.seen_order.pop_front() {
                self.seen.remove(&old);
            }
        }
        let t_us = t.created_us.unwrap_or((at_ms * 1000.0) as i64);
        self.recent.push_back(Print { t_us, at_ms, price, size, side: t.side, rpi: t.kind == 5 });
        self.total += 1;
        let cut = at_ms - self.keep_ms;
        while self.recent.front().is_some_and(|p| p.at_ms < cut) {
            self.recent.pop_front();
        }
        self.recent.back()
    }

    pub fn last(&self) -> Option<&Print> {
        self.recent.back()
    }

    /// Trades that arrived in the last `ms` milliseconds (by our clock).
    pub fn count_since(&self, now_ms: f64, ms: f64) -> usize {
        self.recent.iter().rev().take_while(|p| p.at_ms >= now_ms - ms).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sbe::{decode, tests::trade, Event};

    fn tr(id: &str) -> Trade {
        match decode(&trade(id, 1, 100.0, 0.01)).unwrap() { Some(Event::Trade(t)) => t, _ => panic!() }
    }

    #[test]
    fn duplicates_dropped_and_old_trades_forgotten() {
        let mut t = Trades::new(60_000.0);
        assert!(t.on_trade(&tr("a"), 1000.0).is_some());
        assert!(t.on_trade(&tr("a"), 1001.0).is_none());
        assert_eq!(t.duplicates, 1);
        t.on_trade(&tr("b"), 70_000.0);
        assert_eq!(t.recent.len(), 1, "the trade from 69 s ago is gone");
        assert_eq!(t.count_since(70_000.0, 1000.0), 1);
        assert_eq!(t.total, 2);
    }
}
