/*
 * Serializer coverage: content is never cut, a large trace is split by span
 * over several requests, and ONE golden OTLP JSON snapshot — the wire contract
 * the ingest normalizer reads.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  MAX_REQUEST_BYTES,
  MAX_STEP_NAMES_BYTES,
  SDK_VERSION,
  serializeTrace,
  type SerializeConfig,
} from "../src/serialize.js";
import type { SettledTrace, SpanRecord } from "../src/trace.js";

/** Serialize a trace small enough for one request and return that body. */
const serializeOne = (...args: Parameters<typeof serializeTrace>): string => {
  const bodies = serializeTrace(...args);
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
};

/** Serializer config with all switches at their defaults. */
const cfg = (over: Partial<SerializeConfig> = {}): SerializeConfig => ({
  agent: undefined,
  customer: undefined,
  version: undefined,
  attributes: undefined,
  hideInputs: false,
  hideOutputs: false,
  scrubbing: true,
  redact: undefined,
  ...over,
});

/** SpanRecord fixture with fixed ids/timestamps. */
const span = (over: Partial<SpanRecord>): SpanRecord => ({
  spanId: "1111111111111111",
  parentSpanId: undefined,
  isRoot: false,
  name: "step",
  kind: undefined,
  startMs: 1_751_400_000_000,
  endMs: 1_751_400_000_250,
  input: undefined,
  hasInput: false,
  output: undefined,
  hasOutput: false,
  usage: undefined,
  model: undefined,
  provider: undefined,
  response: undefined,
  errorMessage: undefined,
  errorType: undefined,
  autoClosed: false,
  ...over,
});

/** SettledTrace fixture around a span list. */
const trace = (spans: SpanRecord[], over: Partial<SettledTrace> = {}): SettledTrace => ({
  traceId: "0af7651916cd43dd8448eb211c80319c",
  name: spans[0]?.name ?? "trace",
  sessionId: undefined,
  customer: undefined,
  flow: undefined,
  userId: undefined,
  depth: undefined,
  environment: undefined,
  attributes: undefined,
  spans,
  ...over,
});

/** Read every content-attribute stringValue for `key` out of a serialized body. */
const attrValues = (body: string, key: string): string[] => {
  const doc = JSON.parse(body) as {
    resourceSpans: {
      scopeSpans: {
        spans: { attributes: { key: string; value: { stringValue?: string } }[] }[];
      }[];
    }[];
  };
  return doc.resourceSpans
    .flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
    .flatMap((s) => s.attributes.filter((a) => a.key === key))
    .map((a) => a.value.stringValue ?? "");
};

const noWarn = () => {};

/** The spans of one serialized body. */
const spansOf = (body: string) =>
  (
    JSON.parse(body) as {
      resourceSpans: {
        scopeSpans: {
          spans: { spanId: string; attributes: { key: string; value: { stringValue?: string } }[] }[];
        }[];
      }[];
    }
  ).resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));

/** A trace of a root plus `n` tool steps, each with `chunk` as input and output. */
const wideTrace = (n: number, chunk: string, over: Partial<SettledTrace> = {}): SettledTrace =>
  trace(
    [
      span({ isRoot: true, kind: "agent", name: "root" }),
      ...Array.from({ length: n }, (_, i) =>
        span({
          spanId: i.toString(16).padStart(16, "0"),
          parentSpanId: "1111111111111111",
          name: `step-${i}`,
          kind: "tool",
          input: chunk,
          hasInput: true,
          output: chunk,
          hasOutput: true,
        }),
      ),
    ],
    over,
  );

