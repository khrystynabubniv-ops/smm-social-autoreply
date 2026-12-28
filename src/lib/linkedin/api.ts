import { getEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { parseComment, type LinkedInComment } from "@/lib/linkedin/parse";

const OAUTH_BASE = "https://www.linkedin.com/oauth/v2";
const REST_BASE = "https://api.linkedin.com/rest";
export const LINKEDIN_SCOPES = [
  "r_organization_social",
  "w_organization_social",
  "r_organization_social_feed",
  "w_organization_social_feed",
  "rw_organization_admin",
];

export function linkedInConfigured(): boolean {
  const { LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET } = getEnv();
  return Boolean(LINKEDIN_CLIENT_ID && LINKEDIN_CLIENT_SECRET);
}

export function redirectUri(): string {
  return "https://smm-social-autoreply-production.up.railway.app/api/linkedin/callback";
}

export function authorizeUrl(state: string): string {
  const { LINKEDIN_CLIENT_ID } = getEnv();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: LINKEDIN_CLIENT_ID ?? "",
    redirect_uri: redirectUri(),
    state,
    scope: LINKEDIN_SCOPES.join(" "),
  });
  return `${OAUTH_BASE}/authorization?${params}`;
}

export type TokenResponse = {
  access_token: string;
  expires_in: number; // seconds
  refresh_token?: string;
  refresh_token_expires_in?: number;
};

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const { LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET } = getEnv();
  const res = await fetch(`${OAUTH_BASE}/accessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...body,
      client_id: LINKEDIN_CLIENT_ID ?? "",
      client_secret: LINKEDIN_CLIENT_SECRET ?? "",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`LinkedIn token error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as TokenResponse;
}

export function exchangeCode(code: string): Promise<TokenResponse> {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
}

export function refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

export function tokenFields(t: TokenResponse, now = Date.now()) {
  return {
    accessToken: t.access_token,
    expiresAt: new Date(now + t.expires_in * 1000),
    refreshToken: t.refresh_token ?? null,
    refreshExpiresAt: t.refresh_token_expires_in
      ? new Date(now + t.refresh_token_expires_in * 1000)
      : null,
  };
}

async function rest<T>(
  token: string,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ data: T; headers: Headers }> {
  const { LINKEDIN_API_VERSION } = getEnv();
  const res = await fetch(`${REST_BASE}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "LinkedIn-Version": LINKEDIN_API_VERSION,
      "X-Restli-Protocol-Version": "2.0.0",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(
      `LinkedIn API ${init?.method ?? "GET"} ${path.split("?")[0]}: ${res.status} ${(await res.text()).slice(0, 300)}`,
    );
  }
  const text = await res.text();
  return { data: (text ? JSON.parse(text) : {}) as T, headers: res.headers };
}

// Rest.li 2.0 needs "(" and ")" inside URN path keys percent-encoded too —
// encodeURIComponent leaves them as-is ("Syntax exception in path variables").
export const enc = (urn: string) =>
  encodeURIComponent(urn).replace(/\(/g, "%28").replace(/\)/g, "%29");

/** Pages the connected member administers: [{urn, name}] */
export async function adminOrganizations(token: string): Promise<{ urn: string; name?: string }[]> {
  const { data } = await rest<{ elements?: { organization?: string; organizationTarget?: string }[] }>(
    token,
    "/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED",
  );
  const urns = (data.elements ?? [])
    .map((e) => e.organization ?? e.organizationTarget)
    .filter((u): u is string => !!u);
  return Promise.all(
    urns.map(async (urn) => {
      try {
        const id = urn.split(":").pop();
        const { data: org } = await rest<{ localizedName?: string }>(token, `/organizations/${id}`);
        return { urn, name: org.localizedName };
      } catch {
        return { urn };
      }
    }),
  );
}

export type LinkedInPost = { urn: string; text?: string };

export async function recentOrgPosts(token: string, orgUrn: string, count: number): Promise<LinkedInPost[]> {
  const { data } = await rest<{ elements?: { id?: string; commentary?: string }[] }>(
    token,
    `/posts?q=author&author=${enc(orgUrn)}&count=${count}&sortBy=LAST_MODIFIED`,
  );
  return (data.elements ?? [])
    .filter((p): p is { id: string; commentary?: string } => !!p.id)
    .map((p) => ({ urn: p.id, text: p.commentary }));
}

/** Comments on a post, or replies inside a comment thread. */
export async function listComments(token: string, targetUrn: string): Promise<LinkedInComment[]> {
  const { data } = await rest<{ elements?: unknown[] }>(
    token,
    `/socialActions/${enc(targetUrn)}/comments?count=50`,
  );
  return (data.elements ?? [])
    .map((e) => parseComment(e as Parameters<typeof parseComment>[0]))
    .filter((c): c is LinkedInComment => c !== null);
}

/**
 * Replies on behalf of the page inside the comment's thread. LinkedIn threads
 * are one level deep, so a reply to a reply goes under the top-level comment.
 * Returns the URN of the created comment.
 */
export async function replyToComment(
  token: string,
  orgUrn: string,
  comment: { urn: string; object: string; parentComment?: string | null },
  text: string,
): Promise<string | undefined> {
  const parent = comment.parentComment || comment.urn;
  const { data, headers } = await rest<{ commentUrn?: string; $URN?: string }>(
    token,
    `/socialActions/${enc(parent)}/comments`,
    {
      method: "POST",
      body: { actor: orgUrn, object: comment.object, parentComment: parent, message: { text } },
    },
  );
  return data.commentUrn ?? data.$URN ?? headers.get("x-restli-id") ?? undefined;
}

/** Current connection with a valid token (refreshing it if due), or null. */
export async function getConnection() {
  const conn = await prisma.linkedInConnection.findUnique({ where: { id: "default" } });
  if (!conn) return null;
  const dueSoon = conn.expiresAt.getTime() - Date.now() < 7 * 24 * 60 * 60 * 1000;
  if (dueSoon && conn.refreshToken && (!conn.refreshExpiresAt || conn.refreshExpiresAt > new Date())) {
    try {
      const fresh = await refreshAccessToken(conn.refreshToken);
      const fields = tokenFields(fresh);
      return prisma.linkedInConnection.update({
        where: { id: "default" },
        data: { ...fields, refreshToken: fields.refreshToken ?? conn.refreshToken },
      });
    } catch (err) {
      console.error("[linkedin] token refresh failed", err);
    }
  }
  return conn;
}
