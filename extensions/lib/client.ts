// Low-level LinkedIn API, image, document, and crypto helpers shared by the behavior.

/** Logger subset expected by LinkedIn API helpers. */
export interface ClientLogger {
  info: (msg: string, props?: Record<string, unknown>) => void;
  warning: (msg: string, props?: Record<string, unknown>) => void;
}

/** Optional timing overrides injected by callers or tests. */
export interface ClientTiming {
  pollIntervalMs?: number;
  retryDelayMs?: number;
}

/** Credentials and version used for versioned LinkedIn REST API calls. */
export interface LinkedInRestConfig {
  accessToken: string;
  apiVersion: string;
}

/** Response body returned by LinkedIn's OpenID userinfo endpoint. */
export interface UserinfoResponse {
  sub?: string;
  name?: string;
}

/** Response body returned by LinkedIn's OAuth token introspection endpoint. */
export interface IntrospectResponse {
  active?: boolean;
  scope?: string;
  expires_at?: number;
}

/** Response body returned by GET /rest/posts/{urn}. */
export interface LinkedInPostResponse {
  id?: string;
  author?: string;
  commentary?: string;
  visibility?: string;
  lifecycleState?: string;
  createdAt?: number;
  reshareContext?: {
    parent?: string;
  };
  content?: {
    media?: {
      id?: string;
      title?: string;
    };
    multiImage?: {
      images?: { id?: string; altText?: string }[];
    };
    article?: {
      source?: string;
      thumbnail?: string;
      title?: string;
      description?: string;
    };
    poll?: {
      question?: string;
      options?: { text?: string }[];
      settings?: { duration?: string };
    };
  };
}

/** Response body returned by POST /rest/{images|documents}?action=initializeUpload. */
interface AssetInitResponse {
  value?: {
    uploadUrl?: unknown;
    image?: unknown;
    document?: unknown;
  };
}

/** Response body returned by GET /rest/{images|documents}/{urn}. */
interface AssetStatusResponse {
  status?: string;
}

/** Supported image formats accepted by LinkedIn's Images API. */
export type ImageFormat = "png" | "jpeg" | "gif";

/** Supported document formats accepted by LinkedIn's Documents API. */
export type DocumentFormat = "pdf" | "ppt" | "pptx" | "doc" | "docx";

/** Pixel dimensions extracted from an image header. */
export interface ImageDimensions {
  width: number;
  height: number;
}

/** Maximum raw image size accepted locally before upload (20 MiB). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Maximum document size accepted by LinkedIn's Documents API (100 MB). */
export const MAX_DOCUMENT_BYTES = 100_000_000;

/** LinkedIn's documented pixel-count ceiling (images must have fewer pixels). */
export const MAX_IMAGE_PIXELS = 36_152_320;

/** LinkedIn's documented animated GIF frame limit. */
export const MAX_GIF_FRAMES = 250;

/** MIME types for the image formats LinkedIn accepts. */
export const IMAGE_MIME_TYPES: Record<ImageFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
};

/** MIME types for the document formats LinkedIn accepts. */
export const DOCUMENT_MIME_TYPES: Record<DocumentFormat, string> = {
  pdf: "application/pdf",
  ppt: "application/vnd.ms-powerpoint",
  pptx:
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  docx:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_RETRY_DELAY_MS = 500;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cancels an unconsumed response body so connections do not leak. */
export async function cancelBody(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {
    // Body was already consumed or locked.
  }
}

/** Parses a JSON response body, turning non-JSON gateway errors into clear messages. */
export async function parseJson<T>(resp: Response, label: string): Promise<T> {
  const text = await resp.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    const snippet = text.slice(0, 200).replace(/\s+/g, " ").trim();
    throw new Error(
      `${label} returned invalid JSON (HTTP ${resp.status})${
        snippet ? `: ${snippet}` : ""
      }`,
    );
  }
}

/** Builds an error message with actionable hints for common LinkedIn API failures. */
export function formatLinkedInError(
  prefix: string,
  status: number,
  body: string,
  headers?: Headers,
  extraHint?: string,
): string {
  const hints: string[] = [];
  if (status === 426 || body.includes("NONEXISTENT_VERSION")) {
    hints.push(
      "LinkedIn retired this apiVersion; update apiVersion in globalArguments to a recent YYYYMM",
    );
  } else if (status === 429) {
    const retryAfter = headers?.get("retry-after")?.trim();
    hints.push(
      retryAfter
        ? `rate limited by LinkedIn (Retry-After: ${retryAfter})`
        : "rate limited by LinkedIn; wait before retrying",
    );
  } else if (status === 401) {
    hints.push(
      "access token is invalid or expired; renew it and run checkTokenExpiry",
    );
  }
  if (extraHint) hints.push(extraHint);
  const suffix = hints.length ? ` -- ${hints.join("; ")}` : "";
  return `${prefix} (HTTP ${status}): ${body}${suffix}`;
}

