import { createHash } from "node:crypto";
import { canonicalStringify } from "./canonical.js";
import type { Hash } from "./core.js";
import { normalizeTypeShape, type TypeShape } from "./shape.js";
import type { Snapshot } from "./snapshot.js";

/** Hex characters kept from the SHA-256 digest (128 bits). */
export const HASH_LENGTH = 32;

/**
 * SHA-256 of `content`, truncated to {@link HASH_LENGTH} lowercase hex characters.
 * Strings are hashed as UTF-8. Uses Node's built-in `crypto`: no native addons,
 * identical results on every platform.
 */
export function hashContent(content: string | Uint8Array): Hash {
  return createHash("sha256").update(content).digest("hex").slice(0, HASH_LENGTH);
}

/** Hash of the canonical JSON of `value` (key order never matters). */
export function hashValue(value: unknown): Hash {
  return hashContent(canonicalStringify(value));
}

/**
 * Content hash of a snapshot: every field except `meta` (provenance such as
 * commit and generation time) and `contentHash` itself.
 */
export function computeSnapshotContentHash(snapshot: Snapshot): Hash {
  const { meta: _meta, contentHash: _contentHash, ...content } = snapshot;
  return hashValue(content);
}

/**
 * Structural hash of a type: normalized (field/member order independent) and
 * ignoring descriptions, so only changes that affect the shape alter the hash.
 */
export function computeShapeHash(shape: TypeShape): Hash {
  return hashValue(normalizeTypeShape(shape, { structural: true }));
}
