import { eq } from "drizzle-orm";
import { once } from "node:events";
import { expect, it } from "vitest";
import { db } from "../db/index.js";
import { hosts } from "../db/schema.js";
import { withControlPlane } from "./control-plane-process.js";
import type { ScenarioFixture } from "./fixture.js";
import { connectWebSocket, nextWebSocketFrame } from "./websocket.js";

export function registerLifecycleScenarios(fixture: ScenarioFixture) {
  const { inject, sessionSecret } = fixture;

  it("reports liveness and readiness with the PostgreSQL-backed control plane", async () => {
    const liveness = await inject({ url: "/live" });
    const readiness = await inject({ url: "/health" });
    expect(liveness.statusCode).toBe(200);
    expect(readiness.statusCode).toBe(200);
    expect(liveness.json()).toEqual({ ok: true });
    expect(readiness.json()).toEqual({ ok: true });
  });

  it.skipIf(process.platform === "win32")("drains connected hosts on control-plane shutdown", async () => {
    const hostResponse = await inject({
      method: "POST", url: "/api/hosts", headers: { cookie: `session=${sessionSecret}` },
      payload: { machine: "shutdown fixture" },
    });
    expect(hostResponse.statusCode).toBe(201);
    const { id, token } = hostResponse.json<{ id: string; token: string }>();

    await withControlPlane({}, async ({ origin, child, exited }) => {
      const hostSocket = await connectWebSocket(`${origin.replace("http:", "ws:")}/ws`);
      try {
        const registered = nextWebSocketFrame(hostSocket, "shutdown host registration", (frame) =>
          typeof frame === "object" && frame !== null && "t" in frame && frame.t === "host.registered");
        hostSocket.send(JSON.stringify({ t: "host", token, machine: "shutdown fixture", agents: ["shutdown-fixture"] }));
        expect(await registered).toMatchObject({ hostId: id });

        const closed = once(hostSocket, "close");
        child.kill("SIGTERM");
        await closed;
        expect(await exited).toEqual({ code: 0, signal: null });
        const [host] = await db.select({ status: hosts.status, connection: hosts.connectionId })
          .from(hosts).where(eq(hosts.id, id));
        expect(host).toEqual({ status: "offline", connection: null });
      } finally {
        hostSocket.terminate();
      }
    });
  }, 25_000);

  it("applies per-client request limits only through explicitly trusted proxy addresses", async () => {
    const probe = async (origin: string, address: string) => {
      const response = await fetch(`${origin}/live`, {
        headers: { "X-Forwarded-For": address },
        signal: AbortSignal.timeout(1000),
      });
      await response.body?.cancel();
      return response.status;
    };

    const requestLimit = { HTTP_RATE_LIMIT_PER_MINUTE: "2" };
    await withControlPlane({ ...requestLimit, TRUSTED_PROXY_IPS: "127.0.0.1" }, async ({ origin }) => {
      expect(await probe(origin, "192.0.2.10")).toBe(200);
      expect(await probe(origin, "192.0.2.10")).toBe(200);
      expect(await probe(origin, "192.0.2.10")).toBe(429);
      expect(await probe(origin, "192.0.2.11")).toBe(200);
    });
    await withControlPlane({ ...requestLimit, TRUSTED_PROXY_IPS: "198.51.100.20" }, async ({ origin }) => {
      // The startup probe and both requests came from the untrusted loopback peer.
      expect(await probe(origin, "192.0.2.10")).toBe(200);
      expect(await probe(origin, "192.0.2.11")).toBe(429);
    });
  }, 25_000);
}
