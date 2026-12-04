import { z } from "zod";

const trustedProxySchema = z.string().default("")
  .transform((value) => value.trim() ? value.split(",").map((address) => address.trim()) : [])
  .pipe(z.array(z.string().ip()))
  .transform((addresses) => addresses.length ? addresses : false as const);

const configSchema = z.object({
  port: z.coerce.number().int().positive().default(3000),
  bindHost: z.string().ip().default("0.0.0.0"),
  trustedProxies: trustedProxySchema,
  httpRateLimit: z.coerce.number().int().min(1).max(10000).default(100),
  databaseUrl: z.string().min(1).default("postgresql://swarmroom:swarmroom@localhost:5432/swarmroom"),
  githubClientId: z.string().optional(),
  githubClientSecret: z.string().optional(),
  githubCallbackUrl: z.string().url().default("http://localhost:3000/auth/github/callback"),
  sessionSecret: z.string().min(32).default("local-development-secret-change-me-32"),
  hostHeartbeatTimeoutMs: z.coerce.number().int().min(1000).default(90_000),
  hostHeartbeatSweepMs: z.coerce.number().int().min(1000).default(30_000),
});

export const config = configSchema.parse({
  port: process.env.PORT,
  bindHost: process.env.BIND_HOST,
  trustedProxies: process.env.TRUSTED_PROXY_IPS,
  httpRateLimit: process.env.HTTP_RATE_LIMIT_PER_MINUTE,
  databaseUrl: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL,
  githubClientId: process.env.GITHUB_CLIENT_ID ?? (process.env.NODE_ENV === "test" ? "swarmroom-test-client" : undefined),
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET ?? (process.env.NODE_ENV === "test" ? "swarmroom-test-secret" : undefined),
  githubCallbackUrl: process.env.GITHUB_CALLBACK_URL,
  sessionSecret: process.env.SESSION_SECRET,
  hostHeartbeatTimeoutMs: process.env.HOST_HEARTBEAT_TIMEOUT_MS,
  hostHeartbeatSweepMs: process.env.HOST_HEARTBEAT_SWEEP_MS,
});
