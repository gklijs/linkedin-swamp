import assert from "node:assert/strict";
import {
  documentType,
  gifFrameCount,
  imageDimensions,
  parseRetryAfterMs,
} from "../lib/client.ts";
import {
  behavior,
  escapeCommentary,
  normalizePostUrn,
  publicPostStatus,
  stripMarkdown,
} from "./linkedin.ts";

type Context = Parameters<typeof behavior.methods.publish.execute>[1];

function context(globalArgs: Record<string, unknown> = {}) {
  const records = new Map<string, Record<string, unknown>>();
  const ctx = {
    globalArgs: behavior.globalArguments.parse({
      accessToken: "test-token",
      authorUrn: "urn:li:person:test",
      ...globalArgs,
    }),
    logger: { info: () => {}, warning: () => {} },
    readResource: (name: string) => Promise.resolve(records.get(name) ?? null),
    writeResource: (spec: string, name: string, data: unknown) => {
      records.set(name, data as Record<string, unknown>);
      return Promise.resolve({ spec, instance: name, name });
    },
    timing: { pollIntervalMs: 0, retryDelayMs: 0 },
  } as Context;
  return { records, ctx };
}

/** Every test replaces fetch, so no request ever reaches LinkedIn. */
async function withFetch(
  fake: (url: string, init?: RequestInit) => Response,
  run: () => Promise<void>,
) {
  const original = globalThis.fetch;
  globalThis.fetch =
    ((url: string, init?: RequestInit) =>
      Promise.resolve(fake(String(url), init))) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

const created = () =>
  new Response(null, {
    status: 201,
    headers: { "x-restli-id": "urn:li:share:1" },
  });

const publishArgs = (args: Record<string, unknown>) =>
  behavior.methods.publish.arguments.parse(args);

Deno.test("stripMarkdown removes markup and keeps parentheses", () => {
  assert.equal(
    stripMarkdown("## Title\n\n**Bold** and _soft_ (aside)\n- item\n1. one"),
    "Title\n\nBold and soft (aside)\nitem\none",
  );
});

Deno.test("stripMarkdown keeps underscores in words, hashtags and URLs", () => {
  const text = "see https://example.com/a_b_c/_d_ #open_source_tools __init__x";
  assert.equal(stripMarkdown(text), text);
});

Deno.test("publish sends cleaned text and records the post", async () => {
  const { records, ctx } = context();
  let body: Record<string, unknown> = {};
  await withFetch((_url, init) => {
    body = JSON.parse(String(init?.body));
    return created();
  }, async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "**Hello** (world)",
        stripMarkdown: true,
        instanceName: "first",
      }),
      ctx,
    );
  });
  assert.equal(body.commentary, "Hello \\(world\\)");
  assert.equal(records.get("first")!.text, "Hello (world)");
  assert.equal(body.author, "urn:li:person:test");
  assert.equal(records.get("first")!.postUrn, "urn:li:share:1");
});

Deno.test("a repeated delivery key does not publish twice", async () => {
  const { ctx } = context();
  let posts = 0;
  await withFetch(() => {
    posts++;
    return created();
  }, async () => {
    const args = publishArgs({ text: "Once", deliveryKey: "batch" });
    await behavior.methods.publish.execute(args, ctx);
    await behavior.methods.publish.execute(args, ctx);
  });
  assert.equal(posts, 1);
});

Deno.test("an uncertain delivery is never retried automatically", async () => {
  const { records, ctx } = context();
  records.set("delivery-batch", { status: "sending" });
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Test", deliveryKey: "batch" }),
          ctx,
        ),
      /outcome uncertain/,
    );
  });
});

Deno.test("a rejected post can be retried, a server error cannot", async () => {
  for (const [status, expected] of [[401, "failed"], [500, "sending"]]) {
    const { records, ctx } = context();
    await withFetch(
      () => new Response("no", { status: status as number }),
      async () => {
        await assert.rejects(() =>
          behavior.methods.publish.execute(
            publishArgs({ text: "Test", deliveryKey: "batch" }),
            ctx,
          )
        );
      },
    );
    assert.equal(records.get("delivery-batch")!.status, expected);
  }
});

Deno.test("checkTokenExpiry flags renewal at the warnDays boundary", async () => {
  for (const [days, needsRenewal] of [[7, true], [30, false]]) {
    const { records, ctx } = context({ clientId: "id", clientSecret: "s" });
    const expiresAt = Math.floor(Date.now() / 1000) +
      (days as number) * 86_400 + 3_600;
    await withFetch(
      () => Response.json({ active: true, expires_at: expiresAt }),
      async () => {
        await behavior.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx);
      },
    );
    assert.equal(records.get("tokenExpiry")!.needsRenewal, needsRenewal);
  }
});

Deno.test("checkTokenExpiry requires client credentials", async () => {
  const { ctx } = context();
  await assert.rejects(
    () => behavior.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx),
    /clientId and clientSecret/,
  );
});

Deno.test("the public check alerts only on a confirmed missing post", async () => {
  const reply = (
    status: number,
    url = "https://www.linkedin.com/feed/update/x/",
  ) =>
    (() =>
      Promise.resolve(
        Object.defineProperty(new Response("", { status }), "url", {
          value: url,
        }),
      )) as unknown as typeof fetch;
  const urn = "urn:li:share:1";
  assert.equal(await publicPostStatus(urn, reply(200)), "reachable");
  assert.equal(await publicPostStatus(urn, reply(404)), "missing");
  assert.equal(await publicPostStatus(urn, reply(999)), "unavailable");
  // Seen live for a deleted post.
  assert.equal(
    await publicPostStatus(
      urn,
      reply(200, "https://www.linkedin.com/signup/cold-join?x=1"),
    ),
    "unavailable",
  );
  assert.equal(
    await publicPostStatus(
      urn,
      reply(200, "https://www.linkedin.com/authwall"),
    ),
    "unavailable",
  );
});

Deno.test("escapeCommentary escapes every reserved character", () => {
  for (const char of "|{}@[]()<>#\\*_~") {
    assert.equal(escapeCommentary(`a ${char} b`), `a \\${char} b`);
  }
});

Deno.test("escapeCommentary keeps hashtags and escapes other uses of #", () => {
  assert.equal(escapeCommentary("#swamp (#AI)"), "#swamp \\(#AI\\)");
  assert.equal(
    escapeCommentary("#open_source"),
    "{hashtag|\\#|open\\_source}",
  );
  assert.equal(escapeCommentary("#1 C#"), "\\#1 C\\#");
  assert.equal(
    escapeCommentary("https://example.com/a_b#top"),
    "https://example.com/a\\_b\\#top",
  );
});

Deno.test("publish leaves markdown-like text alone by default", async () => {
  const { records, ctx } = context();
  await withFetch(created, async () => {
    await behavior.methods.publish.execute(
      publishArgs({ text: "1. first\n- second", instanceName: "p" }),
      ctx,
    );
  });
  assert.equal(records.get("p")!.text, "1. first\n- second");
});

Deno.test("a delivery key cannot be reused for different text", async () => {
  const { ctx } = context();
  await withFetch(created, async () => {
    await behavior.methods.publish.execute(
      publishArgs({ text: "One", deliveryKey: "k" }),
      ctx,
    );
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Two", deliveryKey: "k" }),
          ctx,
        ),
      /different text/,
    );
  });
});

const reconcile = (args: Record<string, unknown>) =>
  behavior.methods.reconcileDelivery.arguments.parse({
    deliveryKey: "k",
    ...args,
  });

Deno.test("reconcile reads a post back and compares plain text", async () => {
  const { records, ctx } = context();
  const expectedText = "Hi (all) #open_source #swamp";
  records.set("delivery-k", { status: "sending", expectedText });
  await withFetch(
    () =>
      Response.json({
        author: "urn:li:person:test",
        lifecycleState: "PUBLISHED",
        commentary:
          "Hi \\(all\\) {hashtag|\\#|open\\_source} {hashtag|\\#|swamp}",
      }),
    async () => {
      await behavior.methods.reconcileDelivery.execute(
        reconcile({ postUrn: "urn:li:share:1" }),
        ctx,
      );
    },
  );
  assert.equal(records.get("delivery-k")!.status, "sent");
});

Deno.test("reconcile works without read access when confirmed", async () => {
  const { records, ctx } = context();
  records.set("delivery-k", { status: "sending", expectedText: "Hi" });
  await withFetch(() => new Response("", { status: 403 }), async () => {
    await assert.rejects(
      () =>
        behavior.methods.reconcileDelivery.execute(
          reconcile({ postUrn: "urn:li:share:1" }),
          ctx,
        ),
      /confirmedPublished/,
    );
    await behavior.methods.reconcileDelivery.execute(
      reconcile({ postUrn: "urn:li:share:1", confirmedPublished: true }),
      ctx,
    );
  });
  const result = records.get("delivery-k")!.result as Record<string, unknown>;
  assert.equal(result.verified, false);
});