/** Parses an RFC 9110 Retry-After header (delta-seconds or HTTP-date) into ms. */
export function parseRetryAfterMs(
  header: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return seconds * 1_000;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp) && timestamp > nowMs) {
    return timestamp - nowMs;
  }
  return undefined;
}

/**
 * Fetches an idempotent or read-only endpoint, retrying transient HTTP 429/503
 * responses with bounded backoff. Never use this for non-idempotent POSTs.
 */
export async function fetchIdempotent(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxRetries = 2,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
): Promise<Response> {
  for (let attempt = 0;; attempt++) {
    const resp = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (
      (resp.status !== 429 && resp.status !== 503) || attempt >= maxRetries
    ) {
      return resp;
    }
    const retryAfterHeader = resp.headers.get("retry-after");
    await cancelBody(resp);
    let delayMs = retryDelayMs * (attempt + 1);
    if (retryDelayMs > 0) {
      const parsedMs = parseRetryAfterMs(retryAfterHeader);
      if (parsedMs !== undefined) {
        delayMs = Math.min(parsedMs, 5_000);
      }
    }
    await sleep(delayMs);
  }
}

/** Verifies an upload URL is HTTPS on a linkedin.com host before sending a bearer token. */
export function isTrustedLinkedInUploadUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" &&
      (url.hostname === "linkedin.com" ||
        url.hostname.endsWith(".linkedin.com"));
  } catch {
    return false;
  }
}

/** Decodes a base64 string into raw bytes without relying on Node/Deno-specific APIs. */
export function base64ToBytes(
  base64: string,
  fieldName = "imageBase64",
): Uint8Array<ArrayBuffer> {
  const cleaned = base64.replace(/\s+/g, "");
  if (!cleaned) {
    throw new Error(`${fieldName} is empty; nothing was sent`);
  }
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    throw new Error(`${fieldName} is not valid base64; nothing was sent`);
  }
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Computes a lowercase hex SHA-256 digest for bytes or UTF-8 text. */
export async function sha256Hex(
  input: string | Uint8Array<ArrayBuffer>,
): Promise<string> {
  const bytes = typeof input === "string"
    ? new TextEncoder().encode(input)
    : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The image type LinkedIn accepts, judged by the file's first bytes. */
export function imageType(bytes: Uint8Array): ImageFormat | undefined {
  const starts = (...magic: number[]) =>
    bytes.length >= magic.length &&
    magic.every((byte, i) => bytes[i] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "gif";
  return undefined;
}

/**
 * The document type LinkedIn accepts (PDF, PPT, PPTX, DOC, DOCX), judged by
 * file magic bytes and (for OOXML/OLE2 containers) optional path or zip markers.
 */
export function documentType(
  bytes: Uint8Array,
  path?: string,
): DocumentFormat | undefined {
  const starts = (...magic: number[]) =>
    bytes.length >= magic.length &&
    magic.every((byte, i) => bytes[i] === byte);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "pdf";
  const lowerPath = path?.toLowerCase() ?? "";
  // OOXML ZIP container (.pptx / .docx)
  if (starts(0x50, 0x4b, 0x03, 0x04)) {
    if (lowerPath.endsWith(".pptx")) return "pptx";
    if (lowerPath.endsWith(".docx")) return "docx";
    const decoder = new TextDecoder("latin1");
    const head = decoder.decode(
      bytes.subarray(0, Math.min(bytes.length, 65_536)),
    );
    const tail = bytes.length > 65_536
      ? decoder.decode(bytes.subarray(Math.max(0, bytes.length - 65_536)))
      : "";
    if (head.includes("ppt/") || tail.includes("ppt/")) return "pptx";
    if (head.includes("word/") || tail.includes("word/")) return "docx";
    return undefined;
  }
  // Legacy OLE2 Compound File Binary (.ppt / .doc)
  if (starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) {
    if (lowerPath.endsWith(".ppt")) return "ppt";
    if (lowerPath.endsWith(".doc")) return "doc";
    return "doc";
  }
  return undefined;
}

/**
 * Extracts pixel width and height from PNG, GIF, or JPEG headers without
 * external dependencies. Returns undefined if the buffer is too short to carry
 * a dimension header (e.g. minimal magic-byte fixtures).
 */
export function imageDimensions(
  bytes: Uint8Array,
  format: ImageFormat,
): ImageDimensions | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === "png") {
    if (bytes.length < 24) return undefined;
    return {
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
    };
  }
  if (format === "gif") {
    if (bytes.length < 10) return undefined;
    return {
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
    };
  }
  // JPEG: scan marker segments until an SOF frame header is found.
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset++];
    // Standalone markers with no payload length.
    if (
      marker === 0x00 || marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd9)
    ) {
      continue;
    }
    if (offset + 2 > bytes.length) return undefined;
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) return undefined;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && length >= 7) {
      return {
        height: view.getUint16(offset + 3, false),
        width: view.getUint16(offset + 5, false),
      };
    }
    offset += length;
  }
  return undefined;
}

