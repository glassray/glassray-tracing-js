/*
 * SpanRecord[] → OTLP/HTTP JSON request bodies. Applies the privacy pipeline
 * (hide → scrub → redact) to content attributes and is cycle-safe. Content is
 * never cut: a large trace is split by span over several requests, the way an
 * OTel batch exporter sends one, and ingest merges them by trace id.
 */

import {
  CUSTOMER_PROFILE_ATTR,
  TRACE_ATTR,
  TRACE_OPERATION,
  TRACE_STEP_NAMES_ATTR,
} from "./attributes.js";
import { extractRequestParams, toInputMessages, toOutputMessages } from "./capture.js";
import type { CustomerProfile } from "./customer.js";
import {
  applyRedact,
  binaryPlaceholder,
  depthLimit,
  scrubValue,
  HIDDEN_PLACEHOLDER,
  MAX_DEPTH_PLACEHOLDER,
} from "./scrub.js";
import type { SettledTrace, SpanRecord } from "./trace.js";
import type { Warner } from "./warn.js";

/** Instrumentation-scope name stamped on every export. */
export const SCOPE_NAME = "@glassray/tracing";

/** SDK version stamped on the instrumentation scope — pinned to package.json by a test. */
export const SDK_VERSION = "0.2.1";

/**
 * Target size of one request, uncompressed. A trace over it is split between
 * spans, never inside one: a span larger than this goes alone, whole. Kept
 * under the 4.5 MB the hosted endpoint accepts per request.
 */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

/** Most bytes of step names one request of a split trace repeats, as encoded in the body. */
export const MAX_STEP_NAMES_BYTES = 128 * 1024;

/** The subset of resolved config the serializer needs (metadata defaults + privacy switches). */
export type SerializeConfig = {
  agent: string | undefined;
  customer: string | undefined;
  /** The customer default's display fields → `glassray.customer.name` / `.email` / `.domain` resource attributes. */
  customerProfile?: CustomerProfile | undefined;
  /** Release / build version → `service.version` resource attribute. */
  version: string | undefined;
  /** Resource-level custom attribute defaults (per-process), emitted verbatim (APP-14941). */
  attributes: Record<string, string | number | boolean> | undefined;
  hideInputs: boolean;
  hideOutputs: boolean;
  scrubbing: boolean;
  redact: ((attrKey: string, value: unknown) => unknown) | undefined;
};

/**
 * Attribute-key prefixes reserved by the Glassray / OTel contract — a custom
 * attribute may NOT use them, or it would clobber a first-class field the ingest
 * normalizer reads (customer/agent/flow/depth, gen_ai.*, session, I/O, infra
 * semconv). Dropped-with-a-warning at emit time so a stray `glassray.customer`
 * in a user's `attributes` map can't shadow the real convention value.
 */
const RESERVED_ATTRIBUTE_PREFIXES = [
  "glassray.",
  "gen_ai.",
  "otel.",
  "telemetry.",
  "service.",
  "session.",
  "user.",
  "input.",
  "output.",
  "error.",
  "deployment.",
] as const;

/** True when a custom-attribute key collides with a reserved namespace. */
const isReservedAttributeKey = (key: string): boolean =>
  RESERVED_ATTRIBUTE_PREFIXES.some((p) => key.startsWith(p));

/**
 * Emit the customer's display fields beside the identifier, at whichever level
 * (root span or resource) the identifier itself rides. Absent fields are
 * skipped, so a bare-string `customer` emits exactly what it always did.
 */
const putCustomerProfile = (
  put: (key: string, v: string | undefined) => void,
  profile: CustomerProfile | undefined,
): void => {
  if (!profile) return;
  put(CUSTOMER_PROFILE_ATTR.GLASSRAY_CUSTOMER_NAME, profile.name);
  put(CUSTOMER_PROFILE_ATTR.GLASSRAY_CUSTOMER_EMAIL, profile.email);
  put(CUSTOMER_PROFILE_ATTR.GLASSRAY_CUSTOMER_DOMAIN, profile.domain);
};

/**
 * Emit a custom-attribute map onto `put`, verbatim (APP-14941). Skips reserved
 * keys (warned) and non-scalar / non-finite values.
 */