describe("large content", () => {
  it("sends a long text, error message and deeply nested value whole", () => {
    const big = "x".repeat(100_000);
    let nested: unknown = "bottom";
    for (let i = 0; i < 30; i++) nested = { n: nested };
    const body = serializeOne(
      trace([
        span({ isRoot: true, kind: "agent", input: big, hasInput: true, output: nested, hasOutput: true, errorMessage: big }),
      ]),
      cfg(),
      noWarn,
    );
    expect(attrValues(body, "input.value")).toEqual([big]);
    expect(attrValues(body, "error.message")).toEqual([big]);
    expect(attrValues(body, "output.value")).toEqual([JSON.stringify(nested)]);
  });

  it("splits a trace over the request size between spans, losing nothing", () => {
    const chunk = "y".repeat(100_000);
    const bodies = serializeTrace(wideTrace(50, chunk), cfg(), noWarn);
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    const all = bodies.flatMap(spansOf);
    expect(all[0]?.spanId).toBe("1111111111111111");
    expect(new Set(all.map((s) => s.spanId)).size).toBe(51);
    expect(all).toHaveLength(51);
    expect(bodies.flatMap((b) => attrValues(b, "input.value"))).toEqual(Array(50).fill(chunk));
  });

  it("sends a single span over the request size alone and whole", () => {
    const huge = "z".repeat(MAX_REQUEST_BYTES + 1);
    const bodies = serializeTrace(wideTrace(2, huge), cfg(), noWarn);
    expect(bodies.map((b) => spansOf(b).length)).toEqual([1, 1, 1]);
    expect(attrValues(bodies[1]!, "input.value")).toEqual([huge]);
  });

  it("repeats the trace's customer and custom attributes in every request, for ingest filters", () => {
    const bodies = serializeTrace(
      wideTrace(50, "y".repeat(100_000), { customer: "acme", attributes: { region: "eu" } }),
      cfg({ customer: "default" }),
      noWarn,
    );
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) {
      expect(attrValues(body, "glassray.customer")).toEqual(["acme"]);
      expect(attrValues(body, "region")).toEqual(["eu"]);
    }
  });

  it("repeats the step names in every request of a split trace, root first, and only then", () => {
    const one = serializeTrace(wideTrace(2, "small"), cfg(), noWarn);
    expect(one.flatMap((b) => attrValues(b, "glassray.trace.step_names"))).toEqual([]);
    const huge = serializeTrace(
      trace([span({ isRoot: true, kind: "agent", input: "z".repeat(MAX_REQUEST_BYTES + 1), hasInput: true })]),
      cfg(),
      noWarn,
    );
    expect(huge).toHaveLength(1);
    expect(attrValues(huge[0]!, "glassray.trace.step_names")).toEqual([]);

    const wide = wideTrace(50, "y".repeat(100_000));
    wide.spans.at(-1)!.name = "search-kb";
    wide.spans.at(-2)!.name = wide.spans[0]!.name; // a step named like the root is still a step
    const bodies = serializeTrace(wide, cfg(), noWarn);
    expect(bodies.length).toBeGreaterThan(1);
    const names = [wide.spans[0]!.name, ...new Set(wide.spans.slice(1).map((s) => s.name))];
    expect(names[0]).toBe(wide.spans[0]!.name);
    for (const body of bodies) {
      expect(attrValues(body, "glassray.trace.step_names")).toEqual([JSON.stringify(names)]);
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    }
  });

  it("leaves out only the step names that don't fit", () => {
    const wide = wideTrace(50, "y".repeat(100_000));
    wide.spans[1]!.name = "n".repeat(MAX_STEP_NAMES_BYTES);
    wide.spans.at(-1)!.name = "search-kb";
    for (const body of serializeTrace(wide, cfg(), noWarn)) {
      const [names] = attrValues(body, "glassray.trace.step_names");
      expect(JSON.parse(names as string)).toContain("search-kb");
    }
  });

  it("still sends a split trace with an unnamed step, or a root name too long to repeat", () => {
    const unnamed = wideTrace(50, "y".repeat(100_000));
    (unnamed.spans[1] as { name: unknown }).name = undefined;
    const bodies = serializeTrace(unnamed, cfg(), noWarn);
    expect(bodies.flatMap(spansOf)).toHaveLength(51);
    for (const body of bodies) expect(attrValues(body, "glassray.trace.step_names")).toHaveLength(1);

    // The longest root name that fits fills the list to exactly the limit.
    const fits = wideTrace(50, "y".repeat(100_000));
    fits.spans[0]!.name = "r".repeat(MAX_STEP_NAMES_BYTES - 8);
    const [list] = attrValues(serializeTrace(fits, cfg(), noWarn)[0]!, "glassray.trace.step_names");
    expect(Buffer.byteLength(JSON.stringify(list))).toBe(MAX_STEP_NAMES_BYTES);

    const longRoot = wideTrace(50, "y".repeat(100_000));
    longRoot.spans[0]!.name = "r".repeat(MAX_STEP_NAMES_BYTES - 7);
    const warned: string[] = [];
    const sent = serializeTrace(longRoot, cfg(), (scope) => void warned.push(scope));
    expect(sent.flatMap(spansOf)).toHaveLength(51);
    expect(sent.flatMap((b) => attrValues(b, "glassray.trace.step_names"))).toEqual([]);
    expect(warned).toEqual(["serialize.step_names"]);
  });

  it("caps the repeated step names and warns", () => {
    const wide = wideTrace(50, "y".repeat(100_000));
    wide.spans.forEach((s, i) => (s.name = `${i}-${"n".repeat(10_000)}`));
    const warned: string[] = [];
    const bodies = serializeTrace(wide, cfg(), (scope) => void warned.push(scope));
    expect(warned).toEqual(["serialize.step_names"]);
    for (const body of bodies) {
      const [names] = attrValues(body, "glassray.trace.step_names");
      expect(Buffer.byteLength(JSON.stringify(names))).toBeLessThanOrEqual(MAX_STEP_NAMES_BYTES);
    }
  });

  it("keeps dates and errors with scrubbing on, and still scrubs an error's message", () => {
    const input = {
      at: new Date(0),
      bad: new Date("nope"),
      err: new TypeError("boom"),
      leak: new Error("key sk_abc123"),
    };
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent", input, hasInput: true })]),
      cfg(),
      noWarn,
    );
    expect(JSON.parse(attrValues(body, "input.value")[0]!)).toEqual({
      at: "1970-01-01T00:00:00.000Z",
      bad: "Invalid Date",
      err: { name: "TypeError", message: "boom" },
      leak: { name: "Error", message: expect.stringContaining("[scrubbed") },
    });
  });

  it("does not blow up on objects shared by many paths", () => {
    // 2^40 paths, but only 41 objects.
    let v: unknown = { leaf: true };
    for (let i = 0; i < 40; i++) v = { a: v, b: v };
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent", input: v, hasInput: true })]),
      cfg(),
      noWarn,
    );
    expect(attrValues(body, "input.value")[0]).toContain("[max depth]");
  });

  it.each([true, false])("sends raw bytes as a short marker (scrubbing: %s)", (scrubbing) => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent", input: { img: Buffer.alloc(5_000_000) }, hasInput: true })]),
      cfg({ scrubbing }),
      noWarn,
    );
    expect(attrValues(body, "input.value")).toEqual(['{"img":"[binary 5000000 bytes]"}']);
  });

  it("still bounds a value that refers back to itself", () => {
    // Every node links to every other: walking all paths would never finish.
    const nodes = Array.from({ length: 6 }, (): Record<string, unknown> => ({}));
    for (const a of nodes) nodes.forEach((b, i) => (a[`n${i}`] = b));
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent", input: nodes[0], hasInput: true })]),
      cfg(),
      noWarn,
    );
    expect(attrValues(body, "input.value")[0]).toContain("[circular]");
  });
});

