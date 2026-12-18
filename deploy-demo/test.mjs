// Deploy-demo checks (no network, no account): the config names the pieces the button must create, and the
// code never prints the secret's value.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const toml = readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
const src = readFileSync(new URL('./src/index.js', import.meta.url), 'utf8');
assert.ok(src.includes("locationHint: 'apac-ne'"), 'near Tokyo');
for (const s of ['class_name = "DemoBox"', 'dockerfile = "./engine/Dockerfile"', 'scheduling_policy = "durable_object"', 'new_sqlite_classes = ["DemoBox", "Visits"]'])
  assert.ok(toml.includes(s), `wrangler.toml lacks ${s}`);
assert.ok(!/\[vars\]/.test(toml), 'no [vars] in the demo');
assert.ok(!/DEMO_TRADE_KEY\s*[,}]/.test(src.replace(/Boolean\(env\.DEMO_TRADE_KEY\)|this\.env\.DEMO_TRADE_KEY \?/g, '')), 'secret value must never be output');
assert.ok(!/paradex|order/i.test(readFileSync(new URL('./engine/src/main.rs', import.meta.url), 'utf8').replace(/No trading code.*\n/g, '')), 'no trading code in the demo engine');
console.log('deploy-demo: ok');