const emitCustomAttributes = (
  put: (key: string, v: string | number | boolean) => void,
  attrs: Record<string, string | number | boolean> | undefined,
  warn: Warner,
): void => {
  if (!attrs) return;
  for (const [key, raw] of Object.entries(attrs)) {
    if (key.length === 0) continue;
    if (isReservedAttributeKey(key)) {
      // Per-key warn scope — the rate-limiter dedupes by scope, so a shared scope
      // would silence every reserved key after the first. Each drop must warn.
      warn(`serialize.attribute.${key}`, `custom attribute "${key}" uses a reserved namespace — dropped`);
      continue;
    }
    if (typeof raw === "string") {
      put(key, raw);
    } else if (typeof raw === "number") {
      if (Number.isFinite(raw)) put(key, raw);
    } else if (typeof raw === "boolean") {
      put(key, raw);
    }
    // Objects / arrays / null are skipped — a facet value must be a scalar.
  }
};

/** Byte length of a string in UTF-8 (Buffer.byteLength counts without allocating a copy). */
const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

// ── Safe stringify ───────────────────────────────────────────────────────────

/** Recursive JSON-safe copy: cycle markers, depth cap, everything else stringified. */
const prepare = (value: unknown, depth: number, maxDepth: number, seen: WeakSet<object>): unknown => {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return value;
  if (t === "bigint" || t === "function" || t === "symbol") return String(value);
  if (t === "undefined") return "undefined";
  const obj = value as object;
  if (obj instanceof Uint8Array) return binaryPlaceholder(obj);
  if (seen.has(obj)) return "[circular]";
  if (depth >= maxDepth) return MAX_DEPTH_PLACEHOLDER;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) return obj.map((v) => prepare(v, depth + 1, maxDepth, seen));
    if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? "Invalid Date" : obj.toISOString();
    if (obj instanceof Error) return { name: obj.name, message: obj.message };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = prepare(v, depth + 1, maxDepth, seen);
    return out;
  } finally {
    seen.delete(obj);
  }
};

/**
 * Stringify any value for a content attribute — cycle-safe, depth-limited,
 * never throws (non-JSON values become `String(value)`). Strings pass
 * through unwrapped.
 */
export const safeStringify = (value: unknown): string => {
  try {
    if (typeof value === "string") return value;
    const json = JSON.stringify(prepare(value, 0, depthLimit(value), new WeakSet()));
    return json === undefined ? String(value) : json;
  } catch {
    try {
      return String(value);
    } catch {
      return "[unserializable]";
    }
  }
};

// ── OTLP attribute plumbing ──────────────────────────────────────────────────

/** One OTLP `{ key, value }` attribute; value is the OTLP scalar union. */
type OtlpAttr = {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
};

/** Encode a scalar into the OTLP attribute-value union (integers ride `intValue` as strings). */
const attrValue = (v: string | number | boolean): OtlpAttr["value"] => {
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  }
  return { stringValue: v };
};

/** Epoch-ms → integer nanoseconds-since-epoch as a string (BigInt — ns overflow Number). */
const msToNano = (ms: number): string => (BigInt(Math.round(ms)) * 1_000_000n).toString();

// ── Span assembly ────────────────────────────────────────────────────────────

/** Content directions map to the hide switches. */
type Direction = "input" | "output";

/**
 * Run the privacy pipeline over one content attribute and return its
 * final string: hide switch → scrub-by-default → fail-closed redact hook →
 * safe stringify. `undefined` means "emit nothing"
 * (redact hook returned undefined).
 */
const contentString = (
  key: string,
  raw: unknown,
  direction: Direction,
  cfg: SerializeConfig,
): string | undefined => {
  const hidden = direction === "input" ? cfg.hideInputs : cfg.hideOutputs;
  let value: unknown = raw;
  if (hidden) {
    value = HIDDEN_PLACEHOLDER;
  } else {
    if (cfg.scrubbing) value = scrubValue(value, key);
    value = applyRedact(cfg.redact, key, value);
    if (value === undefined) return undefined;
  }
  return safeStringify(value);
};

/** Push a content attribute through the pipeline onto `attrs`. */
const pushContent = (
  attrs: OtlpAttr[],
  key: string,
  raw: unknown,
  direction: Direction,
  cfg: SerializeConfig,
): void => {
  const s = contentString(key, raw, direction, cfg);
  if (s === undefined) return;
  attrs.push({ key, value: { stringValue: s } });
};