describe("golden OTLP JSON", () => {
  it("serializes one whole trace exactly as the ingest contract expects", () => {
    const fixture = trace(
      [
        span({
          spanId: "aaaaaaaaaaaaaaaa",
          isRoot: true,
          kind: "agent",
          name: "handle-ticket",
          startMs: 1_751_400_000_000,
          endMs: 1_751_400_001_500,
          input: { ticketId: "T-1" },
          hasInput: true,
          output: "resolved",
          hasOutput: true,
        }),
        span({
          spanId: "bbbbbbbbbbbbbbbb",
          parentSpanId: "aaaaaaaaaaaaaaaa",
          kind: "llm",
          name: "plan",
          startMs: 1_751_400_000_100,
          endMs: 1_751_400_000_900,
          model: "claude-opus-4-8",
          provider: "anthropic",
          usage: { inputTokens: 42, outputTokens: 17 },
          input: [{ role: "user", content: "help" }],
          hasInput: true,
          output: {
            role: "assistant",
            content: [{ type: "text", text: "the plan" }],
            usage: { input_tokens: 42, output_tokens: 17 },
          },
          hasOutput: true,
        }),
        span({
          spanId: "cccccccccccccccc",
          parentSpanId: "aaaaaaaaaaaaaaaa",
          kind: "tool",
          name: "search-kb",
          startMs: 1_751_400_000_950,
          endMs: 1_751_400_001_200,
          input: { q: "refunds" },
          hasInput: true,
          errorMessage: "kb timeout",
          autoClosed: true,
        }),
      ],
      // `environment` is still accepted on the SettledTrace (deprecated) but must
      // never reach the wire — the golden snapshot asserts its absence.
      { sessionId: "sess-9", customer: "acme", flow: "refunds", environment: "staging" },
    );
    const body = serializeOne(
      fixture,
      cfg({ agent: "support-agent", customer: "default-co" }),
      noWarn,
    );
    expect(body).not.toContain("glassray.environment");
    expect(JSON.parse(body)).toMatchSnapshot();
  });
});