Deno.test("reconcile can confirm absence to allow a retry", async () => {
  const { records, ctx } = context();
  records.set("delivery-k", { status: "sending", expectedText: "Hi" });
  await behavior.methods.reconcileDelivery.execute(
    reconcile({ confirmedAbsent: true }),
    ctx,
  );
  assert.equal(records.get("delivery-k")!.status, "failed");
});

Deno.test("a new token resolves the author again", async () => {
  const { records, ctx } = context({ authorUrn: undefined });
  let lookups = 0;
  const send = () =>
    behavior.methods.publish.execute(publishArgs({ text: "Hi" }), ctx);
  await withFetch((url) => {
    if (!url.endsWith("/v2/userinfo")) return created();
    lookups++;
    return Response.json({ sub: `member${lookups}` });
  }, async () => {
    await send();
    await send();
    assert.equal(lookups, 1);
    ctx.globalArgs.accessToken = "another-token";
    await send();
  });
  assert.equal(lookups, 2);
  assert.equal(records.get("member")!.authorUrn, "urn:li:person:member2");
});

Deno.test("comment sends the text as written", async () => {
  const { ctx } = context();
  let body: { message?: { text: string } } = {};
  await withFetch((_url, init) => {
    body = JSON.parse(String(init?.body));
    return created();
  }, async () => {
    await behavior.methods.comment.execute(
      behavior.methods.comment.arguments.parse({
        postUrn: "urn:li:share:1",
        text: "See (this) #now",
      }),
      ctx,
    );
  });
  assert.equal(body.message?.text, "See (this) #now");
});

Deno.test("delete calls DELETE and records it", async () => {
  const { records, ctx } = context();
  let method = "";
  await withFetch((_url, init) => {
    method = init?.method ?? "";
    return new Response(null, { status: 204 });
  }, async () => {
    await behavior.methods.delete.execute({ postUrn: "urn:li:share:1" }, ctx);
  });
  assert.equal(method, "DELETE");
  assert.equal(records.size, 1);
});

Deno.test("list fails only when no post could be read", async () => {
  const { records, ctx } = context();
  const run = () =>
    behavior.methods.list.execute(
      { postUrns: ["urn:li:share:1", "urn:li:share:2"] },
      ctx,
    );
  await withFetch(() => new Response("no", { status: 403 }), async () => {
    await assert.rejects(run, /No post could be read/);
  });
  assert.equal(records.size, 0);
  await withFetch(
    (url) =>
      url.endsWith("1")
        ? Response.json({ commentary: "ok" })
        : new Response("no", { status: 403 }),
    async () => {
      await run();
    },
  );
  assert.equal(records.size, 1);
});

function imageApi(status: string, sent: Record<string, unknown>[]) {
  return (url: string, init?: RequestInit) => {
    if (url.includes("initializeUpload")) {
      return Response.json({
        value: {
          uploadUrl: "https://www.linkedin.com/dms-uploads/x",
          image: "urn:li:image:1",
        },
      });
    }
    if (url.startsWith("https://www.linkedin.com/dms-uploads")) {
      return new Response("");
    }
    if (url.includes("/rest/images/")) return Response.json({ status });
    sent.push(JSON.parse(String(init?.body)));
    return created();
  };
}

Deno.test("publish uploads an image from a file", async () => {
  const { records, ctx } = context();
  const imagePath = await Deno.makeTempFile();
  await Deno.writeFile(imagePath, new Uint8Array([0xff, 0xd8, 0xff, 0]));
  const sent: Record<string, unknown>[] = [];
  try {
    await withFetch(imageApi("AVAILABLE", sent), async () => {
      await behavior.methods.publish.execute(
        publishArgs({ text: "Pic", imagePath, instanceName: "p" }),
        ctx,
      );
    });
  } finally {
    await Deno.remove(imagePath);
  }
  assert.equal(records.get("p")!.imageUrn, "urn:li:image:1");
  assert.equal(sent.length, 1);
});

Deno.test("a failed image stops the post", async () => {
  const { ctx } = context();
  const sent: Record<string, unknown>[] = [];
  await withFetch(imageApi("PROCESSING_FAILED", sent), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Pic", imageBase64: btoa("\xff\xd8\xff") }),
          ctx,
        ),
      /could not process/,
    );
  });
  assert.equal(sent.length, 0);
});

Deno.test("whoami keeps only the name and scopes", async () => {
  const { records, ctx } = context({ clientId: "id", clientSecret: "s" });
  await withFetch(
    (url) =>
      url.endsWith("/v2/userinfo")
        ? Response.json({ name: "A Person", email: "person@example.com" })
        : Response.json({ active: true, scope: "openid,w_member_social" }),
    async () => {
      await behavior.methods.whoami.execute({}, ctx);
    },
  );
  const result = records.get("whoami")!;
  assert.deepEqual(result.scopes, ["openid", "w_member_social"]);
  assert.ok(!JSON.stringify(result).includes("person@example.com"));
});

Deno.test("URLs are never read as hashtags", () => {
  assert.equal(
    escapeCommentary("https://example.com/a/.#x_y www.example.com/-#z"),
    "https://example.com/a/.\\#x\\_y www.example.com/-\\#z",
  );
});

Deno.test("stripMarkdown leaves arithmetic and globs alone", () => {
  for (const text of ["2 * 3 and 4 * 5", "a*b*c", "run **/*.ts", "x _ y _ z"]) {
    assert.equal(stripMarkdown(text), text);
  }
});

Deno.test("nothing is sent when no text is left", async () => {
  const { ctx } = context();
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "## ", stripMarkdown: true }),
          ctx,
        ),
      /no text left/,
    );
  });
});

Deno.test("a file that is not an image is never uploaded", async () => {
  const { ctx } = context();
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "x", imageBase64: btoa("secret") }),
          ctx,
        ),
      /not a PNG/,
    );
  });
});

Deno.test("repeated retries keep the receipt and publish once", async () => {
  const { records, ctx } = context();
  let posts = 0;
  await withFetch(() => {
    posts++;
    return created();
  }, async () => {
    const args = publishArgs({ text: "Once", deliveryKey: "k" });
    for (let i = 0; i < 3; i++) {
      await behavior.methods.publish.execute(args, ctx);
    }
  });
  assert.equal(posts, 1);
  assert.equal(records.get("delivery-k")!.status, "sent");
  assert.equal(records.get("post-k")!.postUrn, "urn:li:share:1");
});

Deno.test("instance names cannot overwrite internal records", () => {
  for (const instanceName of ["delivery-k", "member", "preview"]) {
    assert.throws(() => publishArgs({ text: "x", instanceName }));
  }
  publishArgs({ text: "x", instanceName: "post-news-en" });
});

Deno.test("preview shows the payload without any request", async () => {
  const { records, ctx } = context();
  await withFetch(() => assert.fail("no request expected"), async () => {
    await behavior.methods.preview.execute(
      publishArgs({ text: "Hi (there)" }),
      ctx,
    );
  });
  assert.equal(records.get("preview")!.commentary, "Hi \\(there\\)");
});

Deno.test("reconcile also records the post", async () => {
  const { records, ctx } = context();
  records.set("delivery-k", {
    status: "sending",
    expectedText: "Hi",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  await behavior.methods.reconcileDelivery.execute(
    reconcile({ postUrn: "urn:li:share:1", confirmedPublished: true }),
    ctx,
  );
  assert.equal(records.get("post-k")!.publishedAt, "2026-01-01T00:00:00.000Z");
});

Deno.test("checkPosts skips posts deleted through the behavior", async () => {
  const { records, ctx } = context();
  await withFetch(
    (_url, init) =>
      new Response(null, { status: init?.method === "DELETE" ? 204 : 404 }),
    async () => {
      await behavior.methods.delete.execute({ postUrn: "urn:li:share:1" }, ctx);
      await behavior.methods.checkPosts.execute(
        { postUrns: ["urn:li:share:1"] },
        ctx,
      );
    },
  );
  const health = records.get("postHealth")!;
  assert.deepEqual([health.healthy, health.deleted, health.checked], [
    true,
    1,
    0,
  ]);
});

Deno.test("a connections-only post is never reported as missing", async () => {
  const { records, ctx } = context();
  let visibility = "";
  await withFetch((_url, init) => {
    visibility = JSON.parse(String(init?.body)).visibility;
    return created();
  }, async () => {
    await behavior.methods.publish.execute(
      publishArgs({ text: "Hi", visibility: "CONNECTIONS" }),
      ctx,
    );
  });
  assert.equal(visibility, "CONNECTIONS");
  await withFetch(() => assert.fail("no request expected"), async () => {
    await behavior.methods.checkPosts.execute(
      { postUrns: ["urn:li:share:1"] },
      ctx,
    );
  });
  assert.equal(records.get("postHealth")!.unverified, 1);
});

Deno.test("a success without a post ID is not recorded as sent", async () => {
  const { records, ctx } = context();
  await withFetch(() => new Response(null, { status: 201 }), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Hi", deliveryKey: "k" }),
          ctx,
        ),
      /returned no ID/,
    );
  });
  assert.equal(records.get("delivery-k")!.status, "sending");
});

