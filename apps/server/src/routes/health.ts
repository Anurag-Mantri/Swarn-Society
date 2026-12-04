import type { HealthResponse } from "@swarmroom/protocol";
import type { FastifyPluginAsync } from "fastify";

type Options = {
  checkDatabase: () => Promise<unknown>;
};

export const healthRoutes: FastifyPluginAsync<Options> = async (app, { checkDatabase }) => {
  let inFlight: Promise<boolean> | undefined;

  function ready() {
    inFlight ??= Promise.resolve().then(checkDatabase).then(() => true, () => false)
      .finally(() => { inFlight = undefined; });
    return inFlight;
  }

  app.get<{ Reply: HealthResponse }>("/live", { config: { rateLimit: false } }, async (_request, reply) => {
    return reply.header("Cache-Control", "no-store").send({ ok: true });
  });

  app.get<{ Reply: HealthResponse }>("/health", { config: { rateLimit: false } }, async (_request, reply) => {
    const ok = await ready();
    return reply.code(ok ? 200 : 503).header("Cache-Control", "no-store").send({ ok });
  });
};
