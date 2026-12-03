import assert from "node:assert/strict";
import {
  escapeCommentary,
  model,
  publicPostStatus,
  stripMarkdown,
} from "./linkedin.ts";

type Context = Parameters<typeof model.methods.publish.execute>[1];

function context(globalArgs: Record<string, unknown> = {}) {
  const records = new Map<string, Record<string, unknown>>();
  const ctx = {
    globalArgs: model.globalArguments.parse({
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
  model.methods.publish.arguments.parse(args);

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
    await model.methods.publish.execute(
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
    await model.methods.publish.execute(args, ctx);
    await model.methods.publish.execute(args, ctx);
  });
  assert.equal(posts, 1);
});

Deno.test("an uncertain delivery is never retried automatically", async () => {
  const { records, ctx } = context();
  records.set("delivery-batch", { status: "sending" });
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(
      () =>
        model.methods.publish.execute(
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
          model.methods.publish.execute(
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
        await model.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx);
      },
    );
    assert.equal(records.get("tokenExpiry")!.needsRenewal, needsRenewal);
  }
});

Deno.test("checkTokenExpiry requires client credentials", async () => {
  const { ctx } = context();
  await assert.rejects(
    () => model.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx),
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
    await model.methods.publish.execute(
      publishArgs({ text: "1. first\n- second", instanceName: "p" }),
      ctx,
    );
  });
  assert.equal(records.get("p")!.text, "1. first\n- second");
});

Deno.test("a delivery key cannot be reused for different text", async () => {
  const { ctx } = context();
  await withFetch(created, async () => {
    await model.methods.publish.execute(
      publishArgs({ text: "One", deliveryKey: "k" }),
      ctx,
    );
    await assert.rejects(
      () =>
        model.methods.publish.execute(
          publishArgs({ text: "Two", deliveryKey: "k" }),
          ctx,
        ),
      /different text/,
    );
  });
});

const reconcile = (args: Record<string, unknown>) =>
  model.methods.reconcileDelivery.arguments.parse({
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
      await model.methods.reconcileDelivery.execute(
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
        model.methods.reconcileDelivery.execute(
          reconcile({ postUrn: "urn:li:share:1" }),
          ctx,
        ),
      /confirmedPublished/,
    );
    await model.methods.reconcileDelivery.execute(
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
  await model.methods.reconcileDelivery.execute(
    reconcile({ confirmedAbsent: true }),
    ctx,
  );
  assert.equal(records.get("delivery-k")!.status, "failed");
});

Deno.test("a new token resolves the author again", async () => {
  const { records, ctx } = context({ authorUrn: undefined });
  let lookups = 0;
  const send = () =>
    model.methods.publish.execute(publishArgs({ text: "Hi" }), ctx);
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
    await model.methods.comment.execute(
      model.methods.comment.arguments.parse({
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
    await model.methods.delete.execute({ postUrn: "urn:li:share:1" }, ctx);
  });
  assert.equal(method, "DELETE");
  assert.equal(records.size, 1);
});

Deno.test("list fails only when no post could be read", async () => {
  const { records, ctx } = context();
  const run = () =>
    model.methods.list.execute(
      { postUrns: ["urn:li:share:1", "urn:li:share:2"] },
      ctx,
    );
  await withFetch(() => new Response("no", { status: 403 }), async () => {
    await assert.rejects(run, /No post could be read/);
  });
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
          uploadUrl: "https://upload.example/x",
          image: "urn:li:image:1",
        },
      });
    }
    if (url.startsWith("https://upload.example")) return new Response("");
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
      await model.methods.publish.execute(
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
        model.methods.publish.execute(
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
      await model.methods.whoami.execute({}, ctx);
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
        model.methods.publish.execute(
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
        model.methods.publish.execute(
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
      await model.methods.publish.execute(args, ctx);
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
    await model.methods.preview.execute(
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
  await model.methods.reconcileDelivery.execute(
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
      await model.methods.delete.execute({ postUrn: "urn:li:share:1" }, ctx);
      await model.methods.checkPosts.execute(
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
    await model.methods.publish.execute(
      publishArgs({ text: "Hi", visibility: "CONNECTIONS" }),
      ctx,
    );
  });
  assert.equal(visibility, "CONNECTIONS");
  await withFetch(() => assert.fail("no request expected"), async () => {
    await model.methods.checkPosts.execute(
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
        model.methods.publish.execute(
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
    model.methods.publish.execute(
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
    await model.methods.publish.execute(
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
      model.methods.publish.execute(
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
    await model.methods.reconcileDelivery.execute(
      reconcile({ postUrn: "urn:li:share:1", confirmedPublished: true }),
      ctx,
    );
    await model.methods.checkPosts.execute(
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
  assert.equal(manifest.match(/^version: "(.+)"$/m)?.[1], model.version);
  assert.equal(model.upgrades.at(-1)?.toVersion, model.version);
});

Deno.test("post and comment records cannot take each other's names", () => {
  assert.throws(() => publishArgs({ text: "x", instanceName: "comment-1" }));
  assert.throws(() =>
    model.methods.comment.arguments.parse({
      postUrn: "urn:li:share:1",
      text: "x",
      instanceName: "post-k",
    })
  );
});

const commentArgs = (args: Record<string, unknown> = {}) =>
  model.methods.comment.arguments.parse({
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
    await model.methods.comment.execute(args, ctx);
    await model.methods.comment.execute(args, ctx);
    await assert.rejects(
      () =>
        model.methods.comment.execute(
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
  const send = () => model.methods.comment.execute(args, ctx);
  await withFetch(() => new Response("no", { status: 500 }), async () => {
    await assert.rejects(send, /HTTP 500/);
  });
  await withFetch(() => assert.fail("no request expected"), async () => {
    await assert.rejects(send, /outcome uncertain/);
    await assert.rejects(
      () =>
        model.methods.reconcileDelivery.execute(
          reconcile({ kind: "comment" }),
          ctx,
        ),
      /confirmedPublished/,
    );
    await model.methods.reconcileDelivery.execute(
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
        model.methods.comment.execute(commentArgs({ deliveryKey: "k" }), ctx),
      /HTTP 403.*Community Management API/,
    );
  });
  assert.deepEqual([...records.keys()], ["delivery_comment-k"]);
  assert.equal(records.get("delivery_comment-k")!.status, "failed");
});

Deno.test("an image init or upload error stops the post", async () => {
  const { records, ctx } = context();
  const send = () =>
    model.methods.publish.execute(
      publishArgs({ text: "Pic", imageBase64: btoa("\xff\xd8\xff") }),
      ctx,
    );
  const init = () =>
    Response.json({
      value: { uploadUrl: "https://upload.example/x", image: "urn:li:image:1" },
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
    model.methods.checkTokenExpiry.execute({ warnDays: 7 }, ctx);
  await withFetch(() => Response.json({ active: false }), async () => {
    await check();
  });
  assert.equal(records.get("tokenExpiry")!.needsRenewal, true);
  await withFetch(() => new Response("no", { status: 401 }), async () => {
    await assert.rejects(check, /HTTP 401/);
  });
});

Deno.test("the pre-flight check blocks only a known inactive token", async () => {
  const check = model.checks["token-active"].execute;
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
