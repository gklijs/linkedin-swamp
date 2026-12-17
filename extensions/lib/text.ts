// Pure text transformations and length limits for LinkedIn posts and comments.

/** LinkedIn's post commentary character limit. */
export const POST_COMMENTARY_MAX = 3000;

/** LinkedIn's comment character limit. */
export const COMMENT_TEXT_MAX = 1250;

/**
 * Removes common markdown formatting (fenced/inline code, links, headings,
 * blockquotes, emphasis, strikethrough, task lists, horizontal rules and list
 * markers) while keeping plain text, fenced code contents, hashtags,
 * arithmetic, globs and URLs intact.
 */
export function stripMarkdown(text: string): string {
  // Normalize CRLF/CR line endings so regexes behave identically across platforms.
  const normalized = text.replace(/\r\n?/g, "\n");

  // Pick a per-call sentinel guaranteed not to appear anywhere in the input.
  let sentinel = "\uE000";
  while (normalized.includes(sentinel)) sentinel += "\uE000";

  const placeholders: string[] = [];
  const mask = (value: string) =>
    `${sentinel}${placeholders.push(value) - 1}${sentinel}`;

  // Mask fenced code block bodies first so inner code is never altered by markdown regexes.
  const withoutFences = normalized.replace(
    /^[ \t]*(```|~~~)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm,
    (_, _fence: string, code: string) => mask(code.replace(/\n$/, "")),
  );

  // Convert markdown images and links before masking bare URLs.
  const withoutLinks = withoutFences
    .replace(
      /!\[([^\]]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g,
      (_, alt: string) => alt.trim(),
    )
    .replace(
      /\[([^\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g,
      (_, label: string, url: string) =>
        label.trim() === url ? url : `${label} (${url})`,
    );

  // Mask URLs and inline code spans (single or multi-backtick) before emphasis regexes.
  const masked = withoutLinks
    .replace(/https?:\/\/(?:[^\s()]|\([^\s()]*\))+/g, (url) => mask(url))
    .replace(
      /(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g,
      (_, _ticks: string, code: string) => {
        const cleaned =
          code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") &&
            code.trim().length > 0
            ? code.slice(1, -1)
            : code;
        return mask(cleaned);
      },
    );

  const unmaskRegex = new RegExp(`${sentinel}(\\d+)${sentinel}`, "g");

  return masked
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    .replace(
      /^[ \t]*(?:-[ \t]*){3,}$|^[ \t]*(?:\*[ \t]*){3,}$|^[ \t]*(?:_[ \t]*){3,}$/gm,
      "",
    )
    .replace(/~~(?![\s~])([^~\n]*?[^\s~])~~/g, "$1")
    .replace(
      /(?<![\p{L}\p{N}*])\*\*\*(?![\s*])([^*\n]*?[^\s*])\*\*\*(?![\p{L}\p{N}*])/gu,
      "$1",
    )
    .replace(
      /(?<![\p{L}\p{N}_])___(?![\s_])([^_\n]*?[^\s_])___(?![\p{L}\p{N}_])/gu,
      "$1",
    )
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
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+\.[ \t]+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(unmaskRegex, (_, i) => placeholders[Number(i)])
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
export function plainCommentary(commentary: string): string {
  return commentary
    .replace(/\{hashtag\|\\?[#＃]\|((?:\\.|[^}\\])*)\}/g, "#$1")
    .replace(/\\([|{}@[\]()<>#\\*_~])/g, "$1");
}

/** Applies optional markdown clean-up and refuses a result with no content. */
export function prepareText(text: string, strip: boolean): string {
  const prepared = strip ? stripMarkdown(text) : text;
  if (!prepared.trim()) throw new Error("There is no text left to send");
  return prepared;
}
