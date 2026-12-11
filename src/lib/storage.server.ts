/**
 * Object storage for private ID card images and routine/result PDFs —
 * server-only.
 *
 * Contract (shared with the other registration streams):
 * - Uploads are validated before storage by content type: ID images
 *   JPEG/PNG/WebP only, magic-byte checked against the declared type,
 *   1 byte .. 5 MiB; routine/result PDFs `application/pdf` only,
 *   `%PDF` magic checked, 1 byte .. 30 MiB (callers enforce tighter
 *   caps). See `validateUpload`.
 * - Only the storage key, byte size and SHA-256 hex are persisted in the
 *   database (see migrations/0002_registration.sql, id_documents). Image
 *   bytes, base64 and signed URLs are NEVER logged or stored in the DB.
 * - Production storage is Cloudflare R2 via its S3-compatible HTTP API
 *   (SigV4 signed requests, no extra dependency), or Supabase Storage
 *   via its raw Storage REST API (no SDK, no extra dependency) when
 *   `STORAGE_DRIVER=supabase`. The local adapter exists for
 *   development only and is refused in production.
 *
 * Supabase auth rule (verified against the official Supabase API-keys
 * docs, 2026-11-28): the new secret key (`sb_secret_...`) is an opaque
 * string, NOT a JWT. It maps to the `service_role` Postgres role and
 * bypasses RLS, server-only. Send it on the `apikey` header ONLY —
 * NEVER as `Authorization: Bearer` (a non-JWT key cannot be verified
 * as a JWT, so any such attempt fails). Our server-side Storage calls
 * carry no user session, so NO `Authorization` header is sent at all
 * on Supabase Storage calls — `apikey` only. Legacy JWT
 * (`eyJ...`) service_role keys are rejected at construction.
 * The key is never logged, even partially.
 */
