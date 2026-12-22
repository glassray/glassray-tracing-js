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

/** Depth limit for a value too costly to walk in full (see `isCostly`). */
const MAX_COSTLY_DEPTH = 8;

/** Most entries a full walk may visit before `MAX_COSTLY_DEPTH` applies. */
const MAX_WALK_ENTRIES = 1_000_000;

/** What raw bytes are sent as: one JSON key per byte would be about ten times their size. */
export const binaryPlaceholder = (bytes: Uint8Array): string => `[binary ${bytes.byteLength} bytes]`;

/**
 * Rehearse a full walk of `value`, down to `MAX_DATA_DEPTH`. True when it would
 * meet a reference back to an ancestor or visit more than `MAX_WALK_ENTRIES`.
 * Stops at that many entries, so it stays cheap when the walk itself would be
 * exponential (an object shared by many paths is copied once per path).
 */
const isCostly = (value: unknown, depth: number, path: Set<object>, count: { entries: number }): boolean => {
  if (++count.entries > MAX_WALK_ENTRIES) return true;
  if (typeof value !== "object" || value === null || value instanceof Uint8Array) return false;
  if (path.has(value)) return true;
  if (depth >= MAX_DATA_DEPTH) return false;
  path.add(value);
  for (const v of Object.values(value)) if (isCostly(v, depth + 1, path, count)) return true;
  path.delete(value);
  return false;
};

/** How deep to walk `value` when scrubbing and serializing it. Never throws. */
export const depthLimit = (value: unknown): number => {
  try {
    return isCostly(value, 0, new Set(), { entries: 0 }) ? MAX_COSTLY_DEPTH : MAX_DATA_DEPTH;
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
      out.name = scrubWalk(value.name, keyHint, depth + 1, maxDepth, seen);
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