/** The per-trace metadata and custom attributes (APP-14941), which override any resource-level default at ingest. */
const traceAttrs = (trace: SettledTrace, warn: Warner): OtlpAttr[] => {
  const attrs: OtlpAttr[] = [];
  const put = (key: string, v: string | number | boolean | undefined): void => {
    if (v !== undefined) attrs.push({ key, value: attrValue(v) });
  };
  put(TRACE_ATTR.GLASSRAY_CUSTOMER, trace.customer);
  putCustomerProfile(put, trace.customerProfile);
  put(TRACE_ATTR.GLASSRAY_FLOW, trace.flow);
  put(TRACE_ATTR.USER_ID, trace.userId);
  put(TRACE_ATTR.GLASSRAY_DEPTH, trace.depth);
  emitCustomAttributes(put, trace.attributes, warn);
  return attrs;
};

/** Bytes one name takes in the list, which is JSON inside the body's JSON. */
const encodedNameBytes = (name: string): number =>
  byteLength(JSON.stringify(JSON.stringify(name))) - 1;

/**
 * The names of a split trace's steps, the root's first, then each distinct step name once.
 * Empty when the root's name can't be sent: ingest reads the first as the root's.
 */
const stepNamesAttr = (trace: SettledTrace, warn: Warner): OtlpAttr[] => {
  const root: unknown = trace.spans.find((s) => s.isRoot)?.name;
  // An untyped caller can leave a name out or pass another type.
  const steps = trace.spans.filter((s) => !s.isRoot && typeof s.name === "string");
  const names: string[] = [];
  let bytes = 3; // the list's own brackets and quotes, less the comma the last name doesn't need
  let leftOut = 0;
  for (const name of [root, ...new Set(steps.map((s) => s.name))]) {
    if (typeof name !== "string") return [];
    const size = encodedNameBytes(name);
    if (bytes + size > MAX_STEP_NAMES_BYTES) {
      leftOut++;
      if (names.length === 0) break;
      continue;
    }
    names.push(name);
    bytes += size;
  }
  if (leftOut > 0) {
    warn(
      "serialize.step_names",
      "a trace over 4 MiB has step names too long to repeat in each request — a trace source filter on a step's name may keep only part of the trace",
    );
  }
  if (names.length === 0) return [];
  return [{ key: TRACE_STEP_NAMES_ATTR, value: { stringValue: JSON.stringify(names) } }];
};

