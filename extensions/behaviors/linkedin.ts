// Publish, comment on, look up and delete LinkedIn posts as the authenticated
// member, and warn before the access token expires.
//
// Uses the versioned Posts API (/rest/posts). The self-serve "Share on LinkedIn"
// product (w_member_social scope) covers member-authored posts. Reading content
// back generally needs partner-level access, so checkPosts uses an
// anonymous request to the public post page instead.
//
// The access token comes from the 3-legged OAuth flow, lasts about 60 days and
// normally has no refresh token: run checkTokenExpiry on a schedule.
import { z } from "npm:zod@4.4.3";

const GlobalArgsSchema = z.object({
  accessToken: z.string().meta({ sensitive: true }).describe(
    "LinkedIn OAuth 2.0 access token for the member to post as (LinkedIn Developer app -> Auth tab -> 3-legged OAuth, 'Share on LinkedIn' product, w_member_social scope)",
  ),
  authorUrn: z.string().optional().describe(
    "Override for the member URN, e.g. 'urn:li:person:abc123'. Leave unset to auto-resolve from the token via the OpenID userinfo endpoint (requires openid+profile scope) -- only needed if that scope isn't granted on the token.",
  ),
  clientId: z.string().optional().describe(
    "LinkedIn app client ID -- used for token introspection by checkTokenExpiry and whoami, not required for publish.",
  ),
  clientSecret: z.string().optional().meta({ sensitive: true }).describe(
    "LinkedIn app client secret -- used for token introspection by checkTokenExpiry and whoami, not required for publish.",
  ),
  apiVersion: z.string().default("202611").describe(
    "Linkedin-Version header value (YYYYMM). LinkedIn's versioned REST APIs require this on every call and only keep roughly the last 12 months active -- if publish starts failing with HTTP 426 NONEXISTENT_VERSION, bump this to a more recent YYYYMM.",
  ),
}).strict();
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (spec: string, instance: string, data: unknown) => Promise<
    { name: string; spec: string; instance: string }
  >;
  readResource?: (
    instanceName: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
}

const MemberSchema = z.object({
  authorUrn: z.string(),
  // A hash, not the token itself.
  // swamp-quality-ignore credentials-sensitive-field
  tokenFingerprint: z.string().default("").describe(
    "SHA-256 of the token the URN was resolved with; a new token resolves again",
  ),
  resolvedAt: z.string(),
});

const PostResultSchema = z.object({
  text: z.string(),
  postUrn: z.string().default(""),
  postUrl: z.string().default(""),
  imageUrn: z.string().default("").describe(
    "URN of the attached image, if any (empty for text-only posts).",
  ),
  publishedAt: z.string(),
  verified: z.boolean().optional().describe(
    "Set by reconcileDelivery: whether the post was read back from LinkedIn",
  ),
});

const ListArgsSchema = z.object({
  postUrns: z.array(z.string()).min(1).describe(
    "Post URNs to look up, e.g. ['urn:li:share:1234567890']",
  ),
});
type ListArgs = z.infer<typeof ListArgsSchema>;

const ListResultSchema = z.object({
  posts: z.array(z.object({
    id: z.string(),
    commentary: z.string(),
    commentaryLength: z.number(),
    lifecycleState: z.string().default(""),
    createdAt: z.string().default(""),
  })),
  checkedAt: z.string(),
});

const WhoamiSchema = z.object({
  userinfoStatus: z.number(),
  name: z.string().default(""),
  introspectStatus: z.number().default(0).describe(
    "0 means introspection was skipped (no clientId/clientSecret configured)",
  ),
  tokenActive: z.boolean().optional(),
  scopes: z.array(z.string()).default([]),
  checkedAt: z.string(),
});

const CheckTokenExpiryArgsSchema = z.object({
  warnDays: z.number().int().min(1).default(7).describe(
    "Flag needsRenewal when the token expires within this many days.",
  ),
});
type CheckTokenExpiryArgs = z.infer<typeof CheckTokenExpiryArgsSchema>;

const TokenExpirySchema = z.object({
  active: z.boolean(),
  expiresAt: z.string().describe(
    "ISO timestamp, empty if introspection returned no expiry",
  ),
  daysRemaining: z.number().describe(
    "Whole days until expiry, negative once expired, -1 if unknown",
  ),
  needsRenewal: z.boolean().describe(
    "True when inactive, expiry unknown, or within warnDays",
  ),
  warnDays: z.number(),
  detail: z.string().describe(
    "Human-readable one-line summary, suitable as an alert body",
  ),
  checkedAt: z.string(),
});

/**
 * Data names are shared by all resources of a behavior, so a caller-chosen name
 * must not overwrite a delivery receipt or another internal record.
 */
const InstanceNameSchema = z.string().refine(
  (name) =>
    !/^(delivery|delivery_comment|deletion|restricted)-|^(member|whoami|tokenExpiry|list|postHealth|preview)$/
      .test(
        name,
      ),
  { message: "This name is reserved for the behavior's own records" },
);

