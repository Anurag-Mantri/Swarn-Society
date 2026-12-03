import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostClientFrameSchema, type AdapterFrame } from "@swarmroom/protocol";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { HostClient } from "../host-client.js";
import { SandboxRunner } from "../sandbox/runner.js";
import { createFileAdapter } from "./file-adapter.js";

it.skipIf(process.platform !== "linux")("binds each file report to its registered WebSocket and consent", async () => {
  const root = await mkdtemp(join(tmpdir(), "swarmroom-adapter-"));
  const file = "private-notes.txt";
  const contents = "confidential fixture text";
  const report = createFileAdapter({ root, file, adapterId: randomUUID(), manifestId: randomUUID(),
    channelId: randomUUID(), resourceType: "document" });
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  const signals: AbortSignal[] = [];
  const reports: AdapterFrame[][] = [];
  let complete!: () => void;
  let fail!: (reason: unknown) => void;
  const finished = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
  const client = new HostClient({ controlPlaneUrl: new URL(`ws://127.0.0.1:${address.port}`),
    agents: ["scout"], machine: "test host" }, "fixture-token",
    new SandboxRunner({ run: async () => { throw new Error("Unexpected task"); } }), { recordTask: async () => {} },
    (exchange, signal) => { signals.push(signal); return report(exchange, signal); });
  server.on("connection", socket => {
    const index = reports.length;
    const frames: AdapterFrame[] = [];
    reports.push(frames);
    socket.on("message", raw => {
      try {
        const frame = hostClientFrameSchema.parse(JSON.parse(raw.toString()));
        if (frame.t === "host") {
          expect(signals).toHaveLength(index);
          if (index === 2) expect(signals[1]?.aborted).toBe(true);
          socket.send(JSON.stringify({ t: "host.registered", hostId: "fixture-host" }));
          return;
        }
        if (!("sessionId" in frame) && frame.t !== "adapter.register") throw new Error("Unexpected frame");
        frames.push(frame);
        if (frame.t === "adapter.resource" && index === 0) {
          socket.send(JSON.stringify({ t: "error", code: "adapter_denied", message: "Resource not approved." }));
          return;
        }
        if (frame.t === "adapter.resource" && index === 1) { socket.terminate(); return; }
        const id = frame.t === "adapter.register" ? frame.adapterId : frame.t === "adapter.resource" ? frame.resourceId :
          frame.t === "adapter.snapshot" ? frame.snapshotId : frame.sessionId;
        socket.send(JSON.stringify({ t: "adapter.ack", action: frame.t.slice("adapter.".length), id }));
        if (frame.t === "adapter.session.stop") {
          if (index === 0) socket.close(1001);
          else complete();
        }
      } catch (error) { fail(error); }
    });
  });
  await writeFile(join(root, file), contents);
  const running = client.start();
  try {
    await finished;
    const prefix = ["adapter.register", "adapter.session.start", "adapter.resource"];
    expect(reports.map(frames => frames.map(frame => frame.t))).toEqual([
      [...prefix, "adapter.session.stop"], prefix, [...prefix, "adapter.snapshot", "adapter.session.stop"],
    ]);
    const starts = reports.flat().filter(frame => frame.t === "adapter.session.start");
    expect(new Set(starts.map(frame => frame.sessionId)).size).toBe(3);
    for (const [i, frames] of reports.entries()) {
      for (const frame of frames) if ("sessionId" in frame) expect(frame.sessionId).toBe(starts[i]?.sessionId);
    }
    expect(reports[2]?.[3]).toMatchObject({ sha256: createHash("sha256").update(contents).digest("hex"),
      byteLength: Buffer.byteLength(contents), format: "metadata-json" });
    const wire = JSON.stringify(reports);
    for (const secret of [root, file, contents]) expect(wire).not.toContain(secret);
  } finally {
    client.stop();
    await running;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