import { createHash, createHmac } from "node:crypto";
import { STORAGE_FETCH_TIMEOUT_MS, fetchWithTimeout } from "./workers-compat.ts";
import { isProductionEnvironment } from "./health.server.ts";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export interface StorageAdapter {
  put(
    key: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<{ key: string; byteSize: number; sha256Hex: string }>;
  /**
   * Read one object's bytes (server-side only). Used by the authenticated
   * ID-image streaming path for drivers that cannot mint a signed URL
   * (the local driver). Never expose the returned bytes to an
   * unauthenticated caller — the caller must have done the admin check +
   * audit row first (see `getIdImageBytesImpl` in `@/lib/admin/review.server`).
   */
  get(key: string): Promise<{ body: Uint8Array; contentType: string }>;
  getSignedUrl(key: string, expiresInSeconds?: number): Promise<string | null>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

/** Signed-URL / streaming-view lifetime for ID images: 15 minutes. */
export const ID_IMAGE_URL_TTL_SECONDS = 900;

/** Maximum ID image size: 5 MiB (matches the id_documents.byte_size CHECK). */
export const MAX_ID_IMAGE_BYTES = 5 * 1024 * 1024;

export const ALLOWED_ID_IMAGE_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
export type AllowedIdImageContentType =
  (typeof ALLOWED_ID_IMAGE_CONTENT_TYPES)[number];

const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Detect an image type from its magic bytes, or null when unrecognised. */
export function detectImageContentType(
  body: Uint8Array,
): AllowedIdImageContentType | null {
  const startsWith = (magic: readonly number[]): boolean =>
    magic.every((byte, i) => body[i] === byte);
  if (startsWith(JPEG_MAGIC)) return "image/jpeg";
  if (startsWith(PNG_MAGIC)) return "image/png";
  // WebP: "RIFF" + 4-byte size + "WEBP".
  if (
    body.length >= 12 &&
    body[0] === 0x52 && body[1] === 0x49 && body[2] === 0x46 && body[3] === 0x46 &&
    body[8] === 0x57 && body[9] === 0x45 && body[10] === 0x42 && body[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * Validate an ID image upload. Throws on empty/oversize bodies, disallowed
 * content types, or magic bytes that do not match the declared type (e.g. a
 * renamed executable). Call before any storage write.
 */
export function validateIdImage(body: Uint8Array, contentType: string): void {
  if (body.byteLength === 0) {
    throw new Error("ID image is empty");
  }
  if (body.byteLength > MAX_ID_IMAGE_BYTES) {
    throw new Error(
      `ID image exceeds the ${MAX_ID_IMAGE_BYTES} byte limit`,
    );
  }
  if (
    !(ALLOWED_ID_IMAGE_CONTENT_TYPES as readonly string[]).includes(contentType)
  ) {
    throw new Error(`Unsupported ID image content type: ${contentType}`);
  }
  const detected = detectImageContentType(body);
  if (detected === null) {
    throw new Error("ID image content does not match a known image format");
  }
  if (detected !== contentType) {
    throw new Error(
      `ID image content type mismatch: declared ${contentType}, detected ${detected}`,
    );
  }
}

export function sha256Hex(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

// ---------------------------------------------------------------------------
// PDF uploads (routine + result PDFs — the only non-image content storage
// accepts). The generic `put` below validates by content type, so a PDF
// must never be forced through the ID-image validator (that rejected
// `application/pdf` and broke routine/result upload end to end).
// ---------------------------------------------------------------------------

/** The only non-image content type storage accepts: routine/result PDFs. */
export const PDF_CONTENT_TYPE = "application/pdf" as const;

/**
 * Maximum PDF size: 30 MiB — the largest caller cap (results 30 MiB,
 * routine 20 MiB). Callers enforce their own tighter limits; the
 * storage-level cap only guards against unbounded uploads.
 */
export const MAX_PDF_BYTES = 30 * 1024 * 1024;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // "%PDF"

/** Detect a PDF from its magic bytes, or null when unrecognised. */
export function detectPdfContentType(
  body: Uint8Array,
): "application/pdf" | null {
  const startsWith = PDF_MAGIC.every((byte, i) => body[i] === byte);
  return startsWith ? PDF_CONTENT_TYPE : null;
}

/**
 * Validate a routine/result PDF upload. Throws on empty/oversize bodies,
 * a non-PDF content type, or magic bytes that are not `%PDF` (e.g. a
 * renamed executable).
 */
export function validatePdf(body: Uint8Array, contentType: string): void {
  if (body.byteLength === 0) {
    throw new Error("PDF is empty");
  }
  if (body.byteLength > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds the ${MAX_PDF_BYTES} byte limit`);
  }
  if (contentType !== PDF_CONTENT_TYPE) {
    throw new Error(`Unsupported PDF content type: ${contentType}`);
  }
  if (detectPdfContentType(body) === null) {
    throw new Error("PDF content does not match the PDF format");
  }
}

/**
 * Validate any storage upload by content type: ID images (JPEG/PNG/WebP)
 * via `validateIdImage`, routine/result PDFs via `validatePdf`. Anything
 * else is rejected. Callers (registration, routine upload, result upload)
 * pick the content type; the adapter never guesses the kind from the key.
 */
export function validateUpload(body: Uint8Array, contentType: string): void {
  if (contentType === PDF_CONTENT_TYPE) {
    validatePdf(body, contentType);
    return;
  }
  validateIdImage(body, contentType);
}

/** Detect a stored object's content type from its magic bytes (image or PDF). */
export function detectStoredContentType(
  body: Uint8Array,
): AllowedIdImageContentType | "application/pdf" | null {
  return detectImageContentType(body) ?? detectPdfContentType(body);
}

/**
 * Resolve a downloaded object's content type. A response header is only
 * trusted when it names a known type (image or PDF); otherwise the magic
 * bytes decide. Returns null when neither identifies a known format.
 */
export function resolveStoredContentType(
  headerType: string | null | undefined,
  body: Uint8Array,
): AllowedIdImageContentType | "application/pdf" | null {
  if (
    headerType === PDF_CONTENT_TYPE ||
    (ALLOWED_ID_IMAGE_CONTENT_TYPES as readonly string[]).includes(
      headerType ?? "",
    )
  ) {
    return headerType as AllowedIdImageContentType | "application/pdf";
  }
  return detectStoredContentType(body);
}

/** Reject keys that could escape the storage root (absolute, `..`, `\`). */
export function assertSafeStorageKey(key: string): void {
  if (!key || key.startsWith("/") || key.includes("\\")) {
    throw new Error("Invalid storage key");
  }
  for (const segment of key.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error("Invalid storage key");
    }
  }
}

// ---------------------------------------------------------------------------
// Local adapter (development only)
// ---------------------------------------------------------------------------

export const DEFAULT_LOCAL_STORAGE_ROOT = "./.data/id-images";

export class LocalStorageAdapter implements StorageAdapter {
  readonly root: string;

  constructor(root: string = DEFAULT_LOCAL_STORAGE_ROOT) {
    this.root = resolve(root);
  }

  private resolveKey(key: string): string {
    assertSafeStorageKey(key);
    const resolved = resolve(join(this.root, ...key.split("/")));
    if (resolved !== this.root && !resolved.startsWith(this.root + sep)) {
      throw new Error("Invalid storage key");
    }
    return resolved;
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<{ key: string; byteSize: number; sha256Hex: string }> {
    validateUpload(body, contentType);
    const path = this.resolveKey(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    return { key, byteSize: body.byteLength, sha256Hex: sha256Hex(body) };
  }

  async get(key: string): Promise<{ body: Uint8Array; contentType: string }> {
    const path = this.resolveKey(key);
    const body = await readFile(path);
    // Content type is re-derived from the magic bytes, never trusted from
    // the filename — the bytes on disk are the authority. Images and
    // routine/result PDFs are both recognised here.
    const contentType = detectStoredContentType(body);
    if (!contentType) {
      throw new Error("Stored content does not match a known image or PDF format");
    }
    return { body: new Uint8Array(body), contentType };
  }

  /**
   * Local files are private and have no signing mechanism, so there is no
   * URL to hand out. Callers must serve them through an authenticated
   * server route instead of linking directly.
   */
  async getSignedUrl(_key: string, _expiresInSeconds?: number): Promise<null> {
    return null;
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.resolveKey(key), fsConstants.F_OK);
      return true;
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// R2 adapter (S3-compatible HTTP API, SigV4 — no extra dependency)
// ---------------------------------------------------------------------------

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

const R2_REGION = "auto";
const R2_SERVICE = "s3";

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function sha256HexOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** `YYYYMMDDTHHMMSSZ` and `YYYYMMDD` for the given date (UTC). */
function amzDates(now: Date): { amzDate: string; dateStamp: string } {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const dateStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  return { amzDate, dateStamp };
}

export class R2StorageAdapter implements StorageAdapter {
  private readonly config: R2Config;
  private readonly endpoint: string;

  constructor(config: R2Config) {
    for (const [name, value] of Object.entries(config)) {
      if (!value?.trim()) {
        throw new Error(`R2 storage is not configured: ${name} is missing`);
      }
    }
    this.config = config;
    this.endpoint = `https://${config.accountId}.r2.cloudflarestorage.com`;
  }

  private objectUrl(key: string): string {
    assertSafeStorageKey(key);
    const encoded = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `${this.endpoint}/${this.config.bucket}/${encoded}`;
  }

  private signingKey(dateStamp: string): Buffer {
    const kDate = hmacSha256(`AWS4${this.config.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, R2_REGION);
    const kService = hmacSha256(kRegion, R2_SERVICE);
    return hmacSha256(kService, "aws4_request");
  }

  private authorizationHeader(
    method: string,
    url: URL,
    headers: Record<string, string>,
    payloadHash: string,
    now: Date,
  ): { authorization: string; amzDate: string } {
    const { amzDate, dateStamp } = amzDates(now);
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${headers[name].trim()}\n`)
      .join("");
    const canonicalRequest = [
      method,
      url.pathname,
      url.searchParams.toString(),
      canonicalHeaders,
      signedHeaderNames.join(";"),
      payloadHash,
    ].join("\n");
    const scope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256HexOf(canonicalRequest),
    ].join("\n");
    const signature = hmacSha256(this.signingKey(dateStamp), stringToSign).toString("hex");
    return {
      amzDate,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`,
    };
  }

  private async signedFetch(
    method: string,
    key: string,
    options: { body?: Uint8Array; contentType?: string } = {},
  ): Promise<Response> {
    const url = new URL(this.objectUrl(key));
    const payloadHash = options.body
      ? sha256Hex(options.body)
      : sha256HexOf("");
    const host = url.host;
    const headers: Record<string, string> = { host };
    if (options.contentType) headers["content-type"] = options.contentType;
    // Cache-Control on the PUT is stored as object metadata (S3 semantics),
    // so a later signed-URL GET returns `no-store, private` instead of
    // letting a proxy / browser cache a private ID image. The header is
    // part of the signed headers, so it is covered by the SigV4 signature.
    // GET/HEAD/DELETE carry no Cache-Control: it would be meaningless there.
    if (method === "PUT") headers["cache-control"] = "no-store, private";
    headers["x-amz-content-sha256"] = payloadHash;
    const { authorization, amzDate } = this.authorizationHeader(
      method,
      url,
      headers,
      payloadHash,
      new Date(),
    );
    headers["x-amz-date"] = amzDate;
    headers["authorization"] = authorization;
    // Hard timeout (Stream B): without one a hung R2 endpoint hangs the
    // invocation — Workers HTTP invocations have no wall-clock limit.
    return fetchWithTimeout(
      url,
      {
        method,
        headers,
        body: options.body as BodyInit | undefined,
      },
      STORAGE_FETCH_TIMEOUT_MS,
    );
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<{ key: string; byteSize: number; sha256Hex: string }> {
    validateUpload(body, contentType);
    const hash = sha256Hex(body);
    const res = await this.signedFetch("PUT", key, { body, contentType });
    if (!res.ok) {
      throw new Error(`R2 upload failed (HTTP ${res.status})`);
    }
    return { key, byteSize: body.byteLength, sha256Hex: hash };
  }

  async get(key: string): Promise<{ body: Uint8Array; contentType: string }> {
    const res = await this.signedFetch("GET", key);
    if (res.status === 404) {
      throw new Error(`R2 object not found: ${key}`);
    }
    if (!res.ok) {
      throw new Error(`R2 download failed (HTTP ${res.status})`);
    }
    const body = new Uint8Array(await res.arrayBuffer());
    const headerType = res.headers.get("content-type")?.split(";")[0]?.trim();
    const contentType = resolveStoredContentType(headerType, body);
    if (!contentType) {
      throw new Error("Stored content does not match a known image or PDF format");
    }
    return { body, contentType };
  }

  async getSignedUrl(key: string, expiresInSeconds = 900): Promise<string> {
    assertSafeStorageKey(key);
    const url = new URL(this.objectUrl(key));
    const now = new Date();
    const { amzDate, dateStamp } = amzDates(now);
    const scope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
    url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
    url.searchParams.set(
      "X-Amz-Credential",
      `${this.config.accessKeyId}/${scope}`,
    );
    url.searchParams.set("X-Amz-Date", amzDate);
    url.searchParams.set("X-Amz-Expires", String(expiresInSeconds));
    url.searchParams.set("X-Amz-SignedHeaders", "host");
    // Canonical query string must be sorted by parameter name.
    url.searchParams.sort();
    const canonicalRequest = [
      "GET",
      url.pathname,
      url.searchParams.toString(),
      `host:${url.host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256HexOf(canonicalRequest),
    ].join("\n");
    const signature = hmacSha256(this.signingKey(dateStamp), stringToSign).toString("hex");
    url.searchParams.set("X-Amz-Signature", signature);
    // The URL itself is never logged by this module.
    return url.toString();
  }

  async delete(key: string): Promise<void> {
    const res = await this.signedFetch("DELETE", key);
    if (!res.ok && res.status !== 404) {
      throw new Error(`R2 delete failed (HTTP ${res.status})`);
    }
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.signedFetch("HEAD", key);
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`R2 existence check failed (HTTP ${res.status})`);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Supabase Storage adapter (raw Storage REST API — no SDK, no extra dep)
// ---------------------------------------------------------------------------

export interface SupabaseConfig {
  url: string;
  secretKey: string;
  bucket: string;
}

/**
 * Supabase Storage adapter.
 *
 * Auth (see module doc comment): the new-format secret key
 * (`sb_secret_...`) is an opaque string, NOT a JWT, so it is sent on
 * the `apikey` header ONLY. NO `Authorization` header is ever sent on
 * Storage calls — there is no user session on these server-side calls,
 * and a Bearer token carrying a non-JWT key would fail JWT verification.
 * Legacy JWT (`eyJ...`) service_role keys are rejected at construction.
 */
/**
 * Read a Supabase error response body for diagnostics, truncated to a
 * short prefix. The body is a Supabase error JSON
 * ({statusCode, error, message, code}) — never a secret. Including it
 * is what makes a 400 diagnosable: without it the routine PDF upload
 * failed as a bare "Supabase upload failed (HTTP 400)" while the real
 * reason ("mime type application/pdf is not supported") was discarded.
 * Returns "" when the body cannot be read.
 */
async function supabaseErrorDetail(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim();
    return text ? `: ${text.slice(0, 300)}` : "";
  } catch {
    return "";
  }
}

export class SupabaseStorageAdapter implements StorageAdapter {
  private readonly config: SupabaseConfig;
  private readonly baseUrl: string;

  constructor(config: SupabaseConfig) {
    for (const [name, value] of Object.entries(config)) {
      if (!value?.trim()) {
        throw new Error(`Supabase storage is not configured: ${name} is missing`);
      }
    }
    // The new secret key is an opaque string starting with `sb_secret_`,
    // NOT a JWT. A legacy `eyJ...` JWT service_role key (or any other
    // non-`sb_secret_` value) must never be sent as a Bearer token, so
    // reject it here, at construction, instead of failing opaquely later.
    if (!config.secretKey.trim().startsWith("sb_secret_")) {
      throw new Error(
        "Supabase storage is not configured: SUPABASE_SECRET_KEY must be a new-format secret key starting with 'sb_secret_'; legacy JWT service_role keys are not accepted",
      );
    }
    this.config = {
      url: config.url.trim().replace(/\/+$/, ""),
      secretKey: config.secretKey.trim(),
      bucket: config.bucket.trim(),
    };
    this.baseUrl = `${this.config.url}/storage/v1`;
  }

  private objectUrl(key: string): string {
    assertSafeStorageKey(key);
    const encoded = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `${this.baseUrl}/object/${this.config.bucket}/${encoded}`;
  }

  private signUrl(key: string): string {
    assertSafeStorageKey(key);
    const encoded = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `${this.baseUrl}/object/sign/${this.config.bucket}/${encoded}`;
  }

  /**
   * The ONLY auth header on Supabase Storage calls: `apikey` carrying
   * the `sb_secret_...` key. NO `Authorization` header — see class doc.
   * The secret key value is never logged.
   */
  private async supabaseFetch(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
      apikey: this.config.secretKey,
    };
    // Hard timeout (same 30 s as the R2 adapter): without one a hung
    // Supabase endpoint hangs the invocation — Workers HTTP invocations
    // have no wall-clock limit.
    return fetchWithTimeout(url, { ...init, headers }, STORAGE_FETCH_TIMEOUT_MS);
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<{ key: string; byteSize: number; sha256Hex: string }> {
    validateUpload(body, contentType);
    const hash = sha256Hex(body);
    const res = await this.supabaseFetch(this.objectUrl(key), {
      method: "POST",
      headers: {
        "content-type": contentType,
        // Stored-object Cache-Control: the signed-URL GET for this object
        // must never be cached by a proxy / browser (the RPC's no-store
        // only covered the signing response, not the object fetch).
        "cache-control": "no-store, private",
        "x-upsert": "true",
      },
      body: body as BodyInit,
    });
    if (!res.ok) {
      throw new Error(
        `Supabase upload failed (HTTP ${res.status})${await supabaseErrorDetail(res)}`,
      );
    }
    return { key, byteSize: body.byteLength, sha256Hex: hash };
  }

  async get(key: string): Promise<{ body: Uint8Array; contentType: string }> {
    const res = await this.supabaseFetch(this.objectUrl(key), {
      method: "GET",
    });
    if (res.status === 404) {
      throw new Error(`Supabase object not found: ${key}`);
    }
    if (!res.ok) {
      throw new Error(
        `Supabase download failed (HTTP ${res.status})${await supabaseErrorDetail(res)}`,
      );
    }
    const body = new Uint8Array(await res.arrayBuffer());
    const headerType = res.headers.get("content-type")?.split(";")[0]?.trim();
    // Content type is re-derived from the magic bytes when the response
    // header is absent or untrusted — the bytes are the authority,
    // mirroring the R2 adapter.
    const contentType = resolveStoredContentType(headerType, body);
    if (!contentType) {
      throw new Error("Stored content does not match a known image or PDF format");
    }
    return { body, contentType };
  }

  async getSignedUrl(
    key: string,
    expiresInSeconds: number = ID_IMAGE_URL_TTL_SECONDS,
  ): Promise<string> {
    const res = await this.supabaseFetch(this.signUrl(key), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expiresIn: expiresInSeconds }),
    });
    if (!res.ok) {
      throw new Error(
        `Supabase signed URL failed (HTTP ${res.status})${await supabaseErrorDetail(res)}`,
      );
    }
    const data = (await res.json()) as { signedURL?: unknown };
    if (typeof data.signedURL !== "string" || !data.signedURL) {
      throw new Error("Supabase signed URL response did not contain a signedURL");
    }
    // The raw sign endpoint returns signedURL as a path WITHOUT the
    // /storage/v1 prefix ("/object/sign/<bucket>/<path>?token=...") —
    // the SDKs prepend their storage base URL (project URL +
    // /storage/v1). Prepending only the project URL produced a URL
    // missing /storage/v1, which Supabase rejects with
    // {"error":"requested path is invalid"} — so every signed ID-photo
    // link was broken for every viewer. Prepend this.baseUrl (project
    // URL + /storage/v1); tolerate a signedURL that already carries
    // the prefix (or is absolute).
    if (/^https?:\/\//i.test(data.signedURL)) {
      return data.signedURL;
    }
    if (data.signedURL.startsWith("/storage/v1/")) {
      return `${this.config.url}${data.signedURL}`;
    }
    return `${this.baseUrl}${data.signedURL}`;
  }

  async delete(key: string): Promise<void> {
    const res = await this.supabaseFetch(this.objectUrl(key), {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Supabase delete failed (HTTP ${res.status})`);
    }
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.supabaseFetch(this.objectUrl(key), {
      method: "HEAD",
    });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`Supabase existence check failed (HTTP ${res.status})`);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Factory (env-gated)
// ---------------------------------------------------------------------------

export type EnvLike = Record<string, string | undefined>;

export interface GetStorageOptions {
  /** Test/dev override for the local adapter root. Defaults to ./.data/id-images/. */
  localRoot?: string;
  /**
   * Test override for the production-build signal — see
   * `isProductionEnvironment` in `./health.server.ts`. Production code
   * never passes this.
   */
  prodBuild?: boolean;
}

/**
 * Resolve the storage adapter from the environment. Throws when unconfigured
 * so a missing bucket can never silently fall back to local files.
 *
 * - `STORAGE_DRIVER=r2` → R2 adapter; requires R2_ACCOUNT_ID,
 *   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME.
 * - `STORAGE_DRIVER=supabase` → Supabase Storage adapter; requires
 *   SUPABASE_URL, SUPABASE_SECRET_KEY (new-format `sb_secret_...` key
 *   only — legacy JWT service_role keys are rejected), and
 *   SUPABASE_STORAGE_BUCKET. Auth is `apikey`-header-only; no
 *   `Authorization` header is ever sent (see module doc comment).
 * - `STORAGE_DRIVER=local` → local adapter, only when NOT production.
 *   "Production" is the shared `isProductionEnvironment` predicate:
 *   `NODE_ENV=production` (set by `wrangler.jsonc` `[vars]` on deploy),
 *   or an unset `NODE_ENV` in a production build — so the local driver
 *   stays refused even if the deploy var is ever dropped.
 * - Anything else (including unset) → throws.
 */
export function getStorage(
  env: EnvLike = process.env,
  options: GetStorageOptions = {},
): StorageAdapter {
  const driver = env.STORAGE_DRIVER?.trim();
  if (driver === "r2") {
    return new R2StorageAdapter({
      accountId: env.R2_ACCOUNT_ID ?? "",
      accessKeyId: env.R2_ACCESS_KEY_ID ?? "",
      secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? "",
      bucket: env.R2_BUCKET_NAME ?? "",
    });
  }
  if (driver === "supabase") {
    return new SupabaseStorageAdapter({
      url: env.SUPABASE_URL ?? "",
      secretKey: env.SUPABASE_SECRET_KEY ?? "",
      bucket: env.SUPABASE_STORAGE_BUCKET ?? "",
    });
  }
  if (driver === "local") {
    if (isProductionEnvironment(env, options)) {
      throw new Error(
        "Local storage is not allowed in production: set STORAGE_DRIVER=supabase with SUPABASE_URL, SUPABASE_SECRET_KEY and SUPABASE_STORAGE_BUCKET",
      );
    }
    return new LocalStorageAdapter(
      options.localRoot ?? env.STORAGE_LOCAL_ROOT ?? DEFAULT_LOCAL_STORAGE_ROOT,
    );
  }
  throw new Error(
    "Storage is not configured: set STORAGE_DRIVER=r2 or STORAGE_DRIVER=supabase (production) or STORAGE_DRIVER=local (development only)",
  );
}

// ---------------------------------------------------------------------------
// Retention + purge (PROPOSED DEFAULT — owner approval required)
// ---------------------------------------------------------------------------

/**
 * ID-image retention window: 90 days after the FINAL decision
 * (approved / rejected / auto_verified).
 *
 * This is a PROPOSED DEFAULT, not an approved policy. The 90 days are
 * meant to cover the appeal window: a student whose application was
 * rejected can appeal while the card images are still available for a
 * second look, and an approved student's images remain available for
 * audit during the same period. After the window, `purgeExpiredIdImages`
 * deletes the image BYTES and the `id_documents` rows, and keeps the
 * decision, the reason, and the audit rows (accountability survives the
 * purge; the images do not).
 *
 * IMPLICATIONS — read before approving:
 * - Purging is IRREVERSIBLE: once the bytes are gone, a rejected
 *   application can never be re-examined from its original card images;
 *   the student would have to resubmit.
 * - `verification_failed` and still-open requests are NEVER purged by
 *   this function (a failed verification is not a final decision and the
 *   student may resubmit against the same images).
 * - NOTHING in this module runs a purge automatically. There is no cron,
 *   no import-time side effect, and no scheduled job. A purge runs only
 *   when an operator explicitly calls `purgeExpiredIdImages` (or a future
 *   admin action wired to it) AFTER the owner approves this window.
 * - The purge is best-effort per image: if deleting the bytes fails, the
 *   database row is kept so a later run retries it — a purge never
 *   orphans bytes by deleting the reference first.
 */
export const ID_IMAGE_RETENTION_DAYS = 90;

/** Statuses that count as a final decision for retention purposes. */
export const FINAL_DECISION_STATUSES = [
  "approved",
  "rejected",
  "auto_verified",
] as const;

/** Minimal DB port for the retention queries (same shape as elsewhere). */
export type RetentionDb = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

/** The purge cutoff for `now`: decisions older than this are purgeable. */
export function retentionCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - ID_IMAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

export interface PurgeableIdImage {
  storageKey: string;
  verificationRequestId: string;
  side: string;
  decidedAt: string | null;
}

export interface PurgeResult {
  cutoff: string;
  dryRun: boolean;
  purged: { verificationRequestId: string; storageKeys: string[] }[];
  failed: { storageKey: string; error: string }[];
}

/** List ID images whose final decision is older than the retention window. */
export async function findPurgeableIdImages(
  db: RetentionDb,
  options: { now?: Date } = {},
): Promise<PurgeableIdImage[]> {
  const cutoff = retentionCutoff(options.now);
  const rows = await db.query(
    `select d.storage_key, d.verification_request_id, d.side, vr.decided_at
     from id_documents d
     join verification_requests vr on vr.id = d.verification_request_id
     where vr.status in ('approved', 'rejected', 'auto_verified')
       and vr.decided_at < $1
     order by vr.decided_at asc`,
    [cutoff.toISOString()],
  );
  return rows.map((r) => ({
    storageKey: String(r.storage_key),
    verificationRequestId: String(r.verification_request_id),
    side: String(r.side),
    decidedAt:
      r.decided_at == null
        ? null
        : r.decided_at instanceof Date
          ? r.decided_at.toISOString()
          : String(r.decided_at),
  }));
}

/**
 * Purge expired ID images. For each purgeable image: delete the bytes from
 * storage first; only then delete the `id_documents` row. After a request's
 * images are all gone, write one `ID_IMAGES_PURGED` audit row (decision /
 * reason / earlier audit rows are untouched). With `dryRun: true` nothing
 * is deleted — the report lists what WOULD be purged.
 *
 * NEVER call this from a scheduler, a request handler, or module import.
 * It runs only on an explicit operator action, after the owner approves
 * the retention window above.
 */
export async function purgeExpiredIdImages(
  db: RetentionDb,
  storage: StorageAdapter,
  options: { now?: Date; dryRun?: boolean } = {},
): Promise<PurgeResult> {
  const cutoff = retentionCutoff(options.now);
  const candidates = await findPurgeableIdImages(db, options);
  const result: PurgeResult = {
    cutoff: cutoff.toISOString(),
    dryRun: options.dryRun ?? false,
    purged: [],
    failed: [],
  };
  if (result.dryRun) {
    const byRequest = new Map<string, string[]>();
    for (const c of candidates) {
      const keys = byRequest.get(c.verificationRequestId) ?? [];
      keys.push(c.storageKey);
      byRequest.set(c.verificationRequestId, keys);
    }
    result.purged = [...byRequest.entries()].map(
      ([verificationRequestId, storageKeys]) => ({ verificationRequestId, storageKeys }),
    );
    return result;
  }
  // Group by request so the audit row lands once per request.
  const byRequest = new Map<string, PurgeableIdImage[]>();
  for (const c of candidates) {
    const list = byRequest.get(c.verificationRequestId) ?? [];
    list.push(c);
    byRequest.set(c.verificationRequestId, list);
  }
  for (const [verificationRequestId, images] of byRequest) {
    const deletedKeys: string[] = [];
    for (const image of images) {
      try {
        await storage.delete(image.storageKey);
      } catch (err) {
        result.failed.push({
          storageKey: image.storageKey,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      // Bytes are gone — only now drop the reference, so a failed delete
      // is retried by the next run instead of orphaning bytes.
      await db.query(`delete from id_documents where storage_key = $1`, [
        image.storageKey,
      ]);
      deletedKeys.push(image.storageKey);
    }
    if (deletedKeys.length > 0) {
      await db.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values (null, 'ID_IMAGES_PURGED', null, 'verification_request', $1, $2::jsonb, now())`,
        [
          verificationRequestId,
          JSON.stringify({
            storage_keys: deletedKeys,
            retention_days: ID_IMAGE_RETENTION_DAYS,
            note: "Image bytes + id_documents rows purged after the retention window; decision, reason and audit rows kept.",
          }),
        ],
      );
      result.purged.push({ verificationRequestId, storageKeys: deletedKeys });
    }
  }
  return result;
}
