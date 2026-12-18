# One-click deploy demo (harmless)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/thenkinet/dts-bot/tree/main/deploy-demo)

This folder tests one promise: a client can put our stack into **their own** Cloudflare account with one
button, no Terminal. It creates three pieces, the same kinds the real engine needs:

| Piece | Here | In the real engine |
|---|---|---|
| Worker | front door page | app, alerts, kill switch |
| Durable Object | a visit counter | keeper of the engine |
| Container | a tiny Rust program that says "alive" | the Rust execution engine |
| Secret | `DEMO_TRADE_KEY`: type any text | the client's own trade-only key, kept in their account only |

Nothing here trades: no exchange connection, no order, no key of ours. The page says only whether the
secret is set (yes/no), never its value. The container stops 5 minutes after the last visit.

What the client needs: a Cloudflare account on the Workers Paid plan ($5/month; Containers need it) and a
GitHub (or GitLab) account. The button copies this folder into a new repository in the client's GitHub,
builds it on Cloudflare (Workers Builds) and deploys it. Later changes they push redeploy by themselves.

Where it runs: the container runs next to its Durable Object, which asks to live near Tokyo
(`locationHint: 'apac-ne'`). The button itself has no region setting.

Not deployed by our own builds. Remove it from your account: Workers & Pages > dts-deploy-demo > Settings > Delete.
