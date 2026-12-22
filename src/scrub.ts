/*
 * Privacy pipeline pieces: the hide placeholder, scrub-by-default of
 * secret-shaped keys/values inside structured I/O, and the fail-closed
 * customer redact hook. Applied by the serializer, content attributes only.
 */

/** Placeholder written in place of hidden content (hide switches). */
export const HIDDEN_PLACEHOLDER = "[hidden]";

/** Placeholder written when the customer's redact hook throws — fail-closed, never the raw value. */
export const REDACTION_FAILED_PLACEHOLDER = "[redaction hook failed — value withheld]";

/** Secret-shaped key patterns scrubbed by default inside structured I/O. */
export const SECRET_KEY_PATTERNS: readonly RegExp[] = [
  /password/i,
  /api[._-]?key/i,
  /secret/i,
  /token/i,
  /authorization/i,
  /cookie/i,
  /jwt/i,
  /ssn/i,
  /credit[._-]?card/i,
];

/** Secret-shaped value pattern (Glassray/Stripe-style `sk_…` keys) — scrubbed regardless of key. */
export const SECRET_VALUE_PATTERN = /\bsk_[a-zA-Z0-9]+/;

/** Written in place of anything nested past the depth limit. */
export const MAX_DEPTH_PLACEHOLDER = "[max depth]";

/** Depth limit for plain data: only a guard against overflowing the stack. */
const MAX_DATA_DEPTH = 100;

/** Depth limit for a value too costly to walk in full (see `walkSize`). */
const MAX_COSTLY_DEPTH = 8;

/** Most entries a full walk may visit before `MAX_COSTLY_DEPTH` applies. */
const MAX_WALK_ENTRIES = 1_000_000;

/** What raw bytes are sent as: one JSON key per byte would be about ten times their size. */
export const binaryPlaceholder = (bytes: Uint8Array): string => `[binary ${bytes.byteLength} bytes]`;

/**
 * How many entries a full walk of `value` would visit. An object reached by
 * several paths counts once per path, as the walks copy it each time, but is
 * measured once, so this stays cheap when the walk itself would be exponential.
 * Infinite for a value that refers back to itself or is nested too deep.
 */
const walkSize = (value: unknown, depth: number, path: Set<object>, sizes: Map<object, number>): number => {
  if (typeof value !== "object" || value === null || value instanceof Uint8Array) return 1;
  const known = sizes.get(value);
  if (known !== undefined) return known;
  if (path.has(value) || depth >= MAX_DATA_DEPTH) return Infinity;
  path.add(value);
  let size = 1;
  for (const v of Object.values(value)) {
    size += walkSize(v, depth + 1, path, sizes);
    if (size > MAX_WALK_ENTRIES) return Infinity;
  }
  path.delete(value);
  sizes.set(value, size);
  return size;
};

/** How deep to walk `value` when scrubbing and serializing it. Never throws. */
export const depthLimit = (value: unknown): number => {
  try {
    return walkSize(value, 0, new Set(), new Map()) > MAX_WALK_ENTRIES ? MAX_COSTLY_DEPTH : MAX_DATA_DEPTH;
  } catch {
    return MAX_COSTLY_DEPTH;
  }
};

/** The replacement written where a secret was found, naming the matched key. */
const scrubPlaceholder = (key: string): string => `[scrubbed: matched '${key}']`;

/** True when an object key matches one of the secret-shaped patterns. */
const isSecretKey = (key: string): boolean => SECRET_KEY_PATTERNS.some((re) => re.test(key));

/** Recursive scrub walk — copies containers, never mutates the input. */
const scrubWalk = (
  value: unknown,
  keyHint: string,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): unknown => {
  if (typeof value === "string") {
    return SECRET_VALUE_PATTERN.test(value) ? scrubPlaceholder(keyHint) : value;
  }
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Uint8Array) return binaryPlaceholder(value);
  // A Date has no entries to copy: the serializer writes it as text.
  if (value instanceof Date) return value;
  if (seen.has(value)) return "[circular]";
  // Never hand back the raw value here: whatever is below was not scrubbed.
  if (depth >= maxDepth) return MAX_DEPTH_PLACEHOLDER;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => scrubWalk(v, keyHint, depth + 1, maxDepth, seen));
    const out: Record<string, unknown> = {};
    // An Error's name and message are not among its entries either.
    if (value instanceof Error) {
      out.name = value.name;
      out.message = scrubWalk(value.message, keyHint, depth + 1, maxDepth, seen);
    }
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSecretKey(k) ? scrubPlaceholder(k) : scrubWalk(v, k, depth + 1, maxDepth, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
};

/**
 * Scrub-by-default: deep-copy `value`, replacing entries under secret-shaped
 * keys and `sk_…`-shaped string values with `[scrubbed: matched '<key>']`.
 * Cycle-safe and depth-limited; never mutates the original.
 */
export const scrubValue = (value: unknown, attrKey: string): unknown =>
  scrubWalk(value, attrKey, 0, depthLimit(value), new WeakSet());

/**
 * Apply the customer's redact hook to a content attribute — fail-closed: if
 * the hook throws, the value is withheld (placeholder), never sent raw.
 */
export const applyRedact = (
  redact: ((attrKey: string, value: unknown) => unknown) | undefined,
  attrKey: string,
  value: unknown,
): unknown => {
  if (!redact) return value;
  try {
    return redact(attrKey, value);
  } catch {
    return REDACTION_FAILED_PLACEHOLDER;
  }
};