Deno.test("a delivery key also covers visibility and image", async () => {
  const { ctx } = context();
  const send = (extra: Record<string, unknown>) =>
    behavior.methods.publish.execute(
      publishArgs({ text: "Hi", deliveryKey: "k", ...extra }),
      ctx,
    );
  await withFetch(created, async () => {
    await send({});
    await send({});
    await assert.rejects(
      () => send({ visibility: "CONNECTIONS" }),
      /different visibility/,
    );
    await assert.rejects(
      () => send({ imageBase64: btoa("\xff\xd8\xff") }),
      /different image/,
    );
  });
});

Deno.test("an older receipt is compared on text alone", async () => {
  const { records, ctx } = context();
  records.set("delivery-k", { status: "sent", result: { text: "Hi" } });
  await withFetch(() => assert.fail("no request expected"), async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Hi",
        deliveryKey: "k",
        imageBase64: btoa("\xff\xd8\xff"),
      }),
      ctx,
    );
  });
});

Deno.test("reconciling a connections-only post marks it restricted", async () => {
  const { records, ctx } = context();
  await withFetch(() => new Response("", { status: 500 }), async () => {
    await assert.rejects(() =>
      behavior.methods.publish.execute(
        publishArgs({
          text: "Hi",
          deliveryKey: "k",
          visibility: "CONNECTIONS",
        }),
        ctx,
      )
    );
  });
  await withFetch(() => assert.fail("no request expected"), async () => {
    await behavior.methods.reconcileDelivery.execute(
      reconcile({ postUrn: "urn:li:share:1", confirmedPublished: true }),
      ctx,
    );
    await behavior.methods.checkPosts.execute(
      { postUrns: ["urn:li:share:1"] },
      ctx,
    );
  });
  assert.equal(records.get("postHealth")!.unverified, 1);
  assert.equal(records.get("postHealth")!.healthy, true);
});

Deno.test("the manifest, behavior and upgrade versions match", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  assert.equal(manifest.match(/^version: "(.+)"$/m)?.[1], behavior.version);
  assert.equal(behavior.upgrades.at(-1)?.toVersion, behavior.version);
});

Deno.test("post and comment records cannot take each other's names", () => {
  assert.throws(() => publishArgs({ text: "x", instanceName: "comment-1" }));
  assert.throws(() =>
    behavior.methods.comment.arguments.parse({
      postUrn: "urn:li:share:1",
      text: "x",
      instanceName: "post-k",
    })
  );
});

const commentArgs = (args: Record<string, unknown> = {}) =>
  behavior.methods.comment.arguments.parse({
    postUrn: "urn:li:share:1",
    text: "Nice",
    ...args,
  });

Deno.test("a comment delivery key does not comment twice", async () => {
  const { records, ctx } = context();
  let sent = 0;
  await withFetch(() => {
    sent++;
    return created();
  }, async () => {
    const args = commentArgs({ deliveryKey: "k" });
    await behavior.methods.comment.execute(args, ctx);
    await behavior.methods.comment.execute(args, ctx);
    await assert.rejects(
      () =>
        behavior.methods.comment.execute(
          commentArgs({ deliveryKey: "k", text: "Other" }),
          ctx,
        ),
      /different comment/,
    );
  });
  assert.equal(sent, 1);
  assert.equal(records.get("comment-k")!.commentId, "urn:li:share:1");
});

Deno.test("an uncertain comment needs reconciling before a retry", async () => {
  const { records, ctx } = context();
  const args = commentArgs({ deliveryKey: "k" });
  const send = () => behavior.methods.comment.execute(args, ctx);
  await withFetch(() => new Response("no", { status: 500 }), async () => {
    await assert.rejects(send, /HTTP 500/);
  });
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(send, /outcome uncertain/);
    await assert.rejects(
      () =>
        behavior.methods.reconcileDelivery.execute(
          reconcile({ kind: "comment" }),
          ctx,
        ),
      /confirmedPublished/,
    );
    await behavior.methods.reconcileDelivery.execute(
      reconcile({ kind: "comment", confirmedAbsent: true }),
      ctx,
    );
  });
  await withFetch(created, async () => {
    await send();
  });
  assert.equal(records.get("delivery_comment-k")!.status, "sent");
});

Deno.test("a rejected comment records nothing but a failed receipt", async () => {
  const { records, ctx } = context();
  await withFetch(() => new Response("no", { status: 403 }), async () => {
    await assert.rejects(
      () =>
        behavior.methods.comment.execute(
          commentArgs({ deliveryKey: "k" }),
          ctx,
        ),
      /HTTP 403.*Community Management API/,
    );
  });
  assert.deepEqual([...records.keys()], ["delivery_comment-k"]);
  assert.equal(records.get("delivery_comment-k")!.status, "failed");
});

Deno.test("an image init or upload error stops the post", async () => {
  const { records, ctx } = context();
  const send = () =>
    behavior.methods.publish.execute(
      publishArgs({ text: "Pic", imageBase64: btoa("\xff\xd8\xff") }),
      ctx,
    );
  const init = () =>
    Response.json({
      value: {
        uploadUrl: "https://www.linkedin.com/dms-uploads/x",
        image: "urn:li:image:1",
      },
    });
  const cases: [(url: string) => Response, RegExp][] = [
    [() => new Response("no", { status: 403 }), /image init error/],
    [() => Response.json({}), /no upload URL/],
    [
      (url) =>
        url.includes("initializeUpload")
          ? init()
          : new Response("no", { status: 500 }),
      /image upload error/,
    ],
  ];
  for (const [fake, expected] of cases) {
    await withFetch((url) => {
      assert.ok(!url.endsWith("/rest/posts"), "must not post");
      return fake(url);
    }, async () => {
      await assert.rejects(send, expected);
    });
  }
  assert.equal(records.size, 0);
});

Deno.test("an inactive token needs renewal, a failing check throws", async () => {
  const { records, ctx } = context({ clientId: "id", clientSecret: "s" });
  const check = () =>
    behavior.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx);
  await withFetch(() => Response.json({ active: false }), async () => {
    await check();
  });
  assert.equal(records.get("tokenExpiry")!.needsRenewal, true);
  await withFetch(() => new Response("no", { status: 401 }), async () => {
    await assert.rejects(check, /HTTP 401/);
  });
});

Deno.test("the pre-flight check blocks only a known inactive token", async () => {
  const check = behavior.checks["token-active"].execute;
  const { ctx } = context({ clientId: "id", clientSecret: "s" });
  for (
    const [reply, pass] of [
      [() => Response.json({ active: false }), false],
      [() => Response.json({ active: true }), true],
      [() => new Response("no", { status: 500 }), true],
      [() => assert.fail("network down"), true],
    ] as [() => Response, boolean][]
  ) {
    await withFetch(reply, async () => {
      assert.equal((await check(ctx)).pass, pass);
    });
  }
  await withFetch(() => assert.fail("no request expected"), async () => {
    assert.equal((await check(context().ctx)).pass, true);
  });
});

Deno.test("reconciling a comment writes the comment record and preserves send time", async () => {
  const { records, ctx } = context();
  records.set("delivery_comment-k", {
    status: "sending",
    postUrn: "urn:li:share:1",
    expectedText: "Nice post",
    instanceName: "my-comment",
    updatedAt: "2026-01-02T03:04:05.000Z",
  });
  const res = await behavior.methods.reconcileDelivery.execute(
    reconcile({
      kind: "comment",
      confirmedPublished: true,
      commentId: "urn:li:comment:42",
    }),
    ctx,
  );
  assert.equal(res.dataHandles.length, 2);
  assert.equal(records.get("delivery_comment-k")!.status, "sent");
  assert.equal(records.get("my-comment")!.commentId, "urn:li:comment:42");
  assert.equal(records.get("my-comment")!.text, "Nice post");
  assert.equal(
    records.get("my-comment")!.commentedAt,
    "2026-01-02T03:04:05.000Z",
  );
});

