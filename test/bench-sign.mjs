// Our order signing time (Starknet hash + signature, in JavaScript), measured offline: a Worker's clock
// does not move during pure computation, so /latencytest can't see it. Run: node test/bench-sign.mjs
import { orderHash, signHash, warmPedersen } from '../src/paradex-sign.js';

export function bench({ n = 50 } = {}) {
  warmPedersen();   // as the engine does at start
  const pk = `0x${'1'.repeat(63)}`, account = `0x${'2'.repeat(63)}`;
  const one = () => signHash(orderHash('PRIVATE_SN_PARACLEAR_MAINNET', account, {
    timestamp: Date.now(), market: 'BTC-USD-PERP', side: 'BUY', orderType: 'LIMIT', size: '0.00012', price: '81000' }), pk);
  for (let i = 0; i < 3; i++) one();
  const t = performance.now();
  for (let i = 0; i < n; i++) one();
  return { perOrderMs: (performance.now() - t) / n };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(`${bench().perOrderMs.toFixed(2)} ms per order signature`);
