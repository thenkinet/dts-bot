//! engine.rs: the short, readable "strategy file" of this read-only engine. Each Paradex frame goes
//! through the same steps: decode (sbe) -> book (lob) / trades / best price -> fair price (fair).
//! Every step is stamped by our clock in milliseconds. No order is ever placed: there is no code for it.

use crate::fair::{self, Vamp};
use crate::lob::{Lob, Own};
use crate::sbe::{self, dec, Bbo, Event, Summary};
use crate::stats::{FeedStats, Window};
use crate::trades::Trades;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Instant;

pub struct Engine {
    pub market: String,
    pub depth_usd: f64,
    pub lob: Lob,
    pub trades: Trades,
    pub bbo: Option<(Bbo, f64)>,
    pub summary: Option<(Summary, f64)>,
    pub fair: Option<Vamp>,
    pub feed: FeedStats,
    pub frames: BTreeMap<&'static str, u64>,
    /// Our arrival time minus Paradex's own stamp, per channel (ms). Includes any clock difference
    /// between Paradex and this machine (not corrected here).
    pub age: BTreeMap<&'static str, Window>,
    /// Time this program spends on one frame, decode to fair price (microseconds).
    pub work_us: Window,
    /// Our own resting orders (always empty: this engine is read-only).
    pub own: Vec<Own>,
}

impl Engine {
    pub fn new(market: &str, depth_usd: f64) -> Self {
        Engine {
            market: market.to_string(),
            depth_usd,
            lob: Lob::default(),
            trades: Trades::new(5.0 * 60_000.0),
            bbo: None,
            summary: None,
            fair: None,
            feed: FeedStats::default(),
            frames: BTreeMap::new(),
            age: BTreeMap::new(),
            work_us: Window::new(60_000.0),
            own: Vec::new(),
        }
    }

    /// One binary frame from Paradex, arrived at `at_ms` (our clock). Returns the event it carried.
    pub fn on_frame(&mut self, frame: &[u8], at_ms: f64) -> Option<Event> {
        let started = Instant::now();
        self.feed.message(at_ms);
        let ev = match sbe::decode(frame) {
            Ok(Some(ev)) => ev,
            Ok(None) => {
                self.feed.skipped += 1;
                return None;
            }
            Err(e) => {
                self.feed.decode_errors += 1;
                self.feed.last_error = Some(format!("decode: {}", e.0));
                return None;
            }
        };
        self.on_event(&ev, at_ms);
        self.work_us.push(at_ms, started.elapsed().as_secs_f64() * 1e6);
        Some(ev)
    }

    pub fn on_event(&mut self, ev: &Event, at_ms: f64) {
        let fam = ev.family();
        *self.frames.entry(fam).or_insert(0) += 1;
        if let Some(us) = ev.exchange_us() {
            self.age.entry(fam).or_insert_with(|| Window::new(60_000.0)).push(at_ms, at_ms - us as f64 / 1000.0);
        }
        match ev {
            Event::Book(b) if b.market == self.market => {
                self.lob.apply(b, at_ms);
                self.fair = fair::vamp(&self.lob, self.depth_usd, &self.own);
            }
            Event::Bbo(b) if b.market == self.market => self.bbo = Some((b.clone(), at_ms)),
            Event::Trade(t) if t.market == self.market => {
                self.trades.on_trade(t, at_ms);
            }
            Event::Summary(s) if s.market == self.market => self.summary = Some((s.clone(), at_ms)),
            _ => {}
        }
    }

    /// One line per book message for the replay check against the JavaScript engine.
    pub fn replay_line(&self) -> Value {
        let (b, a) = self.lob.best(&self.own);
        json!({
            "seq": self.lob.seq,
            "bid": b.map(|x| dec(x.0)), "ask": a.map(|x| dec(x.0)),
            "fair": self.fair.map(|v| v.fair), "bidVwap": self.fair.map(|v| v.bid_vwap), "askVwap": self.fair.map(|v| v.ask_vwap),
            "filled": self.fair.map(|v| v.filled),
        })
    }

