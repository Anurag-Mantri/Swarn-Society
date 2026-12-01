import { healthResponseSchema } from "@swarmroom/protocol";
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

it("bounds slow readiness responses and keeps one database probe in flight", async () => {
  const app = Fastify();
  let settle: () => void = () => {};
  const checkDatabase = vi.fn()
    .mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }))
    .mockResolvedValueOnce(undefined);
  try {
    await app.register(healthRoutes, { checkDatabase, timeoutMs: 25 });
    const responses = await Promise.all([app.inject("/health"), app.inject("/health")]);
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([503, 503]);
    expect((await app.inject("/health")).statusCode).toBe(503);
    expect(checkDatabase).toHaveBeenCalledTimes(1);
    settle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await app.inject("/health")).statusCode).toBe(200);
    expect(checkDatabase).toHaveBeenCalledTimes(2);
  } finally {
    settle();
    await app.close();
  }
});
