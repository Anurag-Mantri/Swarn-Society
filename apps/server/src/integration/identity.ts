import { randomUUID } from "node:crypto";
import cookiePlugin from "@fastify/cookie";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { openOidcProvider } from "../auth/oidc-client.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { memberRoles, members, oidcIdentities, roles, sessions, users } from "../db/schema.js";
import { workspaceOidcRoutes } from "../routes/oidc.js";
import { createMockOidcProvider } from "../test-support/oidc-provider.js";
import type { ScenarioFixture } from "./fixture.js";

export function registerIdentityScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("validates OAuth state, verifies the GitHub profile and creates a hashed session", async () => {
    const { userId } = fixture;
    const start = await inject({ method: "GET", url: "/auth/github" });
    expect(start.statusCode).toBe(302);
    const stateHeader = start.headers["set-cookie"];
    const startCookies = Array.isArray(stateHeader) ? stateHeader : stateHeader ? [stateHeader] : [];
    const stateCookie = startCookies.find((cookie) => cookie.startsWith("oauth_state="));
    if (!stateCookie) throw new Error("OAuth state cookie was not set");
    const statePair = stateCookie.split(";")[0];
    if (!statePair) throw new Error("OAuth state cookie is invalid");
    const state = decodeURIComponent(statePair.slice("oauth_state=".length));
    const authorizeUrl = new URL(start.headers.location!);
    expect(authorizeUrl.searchParams.get("state")).toBe(state);

    const rejectedState = await inject({
      method: "GET",
      url: "/auth/github/callback?code=mock-code&state=wrong-state",
      headers: { cookie: statePair },
    });
    expect(rejectedState.statusCode).toBe(400);

    const mockedFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "mock-provider-token" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 987654321,
        login: "oauth-integration-user",
        avatar_url: "https://avatars.githubusercontent.com/u/987654321",
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    vi.stubGlobal("fetch", mockedFetch);

    const callback = await inject({
      method: "GET",
      url: `/auth/github/callback?code=mock-code&state=${encodeURIComponent(state)}`,
      headers: { cookie: statePair },
    });
    expect(callback.statusCode).toBe(302);
    expect(mockedFetch).toHaveBeenCalledTimes(2);

    const sessionHeader = callback.headers["set-cookie"];
    const callbackCookies = Array.isArray(sessionHeader) ? sessionHeader : sessionHeader ? [sessionHeader] : [];
    const sessionCookie = callbackCookies.find((cookie) => cookie.startsWith("session="));
    if (!sessionCookie) throw new Error("Session cookie was not set");
    const sessionPair = sessionCookie.split(";")[0];
    if (!sessionPair) throw new Error("Session cookie is invalid");
    const me = await inject({ method: "GET", url: "/api/me", headers: { cookie: sessionPair } });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ handle: string }>().handle).toBe("oauth-integration-user");

    const persistedUser = await db.select().from(users).where(eq(users.githubId, "987654321")).limit(1);
    expect(persistedUser).toHaveLength(1);
    const persistedSession = await db.select().from(sessions).where(eq(sessions.userId, persistedUser[0]!.id)).limit(1);
    expect(persistedSession[0]?.secretHash).not.toContain("mock-provider-token");
  }, 30_000);

  it("signs in workspace members with verified OIDC identity, PKCE, and an independent account", async () => {
    const { userId } = fixture;
    const headers = { cookie: `session=${sessionSecret}` };
    const workspace = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Enterprise workspace" },
    });
    const { id: serverId } = workspace.json<{ id: string }>();
    const other = await inject({
      method: "POST", url: "/api/servers", headers, payload: { name: "Other enterprise workspace" },
    });
    const otherId = other.json<{ id: string }>().id;
    const publicOrigin = new URL("http://localhost:3000");
    const provider = createMockOidcProvider();
    const idp = Fastify();
    await idp.register(cookiePlugin, { secret: config.sessionSecret });
    await idp.register(workspaceOidcRoutes, {
      providers: new Map([[serverId, {
        issuer: provider.issuer, clientId: provider.clientId, requiredGroup: "engineering", signingAlgorithm: "RS256" as const,
      }]]),
      publicOrigin, openProvider: (definition) => openOidcProvider(definition, provider.fetch),
    });
    const begin = async () => {
      const response = await idp.inject({ url: `/auth/sso/${serverId}` });
      expect(response.statusCode, response.body).toBe(302);
      const authorization = new URL(String(response.headers.location));
      expect(authorization.origin).toBe(new URL(provider.issuer).origin);
      expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorization.searchParams.get("nonce")).toBeTruthy();
      const redirect = new URL(String(authorization.searchParams.get("redirect_uri")));
      expect(redirect.pathname).toBe(`/auth/sso/${serverId}/callback`);
      const cookie = response.cookies.find(({ name }) => name === "sso_pending")!.value;
      return { authorization, redirect, cookie };
    };
    const finish = async (group = "engineering", invalidSignature = false, claims: Parameters<typeof provider.authorize>[3] = {}) => {
      const attempt = await begin();
      const code = provider.authorize(attempt.authorization, group, invalidSignature, claims);
      attempt.redirect.searchParams.set("code", code);
      attempt.redirect.searchParams.set("state", attempt.authorization.searchParams.get("state")!);
      const request = { url: `${attempt.redirect.pathname}${attempt.redirect.search}`, headers: { cookie: `sso_pending=${attempt.cookie}` } };
      return { response: await idp.inject(request), request };
    };

    try {
      expect((await idp.inject({ url: `/auth/sso/${otherId}` })).statusCode).toBe(404);
      const tampered = await begin();
      const originalState = tampered.authorization.searchParams.get("state")!;
      const invalid = await idp.inject({
        url: `${tampered.redirect.pathname}?code=unused&state=${originalState}`,
        headers: { cookie: `sso_pending=${tampered.cookie}tampered` },
      });
      expect(invalid.statusCode).toBe(400);
      expect(provider.requests()).toBe(0);
      const failedPath = `/?sso=${serverId}&ssoError=1`;
      const pendingCookie = { cookie: `sso_pending=${tampered.cookie}` };
      const callbackQuery = `?code=unused&state=${originalState}`;
      const wrongState = await idp.inject({ url: tampered.redirect.pathname + "?code=unused&state=" + randomUUID(), headers: pendingCookie });
      expect(wrongState.headers.location).toBe(failedPath);
      const crossWorkspace = await idp.inject({ url: `/auth/sso/${otherId}/callback${callbackQuery}`, headers: pendingCookie });
      expect(crossWorkspace.statusCode).toBe(400);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
      try {
        const expired = await idp.inject({ url: tampered.redirect.pathname + callbackQuery, headers: pendingCookie });
        expect(expired.statusCode).toBe(400);
      } finally {
        clock.mockRestore();
      }
      expect(provider.requests()).toBe(0);
      for (const claims of [{ nonce: randomUUID() }, { iss: "https://other.example.test" },
        { aud: "another-client" }, { exp: Math.floor(Date.now() / 1000) - 600 }]) {
        const { response } = await finish("engineering", false, claims);
        expect(response.headers.location).toBe(failedPath);
        expect(response.cookies.some(({ name }) => name === "session")).toBe(false);
      }
      expect((await finish("other-group")).response.headers.location).toBe(failedPath);
      expect((await finish("engineering", true)).response.headers.location).toBe(failedPath);
      expect(await db.select().from(oidcIdentities).where(eq(oidcIdentities.issuer, provider.issuer))).toHaveLength(0);

      const signedIn = await finish();
      expect(signedIn.response.headers.location).toBe(`/?workspace=${serverId}`);
      const session = signedIn.response.cookies.find(({ name }) => name === "session");
      expect(session?.maxAge).toBe(8 * 60 * 60);
      const profile = await inject({ url: "/api/me", headers: { cookie: `session=${session!.value}` } });
      expect(profile.statusCode).toBe(200);
      const { id } = profile.json<{ id: string }>();
      expect(profile.json()).toMatchObject({ handle: "Enterprise teammate" });
      expect(id).not.toBe(userId);
      const [identity] = await db.select().from(oidcIdentities).where(eq(oidcIdentities.issuer, provider.issuer));
      expect(identity).toMatchObject({ issuer: provider.issuer, subject: "enterprise-user", userId: id });
      const memberships = await db.select({ serverId: members.serverId }).from(members).where(eq(members.userId, id));
      expect(memberships).toEqual([{ serverId }]);
      const assigned = await db.select({ name: roles.name }).from(memberRoles).innerJoin(roles, eq(roles.id, memberRoles.roleId))
        .where(eq(memberRoles.userId, id));
      expect(assigned).toEqual([{ name: "Member" }]);
      expect((await idp.inject(signedIn.request)).headers.location).toBe(failedPath);
      expect((await finish()).response.headers.location).toBe(`/?workspace=${serverId}`);
      expect(await db.select().from(oidcIdentities).where(eq(oidcIdentities.issuer, provider.issuer))).toHaveLength(1);
    } finally {
      await idp.close();
    }
  });
}