const PublishArgsSchema = z.object({
  visibility: z.enum(["PUBLIC", "CONNECTIONS"]).default("PUBLIC").describe(
    "Who can see the post: everyone, or only your connections.",
  ),
  deliveryKey: z.string().regex(/^[a-zA-Z0-9-]+$/).optional(),
  text: z.string().min(1).max(3000).describe(
    "Plain-text post body, published as written. Reserved characters are escaped for you.",
  ),
  stripMarkdown: z.boolean().default(false).describe(
    "Remove markdown headings, emphasis and list markers first, e.g. for LLM drafts.",
  ),
  instanceName: InstanceNameSchema.refine(
    (name) => !name.startsWith("comment-"),
    { message: "Names starting with comment- belong to comment records" },
  ).optional().describe(
    "Resource instance name for the 'post' output (defaults to post-<deliveryKey>, else a timestamp-based name).",
  ),
  imagePath: z.string().optional().describe(
    "Path of a PNG, JPEG or GIF file to attach. Use this or imageBase64.",
  ),
  imageBase64: z.string().optional().describe(
    "Base64-encoded PNG, JPEG or GIF to attach, e.g. from file.contents().",
  ),
  imageAltText: z.string().max(1000).optional().describe(
    "Alt text for the attached image.",
  ),
}).refine((args) => !(args.imagePath && args.imageBase64), {
  message: "Provide imagePath or imageBase64, not both",
});
type PublishArgs = z.infer<typeof PublishArgsSchema>;

const DeleteArgsSchema = z.object({
  postUrn: z.string().describe(
    "The post URN to delete, e.g. 'urn:li:share:1234567890' -- this is the postUrn field returned by publish.",
  ),
});
type DeleteArgs = z.infer<typeof DeleteArgsSchema>;

const DeleteResultSchema = z.object({
  postUrn: z.string(),
  deletedAt: z.string(),
});

const CommentArgsSchema = z.object({
  postUrn: z.string().describe(
    "The post URN to comment on, e.g. 'urn:li:share:1234567890' -- the postUrn field returned by publish.",
  ),
  text: z.string().min(1).max(1250).describe(
    "Plain-text comment body (LinkedIn caps comments well below the post limit).",
  ),
  stripMarkdown: z.boolean().default(false).describe(
    "Remove markdown headings, emphasis and list markers first.",
  ),
  deliveryKey: z.string().regex(/^[a-zA-Z0-9-]+$/).optional().describe(
    "Names this one comment, so that repeating the run does not comment twice.",
  ),
  instanceName: InstanceNameSchema.refine(
    (name) => !name.startsWith("post-"),
    { message: "Names starting with post- belong to post records" },
  ).optional().describe(
    "Resource instance name for the 'comment' output (defaults to a timestamp-based name).",
  ),
});
type CommentArgs = z.infer<typeof CommentArgsSchema>;

const CommentResultSchema = z.object({
  postUrn: z.string(),
  text: z.string(),
  commentId: z.string().default(""),
  commentedAt: z.string(),
});

/**
 * Removes markdown headings, emphasis and list markers, keeping the text.
 * Underscores inside words, hashtags and URLs are kept.
 */
