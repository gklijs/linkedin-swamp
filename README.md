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
swamp behavior run linkedin publish --input text="Hello from swamp"
swamp behavior run linkedin checkTokenExpiry --input warnDays=7
```

| Method              | What it does                                                 |
| ------------------- | ------------------------------------------------------------ |
| `preview`           | Show what `publish` would send                               |
| `publish`           | Post text, optionally with one image (`imageBase64`)         |
| `comment`           | Comment on a post (needs Community Management API access)    |
| `delete`            | Delete a post                                                |
| `list`              | Read posts back by URN, if your app's access level allows it |
| `checkPosts`        | Anonymously check that posts are still publicly reachable    |
| `checkTokenExpiry`  | Report expiry and set `needsRenewal`                         |
| `reconcileDelivery` | Resolve a send whose outcome is unknown                      |
| `whoami`            | Diagnose token and scope problems                            |

Posts are `PUBLIC` by default; pass `visibility=CONNECTIONS` to limit them.

`checkPosts` skips posts removed with `delete`, and counts connections-only
posts as unverified, because an anonymous request cannot see them. A post
removed in another way may also show up as unverified rather than as a warning:
LinkedIn can answer with a sign-up page instead of "not found".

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

Pass a `deliveryKey` (letters, digits and `-`) to `publish`. Repeating a
successful key with the same text, image and visibility returns the recorded
post; if any of those differ, it fails. If a send ended without a clear answer,
`publish` refuses to retry until you run `reconcileDelivery` with one of:

- `postUrn=...`: the post is read back and compared (needs restricted read
  access);
- `postUrn=... confirmedPublished=true`: you checked it yourself;
- `confirmedAbsent=true`: nothing was posted, so a retry is allowed.

`comment` takes a `deliveryKey` too. To settle an uncertain comment, look at the
post, then run `reconcileDelivery` with `kind=comment` and either
`confirmedPublished=true` or `confirmedAbsent=true`. Without a `deliveryKey`,
neither method protects against sending twice.

Before `publish`, `comment` and `delete`, the `token-active` pre-flight check
stops the run if LinkedIn reports the token inactive. It needs `clientId` and
`clientSecret`.

### Text

Write plain text. `publish` escapes the characters reserved by LinkedIn's
[little text format](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format),
and keeps hashtags working. Mentions are not supported. Comments are sent as
written.

For drafts that may contain markdown (for example from an LLM), pass
`stripMarkdown=true`.

### Images

Pass `imagePath` (a PNG, JPEG or GIF file) or `imageBase64`, optionally with
`imageAltText`.

## Agent skill

The extension ships a `linkedin-posting` skill, which tells coding agents to
preview and ask before posting, and not to retry an uncertain send.

## Token expiry

Tokens last about 60 days and normally cannot be refreshed. The bundled workflow
fails when renewal is due:

```bash
swamp workflow run @gklijs/linkedin-token-check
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

Connections-only posts, JPEG and GIF uploads and `reconcileDelivery` are covered
by tests with a faked API only.

`comment` was tried with a `w_member_social` token and refused, see
[Commenting needs more access](#commenting-needs-more-access). A successful
comment is covered by tests with a faked API only.

## Data and privacy

Post and comment text is stored as swamp data. `whoami` stores your display name
and the token's scopes.

## Development

```bash
deno task test
swamp extension quality manifest.yaml
```

Tests replace `fetch` and never contact LinkedIn.

A daily GitHub action opens an issue when LinkedIn publishes an API version
newer than the default `apiVersion`.

## License

MIT
