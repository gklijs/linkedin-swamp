---
name: linkedin-posting
description: >
  Post, comment, delete or verify on LinkedIn with @gklijs/linkedin without
  publishing by accident or twice: preview and approval, uncertain sends,
  expected 403s, drafting text, token setup and renewal.
---

# Posting to LinkedIn safely

`publish`, `edit`, `comment` and `delete` act on a real person's account,
immediately. Confirm method inputs with
`swamp behavior type describe @gklijs/linkedin`.

## Before sending

1. Run `preview` with the same inputs you intend to publish (including
   `deliveryKey`). It contacts nothing and reports `textLength`,
   `commentaryLength`, image dimensions, attachment details, and
   `deliveryStatus`.
2. Check `deliveryStatus` first (`conflict` or `uncertain` must be resolved
   before publishing). Show the user the `text`, visibility, and any image,
   multi-image (`images`), document (`document`), article card (`article`), poll
   (`poll`), or reshare (`reshareOf`) details, and wait for an explicit yes.
   Approval covers that content only; ask again after any change.
3. Run `publish` with a `deliveryKey` that identifies this one post.

The exception is a scheduled workflow the user has already approved. Do not add
or enable a publishing step without that approval.

Ask before `edit`, `comment` and `delete` too. Methods taking a post URN also
accept `https://www.linkedin.com/feed/update/...` or
`https://www.linkedin.com/posts/...-activity-...` URLs.

`comment` needs LinkedIn's Community Management API (`w_member_social_feed`),
which only registered organizations can get. Do not offer it unless the user says
their app has that access.

## When a send fails

- **A clear rejection (HTTP 4xx other than 408):** fix the cause, then publish
  again with the same `deliveryKey`.
- **"outcome uncertain", HTTP 408, a server error (5xx), a timeout or "returned
  no ID":** the post may exist. Do not retry and do not switch to a new key. Ask
  the user to check their profile, then run `reconcileDelivery`:
  - it is there: `postUrn=...`, adding `confirmedPublished=true` if reading it
    back is not permitted;
  - it is not there: `confirmedAbsent=true`.

  Set either confirmation only on what the user saw, never on a guess.
- **"already used for different ...":** the key belongs to another post. Find
  out whether the user wants a second post before choosing a new key.

Give `comment` a `deliveryKey` too. After an uncertain comment, ask the user to
look at the post, then run `reconcileDelivery` with `kind=comment` and what they
saw: `confirmedPublished=true` (optionally with `commentId=...`) or
`confirmedAbsent=true`.

## Reading results

HTTP 403 from `comment` (`partnerApiSocialActions.CREATE`) means the app lacks
Community Management API access. Nothing was posted. Do not retry; tell the user,
and offer the text for them to post by hand.

HTTP 403 from `list` or from reading a post back is normal for apps without
restricted read access. It does not mean the post failed. `checkPosts` makes an
anonymous check instead, returning per-URN `results` where `unverified` or
`restricted` means "cannot tell".

## Writing text

- Pass plain text. Do not add backslashes: reserved characters are escaped for
  you, and `preview`/`publish` enforce the 3,000-character limit on the final
  escaped `commentary`.
- For drafts that may contain markdown (headings, links, code blocks/spans,
  blockquotes, emphasis, strikethrough, lists), set `stripMarkdown=true`, and
  preview.
- Hashtags work as `#word`. Mentions are not supported.

## Token setup and renewal

Scopes: `w_member_social`, `openid`, `profile`. Tokens last about 60 days.
`whoami` reports `missingRequiredScopes` when any required scope is absent.

Never ask the user to paste a token or client secret into the chat. Have them
run this themselves, which prompts for the value:

```bash
swamp vault put <vault> LINKEDIN_TOKEN
```

Token generator:
https://www.linkedin.com/developers/tools/oauth/token-generator

Afterwards run `checkTokenExpiry` (needs `clientId` and `clientSecret`) to
confirm the new token is active. If a post is unexpectedly missing, run it
first.

`whoami` output contains the user's name; keep it out of public reports.
