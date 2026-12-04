// books.test.mjs: the paper books table (books.js, PR #118) gives each book the same settings as before.
import assert from 'node:assert/strict';
import { PAPER_BOOKS, runningBooks } from '../src/books.js';
import { quoteConfig } from '../src/quoter.js';
import { BOOKS } from '../src/dashboard.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const env = { QUOTING: 'shadow' };

t('four books, in the dashboard order; all run by default', () => {
  assert.deepEqual(PAPER_BOOKS.map((b) => b.id), BOOKS);
  assert.deepEqual(runningBooks(env).map((b) => b.id), BOOKS);
});
t('each "off" flag drops its book; Pro only always runs', () => {
  assert.deepEqual(runningBooks({ ...env, QUOTE_RPI_BOOK: 'off', QUOTE_NOHANG_BOOK: 'off', QUOTE_RPI_NOHANG_BOOK: 'off' }).map((b) => b.id), ['pro']);
  assert.deepEqual(runningBooks({ ...env, QUOTE_NOHANG_BOOK: 'off' }).map((b) => b.id), ['pro', 'rpi', 'rpinohang']);
});
t('settings per book are the ones the engine used before PR #118', () => {
  const cfg = (id) => quoteConfig({ ...env, ...PAPER_BOOKS.find((b) => b.id === id).env });
  assert.deepEqual(cfg('pro'), quoteConfig(env));
  assert.deepEqual(cfg('rpi'), quoteConfig({ ...env, QUOTE_RPI: 'on' }));
  assert.deepEqual(cfg('nohang'), quoteConfig({ ...env, QUOTE_RPI: 'off', QUOTE_EXIT_MODE: 'none' }));
  assert.deepEqual(cfg('rpinohang'), quoteConfig({ ...env, QUOTE_RPI: 'on', QUOTE_EXIT_MODE: 'none' }));
  assert.deepEqual(PAPER_BOOKS.filter((b) => b.rpi).map((b) => b.id), ['rpi', 'rpinohang']);
});
if (fails) { console.log(`${fails} failed`); process.exit(1); }