    /// The status page (JSON): what the engine sees now, how fresh it is, how fast it works.
    pub fn status(&mut self, now_ms: f64) -> Value {
        let (b, a) = self.lob.best(&self.own);
        let (nb, na) = self.lob.depth();
        let age: serde_json::Map<String, Value> = self.age.iter_mut()
            .filter_map(|(k, w)| w.summary(now_ms).map(|(n, p50, p99, max)| (k.to_string(), json!({ "n": n, "p50": r1(p50), "p99": r1(p99), "max": r1(max) }))))
            .collect();
        let work = self.work_us.summary(now_ms).map(|(n, p50, p99, max)| json!({ "n": n, "p50": r1(p50), "p99": r1(p99), "max": r1(max) }));
        let mid = match (b, a) { (Some(b), Some(a)) => Some((dec(b.0) + dec(a.0)) / 2.0), _ => None };
        let last = self.trades.last();
        json!({
            "market": self.market,
            "book": {
                "bid": b.map(|x| dec(x.0)), "bidSize": b.map(|x| dec(x.1)),
                "ask": a.map(|x| dec(x.0)), "askSize": a.map(|x| dec(x.1)),
                "spreadBps": match (b, a) { (Some(b), Some(a)) => Some(r2((dec(a.0) - dec(b.0)) / ((dec(a.0) + dec(b.0)) / 2.0) * 1e4)), _ => None },
                "levels": [nb, na], "seq": self.lob.seq, "snapshots": self.lob.snapshots, "changes": self.lob.changes,
                "ageMs": self.lob.received_ms.map(|t| r1(now_ms - t)),
            },
            "fair": {
                "depthUsd": self.depth_usd,
                "vamp": self.fair.map(|v| r2(v.fair)), "bidVwap": self.fair.map(|v| r2(v.bid_vwap)), "askVwap": self.fair.map(|v| r2(v.ask_vwap)),
                "filled": self.fair.map(|v| v.filled),
                "vsMidBps": match (self.fair, mid) { (Some(v), Some(m)) => Some(r2((v.fair - m) / m * 1e4)), _ => None },
                "ownOrdersExcluded": self.own.len(),
            },
            "bbo": self.bbo.as_ref().map(|(x, at)| json!({ "bid": x.bid.map(dec), "ask": x.ask.map(dec), "seq": x.seq, "ageMs": r1(now_ms - at) })),
            "summary": self.summary.as_ref().map(|(s, at)| json!({ "mark": s.mark.map(dec), "index": s.underlying.map(dec), "last": s.last.map(dec), "funding": s.funding, "ageMs": r1(now_ms - at) })),
            "trades": {
                "total": self.trades.total, "lastMinute": self.trades.count_since(now_ms, 60_000.0), "duplicates": self.trades.duplicates,
                "last": last.map(|p| json!({ "price": dec(p.price), "size": dec(p.size), "side": match p.side { Some(sbe::Side::Buy) => "BUY", Some(sbe::Side::Sell) => "SELL", None => "?" }, "rpi": p.rpi, "ageMs": r1(now_ms - p.at_ms), "paradexToUsMs": r1(p.at_ms - p.t_us as f64 / 1000.0) })),
            },
            "feed": {
                "connected": self.feed.connected, "opens": self.feed.opens, "reconnects": self.feed.reconnects, "messages": self.feed.messages,
                "frames": self.frames, "skipped": self.feed.skipped, "decodeErrors": self.feed.decode_errors,
                "longestQuietMs": r1(self.feed.longest_quiet_ms), "quiet1s": self.feed.quiet_1s, "quiet5s": self.feed.quiet_5s,
                "lastMsgAgeMs": self.feed.last_msg_ms.map(|t| r1(now_ms - t)), "lastError": self.feed.last_error, "subs": self.feed.subs,
            },
            "arrivalMinusParadexMs": age,
            "workPerFrameUs": work,
        })
    }
}

fn r1(x: f64) -> f64 { (x * 10.0).round() / 10.0 }
fn r2(x: f64) -> f64 { (x * 100.0).round() / 100.0 }

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sbe::tests::{bbo, book, trade};

    #[test]
    fn frames_flow_to_book_fair_trades_and_status() {
        let mut e = Engine::new("BTC-USD-PERP", 1000.0);
        e.on_frame(&book(true, &[(100.0, 100.0)], &[(102.0, 100.0)]), 1_795_000_000_350.0);
        e.on_frame(&bbo(1, 100.0, 102.0), 1_795_000_000_360.0);
        e.on_frame(&trade("t1", 1, 101.0, 0.5), 1_795_000_000_370.0);
        e.on_frame(&[0, 0, 99, 0, 1, 0, 1, 0], 1_795_000_000_380.0); // unknown template: skipped
        e.on_frame(&[1, 2], 1_795_000_000_390.0); // broken: counted, no crash
        assert_eq!(e.fair.unwrap().fair, 101.0);
        let s = e.status(1_795_000_000_400.0);
        assert_eq!(s["book"]["bid"], 100.0);
        assert_eq!(s["fair"]["vamp"], 101.0);
        assert_eq!(s["trades"]["total"], 1);
        assert_eq!(s["feed"]["skipped"], 1);
        assert_eq!(s["feed"]["decodeErrors"], 1);
        assert_eq!(s["arrivalMinusParadexMs"]["order_book"]["p50"], 50.0);
        assert!(s["workPerFrameUs"]["n"].as_u64().unwrap() >= 3);
    }

    #[test]
    fn other_markets_are_ignored() {
        let mut e = Engine::new("ETH-USD-PERP", 1000.0);
        e.on_frame(&book(true, &[(100.0, 1.0)], &[(102.0, 1.0)]), 1.0);
        assert!(e.fair.is_none());
    }
}
