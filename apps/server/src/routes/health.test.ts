import { healthResponseSchema } from "@swarmroom/protocol";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { healthRoutes } from "./health.js";

it("reports liveness without a database call and resumes readiness when PostgreSQL recovers", async () => {
  const app = Fastify();
  const checkDatabase = vi.fn()
    .mockRejectedValueOnce(new Error("private database failure"))
    .mockResolvedValueOnce(undefined);
  try {
    await app.register(healthRoutes, { checkDatabase });
    const live = await app.inject("/live");
    expect(live.statusCode).toBe(200);
    expect(healthResponseSchema.parse(live.json())).toEqual({ ok: true });
    expect(checkDatabase).not.toHaveBeenCalled();

    const unavailable = await app.inject("/health");
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.headers["cache-control"]).toBe("no-store");
    expect(healthResponseSchema.parse(unavailable.json())).toEqual({ ok: false });
    expect(unavailable.body).not.toContain("private database failure");

    const recovered = await app.inject("/health");
    expect(recovered.statusCode).toBe(200);
    expect(healthResponseSchema.parse(recovered.json())).toEqual({ ok: true });
  } finally {
    await app.close();
  }
});

it("shares a pending database check across concurrent requests", async () => {
  const app = Fastify();
  let finish!: () => void;
  const checkDatabase = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  try {
    await app.register(healthRoutes, { checkDatabase });
    const responses = Promise.all([app.inject("/health"), app.inject("/health")]);
    await vi.waitFor(() => expect(checkDatabase).toHaveBeenCalledTimes(1));
    finish();
    expect((await responses).map(response => response.statusCode)).toEqual([200, 200]);
    expect(checkDatabase).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it("keeps probes available when ordinary requests from the same address are rate-limited", async () => {
  const app = Fastify();
  try {
    await app.register(rateLimit, { max: 1, timeWindow: "1 minute" });
    app.get("/api/test", () => ({ ok: true }));
    await app.register(healthRoutes, { checkDatabase: async () => undefined });
    for (const path of ["/live", "/health", "/api/test"]) expect((await app.inject(path)).statusCode).toBe(200);
    expect((await app.inject("/api/test")).statusCode).toBe(429);
    for (const path of ["/live", "/health"]) expect((await app.inject(path)).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
