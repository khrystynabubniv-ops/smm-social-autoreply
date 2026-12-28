import { test } from "node:test";
import assert from "node:assert/strict";
import { parseComment, postUrl } from "@/lib/linkedin/parse";
import { enc } from "@/lib/linkedin/api";
import { createState, verifyState } from "@/lib/linkedin/state";
import { buildCardText } from "@/lib/eventCard";

test("parseComment normalizes a LinkedIn comment element", () => {
  const c = parseComment({
    id: "7001",
    object: "urn:li:activity:123",
    actor: "urn:li:person:abc",
    message: { text: "  Чи є вакансії для джунів?  " },
    created: { time: 1766000000000 },
    commentsSummary: { aggregatedTotalComments: 2 },
  });
  assert.deepEqual(c, {
    urn: "urn:li:comment:(urn:li:activity:123,7001)",
    actor: "urn:li:person:abc",
    text: "Чи є вакансії для джунів?",
    createdAt: 1766000000000,
    object: "urn:li:activity:123",
    parentComment: undefined,
    replyCount: 2,
  });
  assert.equal(parseComment({ id: "1", object: "urn:li:activity:1", actor: "x", created: { time: 1 } }), null);
});

test("OAuth state: valid, tampered, expired", () => {
  const s = createState("secret", 1000);
  assert.ok(verifyState(s, "secret", 2000));
  assert.ok(!verifyState(s, "other", 2000));
  assert.ok(!verifyState(s.slice(0, -2) + "xx", "secret", 2000));
  assert.ok(!verifyState(s, "secret", 1000 + 31 * 60 * 1000));
  assert.ok(!verifyState(null, "secret"));
});

test("LinkedIn card links to the post instead of a username", () => {
  const text = buildCardText({
    source: "linkedin_comment",
    senderUsername: null,
    text: "Cool <team>",
    proposedReply: "Дякуємо!",
    mediaId: "urn:li:activity:123",
    createdAt: new Date("2026-12-25T10:00:00Z"),
  } as Parameters<typeof buildCardText>[0]);
  assert.match(text, /<b>💼 Новий коментар у LinkedIn<\/b>/);
  assert.ok(text.includes(`<a href="${postUrl("urn:li:activity:123")}">`));
  assert.ok(text.includes("Cool &lt;team&gt;"));
});

test("comment URNs are fully encoded for Rest.li path keys", () => {
  assert.equal(
    enc("urn:li:comment:(urn:li:ugcPost:7536351634516287488,7536369778299625472)"),
    "urn%3Ali%3Acomment%3A%28urn%3Ali%3AugcPost%3A7536351634516287488%2C7536369778299625472%29",
  );
});
