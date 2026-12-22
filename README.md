![Glassray](https://glassray.ai/docs/images/glassray_cover.jpeg)

# @glassray/tracing

[![npm](https://img.shields.io/npm/v/@glassray/tracing.svg)](https://www.npmjs.com/package/@glassray/tracing)
[![CI](https://github.com/glassray/glassray-tracing-js/actions/workflows/ci.yml/badge.svg)](https://github.com/glassray/glassray-tracing-js/actions/workflows/ci.yml)
[![Socket](https://socket.dev/api/badge/npm/package/@glassray/tracing)](https://socket.dev/npm/package/@glassray/tracing)
[![install size](https://packagephobia.com/badge?p=@glassray/tracing)](https://packagephobia.com/result?p=@glassray/tracing)

Zero-dependency tracing for AI agents. Wrap your agent's entrypoint and every run lands
in [Glassray](https://glassray.ai) as a full trace — LLM calls, tool calls,
inputs/outputs, timing, nesting, tokens, errors.

## Quickstart

**1. Install** — zero runtime dependencies, Node ≥ 18:

```sh
pnpm add @glassray/tracing
```

**2. Get a key** — in the [Glassray dashboard](https://app.glassray.ai), go to
**Settings → Sources** and add an **OpenTelemetry** source. Glassray mints a
write-scoped API key and shows it once.

**3. Set it in your agent's environment:**

```sh
export GLASSRAY_API_KEY="sk_..."
```

**4. Wrap your agent:**

```ts
import { Glassray } from "@glassray/tracing";

const glassray = new Glassray();

const result = await glassray.trace("handle-ticket", { customer: "acme-corp" }, async (t) => {
  const plan = await t.llm("plan", { model: "claude-opus-4-8", provider: "anthropic" }, () =>
    anthropic.messages.create(planRequest),
  );
  const docs = await t.tool("search-kb", () => searchKb(plan));
  return await t.llm("answer", { model: "claude-opus-4-8", provider: "anthropic" }, () =>
    anthropic.messages.create(answerRequest),
  );
});
```

**5. Run it** — the trace appears in the dashboard with every step, and Glassray starts
classifying it into flows and scanning for deviations.

That's it — no OpenTelemetry setup, no config file. Full docs:
**[glassray.ai/docs](https://glassray.ai/docs/sdk-quickstart)**.

## Usage & cost

Return the provider's full response from `t.llm(...)` and the SDK reads the token usage
off it — Anthropic (`usage.input_tokens` / `output_tokens` plus the cache buckets) and
OpenAI (`usage.prompt_tokens` / `completion_tokens` plus cached and reasoning details)
shapes are recognised, and a gateway `usage.cost` is picked up when present. Glassray then
prices each bucket at the model's own rate, so pass the provider's **canonical model id**
(`claude-opus-4-8`, `gpt-4o`, …); an internal alias won't match a price and is left blank,
never `$0`.

For anything else, set it yourself:

```ts
// Plain counts.
s.setUsage({ inputTokens: 812, outputTokens: 240 });

// With cache / reasoning buckets — say how your provider counted them:
// "exclusive" when inputTokens already excludes the cache (Anthropic),
// "inclusive" when it includes it (OpenAI).
s.setUsage({
  inputTokens: 1200,
  outputTokens: 300,
  cacheReadTokens: 800,
  cacheWriteTokens: 400,
  reasoningTokens: 120,
  convention: "inclusive",
});

// You already know the exact figure (batch tier, custom alias, gateway cost).
s.setUsage({ inputTokens: 1200, outputTokens: 300, cost: 0.0021 });
```

An explicit `cost` always wins over the estimate. Cache buckets and `convention` need
**0.1.6+**; the convention is encoded in the attribute names on the wire, so Glassray
never guesses it from the numbers.

## Configuration

Precedence: constructor option > environment variable > default. Invalid config never
throws — the SDK warns and disables itself (fail-open extends to misconfiguration).

| Constructor    | Env var                 | Default                   | What it does                                                                                                                                          |
| -------------- | ----------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`       | `GLASSRAY_API_KEY`      | —                         | Write-only ingest key (`traces:write`). Missing/invalid → warn once, disable sending; your agent runs unaffected.                                     |
| `endpoint`     | `GLASSRAY_ENDPOINT`     | `https://app.glassray.ai` | App origin or full OTLP traces URL. If it doesn't end with `/v1/traces`, the SDK appends `/api/public/otel/v1/traces`. Override for self-hosted instances. |
| `enabled`      | `GLASSRAY_TRACING`      | `true`                    | Kill switch — `GLASSRAY_TRACING=false` disables all tracing.                                                                                          |
| `sampleRate`   | `GLASSRAY_SAMPLE_RATE`  | `1`                       | 0–1. Decided once at trace start, so a trace is always kept or dropped whole.                                                                         |
| `hideInputs`   | `GLASSRAY_HIDE_INPUTS`  | `false`                   | Replace all input content with `[hidden]` — structure, names, timing, tokens still flow.                                                              |
| `hideOutputs`  | `GLASSRAY_HIDE_OUTPUTS` | `false`                   | Same, for output content.                                                                                                                             |
| `scrubbing`    | —                       | `true`                    | Scrub secret-shaped keys (`password`, `api_key`, `token`, …) inside captured I/O.                                                                     |
| `redact`       | —                       | —                         | `(key, value) => value` hook over content attributes. Fail-closed: if it throws, the value is withheld.                                               |
| `agent`        | —                       | —                         | Default metadata on every trace (see below).                                                                                                          |
| `environment`  | —                       | —                         | **Deprecated, ignored since 0.1.3.** Still accepted so existing code compiles, but setting it warns once and has no effect — the ingest key selects the project. |
| `customer`     | —                       | —                         | Default metadata; usually set per trace instead. A string id, or `{ id, name?, email?, domain? }` to name the customer too (see below).               |
| `version`      | —                       | —                         | Release / build version of your service (`service.version`) — compare cost and behaviour across releases.                                             |
| `attributes`   | —                       | —                         | Custom attributes (per-process defaults) attached to every trace, e.g. `{ environment: "production", region: "eu" }`. Filterable in Glassray. Reserved (`glassray.*` / `gen_ai.*`) keys are dropped. See below. |
| `onWarn`       | —                       | console                   | Receives the SDK's rate-limited warnings instead of the console.                                                                                      |
| —              | `GLASSRAY_DEBUG`        | `false`                   | Verbose diagnostics (queue, transport, drops).                                                                                                        |

Per-trace metadata (`customer`, `userId`, `sessionId`, `flow`, `traceId`, `depth`) goes in
the second argument of `glassray.trace(name, meta, fn)` and overrides the constructor
defaults. (`depth` is for platforms that trace their own evaluation of ingested traces —
it lets a workspace cap trace-of-a-trace recursion; ordinary agents leave it unset.)
`glassray.startTrace(name, meta, root)` additionally takes root-span options — pass
`{ kind: "llm", model, provider }` when the whole trace is a single model call. It lands in Glassray as filterable trace tags. (`environment` is still accepted
here for compile compatibility but is ignored since 0.1.3 — the ingest key selects the project.)

### Naming customers

`customer` is an identifier, and the stable choice is often an opaque one like
`cus_8fa21`. Pass it as an object and Glassray shows the company instead, with its logo:

```ts
await glassray.trace(
  "handle-ticket",
  { customer: { id: "cus_8fa21", name: "Acme Corp", email: "ops@acme.com" } },
  async (t) => { ... },
);
```

`id` is what Glassray filters and groups on (`glassray.customer`); `name`, `email` and
`domain` ride beside it (`glassray.customer.name` / `.email` / `.domain`) and name the
identifier in Glassray's customer directory. The email is only used to work out the
company domain for the logo and is not stored; pass `domain` when you have that instead.
A name set from a trace never overwrites one typed in Glassray's Settings.

### Custom attributes

Beyond `customer` / `agent` / `flow`, attach **any** custom attributes and filter your
traces by them in the dashboard — e.g. by `merchantId`, `branch`, or `region`. Set
per-process defaults on the constructor and override (or add) per trace in `meta.attributes`:

```ts
const glassray = new Glassray({
  agent: "support-agent",
  attributes: { region: "eu", tier: "enterprise" }, // resource-level defaults
});

await glassray.trace(
  "handle-ticket",
  { customer: "acme-corp", attributes: { merchantId: "acme", branch: "master" } },
  async (t) => { ... },
);
```

Values are scalar (string / number / boolean). A per-trace key overrides a constructor
default of the same name. Keys under a reserved namespace (`glassray.*`, `gen_ai.*`, and
the OTel infra prefixes like `service.*` / `session.*`) are dropped with a warning so a
custom attribute can never shadow a first-class field. High-cardinality id-shaped values
(UUIDs, hashes, long ids) are kept on the wire but not surfaced as filter options in the
dashboard.

## Serverless

A trace is POSTed once, when its root settles (success or throw), from a queue that
never holds your process open. So:

| Runtime                          | What you need                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| Long-lived Node (server, worker) | Nothing.                                                                                 |
| Vercel                           | `waitUntil(glassray.flush())` after the response.                                        |
| AWS Lambda                       | `await glassray.flush()` before returning.                                               |
| Cloudflare Workers               | `ctx.waitUntil(glassray.flush())` — needs `nodejs_compat`; Node is the tested path today. |

## Privacy

Content (inputs/outputs) is captured by default — Glassray judges traces on evidence.
Controls, applied in this order:

1. **Hide switches** — `GLASSRAY_HIDE_INPUTS` / `GLASSRAY_HIDE_OUTPUTS` replace content
   with `[hidden]`; structure, timing, and tokens still flow.
2. **Scrub-by-default** — secret-shaped keys inside structured I/O become
   `[scrubbed: …]` placeholders. Off switch: `scrubbing: false`.
3. **Your `redact(key, value)` hook** — fail-closed: a throwing hook withholds the
   value, never leaks it.
4. **Per-call** `captureInput: false` / `captureOutput: false` on any span.

## Reliability

Fail-open, always: every public method is internally guarded — an SDK bug or a Glassray
outage costs telemetry at worst, never a blocked or crashed agent. The bounds are
documented because they're the trust signal:

- Bounded queue: **100 traces / 64 MiB**, drop-oldest with a one-time warning.
- **10 s** request timeout; gzip at ≥ 8 KiB; `429` honors `Retry-After` (at most **3**
  requeues per request, then the trace is dropped); `503`/network errors retried at most **2×** with
  jittered backoff; other 4xx dropped immediately; `401`/`403` warn once and mute the
  sender.
- **Content is sent whole**: no cap on a text, a step or a trace. A trace over 4 MiB goes as
  several requests, split between steps, and Glassray joins them. What Glassray accepts is the
  same as for any OpenTelemetry exporter.
- No timer or socket holds the process open (everything is `unref`'d).
- `glassray.stats()` → `{ sent, dropped: { byReason }, queued }` for accounting.

## Trust

- The `sk_…` key is **write-only** (`traces:write`) — code holding it cannot read any
  data back.
- **Zero runtime dependencies** — Node builtins and the global `fetch` only.
- **Zero phone-home** beyond the traces themselves.
- Published unminified with sourcemaps — the code on npm is the code you read.

## Docs

- [Quickstart](https://glassray.ai/docs/sdk-quickstart)
- [Instrumenting your agent](https://glassray.ai/docs/sdk-instrumenting)
- [Configuration reference](https://glassray.ai/docs/sdk-configuration)
- [Privacy & redaction](https://glassray.ai/docs/sdk-privacy)
- [Reliability & serverless](https://glassray.ai/docs/sdk-reliability)
- [Troubleshooting](https://glassray.ai/docs/sdk-troubleshooting)

MIT licensed.
