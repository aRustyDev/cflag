# cflag

The local proof of concept uses Node.js 24.22 or later on the Node 24 line, or Node.js 26.12 or later. From a fresh checkout run:

```sh
npm ci
npm run dev
```

The command seeds a synthetic local Flagship app and starts the fixture, API, and private report Worker on `http://127.0.0.1:5173`. The fixture exposes `/__poc/smoke` for local topology checks. SQLite and Flagship state reside in `.cloudflare/state`, or in the directory specified by `CFLAG_STATE_DIR`. No Cloudflare account or credentials are required.

Run the acceptance checks with `npm run typecheck` and `npm run smoke:topology`. The smoke test uses temporary state directories and port 18787. It restarts the Workers to verify SQLite persistence and checks a second state directory for isolation.

The [implementation specification](docs/implementation-spec.md) describes the planned experiment and reporting behavior.

Run `npm run smoke:assignment` to verify local Flagship assignment, rollout coverage, and restart stability. The fixture uses synthetic identities and an HMAC key intended for local testing.

Run `npm run smoke:capture` to verify acknowledged fact writes, retry behavior, restart persistence, and isolation.

Run `npm run smoke:aggregate` to verify fixed-cutoff report aggregation and watermarks.

Run `npm run smoke:e2e` to verify Flagship assignment, acknowledged capture, conversion, retry, and reporting together.