Deno.test("reconciling a post preserves imageUrn and custom instanceName", async () => {
  const { records, ctx } = context();
  const sent: Record<string, unknown>[] = [];
  await withFetch((url, init) => {
    if (url.endsWith("/rest/posts")) {
      return new Response("err", { status: 500 });
    }
    return imageApi("AVAILABLE", sent)(url, init);
  }, async () => {
    await assert.rejects(() =>
      behavior.methods.publish.execute(
        publishArgs({
          text: "With pic",
          deliveryKey: "img-key",
          instanceName: "custom-post",
          imageBase64: btoa("\xff\xd8\xff\x00"),
          imageAltText: "diagram",
        }),
        ctx,
      )
    );
  });
  await behavior.methods.reconcileDelivery.execute(
    reconcile({
      deliveryKey: "img-key",
      postUrn: "urn:li:share:99",
      confirmedPublished: true,
    }),
    ctx,
  );
  assert.equal(records.get("custom-post")!.imageUrn, "urn:li:image:1");
  assert.equal(records.get("custom-post")!.postUrn, "urn:li:share:99");
});

Deno.test("reconcileDelivery rejects failed receipts, mismatches and conflicting flags", async () => {
  const { records, ctx } = context();
  records.set("delivery-k", { status: "failed", expectedText: "Hi" });
  await assert.rejects(
    () =>
      behavior.methods.reconcileDelivery.execute(
        reconcile({ postUrn: "urn:li:share:1", confirmedPublished: true }),
        ctx,
      ),
    /already marked failed/,
  );

  records.set("delivery-k", { status: "sending", expectedText: "Hi" });
  await assert.rejects(
    () =>
      behavior.methods.reconcileDelivery.execute(
        reconcile({ confirmedAbsent: true, postUrn: "urn:li:share:1" }),
        ctx,
      ),
    /not both/,
  );

  for (
    const post of [
      {
        author: "urn:li:person:other",
        lifecycleState: "PUBLISHED",
        commentary: "Hi",
      },
      {
        author: "urn:li:person:test",
        lifecycleState: "DRAFT",
        commentary: "Hi",
      },
      {
        author: "urn:li:person:test",
        lifecycleState: "PUBLISHED",
        commentary: "Different",
      },
    ]
  ) {
    await withFetch(() => Response.json(post), async () => {
      await assert.rejects(
        () =>
          behavior.methods.reconcileDelivery.execute(
            reconcile({ postUrn: "urn:li:share:1" }),
            ctx,
          ),
        /does not match/,
      );
    });
  }
});

Deno.test("a comment without an ID stays sending and throws", async () => {
  const { records, ctx } = context();
  await withFetch(() => new Response(null, { status: 201 }), async () => {
    await assert.rejects(
      () =>
        behavior.methods.comment.execute(
          commentArgs({ deliveryKey: "k" }),
          ctx,
        ),
      /returned no ID/,
    );
  });
  assert.equal(records.get("delivery_comment-k")!.status, "sending");
});

Deno.test("deliveryKey fails closed when readResource is unavailable", async () => {
  const { ctx } = context();
  delete (ctx as { readResource?: unknown }).readResource;
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Hi", deliveryKey: "k" }),
          ctx,
        ),
      /readResource is unavailable/,
    );
    await assert.rejects(
      () =>
        behavior.methods.comment.execute(
          commentArgs({ deliveryKey: "k" }),
          ctx,
        ),
      /readResource is unavailable/,
    );
  });
});

Deno.test("a delivery key rejects different image alt text", async () => {
  const { ctx } = context();
  const sent: Record<string, unknown>[] = [];
  const jpeg = btoa("\xff\xd8\xff\x00");
  await withFetch(imageApi("AVAILABLE", sent), async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Pic",
        deliveryKey: "alt-k",
        imageBase64: jpeg,
        imageAltText: "first",
      }),
      ctx,
    );
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Pic",
            deliveryKey: "alt-k",
            imageBase64: jpeg,
            imageAltText: "second",
          }),
          ctx,
        ),
      /different image alt text/,
    );
  });
  assert.equal(
    (sent[0].content as { media: { altText: string } }).media.altText,
    "first",
  );
});

Deno.test("stripMarkdown handles links, code, blockquotes, strikethrough and bold-italic", () => {
  const input = [
    "```ts",
    "const x = a * b;",
    "```",
    "",
    "> Quoted [Swamp](https://swamp-club.com) and [https://example.com](https://example.com)",
    "Use `foo_bar` and `*glob*` with ~~old~~ and ***both***",
    "+ plus item",
    "See https://en.wikipedia.org/wiki/Rust_(programming_language) and _italic_",
  ].join("\n");
  assert.equal(
    stripMarkdown(input),
    [
      "const x = a * b;",
      "",
      "Quoted Swamp (https://swamp-club.com) and https://example.com",
      "Use foo_bar and *glob* with old and both",
      "plus item",
      "See https://en.wikipedia.org/wiki/Rust_(programming_language) and italic",
    ].join("\n"),
  );
});

Deno.test("length validation runs after markdown stripping and escaping", async () => {
  const { records, ctx } = context();
  // Markdown > 3000 chars that strips well under 3000 succeeds.
  const longMarkdown = "**a** ".repeat(550);
  assert.ok(longMarkdown.length > 3000);
  await behavior.methods.preview.execute(
    publishArgs({ text: longMarkdown, stripMarkdown: true }),
    ctx,
  );
  const prev = records.get("preview")!;
  assert.equal(prev.textLength, (prev.text as string).length);
  assert.equal(prev.commentaryLength, (prev.commentary as string).length);

  // Plain text < 3000 chars that expands > 3000 after escaping fails offline.
  const expanding = "#open_source ".repeat(200);
  assert.ok(expanding.length < 3000);
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: expanding }),
          ctx,
        ),
      /3000/,
    );
    await assert.rejects(
      () =>
        behavior.methods.comment.execute(
          commentArgs({ text: "a".repeat(1251) }),
          ctx,
        ),
      /1250/,
    );
  });
});

Deno.test("uploadImage verifies host, sends Content-Type, supports PNG/GIF and polls", async () => {
  const { ctx } = context();
  const png = btoa("\x89PNG\r\n\x1a\n\x00");
  const gif = btoa("GIF89a\x00");

  // Untrusted uploadUrl is rejected before sending bearer token.
  await withFetch((url) => {
    if (url.includes("initializeUpload")) {
      return Response.json({
        value: {
          uploadUrl: "https://evil.example/upload",
          image: "urn:li:image:1",
        },
      });
    }
    assert.fail("must not PUT bearer token to untrusted host");
  }, async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Pic", imageBase64: png }),
          ctx,
        ),
      /unexpected upload URL host/,
    );
  });

  // PNG and GIF send matching Content-Type and retry PROCESSING -> AVAILABLE.
  const contentTypes: string[] = [];
  for (const [b64, expectedMime] of [[png, "image/png"], [gif, "image/gif"]]) {
    let statusPolls = 0;
    await withFetch((url, init) => {
      if (url.includes("initializeUpload")) {
        return Response.json({
          value: {
            uploadUrl: "https://www.linkedin.com/dms-uploads/x",
            image: "urn:li:image:1",
          },
        });
      }
      if (url.startsWith("https://www.linkedin.com/dms-uploads")) {
        contentTypes.push(
          new Headers(init?.headers).get("content-type") ?? "",
        );
        return new Response("");
      }
      if (url.includes("/rest/images/")) {
        statusPolls++;
        return Response.json({
          status: statusPolls < 2 ? "PROCESSING" : "AVAILABLE",
        });
      }
      return created();
    }, async () => {
      await behavior.methods.publish.execute(
        publishArgs({ text: "Pic", imageBase64: b64 }),
        ctx,
      );
    });
    assert.equal(statusPolls, 2);
    assert.equal(contentTypes.at(-1), expectedMime);
  }

  // Invalid base64 and both imagePath + imageBase64 fail before any request.
  assert.throws(() =>
    publishArgs({ text: "x", imagePath: "/tmp/a.png", imageBase64: png })
  );
  await assert.rejects(
    () =>
      behavior.methods.publish.execute(
        publishArgs({ text: "x", imageBase64: "not!valid!base64" }),
        ctx,
      ),
    /not valid base64/,
  );
});

Deno.test("network failure during publish leaves delivery receipt sending", async () => {
  const { records, ctx } = context();
  const original = globalThis.fetch;
  globalThis.fetch =
    (() => Promise.reject(new Error("connection reset"))) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Hi", deliveryKey: "net" }),
          ctx,
        ),
      /connection reset/,
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(records.get("delivery-net")!.status, "sending");
});