export function stripMarkdown(text: string): string {
  const urls: string[] = [];
  const masked = text.replace(
    /https?:\/\/[^\s()]+/g,
    (url) => `\u0000${urls.push(url) - 1}\u0000`,
  );
  return masked
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(
      /(?<![\p{L}\p{N}*])\*\*(?![\s*])([^*\n]*?[^\s*])\*\*(?![\p{L}\p{N}*])/gu,
      "$1",
    )
    .replace(
      /(?<![\p{L}\p{N}_])__(?![\s_])([^_\n]*?[^\s_])__(?![\p{L}\p{N}_])/gu,
      "$1",
    )
    .replace(
      /(?<![\p{L}\p{N}*])\*(?![\s*])([^*\n]*?[^\s*])\*(?![\p{L}\p{N}*])/gu,
      "$1",
    )
    .replace(
      /(?<![\p{L}\p{N}_])_(?![\s_])([^_\n]*?[^\s_])_(?![\p{L}\p{N}_])/gu,
      "$1",
    )
    .replace(/^[ \t]*[-*][ \t]+/gm, "")
    .replace(/^[ \t]*\d+\.[ \t]+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    // deno-lint-ignore no-control-regex
    .replace(/\u0000(\d+)\u0000/g, (_, i) => urls[Number(i)])
    .trim();
}

/**
 * Escapes plain text for the Posts API's "little text format", where reserved
 * characters need a backslash. Hashtags stay hashtags; a "#" elsewhere (a URL
 * fragment, "#1") is escaped like any other reserved character.
 *
 * https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format
 */
export function escapeCommentary(text: string): string {
  const reserved = /[|{}@[\]()<>#\\*_~]/g;
  const escape = (value: string) => value.replace(reserved, "\\$&");
  return text.replace(
    /((?:https?:\/\/|www\.)\S+)|(?<![\p{L}\p{N}_/&=?#])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)|[|{}@[\]()<>#\\*_~]/gu,
    (match, url?: string, tag?: string) => {
      if (url !== undefined || tag === undefined) return escape(match);
      // "_" is reserved, so such a tag needs the templated form.
      return tag.includes("_") ? `{hashtag|\\#|${escape(tag)}}` : match;
    },
  );
}

/** Turns stored commentary back into plain text, for comparisons. */
function plainCommentary(commentary: string): string {
  return commentary
    .replace(/\{hashtag\|\\?[#＃]\|((?:\\.|[^}\\])*)\}/g, "#$1")
    .replace(/\\([|{}@[\]()<>#\\*_~])/g, "$1");
}

/** Decodes a base64 string into raw bytes without relying on Node/Deno-specific APIs. */
function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Data name for a per-post marker; URNs contain characters unfit for names. */
function markerName(kind: "deletion" | "restricted", postUrn: string): string {
  return `${kind}-${postUrn.replace(/[^A-Za-z0-9]+/g, "-")}`;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The image type LinkedIn accepts, judged by the file's first bytes. */
function imageType(bytes: Uint8Array): "png" | "jpeg" | "gif" | undefined {
  const starts = (...magic: number[]) =>
    magic.every((byte, i) => bytes[i] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "gif";
  return undefined;
}

/** Applies optional markdown clean-up and refuses a result with no content. */
function prepareText(text: string, strip: boolean): string {
  const prepared = strip ? stripMarkdown(text) : text;
  if (!prepared.trim()) throw new Error("There is no text left to send");
  return prepared;
}

/** Everything publish sends, worked out without contacting LinkedIn. */
async function preparePost(args: PublishArgs) {
  const text = prepareText(args.text, args.stripMarkdown);
  const image = args.imagePath
    ? await Deno.readFile(args.imagePath)
    : args.imageBase64
    ? base64ToBytes(args.imageBase64)
    : undefined;
  const type = image ? imageType(image) : undefined;
  if (image && !type) {
    throw new Error("The image is not a PNG, JPEG or GIF; nothing was sent");
  }
  return { text, commentary: escapeCommentary(text), image, type };
}

/** Writes what publish would send, without contacting LinkedIn. */
async function preview(
  args: PublishArgs,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  ctx.logger.info("Preparing a preview");
  const { text, commentary, image, type } = await preparePost(args);
  const handle = await ctx.writeResource("preview", "preview", {
    text,
    commentary,
    visibility: args.visibility,
    imageType: type ?? "",
    imageBytes: image?.length ?? 0,
    imageAltText: image ? args.imageAltText ?? "" : "",
    previewedAt: new Date().toISOString(),
  });
  ctx.logger.info("Would publish: {commentary}", { commentary });
  return { dataHandles: [handle] };
}

/**
 * Uploads an image via LinkedIn's versioned Images API and returns its URN
 * for use as `content.media.id` on a subsequent post. Three steps:
 *   1. POST /rest/images?action=initializeUpload -- registers the upload and
 *      returns a pre-signed uploadUrl plus the image's URN.
 *   2. PUT the raw bytes to that uploadUrl.
 *   3. Poll GET /rest/images/{urn} until status is AVAILABLE (or give up and
 *      let the post attempt proceed anyway -- LinkedIn processes most images
 *      well within the poll window, but this must not hang forever on a
 *      degenerate response).
 */
async function uploadImage(
  imageBytes: Uint8Array<ArrayBuffer>,
  authorUrn: string,
  ctx: MethodContext,
): Promise<string> {
  const { accessToken, apiVersion } = ctx.globalArgs;
  const headers = {
    "Authorization": `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "Linkedin-Version": apiVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };

  const initResp = await fetch(
    "https://api.linkedin.com/rest/images?action=initializeUpload",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ initializeUploadRequest: { owner: authorUrn } }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!initResp.ok) {
    throw new Error(
      `LinkedIn image init error (HTTP ${initResp.status}): ${await initResp
        .text()}`,
    );
  }
  // deno-lint-ignore no-explicit-any
  const initJson: any = await initResp.json();
  const uploadUrl: unknown = initJson?.value?.uploadUrl;
  const imageUrn: unknown = initJson?.value?.image;
  if (typeof uploadUrl !== "string" || typeof imageUrn !== "string") {
    throw new Error(
      "LinkedIn image init returned no upload URL or image URN; nothing was posted",
    );
  }

  const uploadResp = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Authorization": `Bearer ${accessToken}` },
    body: imageBytes,
    signal: AbortSignal.timeout(30_000),
  });
  if (!uploadResp.ok) {
    throw new Error(
      `LinkedIn image upload error (HTTP ${uploadResp.status}): ${await uploadResp
        .text()}`,
    );
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    const statusResp = await fetch(
      `https://api.linkedin.com/rest/images/${encodeURIComponent(imageUrn)}`,
      {
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Linkedin-Version": apiVersion,
          "X-Restli-Protocol-Version": "2.0.0",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (statusResp.ok) {
      // deno-lint-ignore no-explicit-any
      const statusJson: any = await statusResp.json();
      if (statusJson.status === "AVAILABLE") return imageUrn;
      if (statusJson.status === "PROCESSING_FAILED") {
        throw new Error(`LinkedIn could not process the image ${imageUrn}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  ctx.logger.warning(
    "Image {imageUrn} was not confirmed AVAILABLE, posting anyway",
    { imageUrn },
  );
  return imageUrn;
}

/** Resolves and caches the member URN required as the `author` on every post. */
async function resolveAuthorUrn(
  accessToken: string,
  ctx: MethodContext,
): Promise<string> {
  if (ctx.globalArgs.authorUrn) return ctx.globalArgs.authorUrn;

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(accessToken),
  );
  const tokenFingerprint = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const cached = await ctx.readResource?.("member");
  if (cached?.authorUrn && cached.tokenFingerprint === tokenFingerprint) {
    return cached.authorUrn as string;
  }

  const resp = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { "Authorization": `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    throw new Error(
      `Couldn't resolve member URN from the access token (HTTP ${resp.status}) -- ` +
        `either the token lacks openid+profile scope, or set authorUrn directly ` +
        `in globalArguments. Response: ${await resp.text()}`,
    );
  }
  // deno-lint-ignore no-explicit-any
  const json: any = await resp.json();
  const sub = json.sub;
  if (!sub) throw new Error("userinfo response had no 'sub' claim");
  const authorUrn = `urn:li:person:${sub}`;

  await ctx.writeResource("member", "member", {
    authorUrn,
    tokenFingerprint,
    resolvedAt: new Date().toISOString(),
  });
  return authorUrn;
}

/**
 * Diagnostic: reports whether the identity endpoint accepts the token and, with
 * client credentials, whether the token is active and which scopes it has.
 * Only the display name is kept from the profile.
 */
async function whoami(
  _args: Record<string, never>,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  const { accessToken, clientId, clientSecret } = ctx.globalArgs;
  ctx.logger.info("Checking the access token");
  const userinfo = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { "Authorization": `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  let name = "";
  if (userinfo.ok) name = (await userinfo.json()).name ?? "";
  else await userinfo.body?.cancel();

  let introspectStatus = 0;
  let tokenActive: boolean | undefined;
  let scopes: string[] = [];
  if (clientId && clientSecret) {
    const response = await fetch(
      "https://www.linkedin.com/oauth/v2/introspectToken",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          token: accessToken,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    introspectStatus = response.status;
    if (response.ok) {
      const body = await response.json();
      tokenActive = body.active === true;
      scopes = String(body.scope ?? "").split(/[ ,]+/).filter(Boolean);
    } else await response.body?.cancel();
  }

  const handle = await ctx.writeResource("whoami", "whoami", {
    userinfoStatus: userinfo.status,
    name,
    introspectStatus,
    tokenActive,
    scopes,
    checkedAt: new Date().toISOString(),
  });
  ctx.logger.info("Identity check answered HTTP {status}", {
    status: userinfo.status,
  });
  return { dataHandles: [handle] };
}

/**
 * Reports when the access token expires, using LinkedIn's introspection
 * endpoint, which also answers for a token that has already expired.
 */
async function checkTokenExpiry(
  args: CheckTokenExpiryArgs,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  const { accessToken, clientId, clientSecret } = ctx.globalArgs;
  if (!clientId || !clientSecret) {
    throw new Error(
      "checkTokenExpiry needs clientId and clientSecret configured for token introspection",
    );
  }
  ctx.logger.info("Reading the token expiry");
  const resp = await fetch(
    "https://www.linkedin.com/oauth/v2/introspectToken",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: accessToken,
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const body = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `LinkedIn token introspection error (HTTP ${resp.status}): ${body}`,
    );
  }
  const parsed = JSON.parse(body) as { active?: boolean; expires_at?: number };
  const active = parsed.active === true;
  const expiresAtMs = typeof parsed.expires_at === "number"
    ? parsed.expires_at * 1000
    : 0;
  const daysRemaining = expiresAtMs > 0
    ? Math.floor((expiresAtMs - Date.now()) / 86_400_000)
    : -1;
  // The boundary is inclusive: warnDays days left already warns.
  const needsRenewal = !active || expiresAtMs === 0 ||
    daysRemaining <= args.warnDays;
  const expiresAt = expiresAtMs > 0 ? new Date(expiresAtMs).toISOString() : "";
  const detail = !active
    ? "LinkedIn access token is no longer active -- regenerate it now."
    : expiresAtMs === 0
    ? "LinkedIn token introspection returned no expiry -- check the token manually."
    : `LinkedIn access token expires in ${daysRemaining} day(s), on ${
      expiresAt.substring(0, 10)
    }.`;

  ctx.logger.info("{detail}", { detail });

  const handle = await ctx.writeResource("tokenExpiry", "tokenExpiry", {
    active,
    expiresAt,
    daysRemaining,
    needsRenewal,
    warnDays: args.warnDays,
    detail,
    checkedAt: new Date().toISOString(),
  });

  return { dataHandles: [handle] };
}

/**
 * Looks up posts by URN and reports the commentary LinkedIn actually stored.
 * Depending on the app's access level LinkedIn may answer 403; that is recorded
 * per post as ERROR.
 */
async function list(
  args: ListArgs,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  const { accessToken, apiVersion } = ctx.globalArgs;

  ctx.logger.info("Looking up {count} posts", { count: args.postUrns.length });
  const posts = [];
  for (const postUrn of args.postUrns) {
    const resp = await fetch(
      `https://api.linkedin.com/rest/posts/${encodeURIComponent(postUrn)}`,
      {
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Linkedin-Version": apiVersion,
          "X-Restli-Protocol-Version": "2.0.0",
        },
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (resp.status === 404) {
      posts.push({
        id: postUrn,
        commentary: "",
        commentaryLength: 0,
        lifecycleState: "NOT_FOUND",
        createdAt: "",
      });
      continue;
    }
    if (!resp.ok) {
      posts.push({
        id: postUrn,
        commentary: `<error HTTP ${resp.status}: ${await resp.text()}>`,
        commentaryLength: 0,
        lifecycleState: "ERROR",
        createdAt: "",
      });
      continue;
    }

    // deno-lint-ignore no-explicit-any
    const el: any = await resp.json();
    posts.push({
      id: el.id ?? postUrn,
      commentary: el.commentary ?? "",
      commentaryLength: (el.commentary ?? "").length,
      lifecycleState: el.lifecycleState ?? "",
      createdAt: el.createdAt ? new Date(el.createdAt).toISOString() : "",
    });
  }

  const handle = await ctx.writeResource("list", "list", {
    posts,
    checkedAt: new Date().toISOString(),
  });

  if (posts.every((post) => post.lifecycleState === "ERROR")) {
    throw new Error(`No post could be read: ${posts[0].commentary}`);
  }
  ctx.logger.info("Looked up {count} posts", { count: posts.length });

  return { dataHandles: [handle] };
}

async function publish(
  args: PublishArgs,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  const { accessToken, apiVersion } = ctx.globalArgs;
  ctx.logger.info("Publishing with visibility {visibility}", {
    visibility: args.visibility,
  });
  const receiptName = args.deliveryKey ? `delivery-${args.deliveryKey}` : "";
  const receipt = receiptName ? await ctx.readResource?.(receiptName) : null;
  const { text, commentary, image } = await preparePost(args);
  const postName = args.instanceName ??
    (args.deliveryKey ? `post-${args.deliveryKey}` : `post-${Date.now()}`);
  // What a delivery key stands for, besides the text.
  const identity = {
    visibility: args.visibility,
    imageHash: image ? await sha256(new Uint8Array(image)) : "",
  };
  if (receipt?.status === "sent") {
    const sent = (receipt.result as { text?: string } | undefined)?.text;
    // Receipts without these fields are compared on text alone.
    const changed = [
      sent !== text && "text",
      receipt.visibility !== undefined &&
      receipt.visibility !== identity.visibility && "visibility",
      receipt.imageHash !== undefined &&
      receipt.imageHash !== identity.imageHash && "image",
    ].filter(Boolean);
    if (changed.length) {
      throw new Error(
        `${receiptName} was already used for different ${
          changed.join(" and ")
        }; use a new deliveryKey`,
      );
    }
    const handle = await ctx.writeResource(
      "post",
      postName,
      receipt.result,
    );
    ctx.logger.info("{receiptName} was already sent, nothing posted", {
      receiptName,
    });
    return { dataHandles: [handle] };
  }
  if (receipt?.status === "sending") {
    throw new Error(
      "LinkedIn delivery outcome uncertain; reconcile the existing post before retrying " +
        receiptName,
    );
  }
  const authorUrn = await resolveAuthorUrn(accessToken, ctx);
  const imageUrn = image ? await uploadImage(image, authorUrn, ctx) : "";

  if (receiptName) {
    await ctx.writeResource("deliveryReceipt", receiptName, {
      status: "sending",
      updatedAt: new Date().toISOString(),
      expectedText: text,
      ...identity,
    });
  }
  const resp = await fetch("https://api.linkedin.com/rest/posts", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "Linkedin-Version": apiVersion,
      "X-Restli-Protocol-Version": "2.0.0",
    },
    body: JSON.stringify({
      author: authorUrn,
      commentary,
      visibility: args.visibility,
      distribution: {
        feedDistribution: "MAIN_FEED",
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
      ...(imageUrn
        ? {
          content: {
            media: { id: imageUrn, altText: args.imageAltText ?? "" },
          },
        }
        : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!resp.ok) {
    if (receiptName && resp.status >= 400 && resp.status < 500) {
      await ctx.writeResource("deliveryReceipt", receiptName, {
        status: "failed",
        updatedAt: new Date().toISOString(),
      });
    }
    throw new Error(
      `LinkedIn API error (HTTP ${resp.status}): ${await resp.text()}`,
    );
  }

  // rest/posts returns the created post's URN in the x-restli-id response
  // header, not the (empty) 201 body -- easy to miss when reading their docs.
  const postUrn = resp.headers.get("x-restli-id") ?? "";
  if (!postUrn) {
    // The receipt stays "sending": the post may exist, so no automatic retry.
    throw new Error(
      "LinkedIn accepted the post but returned no ID. Check your profile before retrying" +
        (receiptName ? `, then reconcile ${receiptName}` : ""),
    );
  }
  const postUrl = `https://www.linkedin.com/feed/update/${
    encodeURIComponent(postUrn)
  }/`;
  const publishedAt = new Date().toISOString();

  if (receiptName) {
    await ctx.writeResource("deliveryReceipt", receiptName, {
      status: "sent",
      ...identity,
      updatedAt: publishedAt,
      result: { text, postUrn, postUrl, imageUrn, publishedAt },
    });
  }
  const handle = await ctx.writeResource(
    "post",
    postName,
    { text, postUrn, postUrl, imageUrn, publishedAt },
  );

  const handles = [handle];
  if (args.visibility !== "PUBLIC") {
    // Lets checkPosts know an anonymous request cannot see this post.
    handles.push(
      await ctx.writeResource(
        "restricted",
        markerName("restricted", postUrn),
        { postUrn, visibility: args.visibility },
      ),
    );
  }

  ctx.logger.info("Published to LinkedIn: {postUrl}", { postUrl });

  return { dataHandles: handles };
}

async function comment(
  args: CommentArgs,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  const { accessToken, apiVersion } = ctx.globalArgs;
  const text = prepareText(args.text, args.stripMarkdown);
  ctx.logger.info("Commenting on {postUrn}", { postUrn: args.postUrn });
  const commentName = args.instanceName ??
    (args.deliveryKey
      ? `comment-${args.deliveryKey}`
      : `comment-${Date.now()}`);
  const receiptName = args.deliveryKey
    ? `delivery_comment-${args.deliveryKey}`
    : "";
  const receipt = receiptName ? await ctx.readResource?.(receiptName) : null;
  const target = { postUrn: args.postUrn, expectedText: text };
  if (receipt && receipt.status !== "failed") {
    if (receipt.postUrn !== args.postUrn || receipt.expectedText !== text) {
      throw new Error(
        `${receiptName} was already used for a different comment; use a new deliveryKey`,
      );
    }
    if (receipt.status === "sending") {
      throw new Error(
        "LinkedIn delivery outcome uncertain; check the post and reconcile before retrying " +
          receiptName,
      );
    }
    const handle = await ctx.writeResource("comment", commentName, {
      postUrn: args.postUrn,
      text,
      commentId: receipt.commentId ?? "",
      commentedAt: receipt.updatedAt,
    });
    ctx.logger.info("{receiptName} was already sent, nothing posted", {
      receiptName,
    });
    return { dataHandles: [handle] };
  }
  const authorUrn = await resolveAuthorUrn(accessToken, ctx);

  const record = async (status: string, commentId = "") => {
    if (!receiptName) return;
    await ctx.writeResource("commentReceipt", receiptName, {
      status,
      ...target,
      commentId,
      updatedAt: new Date().toISOString(),
    });
  };
  await record("sending");
  const resp = await fetch(
    `https://api.linkedin.com/rest/socialActions/${
      encodeURIComponent(args.postUrn)
    }/comments`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "Linkedin-Version": apiVersion,
        "X-Restli-Protocol-Version": "2.0.0",
      },
      body: JSON.stringify({
        actor: authorUrn,
        object: args.postUrn,
        message: { text },
      }),
      signal: AbortSignal.timeout(20_000),
    },
  );

  if (!resp.ok) {
    if (resp.status >= 400 && resp.status < 500) await record("failed");
    const hint = resp.status === 403
      ? " -- commenting needs LinkedIn's Community Management API (w_member_social_feed)"
      : "";
    throw new Error(
      `LinkedIn API error (HTTP ${resp.status}): ${await resp.text()}${hint}`,
    );
  }

  // Same shape as publish(): the created comment's id comes back in the
  // x-restli-id response header, not the JSON body.
  const commentId = resp.headers.get("x-restli-id") ?? "";
  const commentedAt = new Date().toISOString();
  await record("sent", commentId);

  const handle = await ctx.writeResource(
    "comment",
    commentName,
    { postUrn: args.postUrn, text, commentId, commentedAt },
  );

  ctx.logger.info("Commented on {postUrn}: {commentId}", {
    postUrn: args.postUrn,
    commentId,
  });

  return { dataHandles: [handle] };
}

async function deletePost(
  args: DeleteArgs,
  ctx: MethodContext,
): Promise<
  { dataHandles: { spec: string; instance: string; name: string }[] }
> {
  const { accessToken, apiVersion } = ctx.globalArgs;

  ctx.logger.info("Deleting {postUrn}", { postUrn: args.postUrn });
  const resp = await fetch(
    `https://api.linkedin.com/rest/posts/${encodeURIComponent(args.postUrn)}`,
    {
      method: "DELETE",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Linkedin-Version": apiVersion,
        "X-Restli-Protocol-Version": "2.0.0",
        "X-RestLi-Method": "DELETE",
      },
      signal: AbortSignal.timeout(15_000),
    },
  );

  // Deletions are idempotent -- LinkedIn returns 204 whether or not the
  // post still existed, so this only throws on a genuine error.
  if (!resp.ok) {
    throw new Error(
      `LinkedIn API error (HTTP ${resp.status}): ${await resp.text()}`,
    );
  }

  const deletedAt = new Date().toISOString();
  const handle = await ctx.writeResource(
    "deletion",
    markerName("deletion", args.postUrn),
    { postUrn: args.postUrn, deletedAt },
  );

  ctx.logger.info("Deleted LinkedIn post {postUrn}", {
    postUrn: args.postUrn,
  });

  return { dataHandles: [handle] };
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
    await response.body?.cancel();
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
/**
 * Pre-flight: stops a send early when LinkedIn says the token is inactive. It
 * passes when that cannot be asked, so it never blocks on its own failure.
 */
async function tokenActive(
  ctx: { globalArgs: GlobalArgs },
): Promise<{ pass: boolean; errors?: string[] }> {
  const { accessToken, clientId, clientSecret } = ctx.globalArgs;
  if (!clientId || !clientSecret) return { pass: true };
  try {
    const response = await fetch(
      "https://www.linkedin.com/oauth/v2/introspectToken",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          token: accessToken,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return { pass: true };
    }
    if ((await response.json()).active !== false) return { pass: true };
  } catch {
    return { pass: true };
  }
  return {
    pass: false,
    errors: [
      "The LinkedIn access token is no longer active; renew it first. Nothing was sent.",
    ],
  };
}

/** The `@gklijs/linkedin` behavior: publishing, verification and token checks. */
export const model = {
  type: "@gklijs/linkedin" as const,
  version: "2026.12.03.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.03.1",
      description: "First published release; global arguments are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    restricted: {
      description: "Marks a post that is not visible to everyone",
      schema: z.object({ postUrn: z.string(), visibility: z.string() }),
      lifetime: "infinite" as const,
      garbageCollection: 2,
    },
    preview: {
      description: "What publish would send, without sending it",
      schema: z.object({
        text: z.string(),
        commentary: z.string(),
        visibility: z.string(),
        imageType: z.string(),
        imageBytes: z.number(),
        imageAltText: z.string(),
        previewedAt: z.string(),
      }),
      lifetime: "4h" as const,
      garbageCollection: 5,
    },
    postHealth: {
      description: "Public reachability of published posts",
      schema: z.object({
        healthy: z.boolean(),
        warnings: z.array(z.string()),
        checkedAt: z.string(),
        checked: z.number(),
        unverified: z.number().default(0),
        deleted: z.number().default(0),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    deliveryReceipt: {
      description:
        "Durable LinkedIn send intent and receipt; uncertain sends require reconciliation",
      schema: z.object({
        status: z.enum(["sending", "failed", "sent"]),
        updatedAt: z.string(),
        expectedText: z.string().optional(),
        visibility: z.string().optional(),
        imageHash: z.string().optional(),
        result: PostResultSchema.optional(),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 3,
    },
    commentReceipt: {
      description:
        "Durable send intent and receipt for a comment with a deliveryKey",
      schema: z.object({
        status: z.enum(["sending", "failed", "sent"]),
        postUrn: z.string(),
        expectedText: z.string(),
        commentId: z.string().default(""),
        updatedAt: z.string(),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 3,
    },
    member: {
      description:
        "Cached author URN resolved from the access token via the OpenID userinfo endpoint",
      schema: MemberSchema,
      lifetime: "infinite" as const,
      garbageCollection: 2,
    },
    post: {
      description:
        "Record of a published LinkedIn post (factory: one per publish call)",
      schema: PostResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
    whoami: {
      description:
        "Token diagnostics: identity status, display name and scopes",
      schema: WhoamiSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    tokenExpiry: {
      description:
        "Latest access-token expiry check from LinkedIn's token introspection endpoint",
      schema: TokenExpirySchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    deletion: {
      description:
        "Record of a deleted LinkedIn post (factory: one per delete call)",
      schema: DeleteResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
    comment: {
      description:
        "Record of a comment posted on a LinkedIn post (factory: one per comment call)",
      schema: CommentResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
    list: {
      description:
        "Snapshot of the requested posts, with the commentary LinkedIn stored",
      schema: ListResultSchema,
      lifetime: "4h" as const,
      garbageCollection: 5,
    },
  },
  checks: {
    "token-active": {
      description:
        "The access token is still active (needs clientId and clientSecret)",
      labels: ["live"],
      appliesTo: ["publish", "comment", "delete"],
      execute: tokenActive,
    },
  },
  methods: {
    reconcileDelivery: {
      description:
        "Resolve an uncertain send: give the existing post (read back, or confirmedPublished=true if your app cannot read posts), or confirmedAbsent=true to permit a retry",
      arguments: z.object({
        deliveryKey: z.string().regex(/^[a-zA-Z0-9-]+$/),
        postUrn: z.string().startsWith("urn:li:").optional(),
        confirmedPublished: z.boolean().default(false).describe(
          "You checked the post yourself; accept postUrn without reading it back",
        ),
        confirmedAbsent: z.boolean().default(false),
        kind: z.enum(["post", "comment"]).default("post").describe(
          "What the deliveryKey was used for",
        ),
      }),
      execute: async (
        args: {
          deliveryKey: string;
          postUrn?: string;
          confirmedPublished: boolean;
          confirmedAbsent: boolean;
          kind: "post" | "comment";
        },
        ctx: MethodContext,
      ) => {
        ctx.logger.info("Reconciling the {kind} delivery {deliveryKey}", {
          kind: args.kind,
          deliveryKey: args.deliveryKey,
        });
        const isComment = args.kind === "comment";
        const spec = isComment ? "commentReceipt" : "deliveryReceipt";
        const name = (isComment ? "delivery_comment-" : "delivery-") +
          args.deliveryKey;
        const receipt = await ctx.readResource?.(name);
        if (!receipt) {
          throw new Error("No delivery receipt exists for this key");
        }
        if (receipt.status === "sent") {
          throw new Error("Delivery already has a successful receipt");
        }
        if (args.confirmedAbsent) {
          if (args.postUrn || args.confirmedPublished) {
            throw new Error(
              "Choose an existing post or confirm absence, not both",
            );
          }
          const handle = await ctx.writeResource(spec, name, {
            ...receipt,
            status: "failed",
            updatedAt: new Date().toISOString(),
          });
          ctx.logger.info("{name} may be retried", { name });
          return { dataHandles: [handle] };
        }
        if (isComment) {
          // Comments are not read back: only your own check can settle it.
          if (!args.confirmedPublished) {
            throw new Error(
              "Look at the post, then pass confirmedPublished=true or confirmedAbsent=true",
            );
          }
          const handle = await ctx.writeResource(spec, name, {
            ...receipt,
            status: "sent",
            updatedAt: new Date().toISOString(),
          });
          ctx.logger.info("{name} recorded as sent", { name });
          return { dataHandles: [handle] };
        }
        if (!args.postUrn) {
          throw new Error(
            "Inspect the account, then provide the post URN or confirmedAbsent=true",
          );
        }
        const expected = receipt.expectedText as string | undefined;
        if (!expected) {
          throw new Error("The receipt has no recorded text to reconcile");
        }
        if (!args.confirmedPublished) {
          const response = await fetch(
            "https://api.linkedin.com/rest/posts/" +
              encodeURIComponent(args.postUrn),
            {
              headers: {
                Authorization: `Bearer ${ctx.globalArgs.accessToken}`,
                "Linkedin-Version": ctx.globalArgs.apiVersion,
                "X-Restli-Protocol-Version": "2.0.0",
              },
              signal: AbortSignal.timeout(15_000),
            },
          );
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(
              `Could not read the post (HTTP ${response.status}). Reading needs restricted access; check it yourself and pass confirmedPublished=true`,
            );
          }
          const post = await response.json();
          const author = await resolveAuthorUrn(
            ctx.globalArgs.accessToken,
            ctx,
          );
          if (
            post.author !== author || post.lifecycleState !== "PUBLISHED" ||
            plainCommentary(post.commentary ?? "") !== expected
          ) {
            throw new Error(
              "The supplied post does not match the recorded author and text",
            );
          }
        }
        const result = {
          text: expected,
          postUrn: args.postUrn,
          postUrl: "https://www.linkedin.com/feed/update/" +
            encodeURIComponent(args.postUrn) + "/",
          imageUrn: "",
          // When the send was attempted, not when it was reconciled.
          publishedAt: (receipt.updatedAt as string | undefined) ??
            new Date().toISOString(),
          verified: !args.confirmedPublished,
        };
        const handle = await ctx.writeResource("deliveryReceipt", name, {
          ...receipt,
          status: "sent",
          updatedAt: new Date().toISOString(),
          result,
        });
        const post = await ctx.writeResource(
          "post",
          `post-${args.deliveryKey}`,
          result,
        );
        const handles = [handle, post];
        if (receipt.visibility && receipt.visibility !== "PUBLIC") {
          handles.push(
            await ctx.writeResource(
              "restricted",
              markerName("restricted", args.postUrn),
              { postUrn: args.postUrn, visibility: receipt.visibility },
            ),
          );
        }
        ctx.logger.info("{name} recorded as sent", { name });
        return { dataHandles: handles };
      },
    },
    checkPosts: {
      description:
        "Check that recent LinkedIn posts are still publicly reachable, with an anonymous request that identifies itself. Only a confirmed 404/410 is a warning; when LinkedIn cannot be asked (rate limits, bot checks, network) the post is counted as unverified, never as missing.",
      arguments: z.object({
        postUrns: z.array(z.string().startsWith("urn:li:")).max(100).default(
          [],
        ),
      }),
      execute: async (args: { postUrns: string[] }, ctx: MethodContext) => {
        ctx.logger.info("Checking {count} posts", {
          count: args.postUrns.length,
        });
        const warnings: string[] = [];
        let unverified = 0;
        let deleted = 0;
        for (const urn of args.postUrns) {
          if (await ctx.readResource?.(markerName("deletion", urn))) {
            deleted++;
            continue;
          }
          if (await ctx.readResource?.(markerName("restricted", urn))) {
            unverified++;
            continue;
          }
          const status = await publicPostStatus(urn);
          if (status === "missing") {
            warnings.push(
              `${urn}: no longer publicly reachable (HTTP 404/410); inspect the account before any republish`,
            );
          } else if (status === "unavailable") unverified++;
        }
        const handle = await ctx.writeResource(
          "postHealth",
          "postHealth",
          {
            healthy: warnings.length === 0,
            warnings,
            checkedAt: new Date().toISOString(),
            checked: args.postUrns.length - deleted,
            unverified,
            deleted,
          },
        );
        ctx.logger.info("{missing} missing, {unverified} unverified", {
          missing: warnings.length,
          unverified,
        });
        return { dataHandles: [handle] };
      },
    },
    preview: {
      description:
        "Show exactly what publish would send, without contacting LinkedIn.",
      arguments: PublishArgsSchema,
      execute: preview,
    },
    publish: {
      description:
        "Publish a plain-text post (public by default) as the authenticated member, optionally with one image.",
      arguments: PublishArgsSchema,
      execute: publish,
    },
    whoami: {
      description:
        "Diagnostic: check the token against the identity endpoint and report its scopes.",
      arguments: z.object({}),
      execute: whoami,
    },
    checkTokenExpiry: {
      description:
        "Introspect the configured access token and report its expiry, with needsRenewal set when it is inactive or expires within warnDays (default 7).",
      arguments: CheckTokenExpiryArgsSchema,
      execute: checkTokenExpiry,
    },
    delete: {
      description: "Delete a previously published LinkedIn post by its URN.",
      arguments: DeleteArgsSchema,
      execute: deletePost,
    },
    comment: {
      description:
        "Post a plain-text comment on a LinkedIn post. Needs Community Management API access (w_member_social_feed); a 'Share on LinkedIn' app is refused with HTTP 403.",
      arguments: CommentArgsSchema,
      execute: comment,
    },
    list: {
      description:
        "Look up specific posts by URN straight from LinkedIn, with their actual stored commentary and length -- useful for cleanup and for diagnosing display/truncation issues.",
      arguments: ListArgsSchema,
      execute: list,
    },
  },
};
