export { StarLiteHubClient, readHubDescriptor, sanitizedLaunchEnv } from "./hub-client.js";
export type { HubClientOptions } from "./hub-client.js";
export { CodexTitleIndex } from "./codex-titles.js";
export {
  defaultAgentDisplayName,
  deterministicSourceId,
  normalizeHookEvent,
  runHookCommand,
  toolActivity,
} from "./hook.js";
export type { HookCliFlags, NormalizedHookEvent } from "./hook.js";
export { STARLITE_MCP_TOOLS, StarLiteMcpHandler, runMcpStdio } from "./mcp.js";
export type { McpBridgeOptions } from "./mcp.js";
export {
  agentSetupPrompt,
  antigravityHooksConfig,
  antigravityMcpConfig,
  codexConfigTomlSnippet,
  codexHooksConfig,
} from "./snippets.js";
export type { SnippetOptions } from "./snippets.js";
export { defaultRemoteSocketPath, runRemoteRelayCli, startRemoteRelay } from "./relay.js";
export type { RemoteRelayOptions, RunningRemoteRelay } from "./relay.js";
export {
  STARLITE_CHARACTER_SKILL_MD,
  STARLITE_PLUGIN_MANIFEST,
  buildRemoteInstallShellCommand,
  buildRemoteNodeInstallerSource,
  buildRemotePluginFiles,
  runSshInstall,
} from "./ssh-install.js";
export type { RemotePluginFiles, SshInstallOptions, SshInstallResult } from "./ssh-install.js";