/**
 * Counts image frames (Image Descriptor blocks) in a GIF87a/89a buffer.
 * Returns 0 if the buffer is too short to hold a full GIF structure.
 */
export function gifFrameCount(bytes: Uint8Array): number {
  if (bytes.length < 13 || imageType(bytes) !== "gif") return 0;
  let offset = 13;
  // Skip Global Color Table if present.
  if ((bytes[10] & 0x80) !== 0) {
    offset += 3 * (1 << ((bytes[10] & 0x07) + 1));
  }
  const skipSubBlocks = () => {
    while (offset < bytes.length) {
      const size = bytes[offset++];
      if (size === 0) break;
      offset += size;
    }
  };
  let frames = 0;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) break; // Trailer
    if (block === 0x2c) {
      // Image Descriptor (9 bytes follow introducer)
      if (offset + 9 > bytes.length) break;
      const packed = bytes[offset + 8];
      offset += 9;
      if ((packed & 0x80) !== 0) {
        offset += 3 * (1 << ((packed & 0x07) + 1));
      }
      if (offset >= bytes.length) break;
      offset++; // LZW minimum code size
      skipSubBlocks();
      frames++;
    } else if (block === 0x21) {
      // Extension block (1 label byte + sub-blocks)
      if (offset >= bytes.length) break;
      offset++;
      skipSubBlocks();
    } else {
      break;
    }
  }
  return frames;
}

/** Builds headers required by LinkedIn's versioned REST APIs. */
export function restHeaders(
  config: LinkedInRestConfig,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "Authorization": `Bearer ${config.accessToken}`,
    "Linkedin-Version": config.apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
    ...extra,
  };
}

/** Calls LinkedIn's OAuth 2.0 token introspection endpoint. */
export function introspectToken(
  accessToken: string,
  clientId: string,
  clientSecret: string,
  timeoutMs = 15_000,
  maxRetries = 2,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
): Promise<Response> {
  return fetchIdempotent(
    "https://www.linkedin.com/oauth/v2/introspectToken",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: accessToken,
      }),
    },
    timeoutMs,
    maxRetries,
    retryDelayMs,
  );
}

/**
 * Runs an async mapper over items with bounded concurrency, preserving order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let cursor = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Shared 3-step upload flow for LinkedIn's Images and Documents APIs. */