Deno.test("schemas reject invalid URNs and apiVersion formats", () => {
  assert.throws(() =>
    behavior.globalArguments.parse({ accessToken: "t", apiVersion: "2026" })
  );
  assert.throws(() =>
    behavior.globalArguments.parse({ accessToken: "t", authorUrn: "bad" })
  );
  assert.throws(() => behavior.methods.delete.arguments.parse({ postUrn: "" }));
  assert.throws(() =>
    behavior.methods.comment.arguments.parse({ postUrn: "bad", text: "hi" })
  );
  assert.throws(() =>
    behavior.methods.list.arguments.parse({ postUrns: ["bad"] })
  );
});

Deno.test("API errors include actionable hints and idempotent calls retry 503", async () => {
  const { ctx } = context();
  await withFetch(
    () => new Response("NONEXISTENT_VERSION", { status: 426 }),
    async () => {
      await assert.rejects(
        () =>
          behavior.methods.publish.execute(publishArgs({ text: "Hi" }), ctx),
        /bump|update apiVersion/i,
      );
    },
  );
  await withFetch(
    () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "30" },
      }),
    async () => {
      await assert.rejects(
        () =>
          behavior.methods.publish.execute(publishArgs({ text: "Hi" }), ctx),
        /Retry-After: 30/,
      );
    },
  );
  // Idempotent delete retries transient 503 and succeeds; publish does not.
  let deleteCalls = 0;
  await withFetch(() => {
    deleteCalls++;
    return deleteCalls === 1
      ? new Response("busy", { status: 503 })
      : new Response(null, { status: 204 });
  }, async () => {
    await behavior.methods.delete.execute({ postUrn: "urn:li:share:1" }, ctx);
  });
  assert.equal(deleteCalls, 2);

  let publishCalls = 0;
  await withFetch(() => {
    publishCalls++;
    return new Response("busy", { status: 503 });
  }, async () => {
    await assert.rejects(() =>
      behavior.methods.publish.execute(publishArgs({ text: "Hi" }), ctx)
    );
  });
  assert.equal(publishCalls, 1);
});

Deno.test("whoami flags missing w_member_social and works without client creds", async () => {
  const { records, ctx } = context({ clientId: "id", clientSecret: "s" });
  await withFetch(
    (url) =>
      url.endsWith("/v2/userinfo")
        ? Response.json({ name: "Test" })
        : Response.json({ active: true, scope: "openid,profile" }),
    async () => {
      await behavior.methods.whoami.execute({}, ctx);
    },
  );
  assert.deepEqual(records.get("whoami")!.missingRequiredScopes, [
    "w_member_social",
  ]);

  const noClient = context();
  await withFetch(() => Response.json({ name: "NoClient" }), async () => {
    await behavior.methods.whoami.execute({}, noClient.ctx);
  });
  assert.equal(noClient.records.get("whoami")!.introspectStatus, 0);
  assert.deepEqual(noClient.records.get("whoami")!.missingRequiredScopes, []);
});

Deno.test("checkTokenExpiry handles missing expiry, list handles 404, delete throws on error", async () => {
  const { records, ctx } = context({ clientId: "id", clientSecret: "s" });
  await withFetch(() => Response.json({ active: true }), async () => {
    await behavior.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx);
  });
  assert.equal(records.get("tokenExpiry")!.needsRenewal, true);
  assert.equal(records.get("tokenExpiry")!.daysRemaining, -1);

  await withFetch(
    (url) =>
      url.endsWith("1") ? new Response("", { status: 404 }) : Response.json({
        id: "urn:li:share:2",
        commentary: "hello",
        lifecycleState: "PUBLISHED",
        createdAt: 1700000000000,
      }),
    async () => {
      await behavior.methods.list.execute(
        { postUrns: ["urn:li:share:1", "urn:li:share:2"] },
        ctx,
      );
    },
  );
  const listed = records.get("list")!.posts as {
    lifecycleState: string;
    createdAt: string;
  }[];
  assert.equal(listed[0].lifecycleState, "NOT_FOUND");
  assert.equal(listed[1].createdAt, "2023-11-14T22:13:20.000Z");

  await withFetch(() => new Response("nope", { status: 401 }), async () => {
    await assert.rejects(
      () => behavior.methods.delete.execute({ postUrn: "urn:li:share:1" }, ctx),
      /HTTP 401.*invalid or expired/,
    );
  });
});

Deno.test("checkPosts deduplicates, excludes restricted from checked and reports results", async () => {
  const { records, ctx } = context();
  records.set("deletion-urn-li-share-1", { postUrn: "urn:li:share:1" });
  records.set("restricted-urn-li-share-2", {
    postUrn: "urn:li:share:2",
    visibility: "CONNECTIONS",
  });
  let fetches = 0;
  await withFetch((url) => {
    fetches++;
    const status = url.includes("share%3A4") ? 404 : 200;
    return Object.defineProperty(new Response("", { status }), "url", {
      value: url,
    });
  }, async () => {
    await behavior.methods.checkPosts.execute(
      {
        postUrns: [
          "urn:li:share:1",
          "urn:li:share:2",
          "urn:li:share:3",
          "urn:li:share:3",
          "urn:li:share:4",
        ],
      },
      ctx,
    );
  });
  assert.equal(fetches, 2);
  const health = records.get("postHealth")!;
  assert.equal(health.deleted, 1);
  assert.equal(health.checked, 2);
  assert.equal(health.unverified, 1);
  assert.equal(health.healthy, false);
  assert.deepEqual(health.results, [
    { postUrn: "urn:li:share:1", status: "deleted" },
    { postUrn: "urn:li:share:2", status: "restricted" },
    { postUrn: "urn:li:share:3", status: "reachable" },
    { postUrn: "urn:li:share:4", status: "missing" },
  ]);
});

function makePng(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function makeGif(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return bytes;
}

function makeJpeg(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(13);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x09, 0x08], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  bytes.set([0xff, 0xd9], 11);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

Deno.test("stripMarkdown preserves fenced code contents and normalizes CRLF", () => {
  const code = [
    "```python",
    "# comment",
    "> not quote",
    "- not list",
    "1. not num",
    "def __init__(self, *args, **kwargs):",
    "    return `x`",
    "```",
  ].join("\r\n");
  assert.equal(
    stripMarkdown(`## Title\r\n\r\n${code}\r\n\r\n- item\r\n`),
    [
      "Title",
      "",
      "# comment",
      "> not quote",
      "- not list",
      "1. not num",
      "def __init__(self, *args, **kwargs):",
      "    return `x`",
      "",
      "item",
    ].join("\n"),
  );
});

Deno.test("HTTP 408 stays uncertain, tokenActive does not retry, Retry-After supports HTTP-date", async () => {
  const { records, ctx } = context({ clientId: "id", clientSecret: "s" });
  await withFetch(() => new Response("timeout", { status: 408 }), async () => {
    await assert.rejects(() =>
      behavior.methods.publish.execute(
        publishArgs({ text: "Hi", deliveryKey: "t408" }),
        ctx,
      )
    );
    await assert.rejects(() =>
      behavior.methods.comment.execute(
        commentArgs({ deliveryKey: "c408" }),
        ctx,
      )
    );
  });
  assert.equal(records.get("delivery-t408")!.status, "sending");
  assert.equal(records.get("delivery_comment-c408")!.status, "sending");

  let introspectCalls = 0;
  await withFetch(() => {
    introspectCalls++;
    return new Response("busy", { status: 503 });
  }, async () => {
    assert.equal(
      (await behavior.checks["token-active"].execute(ctx)).pass,
      true,
    );
  });
  assert.equal(introspectCalls, 1);

  assert.equal(parseRetryAfterMs("12"), 12_000);
  const now = Date.parse("2026-12-17T12:00:00Z");
  assert.equal(
    parseRetryAfterMs("Thu, 17 Dec 2026 12:00:30 GMT", now),
    30_000,
  );
  assert.equal(
    parseRetryAfterMs("Thu, 17 Dec 2026 11:59:00 GMT", now),
    undefined,
  );
});

Deno.test("preview checks deliveryKey status and rejects orphan imageAltText", async () => {
  assert.throws(
    () => publishArgs({ text: "Hi", imageAltText: "orphan" }),
    /imageAltText requires/,
  );

  const { records, ctx } = context();
  await behavior.methods.preview.execute(
    publishArgs({ text: "Hi", deliveryKey: "k" }),
    ctx,
  );
  assert.equal(records.get("preview")!.deliveryStatus, "new");

  records.set("delivery-k", { status: "sending", expectedText: "Hi" });
  await behavior.methods.preview.execute(
    publishArgs({ text: "Hi", deliveryKey: "k" }),
    ctx,
  );
  assert.equal(records.get("preview")!.deliveryStatus, "uncertain");

  records.set("delivery-k", { status: "failed", expectedText: "Hi" });
  await behavior.methods.preview.execute(
    publishArgs({ text: "Hi", deliveryKey: "k" }),
    ctx,
  );
  assert.equal(records.get("preview")!.deliveryStatus, "retry");

  records.set("delivery-k", {
    status: "sent",
    visibility: "PUBLIC",
    imageHash: "",
    imageAltText: "",
    articleHash: "",
    result: { text: "Hi" },
  });
  await behavior.methods.preview.execute(
    publishArgs({ text: "Hi", deliveryKey: "k" }),
    ctx,
  );
  assert.equal(records.get("preview")!.deliveryStatus, "already-sent");

  await behavior.methods.preview.execute(
    publishArgs({ text: "Different", deliveryKey: "k" }),
    ctx,
  );
  assert.equal(records.get("preview")!.deliveryStatus, "conflict");
});

Deno.test("image dimension parsing validates LinkedIn pixel limit offline", async () => {
  assert.deepEqual(imageDimensions(makePng(1200, 630), "png"), {
    width: 1200,
    height: 630,
  });
  assert.deepEqual(imageDimensions(makeGif(800, 600), "gif"), {
    width: 800,
    height: 600,
  });
  assert.deepEqual(imageDimensions(makeJpeg(1920, 1080), "jpeg"), {
    width: 1920,
    height: 1080,
  });

  const { records, ctx } = context();
  await behavior.methods.preview.execute(
    publishArgs({ text: "Hi", imageBase64: toBase64(makePng(1200, 630)) }),
    ctx,
  );
  assert.equal(records.get("preview")!.imageWidth, 1200);
  assert.equal(records.get("preview")!.imageHeight, 630);

  // 8000x5000 = 40,000,000 pixels >= 36,152,320 limit -> rejected offline.
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Too big",
            imageBase64: toBase64(makePng(8000, 5000)),
          }),
          ctx,
        ),
      /36152320/,
    );
  });
});

