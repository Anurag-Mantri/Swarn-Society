import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

type Exited = { code: number | null; signal: NodeJS.Signals | null };
type RunningControlPlane = { origin: string; child: ChildProcess; exited: Promise<Exited> };

export async function withControlPlane(
  env: NodeJS.ProcessEnv,
  run: (controlPlane: RunningControlPlane) => Promise<void>,
) {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  reservation.close();
  await once(reservation, "close");
  if (!address || typeof address === "string") throw new Error("Could not reserve a test server port");

  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../main.ts", import.meta.url))], {
    env: { ...process.env, ...env, BIND_HOST: "127.0.0.1", PORT: String(address.port) },
    stdio: "ignore",
  });
  const exited = new Promise<Exited>((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  try {
    const origin = `http://127.0.0.1:${address.port}`;
    for (let attempt = 0; attempt < 50; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      const response = await fetch(`${origin}/live`, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (response?.ok) {
        await run({ origin, child, exited });
        return;
      }
      await wait(100);
    }
    throw new Error("The control plane did not start");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}
