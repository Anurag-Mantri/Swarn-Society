import { migrate } from "drizzle-orm/node-postgres/migrator";
import { type InjectOptions } from "fastify";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, vi } from "vitest";
import { db, pool } from "./db/index.js";
import { sessions, users } from "./db/schema.js";
import { app, flushHostStatusUpdates } from "./index.js";
import type { ScenarioFixture } from "./integration/fixture.js";
import { registerIdentityScenarios } from "./integration/identity.js";
import { registerKnowledgeScenarios } from "./integration/knowledge.js";
import { registerLifecycleScenarios } from "./integration/lifecycle.js";
import { registerRealtimeScenarios } from "./integration/realtime.js";
import { registerServicesScenarios } from "./integration/services.js";
import { registerTaskScenarios } from "./integration/tasks.js";
import { registerWorkspaceScenarios } from "./integration/workspace.js";
import { hashSecret } from "./security.js";

// The integration suite drives every scenario against one in-process API.
vi.hoisted(() => vi.stubEnv("HTTP_RATE_LIMIT_PER_MINUTE", "1000"));
const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!databaseUrl);

integration("Postgres-backed server routes", () => {
  const sessionSecret = randomBytes(32).toString("base64url");
  let userId: string;
  let testAddress = 1;
  const inject = (options: InjectOptions) => app.inject({ ...options, remoteAddress: `127.0.0.${testAddress}` });

  // Each test uses its own simulated client IP so suite order cannot consume another test's rate limit.
  beforeEach(() => { testAddress += 1; });

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to a disposable test database");
    const databaseName = new URL(databaseUrl).pathname.slice(1);
    if (!databaseName.endsWith("_test")) {
      throw new Error("Refusing to truncate a database whose name does not end in _test");
    }
    await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
    await pool.query("TRUNCATE TABLE agent_usage, agent_hosts, agents, messages, channels, member_roles, members, roles, hosts, sessions, servers, users CASCADE");
    const [user] = await db.insert(users).values({ githubId: "integration-user", handle: "integration" }).returning();
    if (!user) throw new Error("Could not seed integration user");
    userId = user.id;
    await db.insert(sessions).values({
      userId,
      secretHash: hashSecret(sessionSecret),
      expiresAt: new Date(Date.now() + 60_000),
    });
  });

  afterAll(async () => {
    await app.close();
    await flushHostStatusUpdates();
    await pool.end();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const fixture: ScenarioFixture = {
    inject,
    sessionSecret,
    get userId() { return userId; },
  };
  registerLifecycleScenarios(fixture);
  registerIdentityScenarios(fixture);
  registerWorkspaceScenarios(fixture);
  registerRealtimeScenarios(fixture);
  registerTaskScenarios(fixture);
  registerKnowledgeScenarios(fixture);
  registerServicesScenarios(fixture);
});
