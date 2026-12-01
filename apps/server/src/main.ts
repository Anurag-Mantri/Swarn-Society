import { app, expireStaleHosts, flushHostStatusUpdates } from "./index.js";
import { config } from "./config.js";
import { pool } from "./db/index.js";

pool.on("error", () => {
  app.log.warn("PostgreSQL closed an idle connection");
});

const livenessTimer = setInterval(() => {
  void expireStaleHosts().catch((error: unknown) => {
    app.log.error({ error }, "Could not expire stale hosts");
  });
}, config.hostHeartbeatSweepMs);
livenessTimer.unref();

app.addHook("onClose", async () => {
  clearInterval(livenessTimer);
  await flushHostStatusUpdates();
  await pool.end();
});

const address = await app.listen({ port: config.port, host: config.bindHost });
app.log.info({ address }, "Swarmroom server listening");

let stopping = false;

async function shutdown(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  clearInterval(livenessTimer);
  app.log.info({ signal }, "Stopping the control plane");
  const deadline = setTimeout(() => {
    app.log.error("Control-plane shutdown exceeded 10 seconds");
    process.exit(1);
  }, 10_000);
  deadline.unref();

  try {
    await app.close();
    clearTimeout(deadline);
  } catch {
    // Keep the deadline in case a failed close left an active connection behind.
    app.log.error("Could not finish control-plane shutdown");
    process.exitCode = 1;
  }
}

process.on("SIGINT", () => { void shutdown("SIGINT"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
