// sbe.js: reads Paradex's binary market data (SBE, "Simple Binary Encoding"), schema id 1.
// Since September 2026 Paradex sends its public channels only in this format. Read-only decoding:
// bytes in, the same objects the JSON channels used to give out, so the rest of the engine is unchanged.
//
// Written from Paradex's published schema (paradex_1_0.xml in its public Python SDK, schema 1:3,
// released 2026-10-15) and its docs (docs.paradex.trade, "Binary encoding (SBE)"). Layout:
//   - little-endian, fields packed with no padding;
//   - an 8-byte header: blockLength u16, templateId u16, schemaId u16, version u16;
//   - a fixed block of blockLength bytes, then repeating groups (header: blockLength u16, count u16),
//     then var-length strings (length u8, then UTF-8 bytes);
//   - prices and sizes are int64 mantissas with a fixed exponent of -8 (not sent); null = INT64_MIN;
//   - timestamps are int64 MICROseconds since 1970 (we turn them into ms).
// One message per WebSocket frame; the channel is known from templateId, the market from the message.

export const SCHEMA_ID = 1;
export const TEMPLATES = { 1: 'trades', 2: 'bbo', 3: 'order_book', 4: 'markets_summary' };
const NULL64 = -9223372036854775808n;
const SIDE = { 1: 'BUY', 2: 'SELL' };
const FILL_TYPE = { 1: 'FILL', 2: 'LIQUIDATION', 3: 'UNWIND_TRANSFER', 4: 'SETTLE_MARKET', 5: 'RPI', 6: 'BLOCK_TRADE' };
const utf8 = new TextDecoder();

class Reader {
  constructor(bytes) {
    this.b = bytes;
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  need(off, n) { if (off + n > this.b.byteLength) throw new Error(`frame too short: need ${off + n} bytes, have ${this.b.byteLength}`); }
  u8(off) { this.need(off, 1); return this.v.getUint8(off); }
  u16(off) { this.need(off, 2); return this.v.getUint16(off, true); }
  i64(off) { this.need(off, 8); return this.v.getBigInt64(off, true); }
  // mantissa x 10^exp, or null for the null sentinel
  dec(off, exp = -8) { const m = this.i64(off); return m === NULL64 ? null : Number(m) / 10 ** -exp; }
  // microseconds -> milliseconds (may keep a fraction: the µs are kept)
  ts(off) { const m = this.i64(off); return m === NULL64 ? null : Number(m) / 1000; }
  // varString8 at off: returns [string, next offset]
  str(off) { const n = this.u8(off); this.need(off + 1, n); return [utf8.decode(this.b.subarray(off + 1, off + 1 + n)), off + 1 + n]; }
}

const toBytes = (data) => (data instanceof Uint8Array ? data : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));

// One binary frame -> { family, data } in the JSON channels' shape, or null for a frame we skip
// (another schema, a template we don't use, a heartbeat). Throws on a malformed frame.
export function decodeSbe(frame) {
  const r = new Reader(toBytes(frame));
  const blockLength = r.u16(0), templateId = r.u16(2), schemaId = r.u16(4), version = r.u16(6);
  if (schemaId !== SCHEMA_ID) return null;
  const B = 8;                            // the body starts after the header
  const end = B + blockLength;            // groups and strings start after the fixed block
  r.need(B, blockLength);
  const fam = TEMPLATES[templateId];
  if (!fam) return null;                  // funding, heartbeat (40) and unknown templates: skipped, as the schema says

  if (templateId === 2) {                 // BboEvent
    const [market] = r.str(end);
    return { family: fam, version, data: {
      market, seq_no: Number(r.i64(B + 8)), last_updated_at: r.ts(B),
      bid: r.dec(B + 16), bid_size: r.dec(B + 24), ask: r.dec(B + 32), ask_size: r.dec(B + 40),
    } };
  }

  if (templateId === 1) {                 // TradeEvent
    const [market, next] = r.str(end);
    // tradeId (int64) cannot hold Paradex's 28-digit ids; from schema 1:2 the full id is a string after market.
    let id = String(r.i64(B + 16));
    if (version >= 2 && next < r.b.byteLength) id = r.str(next)[0] || id;
    return { family: fam, version, data: {
      market, id, seq_no: Number(r.i64(B + 8)), side: SIDE[r.u8(B + 24)] || null,
      price: r.dec(B + 25), size: r.dec(B + 33), created_at: r.ts(B + 41), trade_type: FILL_TYPE[r.u8(B + 49)] || null,
    } };
  }

  if (templateId === 3) {                 // BookEvent: bids group, asks group, then market
    const levels = (off, side) => {
      const gBlock = r.u16(off), n = r.u16(off + 2);
      const out = [];
      let p = off + 4;
      for (let i = 0; i < n; i++, p += gBlock) out.push({ side, price: r.dec(p), size: r.dec(p + 8) });
      return [out, p];
    };
    const [bids, afterBids] = levels(end, 'BUY');
    const [asks, afterAsks] = levels(afterBids, 'SELL');
    const [market] = r.str(afterAsks);
    const snapshot = r.u8(B + 16) === 0;
    const all = [...bids, ...asks];
    return { family: fam, version, data: {
      market, seq_no: Number(r.i64(B + 8)), last_updated_at: r.ts(B), update_type: snapshot ? 's' : 'd',
      // same shape as the JSON channel: size 0 removes a level
      inserts: all.filter((l) => l.size > 0), updates: [], deletes: all.filter((l) => !(l.size > 0)),
      // Paradex's own best prices in this message: the "interactive" (Retail, incl. RPI orders that
      // Pro orders like ours cannot hit) and the "API" book. Null when Paradex leaves them out.
      best_interactive: { bid: r.dec(B + 17), bid_size: r.dec(B + 25), ask: r.dec(B + 33), ask_size: r.dec(B + 41) },
      best_api: { bid: r.dec(B + 57), bid_size: r.dec(B + 65), ask: r.dec(B + 73), ask_size: r.dec(B + 81) },
    } };
  }

  if (templateId === 4) {                 // MarketSummaryEvent
    const [market] = r.str(end);
    // fundingRatePrecise (exponent -12) from version 1, when present; else fundingRate (exponent -8)
    const precise = blockLength >= 240 ? r.dec(B + 232, -12) : null;
    return { family: fam, version, data: {
      symbol: market, created_at: r.ts(B), seq_no: Number(r.i64(B + 8)),
      mark_price: r.dec(B + 16), underlying_price: r.dec(B + 24), last_traded_price: r.dec(B + 32),
      volume_24h: r.dec(B + 40), open_interest: r.dec(B + 48), funding_rate: precise ?? r.dec(B + 56),
      bid: r.dec(B + 64), ask: r.dec(B + 72), bid_size: r.dec(B + 200), ask_size: r.dec(B + 208),
    } };
  }
  return null;
}