/** Build one span's OTLP attribute list per its kind. */
const buildSpanAttrs = (
  span: SpanRecord,
  trace: SettledTrace,
  cfg: SerializeConfig,
  warn: Warner,
): OtlpAttr[] => {
  const attrs: OtlpAttr[] = [];
  const put = (key: string, v: string | number | boolean | undefined): void => {
    if (v !== undefined) attrs.push({ key, value: attrValue(v) });
  };

  switch (span.kind) {
    case "agent":
      put(TRACE_ATTR.GEN_AI_OPERATION_NAME, TRACE_OPERATION.INVOKE_AGENT);
      // Root agent name comes from config; nested agent spans use their own name.
      put(TRACE_ATTR.GEN_AI_AGENT_NAME, span.isRoot ? cfg.agent : span.name);
      break;
    case "llm":
      put(TRACE_ATTR.GEN_AI_OPERATION_NAME, TRACE_OPERATION.CHAT);
      break;
    case "tool":
      put(TRACE_ATTR.GEN_AI_OPERATION_NAME, TRACE_OPERATION.EXECUTE_TOOL);
      put(TRACE_ATTR.GEN_AI_TOOL_NAME, span.name);
      break;
    case "retriever":
    case "workflow":
      // Kind isn't inferable from an operation name — say it explicitly.
      put(TRACE_ATTR.GLASSRAY_SPAN_KIND, span.kind);
      break;
    default:
      break;
  }

  // Model + provider ride ANY span that carries them, not only `llm` ones: an
  // agent/workflow span that reports its loop's aggregate usage is priced by
  // ingest from the same attributes (a usage-bearing span with no usage-bearing
  // descendants is a costing leaf, whatever its kind).
  put(TRACE_ATTR.GEN_AI_REQUEST_MODEL, span.model);
  // Both the current provider spelling and the deprecated alias, one release.
  put(TRACE_ATTR.GEN_AI_PROVIDER_NAME, span.provider);
  put(TRACE_ATTR.GEN_AI_SYSTEM, span.provider);

  if (span.usage?.inputTokens !== undefined) {
    put(TRACE_ATTR.GEN_AI_USAGE_INPUT_TOKENS, span.usage.inputTokens);
  }
  if (span.usage?.outputTokens !== undefined) {
    put(TRACE_ATTR.GEN_AI_USAGE_OUTPUT_TOKENS, span.usage.outputTokens);
  }
  // Cache buckets in the spelling that ENCODES the provider's convention, so
  // ingest prices them without guessing: the Anthropic keys mean "beside
  // input_tokens" (exclusive), the OpenAI key means "inside" (inclusive).
  //
  // Only the cache-READ key carries that signal — cache WRITE has a single
  // spelling — so a span with a write and no read would be read back as
  // exclusive and its fresh input never reduced (a cache-priming first turn,
  // over-billed by the whole write). Emit the read bucket, even as 0, whenever
  // ANY cache bucket is present, so the convention always rides the wire.
  const cacheRead = span.usage?.cacheReadTokens;
  const cacheWrite = span.usage?.cacheWriteTokens;
  if (cacheRead !== undefined || cacheWrite !== undefined) {
    put(
      span.usage?.convention === "inclusive"
        ? TRACE_ATTR.GEN_AI_USAGE_CACHED_INPUT_TOKENS
        : TRACE_ATTR.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
      cacheRead ?? 0,
    );
  }
  if (cacheWrite !== undefined) {
    put(TRACE_ATTR.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS, cacheWrite);
  }
  if (span.usage?.reasoningTokens !== undefined) {
    put(TRACE_ATTR.GEN_AI_USAGE_REASONING_TOKENS, span.usage.reasoningTokens);
  }
  // Response metadata (llm spans): the model that served, the provider's id,
  // and the finish reason ingest also reads as an error signal.
  if (span.kind === "llm") {
    put(TRACE_ATTR.GEN_AI_RESPONSE_MODEL, span.response?.model);
    put(TRACE_ATTR.GEN_AI_RESPONSE_ID, span.response?.id);
    put(TRACE_ATTR.GEN_AI_RESPONSE_FINISH_REASON, span.response?.finishReason);
    // Sampling parameters off a raw request object, when that is the input.
    const params = span.hasInput ? extractRequestParams(span.input) : undefined;
    put(TRACE_ATTR.GEN_AI_REQUEST_TEMPERATURE, params?.temperature);
    put(TRACE_ATTR.GEN_AI_REQUEST_MAX_TOKENS, params?.maxTokens);
    put(TRACE_ATTR.GEN_AI_REQUEST_TOP_P, params?.topP);
    if (params?.systemInstructions !== undefined) {
      pushContent(attrs, TRACE_ATTR.GEN_AI_SYSTEM_INSTRUCTIONS, params.systemInstructions, "input", cfg);
    }
  }
  // Only emit a finite, non-negative cost: an unvalidated `setUsage({ cost })`
  // or a bad gateway value (NaN → serializes as null, or a negative) must not
  // override the platform's valid token-based estimate with an invalid amount.
  if (
    span.usage?.cost !== undefined &&
    Number.isFinite(span.usage.cost) &&
    span.usage.cost >= 0
  ) {
    put(TRACE_ATTR.GLASSRAY_USAGE_COST, span.usage.cost);
  }

  // Per-trace metadata overrides ride the ROOT span (root wins over resource).
  if (span.isRoot) attrs.push(...traceAttrs(trace, warn));

  // Content: llm spans carry role+parts messages; everything else generic I/O.
  if (span.kind === "llm") {
    if (span.hasInput) {
      pushContent(attrs, TRACE_ATTR.GEN_AI_INPUT_MESSAGES, toInputMessages(span.input), "input", cfg);
    }
    if (span.hasOutput) {
      const messages = toOutputMessages(span.output);
      if (messages) {
        pushContent(attrs, TRACE_ATTR.GEN_AI_OUTPUT_MESSAGES, messages, "output", cfg);
      } else {
        pushContent(attrs, TRACE_ATTR.OUTPUT_VALUE, span.output, "output", cfg);
      }
    }
  } else {
    if (span.hasInput) pushContent(attrs, TRACE_ATTR.INPUT_VALUE, span.input, "input", cfg);
    if (span.hasOutput) pushContent(attrs, TRACE_ATTR.OUTPUT_VALUE, span.output, "output", cfg);
  }

  if (span.errorMessage !== undefined) {
    put(TRACE_ATTR.ERROR_MESSAGE, span.errorMessage);
    put(TRACE_ATTR.ERROR_TYPE, span.errorType);
  }
  if (span.autoClosed) put(TRACE_ATTR.GLASSRAY_SPAN_AUTO_CLOSED, true);

  return attrs;
};