Deno.test("list deduplicates and uses structured errors; whoami checks openid+profile without authorUrn", async () => {
  const { records, ctx } = context();
  let listCalls = 0;
  await withFetch((url) => {
    listCalls++;
    return url.endsWith("1")
      ? Response.json({ id: "urn:li:share:1", commentary: "ok" })
      : new Response("retired", { status: 426 });
  }, async () => {
    await behavior.methods.list.execute(
      { postUrns: ["urn:li:share:1", "urn:li:share:1", "urn:li:share:2"] },
      ctx,
    );
  });
  assert.equal(listCalls, 2);
  const posts = records.get("list")!.posts as {
    commentary: string;
    lifecycleState: string;
    error: string;
  }[];
  assert.equal(posts.length, 2);
  assert.equal(posts[1].lifecycleState, "ERROR");
  assert.equal(posts[1].commentary, "");
  assert.match(posts[1].error, /HTTP 426.*apiVersion/);

  const noAuthor = context({
    authorUrn: undefined,
    clientId: "id",
    clientSecret: "s",
  });
  await withFetch(
    (url) =>
      url.endsWith("/v2/userinfo")
        ? new Response("no", { status: 403 })
        : Response.json({ active: true, scope: "w_member_social" }),
    async () => {
      await behavior.methods.whoami.execute({}, noAuthor.ctx);
    },
  );
  assert.deepEqual(noAuthor.records.get("whoami")!.missingRequiredScopes, [
    "openid",
    "profile",
  ]);
});

Deno.test("publish supports multi-image galleries and enforces deliveryKey identity", async () => {
  const { records, ctx } = context();
  let uploadSeq = 0;
  const sent: Record<string, unknown>[] = [];
  const img1 = toBase64(makePng(400, 300));
  const img2 = toBase64(makeJpeg(500, 400));

  await withFetch((url, init) => {
    if (url.includes("initializeUpload")) {
      uploadSeq++;
      return Response.json({
        value: {
          uploadUrl: `https://www.linkedin.com/dms-uploads/${uploadSeq}`,
          image: `urn:li:image:${uploadSeq}`,
        },
      });
    }
    if (url.startsWith("https://www.linkedin.com/dms-uploads")) {
      return new Response("");
    }
    if (url.includes("/rest/images/")) {
      return Response.json({ status: "AVAILABLE" });
    }
    sent.push(JSON.parse(String(init?.body)));
    return created();
  }, async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Gallery",
        deliveryKey: "gal-1",
        images: [
          { base64: img1, altText: "first" },
          { base64: img2, altText: "second" },
        ],
      }),
      ctx,
    );
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Gallery",
            deliveryKey: "gal-1",
            images: [
              { base64: img2, altText: "second" },
              { base64: img1, altText: "first" },
            ],
          }),
          ctx,
        ),
      /different image/,
    );
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].content, {
    multiImage: {
      images: [
        { id: "urn:li:image:1", altText: "first" },
        { id: "urn:li:image:2", altText: "second" },
      ],
    },
  });
  assert.deepEqual(records.get("post-gal-1")!.imageUrns, [
    "urn:li:image:1",
    "urn:li:image:2",
  ]);
  assert.throws(() => publishArgs({ text: "x", images: [{ base64: img1 }] }));
  assert.throws(() =>
    publishArgs({
      text: "x",
      imageBase64: img1,
      images: [{ base64: img1 }, { base64: img2 }],
    })
  );
});

Deno.test("publish supports article link cards with optional thumbnail and reconciles them", async () => {
  const { records, ctx } = context();
  const sent: Record<string, unknown>[] = [];
  const thumb = toBase64(makePng(600, 315));

  await behavior.methods.preview.execute(
    publishArgs({
      text: "Read this",
      article: {
        source: "https://example.com/post",
        title: "Great Post",
        description: "Short summary",
        thumbnailBase64: thumb,
      },
    }),
    ctx,
  );
  assert.equal(records.get("preview")!.attachmentType, "article");
  assert.equal(
    records.get("preview")!.articleSource,
    "https://example.com/post",
  );
  assert.equal(records.get("preview")!.imageCount, 1);

  await withFetch(imageApi("AVAILABLE", sent), async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Read this",
        deliveryKey: "art-1",
        article: {
          source: "https://example.com/post",
          title: "Great Post",
          description: "Short summary",
          thumbnailBase64: thumb,
        },
      }),
      ctx,
    );
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Read this",
            deliveryKey: "art-1",
            article: {
              source: "https://example.com/other",
              title: "Great Post",
              thumbnailBase64: thumb,
            },
          }),
          ctx,
        ),
      /different article/,
    );
  });

  assert.deepEqual(sent[0].content, {
    article: {
      source: "https://example.com/post",
      title: "Great Post",
      description: "Short summary",
      thumbnail: "urn:li:image:1",
    },
  });
  assert.equal(
    records.get("post-art-1")!.articleUrl,
    "https://example.com/post",
  );
  assert.equal(records.get("post-art-1")!.imageUrn, "urn:li:image:1");
});

function makeAnimatedGif(
  width: number,
  height: number,
  frames: number,
): Uint8Array<ArrayBuffer> {
  // 13-byte header + logical screen descriptor (no global color table)
  // + 12 bytes per minimal image frame + 1-byte trailer.
  const bytes = new Uint8Array(13 + frames * 12 + 1);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  let offset = 13;
  for (let i = 0; i < frames; i++) {
    bytes[offset] = 0x2c; // Image Descriptor
    view.setUint16(offset + 5, 1, true);
    view.setUint16(offset + 7, 1, true);
    bytes[offset + 10] = 0x02; // LZW min code size
    bytes[offset + 11] = 0x00; // Block terminator
    offset += 12;
  }
  bytes[offset] = 0x3b; // Trailer
  return bytes;
}

Deno.test("stripMarkdown avoids sentinel collisions and handles double backticks, task lists and rules", () => {
  assert.equal(
    stripMarkdown("hello \u00000\u0000 and \uE0000\uE000 world"),
    "hello \u00000\u0000 and \uE0000\uE000 world",
  );
  assert.equal(
    stripMarkdown(
      "Use ``foo `bar` baz`` and `` `tick` ``\n\n---\n\n- [x] done\n- [ ] todo",
    ),
    "Use foo `bar` baz and `tick`\n\ndone\ntodo",
  );
});

