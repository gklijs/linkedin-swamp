# @gklijs/linkedin

A [swamp](https://swamp-club.com) extension to post on LinkedIn as yourself, and
to hear about an expiring access token before your posts silently stop.

## Install

```bash
swamp extension pull @gklijs/linkedin
```

## Get credentials

1. Create an app in the
   [LinkedIn Developer portal](https://www.linkedin.com/developers/apps) and add
   the products **Share on LinkedIn** and **Sign In with LinkedIn using OpenID
   Connect**.
2. Generate a token with the
   [token generator](https://www.linkedin.com/developers/tools/oauth/token-generator),
   with the scopes `w_member_social`, `openid` and `profile`.
3. Note the app's client ID and client secret (needed for the expiry check).

## Set up

Store the secrets in a vault. Each command prompts for the value:

```bash
swamp vault create local_encryption secrets
swamp vault put secrets LINKEDIN_TOKEN
swamp vault put secrets LINKEDIN_CLIENT_SECRET
```

Create the behavior, then set its global arguments with
`swamp behavior edit linkedin`:

```bash
swamp behavior create @gklijs/linkedin linkedin
```

```yaml
globalArguments:
  accessToken: "${{ vault.get(secrets, LINKEDIN_TOKEN) }}"
  clientId: your-client-id
  clientSecret: "${{ vault.get(secrets, LINKEDIN_CLIENT_SECRET) }}"
```

Without the `openid` and `profile` scopes, also set `authorUrn`
(`urn:li:person:<id>`).

## Use

`publish` posts **publicly** and immediately. `preview` takes the same inputs
and shows what would be sent, without contacting LinkedIn.

```bash
swamp behavior run linkedin preview --input text="Hello from swamp"
swamp behavior run linkedin publish --input text="Hello from swamp" --input deliveryKey=hello-1
swamp behavior run linkedin checkTokenExpiry --input warnDays=7
```

| Method              | What it does                                                                           |
| ------------------- | -------------------------------------------------------------------------------------- |
| `preview`           | Show what `publish` would send, lengths, image size, and `deliveryKey` status          |
| `publish`           | Post text, optionally with images, a document carousel, article card, poll, or reshare |
| `edit`              | Edit an existing post's commentary in place (`PARTIAL_UPDATE`)                         |
| `comment`           | Comment on a post (needs Community Management API access)                              |
| `delete`            | Delete a post                                                                          |
| `list`              | Read posts back by URN, if your app's access level allows it                           |
| `checkPosts`        | Anonymously check that posts are still publicly reachable                              |
| `checkTokenExpiry`  | Report expiry and missing required scopes, setting `needsRenewal`                      |
| `reconcileDelivery` | Resolve a send whose outcome is unknown                                                |
| `whoami`            | Diagnose token, missing required scopes, and identity                                  |

Posts are `PUBLIC` by default; pass `visibility=CONNECTIONS` to limit them.
Methods that take a post URN (`edit`, `delete`, `comment`, `list`, `checkPosts`,
`reconcileDelivery`, `reshareOf`) also accept LinkedIn post URLs
(`https://www.linkedin.com/feed/update/...` or
`https://www.linkedin.com/posts/...-activity-...`).

`checkPosts` deduplicates URNs, skips posts removed with `delete`, counts
connections-only posts as unverified (excluding them from `checked`), and
records a per-URN `results` list. A post removed in another way may also show up
as unverified rather than as a warning: LinkedIn can answer with a sign-up page
instead of "not found".

### Commenting needs more access

`comment` does **not** work with the setup above. LinkedIn refuses it with HTTP
403 (`Not enough permissions to access: partnerApiSocialActions.CREATE`).
Everything else in this README can be set up without it.

According to LinkedIn's documentation, commenting needs the
`w_member_social_feed` permission from the
[Community Management API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management-app-review),
which is only available to registered legal organizations for commercial use,
after a review. If you get it, use a token from that app. `comment` has never
succeeded in testing, as we do not have this access.

### Never post twice

Pass a `deliveryKey` (letters, digits and `-`) to `publish` (and `preview` to
check `deliveryStatus` before sending). Repeating a successful key with the same
text, visibility, image/alt text and article returns the recorded post; if any
of those differ, it fails. If a send ended without a clear answer (HTTP 408,
5xx, a network timeout, or no returned ID), `publish` refuses to retry until you
run `reconcileDelivery` with one of:

- `postUrn=...`: the post is read back and compared (needs restricted read
  access);
- `postUrn=... confirmedPublished=true`: you checked it yourself;
- `confirmedAbsent=true`: nothing was posted, so a retry is allowed.

`comment` takes a `deliveryKey` too. To settle an uncertain comment, look at the
post, then run `reconcileDelivery` with `kind=comment` and either
`confirmedPublished=true` (optionally with `commentId=...`) or
`confirmedAbsent=true`. Reconciling as published writes the `comment` record and
preserves the original send time. Without a `deliveryKey`, neither method
protects against sending twice.

Before `publish`, `comment` and `delete`, the `token-active` pre-flight check
stops the run if LinkedIn reports the token inactive. It needs `clientId` and
`clientSecret`.

### Text

Write plain text. `publish` escapes the characters reserved by LinkedIn's
[little text format](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format),
keeps hashtags working, and verifies the escaped `commentary` fits within
LinkedIn's 3,000-character limit. Mentions are not supported. Comments are sent
as written (up to 1,250 characters).

For drafts that may contain markdown (for example from an LLM), pass
`stripMarkdown=true` to clean headings, links, fenced and inline code,
blockquotes, emphasis, strikethrough, and list markers before escaping.

### Attachments, polls, and reshares

Attach at most one of:

- **One image:** `imagePath` (a PNG, JPEG or GIF file) or `imageBase64`,
  optionally with `imageAltText`.
- **Multiple images (2–20):** `images`, an array of
  `{ path | base64, altText? }` objects sent as a LinkedIn multi-image gallery.
- **Document carousel:** `document` with `path` or `base64` (PDF, PPT, PPTX, DOC
  or DOCX, up to 100 MB) and `title`.
- **Article link card:** `article` with `source` (URL), `title`, and optional
  `description` and `thumbnailPath` or `thumbnailBase64`.
- **Poll:** `poll` with `question` (up to 140 characters), 2–4 unique `options`
  (up to 30 characters each), and `duration` (`ONE_DAY`, `THREE_DAYS`,
  `SEVEN_DAYS`, or `FOURTEEN_DAYS`).
- **Reshare:** `reshareOf` with the parent post's URN or LinkedIn URL.

Images are validated offline for format, size (up to 20 MiB), LinkedIn's pixel
limit (fewer than 36,152,320 pixels), and GIF frame limit (up to 250 frames),
and documents for format and size (up to 100 MB), before anything is uploaded.

## Agent skill

The extension ships a `linkedin-posting` skill, which tells coding agents to
preview and ask before posting, and not to retry an uncertain send.

## Token expiry

Tokens last about 60 days and normally cannot be refreshed. The bundled workflow
fails when renewal is due:

```bash
swamp workflow run @gklijs/linkedin-token-check
swamp workflow run @gklijs/linkedin-token-check --input warnDays=14
```

Add a `trigger` with a `schedule` to run it daily under `swamp serve`, and add a
notification step for your preferred channel.

LinkedIn retires API versions after about a year. When `publish` fails with
`HTTP 426 NONEXISTENT_VERSION`, set the `apiVersion` global argument to a recent
`YYYYMM` (the default is `202611`).

## What has been tried against LinkedIn

With API version `202611`, these were run against LinkedIn: a public text post
(with parentheses, a link and hashtags), a public post with a PNG image from
`imagePath` that was then seen on its public page, and deletion of both. The
token checks (`checkTokenExpiry`, `whoami`) and `checkPosts` have also been run
live.

Connections-only posts, JPEG and GIF uploads, multi-image galleries, document
carousels, article link cards, polls, reshares, `edit`, and `reconcileDelivery`
are covered by tests with a faked API only.

`comment` was tried with a `w_member_social` token and refused, see
[Commenting needs more access](#commenting-needs-more-access). A successful
comment is covered by tests with a faked API only.

## Data and privacy

Post and comment text is stored as swamp data. `whoami` stores your display name
and the token's scopes.

## Development

```bash
deno task test
deno task check
deno task lint
swamp extension quality manifest.yaml
```

Tests replace `fetch` and never contact LinkedIn.

A daily GitHub action opens an issue when LinkedIn publishes an API version
newer than the default `apiVersion`.

## License

MIT