describe("llm usage cost", () => {
  /** Read numeric (int/double) attribute values for `key` out of a serialized body. */
  const attrNumbers = (body: string, key: string): number[] => {
    const doc = JSON.parse(body) as {
      resourceSpans: {
        scopeSpans: {
          spans: { attributes: { key: string; value: { intValue?: string; doubleValue?: number } }[] }[];
        }[];
      }[];
    };
    return doc.resourceSpans
      .flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
      .flatMap((s) => s.attributes.filter((a) => a.key === key))
      .map((a) => a.value.doubleValue ?? Number(a.value.intValue));
  };

  it("emits glassray.usage.cost when cost is set on usage (overrides the platform estimate)", () => {
    const body = serializeOne(
      trace([
        span({
          isRoot: true,
          kind: "llm",
          model: "gpt-4o",
          usage: { inputTokens: 10, outputTokens: 5, cost: 0.42 },
        }),
      ]),
      cfg(),
      noWarn,
    );
    expect(attrNumbers(body, "glassray.usage.cost")).toEqual([0.42]);
  });

  it("omits glassray.usage.cost when cost is unset (platform computes from tokens×price)", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "llm", model: "gpt-4o", usage: { inputTokens: 10, outputTokens: 5 } })]),
      cfg(),
      noWarn,
    );
    expect(attrNumbers(body, "glassray.usage.cost")).toEqual([]);
  });

  it("omits an invalid cost (NaN / negative) so it can't override the platform estimate", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -0.01]) {
      const body = serializeOne(
        trace([span({ isRoot: true, kind: "llm", model: "gpt-4o", usage: { inputTokens: 10, cost: bad } })]),
        cfg(),
        noWarn,
      );
      expect(attrNumbers(body, "glassray.usage.cost")).toEqual([]);
    }
  });

  it("emits a zero cost (a legitimate free/cached call)", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "llm", model: "gpt-4o", usage: { inputTokens: 10, cost: 0 } })]),
      cfg(),
      noWarn,
    );
    expect(attrNumbers(body, "glassray.usage.cost")).toEqual([0]);
  });
});