Deno.test("list keeps partial results on per-URN network errors and reconcile checks visibility", async () => {
  const { records, ctx } = context();
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string | URL) => {
    if (String(url).endsWith("1")) {
      return Promise.reject(new Error("timed out"));
    }
    return Promise.resolve(
      Response.json({ id: "urn:li:share:2", commentary: "alive" }),
    );
  }) as typeof fetch;
  try {
    await behavior.methods.list.execute(
      { postUrns: ["urn:li:share:1", "urn:li:share:2"] },
      ctx,
    );
  } finally {
    globalThis.fetch = original;
  }
  const listed = records.get("list")!.posts as {
    lifecycleState: string;
    commentary: string;
    error: string;
  }[];
  assert.equal(listed[0].lifecycleState, "ERROR");
  assert.match(listed[0].error, /timed out/);
  assert.equal(listed[1].commentary, "alive");

  records.set("delivery-vis", {
    status: "sending",
    expectedText: "Hi",
    visibility: "CONNECTIONS",
  });
  await withFetch(
    () =>
      Response.json({
        author: "urn:li:person:test",
        lifecycleState: "PUBLISHED",
        visibility: "PUBLIC",
        commentary: "Hi",
      }),
    async () => {
      await assert.rejects(
        () =>
          behavior.methods.reconcileDelivery.execute(
            reconcile({ deliveryKey: "vis", postUrn: "urn:li:share:1" }),
            ctx,
          ),
        /author, visibility and text/,
      );
    },
  );
});

Deno.test("checkTokenExpiry flags renewal when required scopes are missing", async () => {
  const { records, ctx } = context({
    authorUrn: undefined,
    clientId: "id",
    clientSecret: "s",
  });
  const future = Math.floor(Date.now() / 1000) + 45 * 86_400;
  await withFetch(
    () =>
      Response.json({
        active: true,
        expires_at: future,
        scope: "openid,profile",
      }),
    async () => {
      await behavior.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx);
    },
  );
  const expiry = records.get("tokenExpiry")!;
  assert.equal(expiry.needsRenewal, true);
  assert.deepEqual(expiry.missingRequiredScopes, ["w_member_social"]);
  assert.match(expiry.detail as string, /w_member_social/);
});

Deno.test("GIF frame count limit (250 frames) is validated offline", async () => {
  const okGif = makeAnimatedGif(32, 32, 10);
  const tooManyGif = makeAnimatedGif(32, 32, 251);
  assert.equal(gifFrameCount(okGif), 10);
  assert.equal(gifFrameCount(tooManyGif), 251);

  const { records, ctx } = context();
  await behavior.methods.preview.execute(
    publishArgs({ text: "Loop", imageBase64: toBase64(okGif) }),
    ctx,
  );
  assert.equal(records.get("preview")!.gifFrames, 10);

  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({ text: "Too long", imageBase64: toBase64(tooManyGif) }),
          ctx,
        ),
      /251 frames.*250/,
    );
  });
});

Deno.test("post URLs normalize to URNs and default instance names do not collide", async () => {
  assert.equal(
    normalizePostUrn(
      "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A123/?utm=1",
    ),
    "urn:li:share:123",
  );
  const { records, ctx } = context();
  let deletedUrl = "";
  await withFetch((url) => {
    deletedUrl = url;
    return new Response(null, { status: 204 });
  }, async () => {
    await behavior.methods.delete.execute(
      behavior.methods.delete.arguments.parse({
        postUrn: "https://www.linkedin.com/feed/update/urn:li:share:555/",
      }),
      ctx,
    );
  });
  assert.ok(deletedUrl.endsWith("urn%3Ali%3Ashare%3A555"));

  const pub = context();
  await withFetch(created, async () => {
    const [a, b] = await Promise.all([
      behavior.methods.publish.execute(publishArgs({ text: "One" }), pub.ctx),
      behavior.methods.publish.execute(publishArgs({ text: "Two" }), pub.ctx),
    ]);
    assert.notEqual(a.dataHandles[0].instance, b.dataHandles[0].instance);
  });
  assert.equal(records.size, 1);
});

Deno.test("edit updates post commentary via PARTIAL_UPDATE and rejects overly long text", async () => {
  const { records, ctx } = context();
  let reqHeaders: Headers | undefined;
  let reqBody: Record<string, unknown> = {};
  await withFetch((_url, init) => {
    reqHeaders = new Headers(init?.headers);
    reqBody = JSON.parse(String(init?.body));
    return new Response(null, { status: 204 });
  }, async () => {
    await behavior.methods.edit.execute(
      behavior.methods.edit.arguments.parse({
        postUrn: "https://www.linkedin.com/feed/update/urn:li:share:77/",
        text: "**Fixed** (typo)",
        stripMarkdown: true,
      }),
      ctx,
    );
  });
  assert.equal(reqHeaders?.get("x-restli-method"), "PARTIAL_UPDATE");
  assert.deepEqual(reqBody, {
    patch: { "$set": { commentary: "Fixed \\(typo\\)" } },
  });
  assert.equal(
    records.get("edit-urn-li-share-77")!.postUrn,
    "urn:li:share:77",
  );

  await assert.rejects(
    () =>
      behavior.methods.edit.execute(
        behavior.methods.edit.arguments.parse({
          postUrn: "urn:li:share:77",
          text: "#open_source ".repeat(200),
        }),
        ctx,
      ),
    /3000/,
  );
});

Deno.test("publish supports polls and reshares with deliveryKey protection", async () => {
  const { records, ctx } = context();
  const bodies: Record<string, unknown>[] = [];
  await withFetch((_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return created();
  }, async () => {
    await behavior.methods.preview.execute(
      publishArgs({
        text: "Vote!",
        poll: {
          question: "Best runtime?",
          options: ["Deno", "Node"],
          duration: "THREE_DAYS",
        },
      }),
      ctx,
    );
    assert.equal(records.get("preview")!.attachmentType, "poll");
    assert.equal(records.get("preview")!.pollDuration, "THREE_DAYS");

    await behavior.methods.publish.execute(
      publishArgs({
        text: "Vote!",
        deliveryKey: "poll-1",
        poll: {
          question: "Best runtime?",
          options: ["Deno", "Node"],
          duration: "THREE_DAYS",
        },
      }),
      ctx,
    );
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Vote!",
            deliveryKey: "poll-1",
            poll: {
              question: "Different?",
              options: ["Deno", "Node"],
              duration: "THREE_DAYS",
            },
          }),
          ctx,
        ),
      /different poll/,
    );

    await behavior.methods.publish.execute(
      publishArgs({
        text: "Worth reading",
        deliveryKey: "reshare-1",
        reshareOf: "https://www.linkedin.com/feed/update/urn:li:share:888/",
      }),
      ctx,
    );
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Worth reading",
            deliveryKey: "reshare-1",
            reshareOf: "urn:li:share:999",
          }),
          ctx,
        ),
      /different reshare parent/,
    );
  });

  assert.deepEqual(bodies[0].content, {
    poll: {
      question: "Best runtime?",
      options: [{ text: "Deno" }, { text: "Node" }],
      settings: { duration: "THREE_DAYS" },
    },
  });
  assert.deepEqual(bodies[1].reshareContext, { parent: "urn:li:share:888" });
  assert.equal(
    records.get("post-reshare-1")!.reshareParent,
    "urn:li:share:888",
  );
});

Deno.test("normalizePostUrn extracts URNs from /posts/... share URLs and rejects invalid hosts", () => {
  assert.equal(
    normalizePostUrn(
      "https://www.linkedin.com/posts/alice_great-release-activity-7123456789012345678-AbCd?utm_source=share",
    ),
    "urn:li:activity:7123456789012345678",
  );
  assert.equal(
    normalizePostUrn(
      "https://linkedin.com/posts/bob_notes-ugcpost-9876543210-XyZ/",
    ),
    "urn:li:ugcPost:9876543210",
  );
  assert.equal(
    normalizePostUrn("https://www.linkedin.com/posts/carol-share-424242"),
    "urn:li:share:424242",
  );
  assert.equal(
    normalizePostUrn("https://www.linkedin.com/posts/activity-55555-Ab12"),
    "urn:li:activity:55555",
  );
  assert.throws(
    () =>
      behavior.methods.delete.arguments.parse({
        postUrn: "https://evil.example/posts/alice-activity-123-abcd",
      }),
    /Expected a LinkedIn URN/,
  );
  assert.throws(
    () =>
      behavior.methods.delete.arguments.parse({
        postUrn: "https://www.linkedin.com/posts/alice_no-urn-here",
      }),
    /Expected a LinkedIn URN/,
  );
});

