//! stats.rs: small measuring tools for the status page. Nothing here is on the trading path's
//! decisions; it only records numbers.

use std::collections::VecDeque;

/// Values seen over the last `span_ms` (by our clock), with percentiles on demand.
#[derive(Debug)]
pub struct Window {
    span_ms: f64,
    v: VecDeque<(f64, f64)>,
    cap: usize,
}

impl Window {
    pub fn new(span_ms: f64) -> Self {
        // Gemini review: at most 20,000 values (~1 minute of a busy feed), so the status page sorts little
        Window { span_ms, v: VecDeque::new(), cap: 20_000 }
    }
    pub fn push(&mut self, now_ms: f64, x: f64) {
        self.v.push_back((now_ms, x));
        self.trim(now_ms);
        if self.v.len() > self.cap {
            self.v.pop_front();
        }
    }
    fn trim(&mut self, now_ms: f64) {
        while self.v.front().is_some_and(|(t, _)| *t < now_ms - self.span_ms) {
            self.v.pop_front();
        }
    }
    /// n, p50, p99, max over the window (None when empty).
    pub fn summary(&mut self, now_ms: f64) -> Option<(usize, f64, f64, f64)> {
        self.trim(now_ms);
        if self.v.is_empty() {
            return None;
        }
        let mut xs: Vec<f64> = self.v.iter().map(|(_, x)| *x).collect();
        xs.sort_by(|a, b| a.total_cmp(b));
        let q = |p: f64| xs[((xs.len() - 1) as f64 * p).round() as usize];
        Some((xs.len(), q(0.5), q(0.99), *xs.last().unwrap()))
    }
}

/// One live connection's counters (the same ones as probe/stability/stability.mjs).
#[derive(Debug, Default, Clone)]
pub struct FeedStats {
    pub opens: u64,
    pub reconnects: u64,
    pub messages: u64,
    pub decode_errors: u64,
    pub skipped: u64,
    pub last_msg_ms: Option<f64>,
    pub longest_quiet_ms: f64,
    pub quiet_1s: u64,
    pub quiet_5s: u64,
    pub connected: bool,
    pub last_error: Option<String>,
    /// each subscription's answer from Paradex: "ok", its error, or "no answer yet"
    pub subs: std::collections::BTreeMap<String, String>,
}

impl FeedStats {
    pub fn open(&mut self) {
        self.opens += 1;
        if self.opens > 1 {
            self.reconnects += 1;
        }
        self.connected = true;
        self.last_msg_ms = None;
    }
    pub fn message(&mut self, now_ms: f64) {
        if let Some(last) = self.last_msg_ms {
            let gap = now_ms - last;
            if gap > self.longest_quiet_ms { self.longest_quiet_ms = gap; }
            if gap > 1000.0 { self.quiet_1s += 1; }
            if gap > 5000.0 { self.quiet_5s += 1; }
        }
        self.messages += 1;
        self.last_msg_ms = Some(now_ms);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn window_percentiles_and_expiry() {
        let mut w = Window::new(1000.0);
        for i in 0..100 { w.push(i as f64, i as f64); }
        let (n, p50, p99, max) = w.summary(99.0).unwrap();
        assert_eq!((n, p50, p99, max), (100, 50.0, 98.0, 99.0));
        assert!(w.summary(5000.0).is_none(), "all older than 1 s");
    }
    #[test]
    fn feed_quiet_gaps() {
        let mut f = FeedStats::default();
        f.open(); f.message(0.0); f.message(1500.0); f.message(7000.0);
        assert_eq!((f.quiet_1s, f.quiet_5s, f.longest_quiet_ms), (2, 1, 5500.0));
        f.open();
        assert_eq!(f.reconnects, 1);
    }
}
