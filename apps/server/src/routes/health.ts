import type { HealthResponse } from "@swarmroom/protocol";
import type { FastifyPluginAsync } from "fastify";

type Options = {
  checkDatabase: () => Promise<unknown>;
  timeoutMs?: number;
};

export const healthRoutes: FastifyPluginAsync<Options> = async (app, { checkDatabase, timeoutMs = 2_000 }) => {
  let inFlight: Promise<boolean> | undefined;

  function ready() {
    if (!inFlight) {
      // A timed-out probe still owns the database call until it settles. Reuse its result
      // so repeated probes cannot fill the connection queue during an outage.
      inFlight = new Promise<boolean>((resolve) => {
        const deadline = setTimeout(() => resolve(false), timeoutMs);
        void Promise.resolve().then(checkDatabase).then(
          () => finish(true),
          () => finish(false),
        );

        function finish(ok: boolean) {
          clearTimeout(deadline);
          inFlight = undefined;
          resolve(ok);
        }
      });
    }
    return inFlight;
  }

  app.get<{ Reply: HealthResponse }>("/live", async (_request, reply) => {
    return reply.header("Cache-Control", "no-store").send({ ok: true });
  });

  app.get<{ Reply: HealthResponse }>("/health", async (_request, reply) => {
    const ok = await ready();
    return reply.code(ok ? 200 : 503).header("Cache-Control", "no-store").send({ ok });
  });
};
