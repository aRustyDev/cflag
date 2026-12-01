# Express API surfaces

| Surface | Role in GrowthBook | cflag equivalent |
|---|---|---|
| Logged-in application API | Session-authenticated actions for configuration, permissions, warehouse previews, experiment state transitions, snapshots, reports, and inspection of exposure data | Default Worker HTTPS fetch entry point on an authenticated admin hostname |
| Public management API | Versioned API routes for automation with API credentials and scoped actions | Versioned HTTPS API. External callers authenticate with scoped credentials. First-party admin and automation methods call the same authorization-aware operator. |
| SDK delivery and evaluation | SDK connection keys identify scoped flag payloads. SDKs typically download definitions and evaluate locally. Remote evaluation is an optional delivery mode. | Native Flagship binding and a wrapper inside the application Worker. External SDK integration, where needed, uses the appropriate Flagship provider or an explicitly published HTTP endpoint. |
| Internal modules | Express controllers call model and service functions in the backend. They generate SDK payloads, launch analyses, and invoke the stats engine. | Named WorkerEntrypoint RPC contracts for callers in other Workers. Keep calls within one deployed Worker as ordinary module calls when authority and load are similar. |

GrowthBook's app routes include start/stop and configuration actions, snapshots and refresh, warehouse query controls, exposure diagnostics, metrics, and reports. Those routes orchestrate work and resolve permissions. The Python process and the warehouse receive specific analysis inputs from the backend. [Express route source](https://github.com/growthbook/growthbook/blob/main/packages/back-end/src/app.ts) · [GrowthBook API](https://docs.growthbook.io/api) · [Remote evaluation](https://docs.growthbook.io/self-host/remote-evaluation)

See the [backend architecture](architecture.md) for the end-to-end flow. See the [cflag API gateway](../../src/workers/api-gateway.md) for the HTTPS and service-binding design.
