import type { InjectOptions, LightMyRequestResponse } from "fastify";

export type ScenarioFixture = {
  inject: (options: InjectOptions) => Promise<LightMyRequestResponse>;
  sessionSecret: string;
  readonly userId: string;
};
