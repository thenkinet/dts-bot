import assert from 'node:assert/strict';

// PR #182 (cost): the light spot book = depth5@100ms, read as the best bid/ask (no symbol in it: ours is used).
{
  const { binanceSockets, SPOT_LIGHT_STREAM } = await import('../src/binance-ws.js');
  const got = [];
  const [best, trades] = binanceSockets({ symbol: 'BTCUSDT', spotBook: 'light', onEvent: (e) => got.push(e), fetchFn: async () => ({}), now: () => 5, setTimer: () => {} });
  assert.match(best.urls?.[0] ?? best.url ?? '', /btcusdt@depth5@100ms$/);
  assert.equal(SPOT_LIGHT_STREAM('btcusdt'), 'btcusdt@depth5@100ms');
  assert.match(trades.urls?.[0] ?? trades.url ?? '', /btcusdt@aggTrade$/);
  best.onText(JSON.stringify({ lastUpdateId: 1, bids: [['47550.10', '1.5'], ['47550.00', '2']], asks: [['47550.20', '0.7']] }), 9);
  assert.deepEqual(got.at(-1), { kind: 'bbo', symbol: 'BTCUSDT', bid: 47550.1, ask: 47550.2, bidSize: 1.5, askSize: 0.7, exchTs: null, at: 9 });
  best.onText(JSON.stringify({ lastUpdateId: 2, bids: [], asks: [['1', '1']] }), 10);
  assert.equal(got.length, 1, 'an empty side is skipped');
  const [live] = binanceSockets({ symbol: 'BTCUSDT', onEvent: () => {}, fetchFn: async () => ({}), now: () => 5, setTimer: () => {} });
  assert.match(live.urls?.[0] ?? live.url ?? '', /btcusdt@bookTicker$/, 'default (unset) = every change');
  console.log('PR #182 light spot book: ok');
}
