import { HostTokenCaps } from "./budgets/host-token-caps.js";
import { createVoiceIssuer, loadVoiceConfig, type VoiceTokenIssuer } from "./voice/issuer.js";
import { createVoiceKeychain } from "./voice/keychain.js";
import { createSystemHostTokenKeychain } from "./keychain.js";
import { loadAgentBudgetPolicies, loadAutoBidAgents, loadDaemonConfig, loadHostTokenPolicies, loadSandboxConfig } from "./config.js";
import { HostClient } from "./host-client.js";
import { SandboxRunner } from "./sandbox/runner.js";
import { createPodmanSandboxBackend } from "./sandbox/podman.js";
import { LocalAuditLog } from "./audit-log.js";
import { createSystemAgentSecretKeychain } from "./keychain.js";
import { LocalProviderEgressBroker } from "./provider-broker.js";
import { createFileAdapter, loadFileAdapterConfig } from "./extensions/file-adapter.js";
import { LocalBudgetLedger } from "./budget-ledger.js";

async function main(): Promise<void> {
  const config = loadDaemonConfig(process.env);
  const keychain = await createSystemHostTokenKeychain(config.controlPlaneUrl.host);
  const token = keychain.load();
  if (!token) throw new Error("No host token is stored in the OS keychain for this server.");

  const sandboxConfig = loadSandboxConfig(process.env, config.agents);
  const budgets = new LocalBudgetLedger(loadAgentBudgetPolicies(process.env, config.agents));
  const hostTokenPolicies = loadHostTokenPolicies(process.env, config.agents);
  const hostCaps = new HostTokenCaps(hostTokenPolicies);
  const secrets = sandboxConfig
    ? await createSystemAgentSecretKeychain(config.controlPlaneUrl.host)
    : undefined;
  const broker = secrets ? new LocalProviderEgressBroker(secrets, globalThis.fetch, budgets, hostCaps) : undefined;
  const sandbox = sandboxConfig && broker
    ? await createPodmanSandboxBackend(sandboxConfig, broker)
    : undefined;
  if (config.taskRuns && (!sandbox || !hostTokenPolicies.size)) {
    throw new Error("Task-board runs require the configured rootless sandbox and hard token caps.");
  }
  const autoBidAgents = loadAutoBidAgents(process.env, config.agents, hostTokenPolicies);
  if (autoBidAgents.length && !sandbox) throw new Error("Automatic bids require the configured rootless sandbox.");
  const fileAdapter = loadFileAdapterConfig(process.env.SWARMROOM_FILE_ADAPTER);
  const voiceConfig = loadVoiceConfig(process.env);
  let voiceIssuer: VoiceTokenIssuer | undefined;
  if (voiceConfig) {
    const keychain = await createVoiceKeychain(config.controlPlaneUrl.host);
    const credentials = keychain.load();
    if (!credentials) throw new Error("Store the LiveKit signing credential in the host OS keychain.");
    voiceIssuer = createVoiceIssuer(voiceConfig, credentials);
  }
  const client = new HostClient(
    config, token, new SandboxRunner(sandbox), new LocalAuditLog(), fileAdapter && createFileAdapter(fileAdapter), voiceIssuer, autoBidAgents,
  );
  const stop = () => client.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await client.start();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown startup error.";
  process.stderr.write(`Swarmroom daemon stopped: ${message}\n`);
  process.exitCode = 1;
});