describe("custom attributes (APP-14941)", () => {
  /** Raw resource attributes as `{ key → value-union }` from a serialized body. */
  const resourceAttrs = (body: string): Record<string, string | number | boolean> => {
    const doc = JSON.parse(body) as {
      resourceSpans: {
        resource: {
          attributes: {
            key: string;
            value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
          }[];
        };
      }[];
    };
    const out: Record<string, string | number | boolean> = {};
    for (const { key, value } of doc.resourceSpans[0]?.resource.attributes ?? []) {
      if (value.stringValue !== undefined) out[key] = value.stringValue;
      else if (value.intValue !== undefined) out[key] = Number(value.intValue);
      else if (value.doubleValue !== undefined) out[key] = value.doubleValue;
      else if (value.boolValue !== undefined) out[key] = value.boolValue;
    }
    return out;
  };

  /** Raw attributes of the root span (`isRoot`) as `{ key → value }`. */
  const rootSpanAttrs = (body: string): Record<string, string | number | boolean> => {
    const doc = JSON.parse(body) as {
      resourceSpans: {
        scopeSpans: {
          spans: {
            parentSpanId?: string;
            attributes: {
              key: string;
              value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
            }[];
          }[];
        }[];
      }[];
    };
    const spans = doc.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
    const root = spans.find((s) => s.parentSpanId === undefined);
    const out: Record<string, string | number | boolean> = {};
    for (const { key, value } of root?.attributes ?? []) {
      if (value.stringValue !== undefined) out[key] = value.stringValue;
      else if (value.intValue !== undefined) out[key] = Number(value.intValue);
      else if (value.doubleValue !== undefined) out[key] = value.doubleValue;
      else if (value.boolValue !== undefined) out[key] = value.boolValue;
    }
    return out;
  };

  it("emits constructor-level attributes verbatim as resource attributes", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })]),
      cfg({ attributes: { environment: "production", region: "eu", replicas: 3, canary: true } }),
      noWarn,
    );
    const attrs = resourceAttrs(body);
    expect(attrs.environment).toBe("production");
    expect(attrs.region).toBe("eu");
    expect(attrs.replicas).toBe(3);
    expect(attrs.canary).toBe(true);
  });

  it("emits per-trace attributes on the root span (override channel)", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], {
        attributes: { merchantId: "acme-corp", branch: "master" },
      }),
      cfg(),
      noWarn,
    );
    const attrs = rootSpanAttrs(body);
    expect(attrs.merchantId).toBe("acme-corp");
    expect(attrs.branch).toBe("master");
  });

  it("drops a reserved-namespace key and warns rather than shadowing the convention", () => {
    const warnings: string[] = [];
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], {
        attributes: { "glassray.customer": "evil", "gen_ai.request.model": "spoof", keep: "yes" },
      }),
      cfg({ customer: "real-co" }),
      (scope, msg) => warnings.push(`${scope}:${msg}`),
    );
    const rootAttrs = rootSpanAttrs(body);
    // The reserved keys never reach the wire from the custom map — and the
    // spoofed customer never lands on the root span (its override channel)…
    expect(rootAttrs["gen_ai.request.model"]).toBeUndefined();
    expect(rootAttrs["glassray.customer"]).toBeUndefined();
    // …so the real convention value (resource level) is untouched.
    expect(resourceAttrs(body)["glassray.customer"]).toBe("real-co");
    expect(rootAttrs.keep).toBe("yes");
    expect(warnings.some((w) => w.includes("glassray.customer"))).toBe(true);
    expect(warnings.some((w) => w.includes("gen_ai.request.model"))).toBe(true);
  });

  it("emits the customer's display fields beside the identifier, at the level the identifier rides", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], {
        customer: "cus_1",
        customerProfile: { name: "Acme Corp", email: "ops@acme.com", domain: undefined },
      }),
      cfg({
        customer: "default-co",
        customerProfile: { name: undefined, email: undefined, domain: "default.co" },
      }),
      noWarn,
    );
    const root = rootSpanAttrs(body);
    expect(root["glassray.customer"]).toBe("cus_1");
    expect(root["glassray.customer.name"]).toBe("Acme Corp");
    expect(root["glassray.customer.email"]).toBe("ops@acme.com");
    // An absent field is skipped, not emitted empty.
    expect(root["glassray.customer.domain"]).toBeUndefined();
    // The default customer is a DIFFERENT customer from the root's, so its
    // display fields stay off the resource: ingest reads root over resource
    // per attribute, and `default.co` would otherwise become cus_1's domain.
    const resource = resourceAttrs(body);
    expect(resource["glassray.customer"]).toBe("default-co");
    expect(resource["glassray.customer.domain"]).toBeUndefined();
    expect(resource["glassray.customer.name"]).toBeUndefined();
  });

  it("emits the default customer's display fields when the trace is for that customer, or names none", () => {
    const defaults = cfg({
      customer: "default-co",
      customerProfile: { name: "Default Co", email: undefined, domain: "default.co" },
    });
    const same = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], { customer: "default-co" }),
      defaults,
      noWarn,
    );
    expect(resourceAttrs(same)["glassray.customer.domain"]).toBe("default.co");
    const none = serializeOne(trace([span({ isRoot: true, kind: "agent" })]), defaults, noWarn);
    expect(resourceAttrs(none)["glassray.customer.domain"]).toBe("default.co");
  });

  it("skips non-scalar values (objects / arrays / null)", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], {
        // Cast through unknown: the public type is scalar-only, but a JS caller
        // can still pass junk — it must be dropped, not serialized.
        attributes: { good: "v", bad: { nested: 1 }, arr: [1, 2], nil: null } as unknown as Record<
          string,
          string | number | boolean
        >,
      }),
      cfg(),
      noWarn,
    );
    const attrs = rootSpanAttrs(body);
    expect(attrs.good).toBe("v");
    expect(attrs.bad).toBeUndefined();
    expect(attrs.arr).toBeUndefined();
    expect(attrs.nil).toBeUndefined();
  });

  it("sends a long value whole", () => {
    const value = "😀".repeat(300);
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], { attributes: { emojis: value } }),
      cfg(),
      noWarn,
    );
    expect(rootSpanAttrs(body).emojis).toBe(value);
  });

  it("emits an empty-string value rather than silently dropping it", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent" })], { attributes: { blank: "" } }),
      cfg(),
      noWarn,
    );
    expect(rootSpanAttrs(body).blank).toBe("");
  });

  it("adds no attributes when none are set (clean baseline)", () => {
    const body = serializeOne(trace([span({ isRoot: true, kind: "agent" })]), cfg(), noWarn);
    const attrs = { ...resourceAttrs(body), ...rootSpanAttrs(body) };
    // Every emitted key is a reserved/convention one — no stray custom attr leaks.
    for (const key of Object.keys(attrs)) {
      const reserved =
        key.startsWith("gen_ai.") ||
        key.startsWith("glassray.") ||
        key === "service.name" ||
        key === "session.id";
      expect(reserved).toBe(true);
    }
  });
});

