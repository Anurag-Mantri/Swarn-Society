import { eq } from "drizzle-orm";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import WebSocket from "ws";
import { db } from "../db/index.js";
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
