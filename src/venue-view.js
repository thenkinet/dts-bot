// venue-view.js: a strategy slot's market view on ANOTHER venue than Paradex (PR #169). Today: Hyperliquid, where
// Propr's challenge trades (Thierry, 6 Dec 2026). PAPER ONLY: the prices come from the Hyperliquid feed the engine
// already has (hyperliquid-ws.js, PR #167); nothing here connects anywhere or sends an order.
//
// A slot with venue: 'hyperliquid' (slots.js) sees Hyperliquid's best bid / ask (and the size at each) where a Paradex
// slot sees Paradex's, its fair price is Hyperliquid's mid, and its taker orders fill at Hyperliquid's best price.
// The Binance reference stays the same for every venue. Its gate is Hyperliquid's own: open while a best bid / ask
// younger than HL_FRESH_MS is known, closed otherwise (a Paradex outage does not stop it, a Hyperliquid one does).
export const HL_FRESH_MS = 3_000;
export const VENUES = ['paradex', 'hyperliquid'];

// base: the Paradex view (maker.js marketFromFeed), for the Binance reference; feed: the engine's feed (feed.hl).
export function hyperliquidView(base, feed, { freshMs = HL_FRESH_MS } = {}) {
  const fresh = (t) => feed.hl && feed.hl.bid > 0 && feed.hl.ask > 0 && feed.hl.at != null && t - feed.hl.at <= freshMs;
  return {
    venue: 'hyperliquid',
    gate: (t) => (fresh(t) ? { ok: true, reasons: [] } : { ok: false, reasons: [feed.hl ? 'Hyperliquid prices stale' : 'no Hyperliquid prices yet'] }),
    snapshot: (t) => {
      const s = base.snapshot(t), hl = fresh(t) ? feed.hl : null;
      return { ...s, venue: 'hyperliquid', apiBid: hl?.bid ?? null, apiAsk: hl?.ask ?? null, apiBidSz: hl?.bidSize ?? null, apiAskSz: hl?.askSize ?? null,
        apiBid2: null, apiAsk2: null, apiVamp: hl ? (hl.bid + hl.ask) / 2 : null, retailBid: null, retailAsk: null, retailVamp: null };
    },
  };
}

// The view a slot gets: Paradex's unless its venue says otherwise.
export const viewFor = (slot, base, feed) => (slot.venue === 'hyperliquid' ? hyperliquidView(base, feed) : base);