Deno.test("schemas reject duplicate or blank poll options and blank titles, and trim inputs", async () => {
  assert.throws(
    () =>
      publishArgs({
        text: "Vote",
        poll: { question: "   ", options: ["A", "B"] },
      }),
    /cannot be blank/,
  );
  assert.throws(
    () =>
      publishArgs({
        text: "Vote",
        poll: { question: "Pick one", options: ["Deno", "   "] },
      }),
    /cannot be blank/,
  );
  assert.throws(
    () =>
      publishArgs({
        text: "Vote",
        poll: { question: "Pick one", options: ["Deno", " deno "] },
      }),
    /must be unique/,
  );
  assert.throws(
    () =>
      publishArgs({
        text: "Read",
        article: { source: "https://example.com/post", title: "  \t  " },
      }),
    /cannot be blank/,
  );
  assert.throws(
    () =>
      publishArgs({
        text: "Slides",
        document: {
          base64: btoa("%PDF-1.7\n"),
          title: "   ",
        },
      }),
    /cannot be blank/,
  );

  const { ctx } = context();
  const bodies: Record<string, unknown>[] = [];
  await withFetch((_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return created();
  }, async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Vote",
        poll: {
          question: "  Best runtime?  ",
          options: [" Deno ", " Node "],
          duration: "ONE_DAY",
        },
      }),
      ctx,
    );
  });
  assert.deepEqual(bodies[0].content, {
    poll: {
      question: "Best runtime?",
      options: [{ text: "Deno" }, { text: "Node" }],
      settings: { duration: "ONE_DAY" },
    },
  });
});

Deno.test("asset upload retries transient 503/429 on initializeUpload and PUT", async () => {
  const { records, ctx } = context();
  const pngBytes = new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
  ]);
  const pngB64 = btoa(String.fromCharCode(...pngBytes));
  let initAttempts = 0;
  let putAttempts = 0;
  await withFetch((url, init) => {
    if (url.includes("/rest/images?action=initializeUpload")) {
      initAttempts++;
      if (initAttempts === 1) {
        return new Response("busy", { status: 503 });
      }
      return Response.json({
        value: {
          uploadUrl: "https://api.linkedin.com/dmsUpload/img-retry",
          image: "urn:li:image:retry1",
        },
      });
    }
    if (url === "https://api.linkedin.com/dmsUpload/img-retry") {
      assert.equal(init?.method, "PUT");
      putAttempts++;
      if (putAttempts === 1) {
        return new Response("slow down", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return new Response(null, { status: 201 });
    }
    if (url.includes("/rest/images/urn%3Ali%3Aimage%3Aretry1")) {
      return Response.json({ status: "AVAILABLE" });
    }
    return created();
  }, async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Retried upload",
        deliveryKey: "img-retry",
        imageBase64: pngB64,
      }),
      ctx,
    );
  });
  assert.equal(initAttempts, 2);
  assert.equal(putAttempts, 2);
  assert.equal(records.get("post-img-retry")!.imageUrn, "urn:li:image:retry1");
});

Deno.test("document carousels validate offline, preview, upload, enforce deliveryKey, and reconcile", async () => {
  const pdfB64 = btoa("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
  const pdf2B64 = btoa("%PDF-1.7\n2 0 obj\n<<>>\nendobj\n");

  // Large OOXML zip whose "ppt/" marker appears only in the tail central directory.
  const largePptx = new Uint8Array(80_000);
  largePptx.set([0x50, 0x4b, 0x03, 0x04], 0);
  largePptx.set(new TextEncoder().encode("ppt/slides/slide1.xml"), 79_900);
  assert.equal(documentType(largePptx), "pptx");

  // Generic ZIP without ppt/ or word/ markers is rejected.
  const plainZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);
  assert.equal(documentType(plainZip), undefined);

  // DOCX recognized via path or word/ marker.
  const docxBytes = new Uint8Array([
    0x50,
    0x4b,
    0x03,
    0x04,
    ...new TextEncoder().encode("word/document.xml"),
  ]);
  assert.equal(documentType(docxBytes), "docx");

  const { records, ctx } = context();
  await assert.rejects(
    () =>
      behavior.methods.preview.execute(
        publishArgs({
          text: "Not a doc",
          document: { base64: btoa("just plain text"), title: "Deck" },
        }),
        ctx,
      ),
    /not a PDF, PPT, PPTX, DOC or DOCX/,
  );

  await behavior.methods.preview.execute(
    publishArgs({
      text: "Check out our slides",
      deliveryKey: "doc-1",
      document: { base64: pdfB64, title: "  Q4 Deck  " },
    }),
    ctx,
  );
  const preview = records.get("preview")!;
  assert.equal(preview.attachmentType, "document");
  assert.equal(preview.documentType, "pdf");
  assert.equal(preview.documentTitle, "Q4 Deck");
  assert.ok((preview.documentBytes as number) > 0);

  let uploadContentType = "";
  let postBody: Record<string, unknown> = {};
  await withFetch((url, init) => {
    if (url.includes("/rest/documents?action=initializeUpload")) {
      return Response.json({
        value: {
          uploadUrl: "https://api.linkedin.com/dmsUpload/doc-1",
          document: "urn:li:document:doc1",
        },
      });
    }
    if (url === "https://api.linkedin.com/dmsUpload/doc-1") {
      uploadContentType = new Headers(init?.headers).get("content-type") ?? "";
      return new Response(null, { status: 201 });
    }
    if (url.includes("/rest/documents/urn%3Ali%3Adocument%3Adoc1")) {
      return Response.json({ status: "AVAILABLE" });
    }
    postBody = JSON.parse(String(init?.body));
    return created();
  }, async () => {
    await behavior.methods.publish.execute(
      publishArgs({
        text: "Check out our slides",
        deliveryKey: "doc-1",
        document: { base64: pdfB64, title: "  Q4 Deck  " },
      }),
      ctx,
    );
  });

  assert.equal(uploadContentType, "application/pdf");
  assert.deepEqual(postBody.content, {
    media: { id: "urn:li:document:doc1", title: "Q4 Deck" },
  });
  assert.equal(records.get("post-doc-1")!.documentUrn, "urn:li:document:doc1");
  assert.equal(records.get("post-doc-1")!.imageUrn, "");

  // deliveryKey rejects different document bytes or title.
  await assert.rejects(
    () =>
      behavior.methods.publish.execute(
        publishArgs({
          text: "Check out our slides",
          deliveryKey: "doc-1",
          document: { base64: pdf2B64, title: "Q4 Deck" },
        }),
        ctx,
      ),
    /different document/,
  );
  await assert.rejects(
    () =>
      behavior.methods.publish.execute(
        publishArgs({
          text: "Check out our slides",
          deliveryKey: "doc-1",
          document: { base64: pdfB64, title: "Q1 Deck" },
        }),
        ctx,
      ),
    /different document title/,
  );

  // Uncertain document publish reconciles and keeps documentUrn separate from imageUrn.
  await withFetch((url) => {
    if (url.includes("/rest/documents?action=initializeUpload")) {
      return Response.json({
        value: {
          uploadUrl: "https://api.linkedin.com/dmsUpload/doc-2",
          document: "urn:li:document:doc2",
        },
      });
    }
    if (url === "https://api.linkedin.com/dmsUpload/doc-2") {
      return new Response(null, { status: 201 });
    }
    if (url.includes("/rest/documents/urn%3Ali%3Adocument%3Adoc2")) {
      return Response.json({ status: "AVAILABLE" });
    }
    return new Response("gateway timeout", { status: 504 });
  }, async () => {
    await assert.rejects(
      () =>
        behavior.methods.publish.execute(
          publishArgs({
            text: "Uncertain deck",
            deliveryKey: "doc-uncertain",
            document: { base64: pdfB64, title: "Deck" },
          }),
          ctx,
        ),
      /504/,
    );
  });

  await withFetch(() =>
    Response.json({
      id: "urn:li:share:docpost2",
      author: "urn:li:person:test",
      commentary: "Uncertain deck",
      visibility: "PUBLIC",
      lifecycleState: "PUBLISHED",
      content: { media: { id: "urn:li:document:doc2", title: "Deck" } },
    }), async () => {
    await behavior.methods.reconcileDelivery.execute(
      behavior.methods.reconcileDelivery.arguments.parse({
        deliveryKey: "doc-uncertain",
        postUrn: "https://www.linkedin.com/posts/alice_deck-share-99999-AbCd",
      }),
      ctx,
    );
  });

  const reconciled = records.get("post-doc-uncertain")!;
  assert.equal(reconciled.postUrn, "urn:li:share:99999");
  assert.equal(reconciled.documentUrn, "urn:li:document:doc2");
  assert.equal(reconciled.imageUrn, "");
});