/** Every attribute of the first span whose name matches, as a key → scalar map. */
const spanAttrs = (body: string, name: string): Record<string, unknown> => {
  const doc = JSON.parse(body) as {
    resourceSpans: {
      scopeSpans: { spans: { name: string; attributes: { key: string; value: Record<string, unknown> }[] }[] }[];
    }[];
  };
  const s = doc.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)).find((x) => x.name === name);
  return Object.fromEntries((s?.attributes ?? []).map((a) => [a.key, Object.values(a.value)[0]]));
};

/** Resource attributes as a key → scalar map. */
const resourceAttrs = (body: string): Record<string, unknown> => {
  const doc = JSON.parse(body) as {
    resourceSpans: { resource: { attributes: { key: string; value: Record<string, unknown> }[] } }[];
  };
  return Object.fromEntries((doc.resourceSpans[0]?.resource.attributes ?? []).map((a) => [a.key, Object.values(a.value)[0]]));
};

describe("usage buckets + response metadata (cost-at-ingestion contract)", () => {
  it("emits Anthropic-convention cache keys for exclusive usage and the OpenAI key for inclusive", () => {
    const exclusive = serializeOne(
      trace([span({ isRoot: true, kind: "llm", name: "chat", usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 100, convention: "exclusive" } })]),
      cfg(),
      noWarn,
    );
    const a = spanAttrs(exclusive, "chat");
    expect(a["gen_ai.usage.cache_read_input_tokens"]).toBe("800");
    expect(a["gen_ai.usage.cache_creation_input_tokens"]).toBe("100");
    expect(a["gen_ai.usage.cached_input_tokens"]).toBeUndefined();

    const inclusive = serializeOne(
      trace([span({ isRoot: true, kind: "llm", name: "chat", usage: { inputTokens: 1000, outputTokens: 60, cacheReadTokens: 800, reasoningTokens: 40, convention: "inclusive" } })]),
      cfg(),
      noWarn,
    );
    const b = spanAttrs(inclusive, "chat");
    expect(b["gen_ai.usage.cached_input_tokens"]).toBe("800");
    expect(b["gen_ai.usage.cache_read_input_tokens"]).toBeUndefined();
    expect(b["gen_ai.usage.reasoning_tokens"]).toBe("40");
  });

  it("keeps the inclusive convention discoverable on a cache-WRITE-only span", () => {
    // A cache-priming first turn reports a write and no read. The convention
    // rides the cache-READ key spelling, so the read bucket is emitted as 0
    // under the inclusive key — otherwise ingest reads the lone Anthropic
    // write key as "exclusive" and never subtracts the cache from fresh input.
    const body = serializeOne(
      trace([
        span({
          isRoot: true,
          kind: "llm",
          name: "chat",
          usage: { inputTokens: 10_000, outputTokens: 50, cacheWriteTokens: 8_000, convention: "inclusive" },
        }),
      ]),
      cfg(),
      noWarn,
    );
    const a = spanAttrs(body, "chat");
    expect(a["gen_ai.usage.cached_input_tokens"]).toBe("0");
    expect(a["gen_ai.usage.cache_creation_input_tokens"]).toBe("8000");
    expect(a["gen_ai.usage.cache_read_input_tokens"]).toBeUndefined();
  });

  it("emits response metadata, request parameters and system instructions on llm spans", () => {
    const body = serializeOne(
      trace([
        span({
          isRoot: true,
          kind: "llm",
          name: "chat",
          model: "claude-sonnet-4-6",
          provider: "anthropic",
          input: { model: "claude-sonnet-4-6", system: "be terse", temperature: 0.2, max_tokens: 512, messages: [{ role: "user", content: "hi" }] },
          hasInput: true,
          response: { model: "claude-sonnet-4-6-20260212", id: "msg_01", finishReason: "end_turn" },
        }),
      ]),
      cfg(),
      noWarn,
    );
    const a = spanAttrs(body, "chat");
    expect(a["gen_ai.response.model"]).toBe("claude-sonnet-4-6-20260212");
    expect(a["gen_ai.response.id"]).toBe("msg_01");
    expect(a["gen_ai.response.finish_reason"]).toBe("end_turn");
    expect(a["gen_ai.request.temperature"]).toBe(0.2);
    expect(a["gen_ai.request.max_tokens"]).toBe("512");
    expect(a["gen_ai.system_instructions"]).toBe("be terse");
  });

  it("emits user.id on the root, service.version on the resource, and error.type beside error.message", () => {
    const body = serializeOne(
      trace([span({ isRoot: true, kind: "agent", name: "run", errorMessage: "boom", errorType: "TypeError" })], { userId: "u-42" }),
      cfg({ agent: "bot", version: "1.4.0" }),
      noWarn,
    );
    expect(spanAttrs(body, "run")["user.id"]).toBe("u-42");
    expect(spanAttrs(body, "run")["error.type"]).toBe("TypeError");
    expect(resourceAttrs(body)["service.version"]).toBe("1.4.0");
  });

  it("stamps the instrumentation scope with the package version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(SDK_VERSION).toBe(pkg.version);
  });
});
