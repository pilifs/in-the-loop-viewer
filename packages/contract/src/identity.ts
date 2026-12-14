/**
 * Identity: how documents, snapshots and segments are named. Ported from Terminal-Value's
 * software-factory identity.mjs, with WebCrypto so it runs in Workers, Node and browsers alike.
 *
 * A snapshot id depends on the stream position, the adapter and compiler versions, the tenant
 * configuration and the content, and on no clock: an unchanged input gives the same id, and a new
 * adapter or compiler version gives a new one without a new upstream commit.
 */

const encoder = new TextEncoder();

/** JSON with object keys sorted at every level and no whitespace: equal values give equal bytes. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** How a published JSON document is written: compact, one trailing newline. */
export function serialize(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export async function sha256Hex(data: string | Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return toHex(new Uint8Array(digest));
}

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** The content address of a JSON value: sha256 of its canonical JSON. */
export async function contentHash(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}

export interface SnapshotIdentityInput {
  tenant: string;
  /** The stream position the snapshot was projected from (records lane high-water mark). */
  streamSeq: number;
  /** The tenant's source revision at that position. */
  sourceSha: string | null;
  epoch?: string | null;
  sourceAt?: string;
  adapter: { name: string; version: string };
  compiler: { version: string };
  tenantConfigSha256: string;
  /** Name → content hash of every document in the snapshot. */
  documents: Record<string, string>;
}

/** A snapshot id: "s1-" plus the first 16 hex digits of the identity hash. */
export async function snapshotId(input: SnapshotIdentityInput): Promise<string> {
  const contentSha256 = await contentHash(input.documents);
  const identity = canonicalJson({
    tenant: input.tenant,
    // Preserve the original fixture identity. A v2 descriptor binds the complete
    // frozen source and epoch. Publication generations belong only on pointers.
    ...(input.epoch ? { identityVersion: 2, epoch: input.epoch, sourceAt: input.sourceAt } : {}),
    streamSeq: input.streamSeq,
    sourceSha: input.sourceSha,
    adapter: input.adapter,
    compiler: input.compiler,
    tenantConfigSha256: input.tenantConfigSha256,
    contentSha256,
  });
  return `s1-${(await sha256Hex(identity)).slice(0, 16)}`;
}

/** HMAC-SHA256 over a message, hex encoded. Used to sign and verify ingest requests. */
export async function hmacHex(secret: string, message: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const msg = typeof message === 'string' ? encoder.encode(message) : message;
  const sig = await crypto.subtle.sign('HMAC', key, msg as Uint8Array<ArrayBuffer>);
  return toHex(new Uint8Array(sig));
}

/** Constant-time comparison of two hex strings. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
