import { eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.js";
import { setSessionCookie } from "../auth/session-cookie.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { sessions, users } from "../db/schema.js";
import { createSecret, hashSecret } from "../security.js";

const oauthQuerySchema = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(512),
}).strict();

const githubTokenSchema = z.object({
  access_token: z.string().min(1).optional(),
  error: z.string().optional(),
});

const githubProfileSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().trim().min(1).max(100),
  avatar_url: z.string().url().optional(),
});

export const githubAuthRoutes: FastifyPluginAsync = async (app) => {
  app.get("/auth/github", async (request, reply) => {
    if (!config.githubClientId) {
      return reply.code(503).send({ error: "GITHUB_CLIENT_ID is not configured" });
    }
    const state = createSecret();
    reply.setCookie("oauth_state", state, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    });
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", config.githubClientId);
    url.searchParams.set("redirect_uri", config.githubCallbackUrl);
    url.searchParams.set("scope", "read:user");
    url.searchParams.set("state", state);
    return reply.redirect(url.toString());
  });

  app.get("/auth/github/callback", async (request, reply) => {
    if (!config.githubClientId || !config.githubClientSecret) {
      return reply.code(503).send({ error: "GitHub OAuth is not configured" });
    }
    const query = oauthQuerySchema.safeParse(request.query);
    if (!query.success || query.data.state !== request.cookies.oauth_state) {
      return reply.code(400).send({ error: "Invalid OAuth state" });
    }

    let tokenResponse: Response;
    try {
      tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          client_id: config.githubClientId,
          client_secret: config.githubClientSecret,
          code: query.data.code,
          redirect_uri: config.githubCallbackUrl,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return reply.code(502).send({ error: "Could not contact GitHub" });
    }
    if (!tokenResponse.ok) {
      return reply.code(502).send({ error: "GitHub rejected the OAuth code" });
    }
    const tokenResult = githubTokenSchema.safeParse(await tokenResponse.json().catch(() => null));
    if (!tokenResult.success || !tokenResult.data.access_token) {
      return reply.code(502).send({ error: "GitHub did not return an access token" });
    }

    let profileResponse: Response;
    try {
      profileResponse = await fetch("https://api.github.com/user", {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${tokenResult.data.access_token}`,
          "user-agent": "Swarmroom",
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return reply.code(502).send({ error: "Could not contact GitHub" });
    }
    if (!profileResponse.ok) {
      return reply.code(502).send({ error: "Could not read GitHub profile" });
    }
    const profileResult = githubProfileSchema.safeParse(await profileResponse.json().catch(() => null));
    if (!profileResult.success) return reply.code(502).send({ error: "GitHub returned an invalid profile" });
    const profile = profileResult.data;
    const [user] = await db.insert(users).values({
      githubId: String(profile.id),
      handle: profile.login,
      avatarUrl: profile.avatar_url,
    }).onConflictDoUpdate({
      target: users.githubId,
      set: { handle: profile.login, avatarUrl: profile.avatar_url },
    }).returning();
    if (!user) {
      return reply.code(500).send({ error: "Could not create user" });
    }

    await setSessionCookie(reply, user.id, 30 * 24 * 60 * 60);
    reply.clearCookie("oauth_state", { path: "/" });
    return reply.redirect("/");
  });

  app.post("/auth/logout", async (request, reply) => {
    const cookie = request.cookies.session;
    if (cookie) {
      await db.update(sessions).set({ revokedAt: new Date() })
        .where(eq(sessions.secretHash, hashSecret(cookie)));
    }
    reply.clearCookie("session", { path: "/" });
    return reply.send({ ok: true });
  });

  app.get("/api/me", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    return reply.send({ id: user.id, handle: user.handle, avatarUrl: user.avatarUrl });
  });
};