async function uploadAsset(
  kind: "image" | "document",
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
  authorUrn: string,
  config: LinkedInRestConfig,
  logger: ClientLogger,
  timing?: ClientTiming,
): Promise<string> {
  const endpoint = kind === "image" ? "images" : "documents";
  const label = kind === "image" ? "image" : "document";
  const retryDelayMs = timing?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const pollIntervalMs = timing?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const uploadTimeoutMs = kind === "document" ? 60_000 : 30_000;
  const maxAttempts = kind === "document" ? 15 : 10;

  const initResp = await fetchIdempotent(
    `https://api.linkedin.com/rest/${endpoint}?action=initializeUpload`,
    {
      method: "POST",
      headers: restHeaders(config, { "Content-Type": "application/json" }),
      body: JSON.stringify({ initializeUploadRequest: { owner: authorUrn } }),
    },
    20_000,
    2,
    retryDelayMs,
  );
  if (!initResp.ok) {
    throw new Error(
      formatLinkedInError(
        `LinkedIn ${label} init error`,
        initResp.status,
        await initResp.text(),
        initResp.headers,
      ),
    );
  }
  const initJson = await parseJson<AssetInitResponse>(
    initResp,
    `LinkedIn ${label} init`,
  );
  const uploadUrl: unknown = initJson?.value?.uploadUrl;
  const assetUrn: unknown = kind === "image"
    ? initJson?.value?.image
    : initJson?.value?.document;
  if (typeof uploadUrl !== "string" || typeof assetUrn !== "string") {
    throw new Error(
      `LinkedIn ${label} init returned no upload URL or ${label} URN; nothing was posted`,
    );
  }
  if (!isTrustedLinkedInUploadUrl(uploadUrl)) {
    throw new Error(
      `LinkedIn ${label} init returned an unexpected upload URL host; refusing to send token`,
    );
  }

  const uploadResp = await fetchIdempotent(
    uploadUrl,
    {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${config.accessToken}`,
        "Content-Type": contentType,
      },
      body: bytes,
    },
    uploadTimeoutMs,
    2,
    retryDelayMs,
  );
  if (!uploadResp.ok) {
    throw new Error(
      formatLinkedInError(
        `LinkedIn ${label} upload error`,
        uploadResp.status,
        await uploadResp.text(),
        uploadResp.headers,
      ),
    );
  }
  await cancelBody(uploadResp);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const statusResp = await fetch(
      `https://api.linkedin.com/rest/${endpoint}/${
        encodeURIComponent(assetUrn)
      }`,
      {
        headers: restHeaders(config),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (statusResp.ok) {
      const statusJson = await parseJson<AssetStatusResponse>(
        statusResp,
        `LinkedIn ${label} status`,
      );
      if (statusJson.status === "AVAILABLE") return assetUrn;
      if (statusJson.status === "PROCESSING_FAILED") {
        throw new Error(`LinkedIn could not process the ${label} ${assetUrn}`);
      }
    } else {
      await cancelBody(statusResp);
      if (statusResp.status === 401 || statusResp.status === 403) {
        logger.warning(
          "{label} status check answered HTTP {status}; skipping remaining polls for {assetUrn}",
          { label, status: statusResp.status, assetUrn },
        );
        return assetUrn;
      }
    }
    if (attempt < maxAttempts - 1) {
      await sleep(pollIntervalMs);
    }
  }
  logger.warning(
    "{label} {assetUrn} was not confirmed AVAILABLE, posting anyway",
    { label, assetUrn },
  );
  return assetUrn;
}

/**
 * Uploads an image via LinkedIn's versioned Images API and returns its URN.
 */
export function uploadImage(
  imageBytes: Uint8Array<ArrayBuffer>,
  format: ImageFormat,
  authorUrn: string,
  config: LinkedInRestConfig,
  logger: ClientLogger,
  timing?: ClientTiming,
): Promise<string> {
  return uploadAsset(
    "image",
    imageBytes,
    IMAGE_MIME_TYPES[format],
    authorUrn,
    config,
    logger,
    timing,
  );
}

/**
 * Uploads a PDF, PPT, PPTX, DOC, or DOCX file via LinkedIn's versioned
 * Documents API and returns its `urn:li:document:...` URN.
 */
export function uploadDocument(
  documentBytes: Uint8Array<ArrayBuffer>,
  format: DocumentFormat,
  authorUrn: string,
  config: LinkedInRestConfig,
  logger: ClientLogger,
  timing?: ClientTiming,
): Promise<string> {
  return uploadAsset(
    "document",
    documentBytes,
    DOCUMENT_MIME_TYPES[format],
    authorUrn,
    config,
    logger,
    timing,
  );
}

/**
 * Anonymous check of a post's public page. LinkedIn's authenticated read-back needs a partner-only
 * scope, so this is the verification that works with a self-serve app. The request identifies
 * itself honestly and makes no attempt to get past bot checks: anything other than a clear
 * 200 or 404/410 means "cannot tell", not "missing".
 */
export async function publicPostStatus(
  urn: string,
  fetcher: typeof fetch = fetch,
): Promise<"reachable" | "missing" | "unavailable"> {
  try {
    const response = await fetcher(
      `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}/`,
      {
        headers: {
          "User-Agent":
            "swamp-linkedin/1.0 (+https://github.com/gklijs/linkedin-swamp)",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
      },
    );
    await cancelBody(response);
    if (response.status === 200) {
      // A post that cannot be shown is redirected elsewhere (sign-up, login,
      // bot check) with a 200, so only a post address counts.
      return /^\/(feed\/update|posts)\//.test(
          new URL(response.url || "https://www.linkedin.com").pathname,
        )
        ? "reachable"
        : "unavailable";
    }
    if (response.status === 404 || response.status === 410) return "missing";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}