// ── Trace serialization ──────────────────────────────────────────────────────

/**
 * Serialize one settled trace into the OTLP/HTTP JSON request bodies the
 * Glassray ingest accepts: one body for a trace up to `MAX_REQUEST_BYTES`,
 * several for a larger one, root span first.
 */
export const serializeTrace = (trace: SettledTrace, cfg: SerializeConfig, warn: Warner): string[] => {
  const resourceAttrs: OtlpAttr[] = [];
  /** Append one resource attribute when its value is set. */
  const putResource = (key: string, v: string | undefined): void => {
    if (v !== undefined) resourceAttrs.push({ key, value: attrValue(v) });
  };
  putResource("service.name", cfg.agent);
  putResource(TRACE_ATTR.SERVICE_VERSION, cfg.version);
  putResource(TRACE_ATTR.GLASSRAY_AGENT, cfg.agent);
  putResource(TRACE_ATTR.GLASSRAY_CUSTOMER, cfg.customer);
  // The default's display fields belong to the DEFAULT customer. Ingest
  // resolves root over resource per attribute, so when this trace names a
  // different customer on its root, a resource-level `.domain` would be read
  // as that customer's — and Acme would get the default's logo. Emit the
  // default's profile only when the default is the customer this trace is for.
  const traceOverridesCustomer = trace.customer !== undefined && trace.customer !== cfg.customer;
  if (!traceOverridesCustomer) putCustomerProfile(putResource, cfg.customerProfile);
  putResource(TRACE_ATTR.SESSION_ID, trace.sessionId);
  // Resource-level custom attribute defaults (APP-14941) — per-process, emitted
  // verbatim; a per-trace `meta.attributes` of the same key overrides on the root.
  emitCustomAttributes(
    (key, v) => resourceAttrs.push({ key, value: attrValue(v) }),
    cfg.attributes,
    warn,
  );

  const spans = trace.spans.map((span) => ({
    traceId: trace.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: "SPAN_KIND_INTERNAL",
    startTimeUnixNano: msToNano(span.startMs),
    endTimeUnixNano: msToNano(span.endMs ?? span.startMs),
    attributes: buildSpanAttrs(span, trace, cfg, warn),
    ...(span.errorMessage !== undefined ? { status: { code: "STATUS_CODE_ERROR" } } : {}),
  }));

  const envelope = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [{ scope: { name: SCOPE_NAME, version: SDK_VERSION }, spans: [] }],
      },
    ],
  });
  // The empty `spans` array is the last one in the envelope: spans go inside it.
  const at = envelope.lastIndexOf("[]") + 1;
  /** Wrap already-serialized spans in the envelope. */
  const toBody = (parts: string[]): string =>
    `${envelope.slice(0, at)}${parts.join(",")}${envelope.slice(at)}`;

  const envelopeBytes = byteLength(envelope);
  const whole = spans.map((span) => JSON.stringify(span));
  const sizes = whole.map((json) => byteLength(json) + 1);
  const total = sizes.reduce((sum, size) => sum + size, envelopeBytes);
  if (total <= MAX_REQUEST_BYTES || spans.length === 1) return [toBody(whole)];

  // Ingest applies a source's filters to each request on its own, so every
  // request repeats the trace's step names and the root span's customer and
  // custom attributes. Without them a filter could keep half a trace, or store a
  // blocked customer's later spans. A filter on an attribute only one step has
  // (its model, say) still sees just the request that step is in.
  const stepNames = stepNamesAttr(trace, warn);
  const repeated = [...traceAttrs(trace, warn), ...stepNames];
  const bodies: string[] = [];
  let parts: string[] = [];
  let bytes = envelopeBytes;
  spans.forEach((span, i) => {
    let json = whole[i]!;
    let size = sizes[i]!;
    if (parts.length > 0 && bytes + size > MAX_REQUEST_BYTES) {
      bodies.push(toBody(parts));
      parts = [];
      bytes = envelopeBytes;
    }
    if (parts.length === 0) {
      // The trace's first span is the root, which already has its own metadata.
      const extra = i === 0 ? stepNames : repeated;
      json = JSON.stringify({ ...span, attributes: [...span.attributes, ...extra] });
      size = byteLength(json) + 1;
    }
    parts.push(json);
    bytes += size;
  });
  bodies.push(toBody(parts));
  return bodies;
};
