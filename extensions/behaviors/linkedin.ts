// Publish, edit, comment on, look up and delete LinkedIn posts as the
// authenticated member, and warn before the access token expires.
//
// Uses the versioned Posts API (/rest/posts). The self-serve "Share on LinkedIn"
// product (w_member_social scope) covers member-authored text, single-image,
// multi-image, document, article-card, poll and reshare posts, plus commentary edits.
// Reading content back generally needs partner-level access, so checkPosts uses
// an anonymous request to the public post page instead.
//
// The access token comes from the 3-legged OAuth flow, lasts about 60 days and
// normally has no refresh token: run checkTokenExpiry on a schedule.
import { z } from "npm:zod@4.4.3";
import {
  base64ToBytes,
  cancelBody,
  type ClientTiming,
  type DocumentFormat,
  documentType,
  fetchIdempotent,
  formatLinkedInError,
  gifFrameCount,
  type ImageDimensions,
  imageDimensions,
  type ImageFormat,
  imageType,
  type IntrospectResponse,
  introspectToken,
  type LinkedInPostResponse,
  mapWithConcurrency,
  MAX_DOCUMENT_BYTES,
  MAX_GIF_FRAMES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  parseJson,
  publicPostStatus,
  restHeaders,
  sha256Hex,
  uploadDocument,
  uploadImage,
  type UserinfoResponse,
} from "../lib/client.ts";
import {
  COMMENT_TEXT_MAX,
  escapeCommentary,
  plainCommentary,
  POST_COMMENTARY_MAX,
  prepareText,
  stripMarkdown,
} from "../lib/text.ts";

export { escapeCommentary, publicPostStatus, stripMarkdown };

/**
 * Extracts a LinkedIn URN from a feed/update or /posts/...-activity-... URL,
 * or returns the trimmed value.
 */
export function normalizePostUrn(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("urn:li:")) return trimmed;
  try {
    const url = new URL(trimmed);
    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      (url.hostname === "linkedin.com" ||
        url.hostname.endsWith(".linkedin.com"))
    ) {
      const feedMatch = url.pathname.match(/^\/feed\/update\/([^/]+)/);
      if (feedMatch) {
        const decoded = decodeURIComponent(feedMatch[1]);
        if (decoded.startsWith("urn:li:")) return decoded;
      }
      const postMatch = url.pathname.match(
        /^\/posts\/(?:[^/]*-)?(activity|ugcPost|share)-(\d+)(?:-[^/?#]+)?\/?$/i,
      );
      if (postMatch) {
        const kindMap: Record<string, string> = {
          activity: "activity",
          ugcpost: "ugcPost",
          share: "share",
        };
        return `urn:li:${kindMap[postMatch[1].toLowerCase()]}:${postMatch[2]}`;
      }
    }
  } catch {
    // Not a URL; fall through to URN validation.
  }
  return trimmed;
}

const PostUrnSchema = z.string().refine(
  (value) => normalizePostUrn(value).startsWith("urn:li:"),
  {
    message:
      "Expected a LinkedIn URN starting with 'urn:li:' or a linkedin.com/feed/update/... or linkedin.com/posts/... URL",
  },
);

const GlobalArgsSchema = z.object({
  accessToken: z.string().meta({ sensitive: true }).describe(
    "LinkedIn OAuth 2.0 access token for the member to post as (LinkedIn Developer app -> Auth tab -> 3-legged OAuth, 'Share on LinkedIn' product, w_member_social scope)",
  ),
  authorUrn: z.string().startsWith("urn:li:", {
    message: "Expected a LinkedIn URN starting with 'urn:li:'",
  }).optional().describe(
    "Override for the member URN, e.g. 'urn:li:person:abc123'. Leave unset to auto-resolve from the token via the OpenID userinfo endpoint (requires openid+profile scope) -- only needed if that scope isn't granted on the token.",
  ),
  clientId: z.string().optional().describe(
    "LinkedIn app client ID -- used for token introspection by checkTokenExpiry and whoami, not required for publish.",
  ),
  clientSecret: z.string().optional().meta({ sensitive: true }).describe(
    "LinkedIn app client secret -- used for token introspection by checkTokenExpiry and whoami, not required for publish.",
  ),
  apiVersion: z.string().regex(/^\d{6}$/, {
    message: "Expected YYYYMM format, e.g. '202611'",
  }).default("202611").describe(
    "Linkedin-Version header value (YYYYMM). LinkedIn's versioned REST APIs require this on every call and only keep roughly the last 12 months active -- if publish starts failing with HTTP 426 NONEXISTENT_VERSION, bump this to a more recent YYYYMM.",
  ),
}).strict();
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

interface DataHandle {
  name: string;
  spec: string;
  instance: string;
}

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<DataHandle>;
  readResource?: (
    instanceName: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  timing?: ClientTiming;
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
    "URN of the primary attached image or article thumbnail, if any (empty for text-only posts).",
  ),
  imageUrns: z.array(z.string()).default([]).describe(
    "URNs of all attached images (single image, multi-image gallery, or article thumbnail).",
  ),
  documentUrn: z.string().default("").describe(
    "URN of the attached PDF/PPTX/DOCX document carousel, if any.",
  ),
  articleUrl: z.string().default("").describe(
    "Source URL of the attached article card, if any.",
  ),
  reshareParent: z.string().default("").describe(
    "URN of the reshared parent post, if this post is a reshare.",
  ),
  publishedAt: z.string(),
  verified: z.boolean().optional().describe(
    "Set by reconcileDelivery: whether the post was read back from LinkedIn",
  ),
});

const EditArgsSchema = z.object({
  postUrn: PostUrnSchema.describe(
    "The post URN (or LinkedIn post URL) to edit, e.g. 'urn:li:share:1234567890'.",
  ),
  text: z.string().min(1).describe(
    "Replacement plain-text post body. Reserved characters are escaped for you.",
  ),
  stripMarkdown: z.boolean().default(false).describe(
    "Remove markdown formatting before escaping.",
  ),
});
type EditArgs = z.infer<typeof EditArgsSchema>;

const EditResultSchema = z.object({
  postUrn: z.string(),
  postUrl: z.string(),
  text: z.string(),
  commentary: z.string(),
  editedAt: z.string(),
});

