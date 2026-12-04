import { eq } from "drizzle-orm";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import WebSocket from "ws";
import Fastify from "fastify";
import { createReadinessPool } from "../db/readiness.js";
import { healthRoutes } from "../routes/health.js";
import { db, pool } from "../db/index.js";
import { hosts } from "../db/schema.js";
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

  it("reconnects readiness after a connected socket stops delivering PostgreSQL replies", async () => {
    const target = new URL(process.env.TEST_DATABASE_URL!);
    const sockets = new Set<Socket>();
    let firstUpstream: Socket | undefined;
    let connections = 0;
    const proxy = createServer(client => {
      const upstream = connect(Number(target.port || 5432), target.hostname);
      connections++;
      firstUpstream ??= upstream;
      for (const socket of [upstream, client]) {
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
          sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream).pipe(client);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Database proxy did not bind.");
    const proxied = new URL(target);
    proxied.hostname = "127.0.0.1";
    proxied.port = String(address.port);
    const probe = createReadinessPool(proxied.href);
    const server = Fastify();
    try {
      await server.register(healthRoutes, { checkDatabase: () => probe.query("SELECT 1") });
      expect((await server.inject("/health")).statusCode).toBe(200);
      firstUpstream!.pause();
      await pool.query("SELECT 1");
      const stalled = await Promise.all([server.inject("/health"), server.inject("/health")]);
      expect(stalled.map(response => response.statusCode)).toEqual([503, 503]);
      expect(connections).toBe(1);
      expect((await server.inject("/health")).statusCode).toBe(200);
      expect(connections).toBe(2);
    } finally {
      await server.close();
      await probe.end();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
    }
  });

  it.skipIf(process.platform === "win32")("drains connected hosts on control-plane shutdown", async () => {
    const hostResponse = await inject({
      method: "POST", url: "/api/hosts", headers: { cookie: `session=${sessionSecret}` },
      payload: { machine: "shutdown fixture" },
    });
    expect(hostResponse.statusCode).toBe(201);
    const { id, token } = hostResponse.json<{ id: string; token: string }>();

    const portReservation = createServer().listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const address = portReservation.address();
    portReservation.close();
    await once(portReservation, "close");
    if (!address || typeof address === "string") throw new Error("Could not reserve a test server port");
    const { port } = address;
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../main.ts", import.meta.url))], {
      env: { ...process.env, PORT: String(port) }, stdio: "ignore",
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", reject);
    });
    let hostSocket: WebSocket | undefined;
    try {
      const base = `127.0.0.1:${port}`;
      for (let attempt = 0; attempt < 50; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        const response = await fetch(`http://${base}/live`, { signal: AbortSignal.timeout(500) }).catch(() => null);
        if (response?.ok) {
          hostSocket = await connectWebSocket(`ws://${base}/ws`);
          break;
        }
        await wait(100);
      }
      if (!hostSocket) throw new Error("The control plane did not start");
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
      hostSocket?.terminate();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }, 25_000);
}
