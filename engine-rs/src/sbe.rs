//! sbe.rs: reads Paradex's binary market data (SBE, "Simple Binary Encoding"), schema id 1.
//!
//! The same layout as src/sbe.js (the JavaScript engine), written from Paradex's published schema
//! (paradex_1_0.xml, schema 1:3) and its docs ("Binary encoding (SBE)"):
//!   - little-endian, fields packed with no padding;
//!   - an 8-byte header: blockLength u16, templateId u16, schemaId u16, version u16;
//!   - a fixed block of blockLength bytes, then repeating groups (header: blockLength u16, count u16),
//!     then var-length strings (length u8, then UTF-8 bytes);
//!   - prices and sizes are int64 mantissas with a fixed exponent of -8; null = INT64_MIN;
//!   - timestamps are int64 MICROseconds since 1970.
//!
//! Prices and sizes stay whole numbers (mantissas, 1 = 0.00000001) inside the engine: no rounding
//! drift, and a price is an exact map key. They become decimals only for display and the fair price.
//! Read-only: bytes in, events out.

pub const SCHEMA_ID: u16 = 1;
const NULL64: i64 = i64::MIN;
/// 1 unit of a mantissa = 10^-8.
pub const SCALE: f64 = 1e8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Buy,
    Sell,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Bbo {
    pub market: String,
    pub seq: i64,
    pub ts_us: Option<i64>,
    pub bid: Option<i64>,
    pub bid_size: Option<i64>,
    pub ask: Option<i64>,
    pub ask_size: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Trade {
    pub market: String,
    pub id: String,
    pub seq: i64,
    pub side: Option<Side>,
    pub price: Option<i64>,
    pub size: Option<i64>,
    pub created_us: Option<i64>,
    /// 1 FILL, 2 LIQUIDATION, 3 UNWIND_TRANSFER, 4 SETTLE_MARKET, 5 RPI, 6 BLOCK_TRADE
    pub kind: u8,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Level {
    pub side: Side,
    pub price: i64,
    /// 0 (or null) = the level is removed
    pub size: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Top {
    pub bid: Option<i64>,
    pub bid_size: Option<i64>,
    pub ask: Option<i64>,
    pub ask_size: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BookMsg {
    pub market: String,
    pub seq: i64,
    pub ts_us: Option<i64>,
    /// true = a full snapshot (replace the book), false = changes only
    pub snapshot: bool,
    pub levels: Vec<Level>,
    /// Paradex's own best prices in this message: Retail ("interactive", incl. RPI) and API (Pro) books.
    pub best_interactive: Top,
    pub best_api: Top,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Summary {
    pub market: String,
    pub seq: i64,
    pub ts_us: Option<i64>,
    pub mark: Option<i64>,
    pub underlying: Option<i64>,
    pub last: Option<i64>,
    pub open_interest: Option<i64>,
    /// funding rate as a decimal (the precise field, exponent -12, when present)
    pub funding: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Bbo(Bbo),
    Trade(Trade),
    Book(BookMsg),
    Summary(Summary),
}

impl Event {
    pub fn family(&self) -> &'static str {
        match self {
            Event::Bbo(_) => "bbo",
            Event::Trade(_) => "trades",
            Event::Book(_) => "order_book",
            Event::Summary(_) => "markets_summary",
        }
    }
    /// Paradex's own time stamp on the message, in microseconds.
    pub fn exchange_us(&self) -> Option<i64> {
        match self {
            Event::Bbo(b) => b.ts_us,
            Event::Trade(t) => t.created_us,
            Event::Book(b) => b.ts_us,
            Event::Summary(s) => s.ts_us,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodeError(pub String);

struct Reader<'a> {
    b: &'a [u8],
}

impl<'a> Reader<'a> {
    fn need(&self, off: usize, n: usize) -> Result<(), DecodeError> {
        if off + n > self.b.len() {
            return Err(DecodeError(format!("frame too short: need {} bytes, have {}", off + n, self.b.len())));
        }
        Ok(())
    }
    fn u8(&self, off: usize) -> Result<u8, DecodeError> {
        self.need(off, 1)?;
        Ok(self.b[off])
    }
    fn u16(&self, off: usize) -> Result<u16, DecodeError> {
        self.need(off, 2)?;
        Ok(u16::from_le_bytes([self.b[off], self.b[off + 1]]))
    }
    fn i64(&self, off: usize) -> Result<i64, DecodeError> {
        self.need(off, 8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(&self.b[off..off + 8]);
        Ok(i64::from_le_bytes(a))
    }
    fn opt(&self, off: usize) -> Result<Option<i64>, DecodeError> {
        let v = self.i64(off)?;
        Ok(if v == NULL64 { None } else { Some(v) })
    }
    fn str(&self, off: usize) -> Result<(String, usize), DecodeError> {
        let n = self.u8(off)? as usize;
        self.need(off + 1, n)?;
        let s = String::from_utf8_lossy(&self.b[off + 1..off + 1 + n]).into_owned();
        Ok((s, off + 1 + n))
    }
    fn top(&self, off: usize) -> Result<Top, DecodeError> {
        Ok(Top { bid: self.opt(off)?, bid_size: self.opt(off + 8)?, ask: self.opt(off + 16)?, ask_size: self.opt(off + 24)? })
    }
}

/// One binary frame -> an event, or None for a frame we skip (another schema, funding, heartbeat,
/// an unknown template). Err on a malformed frame.
pub fn decode(frame: &[u8]) -> Result<Option<Event>, DecodeError> {
    let r = Reader { b: frame };
    let block_length = r.u16(0)? as usize;
    let template = r.u16(2)?;
    let schema = r.u16(4)?;
    let version = r.u16(6)?;
    if schema != SCHEMA_ID {
        return Ok(None);
    }
    const B: usize = 8; // the body starts after the header
    let end = B + block_length; // groups and strings start after the fixed block
    r.need(B, block_length)?;

    match template {
        2 => {
            // BboEvent
            let (market, _) = r.str(end)?;
            Ok(Some(Event::Bbo(Bbo {
                market,
                seq: r.i64(B + 8)?,
                ts_us: r.opt(B)?,
                bid: r.opt(B + 16)?,
                bid_size: r.opt(B + 24)?,
                ask: r.opt(B + 32)?,
                ask_size: r.opt(B + 40)?,
            })))
        }
        1 => {
            // TradeEvent. tradeId (int64) cannot hold Paradex's 28-digit ids: from schema 1:2 the full id
            // is a string after the market.
            let (market, next) = r.str(end)?;
            let mut id = r.i64(B + 16)?.to_string();
            if version >= 2 && next < frame.len() {
                let (s, _) = r.str(next)?;
                if !s.is_empty() {
                    id = s;
                }
            }
            let side = match r.u8(B + 24)? {
                1 => Some(Side::Buy),
                2 => Some(Side::Sell),
                _ => None,
            };
            Ok(Some(Event::Trade(Trade {
                market,
                id,
                seq: r.i64(B + 8)?,
                side,
                price: r.opt(B + 25)?,
                size: r.opt(B + 33)?,
                created_us: r.opt(B + 41)?,
                kind: r.u8(B + 49)?,
            })))
        }
        3 => {
            // BookEvent: bids group, asks group, then the market
            let mut levels = Vec::new();
            let group = |off: usize, side: Side, levels: &mut Vec<Level>| -> Result<usize, DecodeError> {
                let g_block = r.u16(off)? as usize;
                let n = r.u16(off + 2)? as usize;
                let mut p = off + 4;
                for _ in 0..n {
                    let price = r.opt(p)?;
                    let size = r.opt(p + 8)?.unwrap_or(0);
                    if let Some(price) = price {
                        levels.push(Level { side, price, size });
                    }
                    p += g_block;
                }
                Ok(p)
            };
            let after_bids = group(end, Side::Buy, &mut levels)?;
            let after_asks = group(after_bids, Side::Sell, &mut levels)?;
            let (market, _) = r.str(after_asks)?;
            Ok(Some(Event::Book(BookMsg {
                market,
                seq: r.i64(B + 8)?,
                ts_us: r.opt(B)?,
                snapshot: r.u8(B + 16)? == 0,
                levels,
                best_interactive: r.top(B + 17)?,
                best_api: r.top(B + 57)?,
            })))
        }
        4 => {
            // MarketSummaryEvent
            let (market, _) = r.str(end)?;
            let precise = if block_length >= 240 { r.opt(B + 232)?.map(|m| m as f64 / 1e12) } else { None };
            let funding = precise.or(r.opt(B + 56)?.map(|m| m as f64 / SCALE));
            Ok(Some(Event::Summary(Summary {
                market,
                seq: r.i64(B + 8)?,
                ts_us: r.opt(B)?,
                mark: r.opt(B + 16)?,
                underlying: r.opt(B + 24)?,
                last: r.opt(B + 32)?,
                open_interest: r.opt(B + 48)?,
                funding,
            })))
        }
        _ => Ok(None),
    }
}

/// A mantissa as a decimal number.
pub fn dec(m: i64) -> f64 {
    m as f64 / SCALE
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Test-only encoder, the same as test/sbe.test.mjs's: little-endian, packed.
    #[derive(Default)]
    pub struct W(pub Vec<u8>);
    impl W {
        pub fn u8(mut self, x: u8) -> Self { self.0.push(x); self }
        pub fn u16(mut self, x: u16) -> Self { self.0.extend_from_slice(&x.to_le_bytes()); self }
        pub fn i64(mut self, x: i64) -> Self { self.0.extend_from_slice(&x.to_le_bytes()); self }
        pub fn dec(self, x: Option<f64>) -> Self { self.i64(x.map(|v| (v * 1e8).round() as i64).unwrap_or(NULL64)) }
        pub fn str(mut self, s: &str) -> Self { self.0.push(s.len() as u8); self.0.extend_from_slice(s.as_bytes()); self }
        pub fn header(self, block: u16, template: u16, version: u16) -> Self { self.u16(block).u16(template).u16(1).u16(version) }
    }

    pub fn bbo(seq: i64, bid: f64, ask: f64) -> Vec<u8> {
        W::default().header(48, 2, 1).i64(1_795_000_000_123_000).i64(seq)
            .dec(Some(bid)).dec(Some(0.5)).dec(Some(ask)).dec(Some(0.7)).str("BTC-USD-PERP").0
    }

    pub fn book(snapshot: bool, bids: &[(f64, f64)], asks: &[(f64, f64)]) -> Vec<u8> {
        let mut w = W::default().header(89, 3, 1).i64(1_795_000_000_300_000).i64(11).u8(if snapshot { 0 } else { 1 });
        for _ in 0..4 { w = w.dec(None); }
        w = w.i64(NULL64);
        for _ in 0..4 { w = w.dec(None); }
        w = w.u16(16).u16(bids.len() as u16);
        for (p, s) in bids { w = w.dec(Some(*p)).dec(Some(*s)); }
        w = w.u16(16).u16(asks.len() as u16);
        for (p, s) in asks { w = w.dec(Some(*p)).dec(Some(*s)); }
        w.str("BTC-USD-PERP").0
    }

    pub fn trade(id: &str, side: u8, price: f64, size: f64) -> Vec<u8> {
        W::default().header(50, 1, 3).i64(1_795_000_000_200_000).i64(9).i64(123456789).u8(side)
            .dec(Some(price)).dec(Some(size)).i64(1_795_000_000_190_000).u8(1).str("BTC-USD-PERP").str(id).0
    }

    #[test]
    fn bbo_typed_out_byte_by_byte() {
        // the same frame as test/sbe.test.mjs: 42000.50 = mantissa 4200050000000
        let hex = "3000020001000100\
                   00401e18240a0600\
                   0500000000000000\
                   80007de6d1030000\
                   a086010000000000\
                   0000000000000080\
                   0000000000000080\
                   0c";
        let mut b: Vec<u8> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect();
        b.extend_from_slice(b"BTC-USD-PERP");
        let Some(Event::Bbo(x)) = decode(&b).unwrap() else { panic!("not a bbo") };
        assert_eq!(x.market, "BTC-USD-PERP");
        assert_eq!(x.seq, 5);
        assert_eq!(x.ts_us, Some(1_700_000_000_000_000));
        assert_eq!(x.bid.map(dec), Some(42000.5));
        assert_eq!(x.bid_size.map(dec), Some(0.001));
        assert_eq!(x.ask, None);
    }

    #[test]
    fn trade_with_full_id_string() {
        let Some(Event::Trade(t)) = decode(&trade("1234567890123456789012345678", 2, 97123.4, 0.0123)).unwrap() else { panic!() };
        assert_eq!(t.id, "1234567890123456789012345678");
        assert_eq!(t.side, Some(Side::Sell));
        assert_eq!(t.price.map(dec), Some(97123.4));
        assert_eq!(t.size.map(dec), Some(0.0123));
        assert_eq!(t.created_us, Some(1_795_000_000_190_000));
    }

    #[test]
    fn book_levels_and_snapshot_flag() {
        let Some(Event::Book(b)) = decode(&book(true, &[(100.0, 1.0), (99.9, 2.0)], &[(100.1, 0.5)])).unwrap() else { panic!() };
        assert!(b.snapshot);
        assert_eq!(b.levels.len(), 3);
        assert_eq!(b.levels[2], Level { side: Side::Sell, price: 10_010_000_000, size: 50_000_000 });
    }

    #[test]
    fn short_frame_is_an_error_and_other_schema_is_skipped() {
        assert!(decode(&[1, 2, 3]).is_err());
        let mut f = bbo(1, 1.0, 2.0);
        f[4] = 9; // schema 9
        assert_eq!(decode(&f).unwrap(), None);
        let mut f = bbo(1, 1.0, 2.0);
        f.truncate(30);
        assert!(decode(&f).is_err());
    }
}