const ListArgsSchema = z.object({
  postUrns: z.array(PostUrnSchema).min(1).max(100).describe(
    "Post URNs (or LinkedIn post URLs) to look up, e.g. ['urn:li:share:1234567890']",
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
    error: z.string().default(""),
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
  missingRequiredScopes: z.array(z.string()).default([]).describe(
    "Required scopes missing from the introspected token (w_member_social, plus openid and profile when authorUrn is unset)",
  ),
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
    "True when inactive, expiry unknown, within warnDays, or missing required scopes",
  ),
  warnDays: z.number(),
  scopes: z.array(z.string()).default([]),
  missingRequiredScopes: z.array(z.string()).default([]),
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
    !/^(delivery|delivery_comment|deletion|restricted|edit)-|^(member|whoami|tokenExpiry|list|postHealth|preview)$/
      .test(name),
  { message: "This name is reserved for the behavior's own records" },
);

const ImageItemArgsSchema = z.object({
  path: z.string().optional().describe("Path of a PNG, JPEG or GIF file."),
  base64: z.string().optional().describe("Base64-encoded PNG, JPEG or GIF."),
  altText: z.string().max(4086).optional().describe("Alt text for this image."),
}).refine((img) => Boolean(img.path) !== Boolean(img.base64), {
  message: "Each image must provide path or base64, not both or neither",
});

const ArticleArgsSchema = z.object({
  source: z.string().url().refine(
    (u) => u.startsWith("http://") || u.startsWith("https://"),
    { message: "Article source must use http:// or https://" },
  ).describe("Target URL for the article card."),
  title: z.string().refine((s) => s.trim().length > 0, {
    message: "Article title cannot be blank",
  }).describe("Title shown on the article card."),
  description: z.string().optional().describe(
    "Optional description shown on the article card.",
  ),
  thumbnailPath: z.string().optional().describe(
    "Optional path to a PNG, JPEG or GIF thumbnail image for the card.",
  ),
  thumbnailBase64: z.string().optional().describe(
    "Optional base64-encoded PNG, JPEG or GIF thumbnail image for the card.",
  ),
}).refine((article) => !(article.thumbnailPath && article.thumbnailBase64), {
  message: "Provide article.thumbnailPath or article.thumbnailBase64, not both",
});

const DocumentArgsSchema = z.object({
  path: z.string().optional().describe(
    "Path of a PDF, PPT, PPTX, DOC or DOCX file (up to 100 MB).",
  ),
  base64: z.string().optional().describe(
    "Base64-encoded PDF, PPT, PPTX, DOC or DOCX file (up to 100 MB).",
  ),
  title: z.string().refine((s) => s.trim().length > 0, {
    message: "Document title cannot be blank",
  }).describe("Title displayed above the document carousel on LinkedIn."),
}).refine((doc) => Boolean(doc.path) !== Boolean(doc.base64), {
  message: "Provide document.path or document.base64, not both or neither",
});

const PollArgsSchema = z.object({
  question: z.string().max(140).refine((s) => s.trim().length > 0, {
    message: "Poll question cannot be blank",
  }).describe(
    "Poll question (up to 140 characters).",
  ),
  options: z.array(
    z.string().max(30).refine((s) => s.trim().length > 0, {
      message: "Poll options cannot be blank",
    }),
  ).min(2).max(4).refine(
    (opts) =>
      new Set(opts.map((o) => o.trim().toLowerCase())).size === opts.length,
    { message: "Poll options must be unique" },
  ).describe(
    "2 to 4 unique poll options (each up to 30 characters).",
  ),
  duration: z.enum([
    "ONE_DAY",
    "THREE_DAYS",
    "SEVEN_DAYS",
    "FOURTEEN_DAYS",
  ]).default("SEVEN_DAYS").describe("How long poll voting stays open."),
});

const PublishArgsSchema = z.object({
  visibility: z.enum(["PUBLIC", "CONNECTIONS"]).default("PUBLIC").describe(
    "Who can see the post: everyone, or only your connections.",
  ),
  deliveryKey: z.string().regex(/^[a-zA-Z0-9-]+$/).optional(),
  text: z.string().min(1).describe(
    "Plain-text post body, published as written. Reserved characters are escaped for you.",
  ),
  stripMarkdown: z.boolean().default(false).describe(
    "Remove markdown headings, links, code, emphasis and list markers first, e.g. for LLM drafts.",
  ),
  instanceName: InstanceNameSchema.refine(
    (name) => !name.startsWith("comment-"),
    { message: "Names starting with comment- belong to comment records" },
  ).optional().describe(
    "Resource instance name for the 'post' output (defaults to post-<deliveryKey>, else a unique timestamp name).",
  ),
  imagePath: z.string().optional().describe(
    "Path of a PNG, JPEG or GIF file to attach. Use this or imageBase64.",
  ),
  imageBase64: z.string().optional().describe(
    "Base64-encoded PNG, JPEG or GIF to attach, e.g. from file.contents().",
  ),
  imageAltText: z.string().max(4086).optional().describe(
    "Alt text for the single attached image (requires imagePath or imageBase64).",
  ),
  images: z.array(ImageItemArgsSchema).min(2).max(20).optional().describe(
    "Attach 2 to 20 images as a multi-image gallery. Cannot be combined with other attachment types.",
  ),
  document: DocumentArgsSchema.optional().describe(
    "Attach a PDF, PPT, PPTX, DOC or DOCX document carousel. Cannot be combined with other attachment types.",
  ),
  article: ArticleArgsSchema.optional().describe(
    "Attach an article link card (source URL, title, optional description and thumbnail). Cannot be combined with other attachment types.",
  ),
  poll: PollArgsSchema.optional().describe(
    "Attach a LinkedIn poll (question, 2-4 options, duration). Cannot be combined with other attachment types.",
  ),
  reshareOf: PostUrnSchema.optional().describe(
    "URN (or LinkedIn post URL) of a post to reshare with your commentary. Cannot be combined with other attachment types.",
  ),
}).refine((args) => !(args.imagePath && args.imageBase64), {
  message: "Provide imagePath or imageBase64, not both",
}).refine(
  (args) => !(args.imageAltText && !args.imagePath && !args.imageBase64),
  {
    message: "imageAltText requires imagePath or imageBase64",
  },
).refine((args) => {
  const modes = [
    Boolean(args.imagePath || args.imageBase64),
    Boolean(args.images),
    Boolean(args.document),
    Boolean(args.article),
    Boolean(args.poll),
    Boolean(args.reshareOf),
  ].filter(Boolean).length;
  return modes <= 1;
}, {
  message:
    "Choose at most one attachment type: single image, images (multi-image), document, article, poll, or reshareOf",
});
type PublishArgs = z.infer<typeof PublishArgsSchema>;

const DeleteArgsSchema = z.object({
  postUrn: PostUrnSchema.describe(
    "The post URN (or LinkedIn post URL) to delete, e.g. 'urn:li:share:1234567890'.",
  ),
});
type DeleteArgs = z.infer<typeof DeleteArgsSchema>;

const DeleteResultSchema = z.object({
  postUrn: z.string(),
  deletedAt: z.string(),
});

const CommentArgsSchema = z.object({
  postUrn: PostUrnSchema.describe(
    "The post URN (or LinkedIn post URL) to comment on, e.g. 'urn:li:share:1234567890'.",
  ),
  text: z.string().min(1).describe(
    "Plain-text comment body (LinkedIn caps comments at 1,250 characters).",
  ),
  stripMarkdown: z.boolean().default(false).describe(
    "Remove markdown headings, links, code, emphasis and list markers first.",
  ),
  deliveryKey: z.string().regex(/^[a-zA-Z0-9-]+$/).optional().describe(
    "Names this one comment, so that repeating the run does not comment twice.",
  ),
  instanceName: InstanceNameSchema.refine(
    (name) => !name.startsWith("post-"),
    { message: "Names starting with post- belong to post records" },
  ).optional().describe(
    "Resource instance name for the 'comment' output (defaults to comment-<deliveryKey>, else a unique timestamp name).",
  ),
});
type CommentArgs = z.infer<typeof CommentArgsSchema>;

const CommentResultSchema = z.object({
  postUrn: z.string(),
  text: z.string(),
  commentId: z.string().default(""),
  commentedAt: z.string(),
});

const ReconcileDeliveryArgsSchema = z.object({
  deliveryKey: z.string().regex(/^[a-zA-Z0-9-]+$/),
  postUrn: PostUrnSchema.optional(),
  commentId: z.string().optional().describe(
    "Optional comment ID if known when reconciling kind=comment",
  ),
  confirmedPublished: z.boolean().default(false).describe(
    "You checked the post or comment yourself; accept without reading it back",
  ),
  confirmedAbsent: z.boolean().default(false),
  kind: z.enum(["post", "comment"]).default("post").describe(
    "What the deliveryKey was used for",
  ),
});
type ReconcileDeliveryArgs = z.infer<typeof ReconcileDeliveryArgsSchema>;

const CheckPostsArgsSchema = z.object({
  postUrns: z.array(PostUrnSchema).max(100).default([]),
});
type CheckPostsArgs = z.infer<typeof CheckPostsArgsSchema>;

const PostCheckItemSchema = z.object({
  postUrn: z.string(),
  status: z.enum([
    "reachable",
    "missing",
    "unverified",
    "restricted",
    "deleted",
  ]),
});

interface PreparedImage {
  bytes: Uint8Array<ArrayBuffer>;
  format: ImageFormat;
  dimensions?: ImageDimensions;
  gifFrames: number;
  altText: string;
}

interface PreparedDocument {
  bytes: Uint8Array<ArrayBuffer>;
  format: DocumentFormat;
  title: string;
}

type PreparedAttachment =
  | { kind: "none" }
  | { kind: "image"; image: PreparedImage }
  | { kind: "multiImage"; images: PreparedImage[] }
  | { kind: "document"; document: PreparedDocument }
  | {
    kind: "article";
    source: string;
    title: string;
    description?: string;
    thumbnail?: PreparedImage;
  }
  | {
    kind: "poll";
    question: string;
    options: string[];
    duration: "ONE_DAY" | "THREE_DAYS" | "SEVEN_DAYS" | "FOURTEEN_DAYS";
  }
  | { kind: "reshare"; parent: string };

interface PostIdentity {
  visibility: string;
  imageHash: string;
  imageAltText: string;
  documentHash: string;
  documentTitle: string;
  articleHash: string;
  pollHash: string;
  reshareParent: string;
}

/** Data name for a per-post marker; URNs contain characters unfit for names. */
function markerName(
  kind: "deletion" | "restricted" | "edit",
  postUrn: string,
): string {
  return `${kind}-${postUrn.replace(/[^A-Za-z0-9]+/g, "-")}`;
}

/** Generates a collision-free default instance name when deliveryKey is unset. */
function defaultInstanceName(prefix: string, deliveryKey?: string): string {
  return deliveryKey
    ? `${prefix}-${deliveryKey}`
    : `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Returns required OAuth scopes missing from an introspected scope list. */
function missingRequiredTokenScopes(
  scopes: string[],
  authorUrn?: string,
): string[] {
  const required = authorUrn
    ? ["w_member_social"]
    : ["w_member_social", "openid", "profile"];
  return required.filter((s) => !scopes.includes(s));
}

/** Ensures receipt lookups fail closed when duplicate protection is requested. */
function requireReadResource(
  ctx: MethodContext,
  deliveryKey: string,
): NonNullable<MethodContext["readResource"]> {
  if (!ctx.readResource) {
    throw new Error(
      `Cannot enforce deliveryKey '${deliveryKey}' because readResource is unavailable; nothing was sent`,
    );
  }
  return ctx.readResource;
}

/** Reads and validates one image's format, byte size, pixel count, and GIF frames offline. */
async function loadValidatedImage(
  source: { path?: string; base64?: string; altText?: string },
): Promise<PreparedImage> {
  const bytes = source.path
    ? await Deno.readFile(source.path)
    : base64ToBytes(source.base64!);
  if (bytes.length === 0) {
    throw new Error("The image file is empty; nothing was sent");
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `The image is ${bytes.length} bytes (maximum ${MAX_IMAGE_BYTES} bytes); nothing was sent`,
    );
  }
  const format = imageType(bytes);
  if (!format) {
    throw new Error("The image is not a PNG, JPEG or GIF; nothing was sent");
  }
  const dimensions = imageDimensions(bytes, format);
  if (dimensions) {
    const pixels = dimensions.width * dimensions.height;
    if (dimensions.width === 0 || dimensions.height === 0) {
      throw new Error(
        `The image has invalid dimensions (${dimensions.width}x${dimensions.height}); nothing was sent`,
      );
    }
    if (pixels >= MAX_IMAGE_PIXELS) {
      throw new Error(
        `The image is ${dimensions.width}x${dimensions.height} (${pixels} pixels, LinkedIn requires fewer than ${MAX_IMAGE_PIXELS} pixels); nothing was sent`,
      );
    }
  }
  const gifFrames = format === "gif" ? gifFrameCount(bytes) : 0;
  if (gifFrames > MAX_GIF_FRAMES) {
    throw new Error(
      `The GIF has ${gifFrames} frames (LinkedIn allows at most ${MAX_GIF_FRAMES} frames); nothing was sent`,
    );
  }
  return {
    bytes,
    format,
    dimensions,
    gifFrames,
    altText: source.altText ?? "",
  };
}

/** Reads and validates a PDF, PPT, PPTX, DOC, or DOCX document offline. */
async function loadValidatedDocument(
  source: { path?: string; base64?: string; title: string },
): Promise<PreparedDocument> {
  const bytes = source.path
    ? await Deno.readFile(source.path)
    : base64ToBytes(source.base64!, "document.base64");
  if (bytes.length === 0) {
    throw new Error("The document file is empty; nothing was sent");
  }
  if (bytes.length > MAX_DOCUMENT_BYTES) {
    throw new Error(
      `The document is ${bytes.length} bytes (maximum ${MAX_DOCUMENT_BYTES} bytes); nothing was sent`,
    );
  }
  const format = documentType(bytes, source.path);
  if (!format) {
    throw new Error(
      "The document is not a PDF, PPT, PPTX, DOC or DOCX; nothing was sent",
    );
  }
  return { bytes, format, title: source.title.trim() };
}

/** Computes the deliveryKey identity fingerprint for a prepared post. */
async function computeIdentity(
  visibility: string,
  attachment: PreparedAttachment,
): Promise<PostIdentity> {
  const base: PostIdentity = {
    visibility,
    imageHash: "",
    imageAltText: "",
    documentHash: "",
    documentTitle: "",
    articleHash: "",
    pollHash: "",
    reshareParent: "",
  };
  if (attachment.kind === "image") {
    return {
      ...base,
      imageHash: await sha256Hex(new Uint8Array(attachment.image.bytes)),
      imageAltText: attachment.image.altText,
    };
  }
  if (attachment.kind === "multiImage") {
    const entries = await Promise.all(
      attachment.images.map(async (img) => [
        await sha256Hex(new Uint8Array(img.bytes)),
        img.altText,
      ]),
    );
    return { ...base, imageHash: await sha256Hex(JSON.stringify(entries)) };
  }
  if (attachment.kind === "document") {
    return {
      ...base,
      documentHash: await sha256Hex(new Uint8Array(attachment.document.bytes)),
      documentTitle: attachment.document.title,
    };
  }
  if (attachment.kind === "article") {
    return {
      ...base,
      imageHash: attachment.thumbnail
        ? await sha256Hex(new Uint8Array(attachment.thumbnail.bytes))
        : "",
      articleHash: await sha256Hex(
        JSON.stringify({
          source: attachment.source,
          title: attachment.title,
          description: attachment.description ?? "",
        }),
      ),
    };
  }
  if (attachment.kind === "poll") {
    return {
      ...base,
      pollHash: await sha256Hex(
        JSON.stringify({
          question: attachment.question,
          options: attachment.options,
          duration: attachment.duration,
        }),
      ),
    };
  }
  if (attachment.kind === "reshare") {
    return { ...base, reshareParent: attachment.parent };
  }
  return base;
}

/** Compares a stored "sent" delivery receipt against a candidate post identity. */
function diffSentReceipt(
  receipt: Record<string, unknown>,
  text: string,
  identity: PostIdentity,
): string[] {
  const sent = (receipt.result as { text?: string } | undefined)?.text;
  // Receipts without optional fields are compared on the fields they carry.
  return [
    sent !== text && "text",
    receipt.visibility !== undefined &&
    receipt.visibility !== identity.visibility && "visibility",
    receipt.imageHash !== undefined &&
    receipt.imageHash !== identity.imageHash && "image",
    receipt.imageAltText !== undefined &&
    receipt.imageAltText !== identity.imageAltText && "image alt text",
    receipt.documentHash !== undefined &&
    receipt.documentHash !== identity.documentHash && "document",
    receipt.documentTitle !== undefined &&
    receipt.documentTitle !== identity.documentTitle && "document title",
    receipt.articleHash !== undefined &&
    receipt.articleHash !== identity.articleHash && "article",
    receipt.pollHash !== undefined &&
    receipt.pollHash !== identity.pollHash && "poll",
    receipt.reshareParent !== undefined &&
    receipt.reshareParent !== identity.reshareParent && "reshare parent",
  ].filter((x): x is string => Boolean(x));
}

/** Everything publish sends, worked out without contacting LinkedIn. */
async function preparePost(args: PublishArgs): Promise<{
  text: string;
  commentary: string;
  attachment: PreparedAttachment;
}> {
  const text = prepareText(args.text, args.stripMarkdown);
  const commentary = escapeCommentary(text);
  if (commentary.length > POST_COMMENTARY_MAX) {
    throw new Error(
      `Post commentary is ${commentary.length} characters after escaping (LinkedIn limit is ${POST_COMMENTARY_MAX}); shorten the text`,
    );
  }
  let attachment: PreparedAttachment = { kind: "none" };
  if (args.imagePath || args.imageBase64) {
    attachment = {
      kind: "image",
      image: await loadValidatedImage({
        path: args.imagePath,
        base64: args.imageBase64,
        altText: args.imageAltText,
      }),
    };
  } else if (args.images) {
    const images: PreparedImage[] = [];
    for (const item of args.images) {
      images.push(await loadValidatedImage(item));
    }
    attachment = { kind: "multiImage", images };
  } else if (args.document) {
    attachment = {
      kind: "document",
      document: await loadValidatedDocument(args.document),
    };
  } else if (args.article) {
    const thumbnail = args.article.thumbnailPath || args.article.thumbnailBase64
      ? await loadValidatedImage({
        path: args.article.thumbnailPath,
        base64: args.article.thumbnailBase64,
      })
      : undefined;
    attachment = {
      kind: "article",
      source: args.article.source,
      title: args.article.title.trim(),
      description: args.article.description,
      thumbnail,
    };
  } else if (args.poll) {
    attachment = {
      kind: "poll",
      question: args.poll.question.trim(),
      options: args.poll.options.map((opt) => opt.trim()),
      duration: args.poll.duration,
    };
  } else if (args.reshareOf) {
    attachment = {
      kind: "reshare",
      parent: normalizePostUrn(args.reshareOf),
    };
  }
  return { text, commentary, attachment };
}

/** Writes what publish would send, without contacting LinkedIn. */
async function preview(
  args: PublishArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  ctx.logger.info("Preparing a preview");
  const { text, commentary, attachment } = await preparePost(args);

  let deliveryStatus:
    | "none"
    | "new"
    | "retry"
    | "already-sent"
    | "conflict"
    | "uncertain" = "none";
  let deliveryDetail = "";
  if (args.deliveryKey) {
    const receiptName = `delivery-${args.deliveryKey}`;
    const receipt = await ctx.readResource?.(receiptName);
    if (!receipt) {
      deliveryStatus = "new";
    } else if (receipt.status === "failed") {
      deliveryStatus = "retry";
      deliveryDetail = `${receiptName} previously failed and may be retried`;
    } else if (receipt.status === "sending") {
      deliveryStatus = "uncertain";
      deliveryDetail =
        `${receiptName} has an uncertain send; reconcile before publishing`;
      ctx.logger.warning("{deliveryDetail}", { deliveryDetail });
    } else if (receipt.status === "sent") {
      const identity = await computeIdentity(args.visibility, attachment);
      const changed = diffSentReceipt(receipt, text, identity);
      if (changed.length) {
        deliveryStatus = "conflict";
        deliveryDetail = `${receiptName} was already used for different ${
          changed.join(" and ")
        }; choose a new deliveryKey`;
        ctx.logger.warning("{deliveryDetail}", { deliveryDetail });
      } else {
        deliveryStatus = "already-sent";
        deliveryDetail =
          `${receiptName} was already sent with identical inputs`;
      }
    }
  }

  const primaryImage = attachment.kind === "image"
    ? attachment.image
    : attachment.kind === "multiImage"
    ? attachment.images[0]
    : attachment.kind === "article"
    ? attachment.thumbnail
    : undefined;
  const imageCount = attachment.kind === "image"
    ? 1
    : attachment.kind === "multiImage"
    ? attachment.images.length
    : attachment.kind === "article" && attachment.thumbnail
    ? 1
    : 0;
  const imageBytes = attachment.kind === "multiImage"
    ? attachment.images.reduce((sum, img) => sum + img.bytes.length, 0)
    : primaryImage?.bytes.length ?? 0;

  const handle = await ctx.writeResource("preview", "preview", {
    text,
    commentary,
    textLength: text.length,
    commentaryLength: commentary.length,
    visibility: args.visibility,
    attachmentType: attachment.kind,
    imageType: primaryImage?.format ?? "",
    imageBytes,
    imageWidth: primaryImage?.dimensions?.width ?? 0,
    imageHeight: primaryImage?.dimensions?.height ?? 0,
    gifFrames: primaryImage?.gifFrames ?? 0,
    imageCount,
    imageAltText: attachment.kind === "image" ? attachment.image.altText : "",
    documentType: attachment.kind === "document"
      ? attachment.document.format
      : "",
    documentBytes: attachment.kind === "document"
      ? attachment.document.bytes.length
      : 0,
    documentTitle: attachment.kind === "document"
      ? attachment.document.title
      : "",
    articleSource: attachment.kind === "article" ? attachment.source : "",
    articleTitle: attachment.kind === "article" ? attachment.title : "",
    articleDescription: attachment.kind === "article"
      ? attachment.description ?? ""
      : "",
    pollQuestion: attachment.kind === "poll" ? attachment.question : "",
    pollOptions: attachment.kind === "poll" ? attachment.options : [],
    pollDuration: attachment.kind === "poll" ? attachment.duration : "",
    reshareParent: attachment.kind === "reshare" ? attachment.parent : "",
    deliveryStatus,
    deliveryDetail,
    previewedAt: new Date().toISOString(),
  });
  ctx.logger.info("Would publish: {commentary}", { commentary });
  return { dataHandles: [handle] };
}

/** Resolves and caches the member URN required as the `author` on every post. */
async function resolveAuthorUrn(
  accessToken: string,
  ctx: MethodContext,
): Promise<string> {
  if (ctx.globalArgs.authorUrn) return ctx.globalArgs.authorUrn;

  const tokenFingerprint = await sha256Hex(accessToken);
  const cached = await ctx.readResource?.("member");
  if (cached?.authorUrn && cached.tokenFingerprint === tokenFingerprint) {
    return cached.authorUrn as string;
  }

  const resp = await fetchIdempotent(
    "https://api.linkedin.com/v2/userinfo",
    { headers: { "Authorization": `Bearer ${accessToken}` } },
    15_000,
    2,
    ctx.timing?.retryDelayMs,
  );
  if (!resp.ok) {
    throw new Error(
      formatLinkedInError(
        "Couldn't resolve member URN from the access token",
        resp.status,
        await resp.text(),
        resp.headers,
        "either the token lacks openid+profile scope, or set authorUrn directly in globalArguments",
      ),
    );
  }
  const json = await parseJson<UserinfoResponse>(resp, "LinkedIn userinfo");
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
): Promise<{ dataHandles: DataHandle[] }> {
  const { accessToken, clientId, clientSecret, authorUrn } = ctx.globalArgs;
  ctx.logger.info("Checking the access token");
  const userinfo = await fetchIdempotent(
    "https://api.linkedin.com/v2/userinfo",
    { headers: { "Authorization": `Bearer ${accessToken}` } },
    15_000,
    2,
    ctx.timing?.retryDelayMs,
  );
  let name = "";
  if (userinfo.ok) {
    name = (await parseJson<UserinfoResponse>(userinfo, "LinkedIn userinfo"))
      .name ?? "";
  } else await cancelBody(userinfo);

  let introspectStatus = 0;
  let tokenActive: boolean | undefined;
  let scopes: string[] = [];
  let missingRequiredScopes: string[] = [];
  if (clientId && clientSecret) {
    const response = await introspectToken(
      accessToken,
      clientId,
      clientSecret,
      15_000,
      2,
      ctx.timing?.retryDelayMs,
    );
    introspectStatus = response.status;
    if (response.ok) {
      const body = await parseJson<IntrospectResponse>(
        response,
        "LinkedIn token introspection",
      );
      tokenActive = body.active === true;
      scopes = String(body.scope ?? "").split(/[ ,]+/).filter(Boolean);
      missingRequiredScopes = missingRequiredTokenScopes(scopes, authorUrn);
      if (missingRequiredScopes.length) {
        ctx.logger.warning(
          "Token is missing required scopes ({scopes}); publish or member lookup may fail",
          { scopes: missingRequiredScopes.join(", ") },
        );
      }
    } else await cancelBody(response);
  }

  const handle = await ctx.writeResource("whoami", "whoami", {
    userinfoStatus: userinfo.status,
    name,
    introspectStatus,
    tokenActive,
    scopes,
    missingRequiredScopes,
    checkedAt: new Date().toISOString(),
  });
  ctx.logger.info("Identity check answered HTTP {status}", {
    status: userinfo.status,
  });
  return { dataHandles: [handle] };
}

/**
 * Reports when the access token expires and whether required scopes are present,
 * using LinkedIn's introspection endpoint.
 */
async function checkTokenExpiry(
  args: CheckTokenExpiryArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const { accessToken, clientId, clientSecret, authorUrn } = ctx.globalArgs;
  if (!clientId || !clientSecret) {
    throw new Error(
      "checkTokenExpiry needs clientId and clientSecret configured for token introspection",
    );
  }
  ctx.logger.info("Reading the token expiry");
  const resp = await introspectToken(
    accessToken,
    clientId,
    clientSecret,
    15_000,
    2,
    ctx.timing?.retryDelayMs,
  );
  if (!resp.ok) {
    throw new Error(
      formatLinkedInError(
        "LinkedIn token introspection error",
        resp.status,
        await resp.text(),
        resp.headers,
      ),
    );
  }
  const parsed = await parseJson<IntrospectResponse>(
    resp,
    "LinkedIn token introspection",
  );
  const active = parsed.active === true;
  const scopes = String(parsed.scope ?? "").split(/[ ,]+/).filter(Boolean);
  const missingRequiredScopes = active && parsed.scope !== undefined
    ? missingRequiredTokenScopes(scopes, authorUrn)
    : [];
  const expiresAtMs = typeof parsed.expires_at === "number"
    ? parsed.expires_at * 1000
    : 0;
  const daysRemaining = expiresAtMs > 0
    ? Math.floor((expiresAtMs - Date.now()) / 86_400_000)
    : -1;
  // The boundary is inclusive: warnDays days left already warns.
  const needsRenewal = !active || expiresAtMs === 0 ||
    daysRemaining <= args.warnDays || missingRequiredScopes.length > 0;
  const expiresAt = expiresAtMs > 0 ? new Date(expiresAtMs).toISOString() : "";
  const detail = !active
    ? "LinkedIn access token is no longer active -- regenerate it now."
    : missingRequiredScopes.length > 0
    ? `LinkedIn access token is missing required scope(s): ${
      missingRequiredScopes.join(", ")
    } -- regenerate it with those scopes.`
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
    scopes,
    missingRequiredScopes,
    detail,
    checkedAt: new Date().toISOString(),
  });

  return { dataHandles: [handle] };
}

/**
 * Looks up posts by URN and reports the commentary LinkedIn actually stored.
 * Deduplicates URNs, queries with bounded concurrency, and keeps partial
 * results when an individual URN fails.
 */
async function list(
  args: ListArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const uniqueUrns = [...new Set(args.postUrns.map(normalizePostUrn))];
  ctx.logger.info("Looking up {count} posts", { count: uniqueUrns.length });

  const posts = await mapWithConcurrency(uniqueUrns, 4, async (postUrn) => {
    try {
      const resp = await fetchIdempotent(
        `https://api.linkedin.com/rest/posts/${encodeURIComponent(postUrn)}`,
        { headers: restHeaders(ctx.globalArgs) },
        15_000,
        2,
        ctx.timing?.retryDelayMs,
      );

      if (resp.status === 404) {
        await cancelBody(resp);
        return {
          id: postUrn,
          commentary: "",
          commentaryLength: 0,
          lifecycleState: "NOT_FOUND",
          createdAt: "",
          error: "",
        };
      }
      if (!resp.ok) {
        return {
          id: postUrn,
          commentary: "",
          commentaryLength: 0,
          lifecycleState: "ERROR",
          createdAt: "",
          error: formatLinkedInError(
            "LinkedIn API error",
            resp.status,
            await resp.text(),
            resp.headers,
          ),
        };
      }

      const el = await parseJson<LinkedInPostResponse>(resp, "LinkedIn post");
      return {
        id: el.id ?? postUrn,
        commentary: el.commentary ?? "",
        commentaryLength: (el.commentary ?? "").length,
        lifecycleState: el.lifecycleState ?? "",
        createdAt: el.createdAt ? new Date(el.createdAt).toISOString() : "",
        error: "",
      };
    } catch (err) {
      return {
        id: postUrn,
        commentary: "",
        commentaryLength: 0,
        lifecycleState: "ERROR",
        createdAt: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  if (posts.every((post) => post.lifecycleState === "ERROR")) {
    throw new Error(`No post could be read: ${posts[0].error}`);
  }

  const handle = await ctx.writeResource("list", "list", {
    posts,
    checkedAt: new Date().toISOString(),
  });
  ctx.logger.info("Looked up {count} posts", { count: posts.length });

  return { dataHandles: [handle] };
}

async function publish(
  args: PublishArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const { accessToken } = ctx.globalArgs;
  ctx.logger.info("Publishing with visibility {visibility}", {
    visibility: args.visibility,
  });
  const receiptName = args.deliveryKey ? `delivery-${args.deliveryKey}` : "";
  const receipt = receiptName
    ? await requireReadResource(ctx, args.deliveryKey!)(receiptName)
    : null;
  const { text, commentary, attachment } = await preparePost(args);
  const postName = args.instanceName ??
    defaultInstanceName("post", args.deliveryKey);
  const identity = await computeIdentity(args.visibility, attachment);

  if (receipt?.status === "sent") {
    const changed = diffSentReceipt(receipt, text, identity);
    if (changed.length) {
      throw new Error(
        `${receiptName} was already used for different ${
          changed.join(" and ")
        }; use a new deliveryKey`,
      );
    }
    const handle = await ctx.writeResource("post", postName, receipt.result);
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

  let imageUrn = "";
  let imageUrns: string[] = [];
  let documentUrn = "";
  let articleUrl = "";
  let reshareParent = "";
  let content: Record<string, unknown> | undefined;
  let reshareContext: Record<string, unknown> | undefined;

  if (attachment.kind === "image") {
    imageUrn = await uploadImage(
      attachment.image.bytes,
      attachment.image.format,
      authorUrn,
      ctx.globalArgs,
      ctx.logger,
      ctx.timing,
    );
    imageUrns = [imageUrn];
    content = {
      media: { id: imageUrn, altText: attachment.image.altText },
    };
  } else if (attachment.kind === "multiImage") {
    const uploaded = await mapWithConcurrency(
      attachment.images,
      3,
      async (img) => {
        const urn = await uploadImage(
          img.bytes,
          img.format,
          authorUrn,
          ctx.globalArgs,
          ctx.logger,
          ctx.timing,
        );
        return {
          id: urn,
          ...(img.altText ? { altText: img.altText } : {}),
        };
      },
    );
    imageUrns = uploaded.map((item) => item.id);
    imageUrn = imageUrns[0] ?? "";
    content = { multiImage: { images: uploaded } };
  } else if (attachment.kind === "document") {
    documentUrn = await uploadDocument(
      attachment.document.bytes,
      attachment.document.format,
      authorUrn,
      ctx.globalArgs,
      ctx.logger,
      ctx.timing,
    );
    content = {
      media: { id: documentUrn, title: attachment.document.title },
    };
  } else if (attachment.kind === "article") {
    articleUrl = attachment.source;
    if (attachment.thumbnail) {
      imageUrn = await uploadImage(
        attachment.thumbnail.bytes,
        attachment.thumbnail.format,
        authorUrn,
        ctx.globalArgs,
        ctx.logger,
        ctx.timing,
      );
      imageUrns = [imageUrn];
    }
    content = {
      article: {
        source: attachment.source,
        title: attachment.title,
        ...(attachment.description
          ? { description: attachment.description }
          : {}),
        ...(imageUrn ? { thumbnail: imageUrn } : {}),
      },
    };
  } else if (attachment.kind === "poll") {
    content = {
      poll: {
        question: attachment.question,
        options: attachment.options.map((opt) => ({ text: opt })),
        settings: { duration: attachment.duration },
      },
    };
  } else if (attachment.kind === "reshare") {
    reshareParent = attachment.parent;
    reshareContext = { parent: attachment.parent };
  }

  const receiptBase = {
    expectedText: text,
    ...identity,
    imageUrn,
    imageUrns,
    documentUrn,
    articleUrl,
    ...(args.instanceName ? { instanceName: args.instanceName } : {}),
  };
  if (receiptName) {
    await ctx.writeResource("deliveryReceipt", receiptName, {
      status: "sending",
      updatedAt: new Date().toISOString(),
      ...receiptBase,
    });
  }
  const resp = await fetch("https://api.linkedin.com/rest/posts", {
    method: "POST",
    headers: restHeaders(ctx.globalArgs, {
      "Content-Type": "application/json",
    }),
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
      ...(content ? { content } : {}),
      ...(reshareContext ? { reshareContext } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!resp.ok) {
    // HTTP 408 Request Timeout leaves the outcome uncertain, like a 5xx.
    if (
      receiptName && resp.status >= 400 && resp.status < 500 &&
      resp.status !== 408
    ) {
      await ctx.writeResource("deliveryReceipt", receiptName, {
        status: "failed",
        updatedAt: new Date().toISOString(),
        ...receiptBase,
      });
    }
    throw new Error(
      formatLinkedInError(
        "LinkedIn API error",
        resp.status,
        await resp.text(),
        resp.headers,
      ),
    );
  }

  // rest/posts returns the created post's URN in the x-restli-id response
  // header, not the (empty) 201 body -- easy to miss when reading their docs.
  const postUrn = resp.headers.get("x-restli-id") ?? "";
  await cancelBody(resp);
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
  const postRecord = {
    text,
    postUrn,
    postUrl,
    imageUrn,
    imageUrns,
    documentUrn,
    articleUrl,
    reshareParent,
    publishedAt,
  };

  if (receiptName) {
    await ctx.writeResource("deliveryReceipt", receiptName, {
      status: "sent",
      ...receiptBase,
      updatedAt: publishedAt,
      result: postRecord,
    });
  }
  const handle = await ctx.writeResource("post", postName, postRecord);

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

/** Updates an existing post's commentary in place via LinkedIn PARTIAL_UPDATE. */
async function editPost(
  args: EditArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const postUrn = normalizePostUrn(args.postUrn);
  const text = prepareText(args.text, args.stripMarkdown);
  const commentary = escapeCommentary(text);
  if (commentary.length > POST_COMMENTARY_MAX) {
    throw new Error(
      `Post commentary is ${commentary.length} characters after escaping (LinkedIn limit is ${POST_COMMENTARY_MAX}); shorten the text`,
    );
  }

  ctx.logger.info("Editing LinkedIn post {postUrn}", { postUrn });
  const resp = await fetchIdempotent(
    `https://api.linkedin.com/rest/posts/${encodeURIComponent(postUrn)}`,
    {
      method: "POST",
      headers: restHeaders(ctx.globalArgs, {
        "Content-Type": "application/json",
        "X-RestLi-Method": "PARTIAL_UPDATE",
      }),
      body: JSON.stringify({ patch: { "$set": { commentary } } }),
    },
    20_000,
    2,
    ctx.timing?.retryDelayMs,
  );

  if (!resp.ok) {
    throw new Error(
      formatLinkedInError(
        "LinkedIn API error",
        resp.status,
        await resp.text(),
        resp.headers,
      ),
    );
  }
  await cancelBody(resp);

  const postUrl = `https://www.linkedin.com/feed/update/${
    encodeURIComponent(postUrn)
  }/`;
  const editedAt = new Date().toISOString();
  const handle = await ctx.writeResource(
    "edit",
    markerName("edit", postUrn),
    { postUrn, postUrl, text, commentary, editedAt },
  );

  ctx.logger.info("Edited LinkedIn post: {postUrl}", { postUrl });
  return { dataHandles: [handle] };
}

async function comment(
  args: CommentArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const { accessToken } = ctx.globalArgs;
  const postUrn = normalizePostUrn(args.postUrn);
  const text = prepareText(args.text, args.stripMarkdown);
  if (text.length > COMMENT_TEXT_MAX) {
    throw new Error(
      `Comment text is ${text.length} characters (LinkedIn limit is ${COMMENT_TEXT_MAX}); shorten the text`,
    );
  }
  ctx.logger.info("Commenting on {postUrn}", { postUrn });
  const commentName = args.instanceName ??
    defaultInstanceName("comment", args.deliveryKey);
  const receiptName = args.deliveryKey
    ? `delivery_comment-${args.deliveryKey}`
    : "";
  const receipt = receiptName
    ? await requireReadResource(ctx, args.deliveryKey!)(receiptName)
    : null;
  const target = {
    postUrn,
    expectedText: text,
    ...(args.instanceName ? { instanceName: args.instanceName } : {}),
  };
  if (receipt && receipt.status !== "failed") {
    if (receipt.postUrn !== postUrn || receipt.expectedText !== text) {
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
      postUrn,
      text,
      commentId: receipt.commentId ?? "",
      commentedAt: receipt.commentedAt ?? receipt.updatedAt,
    });
    ctx.logger.info("{receiptName} was already sent, nothing posted", {
      receiptName,
    });
    return { dataHandles: [handle] };
  }
  const authorUrn = await resolveAuthorUrn(accessToken, ctx);

  const record = async (status: string, commentId = "", commentedAt = "") => {
    if (!receiptName) return;
    const now = new Date().toISOString();
    await ctx.writeResource("commentReceipt", receiptName, {
      status,
      ...target,
      commentId,
      ...(commentedAt ? { commentedAt } : {}),
      updatedAt: now,
    });
  };
  await record("sending");
  const resp = await fetch(
    `https://api.linkedin.com/rest/socialActions/${
      encodeURIComponent(postUrn)
    }/comments`,
    {
      method: "POST",
      headers: restHeaders(ctx.globalArgs, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        actor: authorUrn,
        object: postUrn,
        message: { text },
      }),
      signal: AbortSignal.timeout(20_000),
    },
  );

  if (!resp.ok) {
    // HTTP 408 Request Timeout leaves the outcome uncertain, like a 5xx.
    if (resp.status >= 400 && resp.status < 500 && resp.status !== 408) {
      await record("failed");
    }
    const extraHint = resp.status === 403
      ? "commenting needs LinkedIn's Community Management API (w_member_social_feed)"
      : undefined;
    throw new Error(
      formatLinkedInError(
        "LinkedIn API error",
        resp.status,
        await resp.text(),
        resp.headers,
        extraHint,
      ),
    );
  }

  // Same shape as publish(): the created comment's id comes back in the
  // x-restli-id response header, not the JSON body.
  const commentId = resp.headers.get("x-restli-id") ?? "";
  await cancelBody(resp);
  if (!commentId) {
    // The receipt stays "sending": the comment may exist, so no automatic retry.
    throw new Error(
      "LinkedIn accepted the comment but returned no ID. Check the post before retrying" +
        (receiptName ? `, then reconcile ${receiptName}` : ""),
    );
  }
  const commentedAt = new Date().toISOString();
  await record("sent", commentId, commentedAt);

  const handle = await ctx.writeResource(
    "comment",
    commentName,
    { postUrn, text, commentId, commentedAt },
  );

  ctx.logger.info("Commented on {postUrn}: {commentId}", {
    postUrn,
    commentId,
  });

  return { dataHandles: [handle] };
}

async function deletePost(
  args: DeleteArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const postUrn = normalizePostUrn(args.postUrn);
  ctx.logger.info("Deleting {postUrn}", { postUrn });
  const resp = await fetchIdempotent(
    `https://api.linkedin.com/rest/posts/${encodeURIComponent(postUrn)}`,
    {
      method: "DELETE",
      headers: restHeaders(ctx.globalArgs, { "X-RestLi-Method": "DELETE" }),
    },
    15_000,
    2,
    ctx.timing?.retryDelayMs,
  );

  // Deletions are idempotent -- LinkedIn returns 204 whether or not the
  // post still existed, so this only throws on a genuine error.
  if (!resp.ok) {
    throw new Error(
      formatLinkedInError(
        "LinkedIn API error",
        resp.status,
        await resp.text(),
        resp.headers,
      ),
    );
  }
  await cancelBody(resp);

  const deletedAt = new Date().toISOString();
  const handle = await ctx.writeResource(
    "deletion",
    markerName("deletion", postUrn),
    { postUrn, deletedAt },
  );

  ctx.logger.info("Deleted LinkedIn post {postUrn}", { postUrn });

  return { dataHandles: [handle] };
}

/** Resolves an uncertain post or comment send after inspecting LinkedIn. */
async function reconcileDelivery(
  args: ReconcileDeliveryArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  ctx.logger.info("Reconciling the {kind} delivery {deliveryKey}", {
    kind: args.kind,
    deliveryKey: args.deliveryKey,
  });
  const isComment = args.kind === "comment";
  const spec = isComment ? "commentReceipt" : "deliveryReceipt";
  const name = (isComment ? "delivery_comment-" : "delivery-") +
    args.deliveryKey;
  const receipt = await requireReadResource(ctx, args.deliveryKey)(name);
  if (!receipt) {
    throw new Error("No delivery receipt exists for this key");
  }
  if (receipt.status === "sent") {
    throw new Error("Delivery already has a successful receipt");
  }
  if (receipt.status !== "sending") {
    throw new Error(
      "Delivery receipt is already marked failed and can be retried directly",
    );
  }
  if (args.confirmedAbsent) {
    if (args.postUrn || args.confirmedPublished || args.commentId) {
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
    const commentedAt = (receipt.updatedAt as string | undefined) ??
      new Date().toISOString();
    const commentId = args.commentId ??
      (receipt.commentId as string | undefined) ?? "";
    const commentName = (receipt.instanceName as string | undefined) ??
      `comment-${args.deliveryKey}`;
    const receiptHandle = await ctx.writeResource(spec, name, {
      ...receipt,
      status: "sent",
      commentId,
      commentedAt,
      updatedAt: new Date().toISOString(),
    });
    const commentHandle = await ctx.writeResource("comment", commentName, {
      postUrn: receipt.postUrn as string,
      text: receipt.expectedText as string,
      commentId,
      commentedAt,
    });
    ctx.logger.info("{name} recorded as sent", { name });
    return { dataHandles: [receiptHandle, commentHandle] };
  }
  if (!args.postUrn) {
    throw new Error(
      "Inspect the account, then provide the post URN or confirmedAbsent=true",
    );
  }
  const postUrn = normalizePostUrn(args.postUrn);
  const expected = receipt.expectedText as string | undefined;
  if (!expected) {
    throw new Error("The receipt has no recorded text to reconcile");
  }
  let readImageUrns: string[] = [];
  let readDocumentUrn = "";
  let readArticleUrl = "";
  let readReshareParent = "";
  if (!args.confirmedPublished) {
    const response = await fetchIdempotent(
      "https://api.linkedin.com/rest/posts/" + encodeURIComponent(postUrn),
      { headers: restHeaders(ctx.globalArgs) },
      15_000,
      2,
      ctx.timing?.retryDelayMs,
    );
    if (!response.ok) {
      await cancelBody(response);
      throw new Error(
        `Could not read the post (HTTP ${response.status}). Reading needs restricted access; check it yourself and pass confirmedPublished=true`,
      );
    }
    const post = await parseJson<LinkedInPostResponse>(
      response,
      "LinkedIn post",
    );
    const author = await resolveAuthorUrn(ctx.globalArgs.accessToken, ctx);
    const visibilityMismatch = Boolean(
      receipt.visibility && post.visibility &&
        post.visibility !== receipt.visibility,
    );
    if (
      post.author !== author || post.lifecycleState !== "PUBLISHED" ||
      visibilityMismatch ||
      plainCommentary(post.commentary ?? "") !== expected
    ) {
      throw new Error(
        "The supplied post does not match the recorded author, visibility and text",
      );
    }
    if (post.content?.multiImage?.images?.length) {
      readImageUrns = post.content.multiImage.images
        .map((img) => img.id)
        .filter((id): id is string => Boolean(id));
    } else if (post.content?.media?.id) {
      if (post.content.media.id.startsWith("urn:li:document:")) {
        readDocumentUrn = post.content.media.id;
      } else {
        readImageUrns = [post.content.media.id];
      }
    } else if (post.content?.article?.thumbnail) {
      readImageUrns = [post.content.article.thumbnail];
    }
    readArticleUrl = post.content?.article?.source ?? "";
    readReshareParent = post.reshareContext?.parent ?? "";
  }
  const savedImageUrns = Array.isArray(receipt.imageUrns)
    ? (receipt.imageUrns as string[])
    : receipt.imageUrn
    ? [receipt.imageUrn as string]
    : [];
  const imageUrns = readImageUrns.length ? readImageUrns : savedImageUrns;
  const imageUrn = imageUrns[0] ?? (receipt.imageUrn as string | undefined) ??
    "";
  const documentUrn = readDocumentUrn ||
    (receipt.documentUrn as string | undefined) || "";
  const articleUrl = readArticleUrl ||
    (receipt.articleUrl as string | undefined) || "";
  const reshareParent = readReshareParent ||
    (receipt.reshareParent as string | undefined) || "";
  const result = {
    text: expected,
    postUrn,
    postUrl: "https://www.linkedin.com/feed/update/" +
      encodeURIComponent(postUrn) + "/",
    imageUrn,
    imageUrns,
    documentUrn,
    articleUrl,
    reshareParent,
    // When the send was attempted, not when it was reconciled.
    publishedAt: (receipt.updatedAt as string | undefined) ??
      new Date().toISOString(),
    verified: !args.confirmedPublished,
  };
  const postName = (receipt.instanceName as string | undefined) ??
    `post-${args.deliveryKey}`;
  const handle = await ctx.writeResource("deliveryReceipt", name, {
    ...receipt,
    status: "sent",
    updatedAt: new Date().toISOString(),
    result,
  });
  const post = await ctx.writeResource("post", postName, result);
  const handles = [handle, post];
  if (receipt.visibility && receipt.visibility !== "PUBLIC") {
    handles.push(
      await ctx.writeResource(
        "restricted",
        markerName("restricted", postUrn),
        { postUrn, visibility: receipt.visibility },
      ),
    );
  }
  ctx.logger.info("{name} recorded as sent", { name });
  return { dataHandles: handles };
}

/** Checks public reachability of posts with deduplication and bounded concurrency. */
async function checkPosts(
  args: CheckPostsArgs,
  ctx: MethodContext,
): Promise<{ dataHandles: DataHandle[] }> {
  const uniqueUrns = [...new Set(args.postUrns.map(normalizePostUrn))];
  ctx.logger.info("Checking {count} posts", { count: uniqueUrns.length });

  type ItemStatus =
    | "reachable"
    | "missing"
    | "unverified"
    | "restricted"
    | "deleted";
  const results = new Array<{ postUrn: string; status: ItemStatus }>(
    uniqueUrns.length,
  );
  const pending: { index: number; urn: string }[] = [];

  for (let i = 0; i < uniqueUrns.length; i++) {
    const urn = uniqueUrns[i];
    if (await ctx.readResource?.(markerName("deletion", urn))) {
      results[i] = { postUrn: urn, status: "deleted" };
      continue;
    }
    if (await ctx.readResource?.(markerName("restricted", urn))) {
      results[i] = { postUrn: urn, status: "restricted" };
      continue;
    }
    pending.push({ index: i, urn });
  }

  await mapWithConcurrency(pending, 4, async (next) => {
    const status = await publicPostStatus(next.urn);
    results[next.index] = {
      postUrn: next.urn,
      status: status === "unavailable" ? "unverified" : status,
    };
  });

  const warnings: string[] = [];
  let checked = 0;
  let unverified = 0;
  let deleted = 0;
  for (const item of results) {
    if (item.status === "deleted") {
      deleted++;
    } else if (item.status === "restricted") {
      unverified++;
    } else {
      checked++;
      if (item.status === "missing") {
        warnings.push(
          `${item.postUrn}: no longer publicly reachable (HTTP 404/410); inspect the account before any republish`,
        );
      } else if (item.status === "unverified") {
        unverified++;
      }
    }
  }

  const handle = await ctx.writeResource("postHealth", "postHealth", {
    healthy: warnings.length === 0,
    warnings,
    results,
    checkedAt: new Date().toISOString(),
    checked,
    unverified,
    deleted,
  });
  ctx.logger.info("{missing} missing, {unverified} unverified", {
    missing: warnings.length,
    unverified,
  });
  return { dataHandles: [handle] };
}

/**
 * Pre-flight: stops a send early when LinkedIn says the token is inactive. It
 * fails open quickly without retries so a degraded introspection endpoint
 * never stalls or blocks publishing.
 */
async function tokenActive(
  ctx: { globalArgs: GlobalArgs; timing?: ClientTiming },
): Promise<{ pass: boolean; errors?: string[] }> {
  const { accessToken, clientId, clientSecret } = ctx.globalArgs;
  if (!clientId || !clientSecret) return { pass: true };
  try {
    const response = await introspectToken(
      accessToken,
      clientId,
      clientSecret,
      5_000,
      0,
      ctx.timing?.retryDelayMs,
    );
    if (!response.ok) {
      await cancelBody(response);
      return { pass: true };
    }
    const parsed = await parseJson<IntrospectResponse>(
      response,
      "LinkedIn token introspection",
    );
    if (parsed.active !== false) return { pass: true };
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

/** The `@gklijs/linkedin` behavior: publishing, editing, verification and token checks. */
export const behavior = {
  type: "@gklijs/linkedin" as const,
  version: "2026.12.17.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.03.1",
      description: "First published release; global arguments are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.17.1",
      description: "Version bump; globalArguments fields are unchanged.",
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
        textLength: z.number().default(0),
        commentaryLength: z.number().default(0),
        visibility: z.string(),
        attachmentType: z.enum([
          "none",
          "image",
          "multiImage",
          "document",
          "article",
          "poll",
          "reshare",
        ]).default("none"),
        imageType: z.string(),
        imageBytes: z.number(),
        imageWidth: z.number().default(0),
        imageHeight: z.number().default(0),
        gifFrames: z.number().default(0),
        imageCount: z.number().default(0),
        imageAltText: z.string(),
        documentType: z.string().default(""),
        documentBytes: z.number().default(0),
        documentTitle: z.string().default(""),
        articleSource: z.string().default(""),
        articleTitle: z.string().default(""),
        articleDescription: z.string().default(""),
        pollQuestion: z.string().default(""),
        pollOptions: z.array(z.string()).default([]),
        pollDuration: z.string().default(""),
        reshareParent: z.string().default(""),
        deliveryStatus: z.enum([
          "none",
          "new",
          "retry",
          "already-sent",
          "conflict",
          "uncertain",
        ]).default("none"),
        deliveryDetail: z.string().default(""),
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
        results: z.array(PostCheckItemSchema).default([]),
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
        imageAltText: z.string().optional(),
        documentHash: z.string().optional(),
        documentTitle: z.string().optional(),
        articleHash: z.string().optional(),
        pollHash: z.string().optional(),
        reshareParent: z.string().optional(),
        imageUrn: z.string().optional(),
        imageUrns: z.array(z.string()).optional(),
        documentUrn: z.string().optional(),
        articleUrl: z.string().optional(),
        instanceName: z.string().optional(),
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
        commentedAt: z.string().optional(),
        instanceName: z.string().optional(),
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
    edit: {
      description:
        "Record of an edited LinkedIn post (factory: one per edited post)",
      schema: EditResultSchema,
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
      appliesTo: ["publish", "edit", "comment", "delete"],
      execute: tokenActive,
    },
  },
  methods: {
    reconcileDelivery: {
      description:
        "Resolve an uncertain send: give the existing post (read back, or confirmedPublished=true if your app cannot read posts), or confirmedAbsent=true to permit a retry",
      arguments: ReconcileDeliveryArgsSchema,
      execute: reconcileDelivery,
    },
    checkPosts: {
      description:
        "Check that recent LinkedIn posts are still publicly reachable, with an anonymous request that identifies itself. Only a confirmed 404/410 is a warning; when LinkedIn cannot be asked (rate limits, bot checks, network) the post is counted as unverified, never as missing.",
      arguments: CheckPostsArgsSchema,
      execute: checkPosts,
    },
    preview: {
      description:
        "Show exactly what publish would send, without contacting LinkedIn.",
      arguments: PublishArgsSchema,
      execute: preview,
    },
    publish: {
      description:
        "Publish a plain-text post (public by default) as the authenticated member, optionally with one image, a multi-image gallery (2-20 images), a PDF/PPT/PPTX/DOC/DOCX document carousel, an article link card, a poll, or a reshare.",
      arguments: PublishArgsSchema,
      execute: publish,
    },
    edit: {
      description:
        "Edit an existing LinkedIn post's commentary in place via PARTIAL_UPDATE.",
      arguments: EditArgsSchema,
      execute: editPost,
    },
    whoami: {
      description:
        "Diagnostic: check the token against the identity endpoint and report its scopes.",
      arguments: z.object({}),
      execute: whoami,
    },
    checkTokenExpiry: {
      description:
        "Introspect the configured access token and report its expiry and scopes, with needsRenewal set when inactive, missing required scopes, or expiring within warnDays (default 7).",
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
