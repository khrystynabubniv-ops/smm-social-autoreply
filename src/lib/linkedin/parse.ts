/**
 * Normalizes LinkedIn Comments API elements (GET /rest/socialActions/{urn}/comments).
 * Pure — no I/O — so it can be unit-tested against sample payloads.
 */
export type LinkedInComment = {
  urn: string; // urn:li:comment:(urn:li:activity:123,456)
  actor: string; // urn:li:person:… | urn:li:organization:…
  text: string;
  createdAt: number; // epoch ms
  object: string; // the post/activity the comment belongs to
  parentComment?: string; // set for replies inside a thread
  replyCount: number;
};

type RawComment = {
  $URN?: string;
  commentUrn?: string;
  id?: string;
  actor?: string;
  object?: string;
  parentComment?: string;
  message?: { text?: string };
  created?: { time?: number; actor?: string };
  commentsSummary?: { aggregatedTotalComments?: number; totalFirstLevelComments?: number };
};

export function parseComment(raw: RawComment): LinkedInComment | null {
  const object = raw.object;
  const urn =
    raw.commentUrn ??
    raw.$URN ??
    (object && raw.id ? `urn:li:comment:(${object},${raw.id})` : undefined);
  const actor = raw.actor ?? raw.created?.actor;
  const text = raw.message?.text?.trim();
  const createdAt = raw.created?.time;
  if (!urn || !actor || !text || !object || typeof createdAt !== "number") return null;
  return {
    urn,
    actor,
    text,
    createdAt,
    object,
    parentComment: raw.parentComment,
    replyCount:
      raw.commentsSummary?.aggregatedTotalComments ??
      raw.commentsSummary?.totalFirstLevelComments ??
      0,
  };
}

/** Public link to a post, so the operator can open it and see who wrote. */
export function postUrl(postOrActivityUrn: string): string {
  return `https://www.linkedin.com/feed/update/${postOrActivityUrn}/`;
}
