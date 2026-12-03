import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { detectCompanionHost, prepareWindowsExecutable } from "../../dsh-plugin/src/launcher.js";
import { StarLiteHubClient } from "./hub-client.js";
import { runHookCommand } from "./hook.js";
import { runMcpStdio } from "./mcp.js";
import { runRemoteRelayCli } from "./relay.js";
import { runSshInstall } from "./ssh-install.js";
import {
  agentSetupPrompt,
  antigravityHooksConfig,
  antigravityMcpConfig,
  codexConfigTomlSnippet,
  codexHooksConfig,
} from "./snippets.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const subcommand = args[0];
  const flags = parseFlags(args.slice(1));

  if (subcommand === "relay") {
    await runRemoteRelayCli(flags.socket ? { socketPath: flags.socket } : {});
    return;
  }

  if (subcommand === "ssh-install") {
    const targetHost = args[1] && !args[1].startsWith("--") ? args[1] : flags.remoteHost;
    if (!targetHost) {
      process.stderr.write("Usage: starlite-bridge ssh-install <ssh-host>\n");
      process.exitCode = 1;
      return;
    }
    try {
      const result = await runSshInstall(targetHost, {
        bridgePath: fileURLToPath(import.meta.url),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const host = detectCompanionHost();
  const bundled = host && existsSync(new URL("../assets/windows-x64/manifest.json", import.meta.url));
  const prepareExecutable = bundled && !flags.exe && !process.env.STARLITE_EXE
    ? () => prepareWindowsExecutable(host)
    : undefined;
  const client = new StarLiteHubClient({
    ...(prepareExecutable ? { prepareExecutable } : {}),
    ...(flags.hubFile ? { hubFile: flags.hubFile } : {}),
    ...(flags.socket ? { socketPath: flags.socket } : {}),
    ...(flags.exe ? { executable: flags.exe } : {}),
  });

  if (subcommand === "mcp") {
    await runMcpStdio(client, {
      agent: flags.agent ?? "agent",
      ...(flags.name ? { name: flags.name } : {}),
      ...(flags.title ? { sessionTitle: flags.title } : {}),
      ...(flags.remoteHost ? { remoteHost: flags.remoteHost } : {}),
      autoLaunch: flags.noLaunch !== true,
    });
    return;
  }

  if (subcommand === "hook") {
    const rawStdin = await readBoundedStdin(32_768);
    let payload: unknown;
    if (rawStdin.trim()) {
      try {
        payload = JSON.parse(rawStdin);
      } catch {
        payload = undefined;
      }
    }
    await runHookCommand(
      client,
      {
        agent: flags.agent ?? "agent",
        ...(flags.name ? { name: flags.name } : {}),
        ...(flags.event ? { event: flags.event } : {}),
        ...(flags.state ? { state: flags.state } : {}),
        ...(flags.activity ? { activity: flags.activity } : {}),
        ...(flags.tool ? { tool: flags.tool } : {}),
        ...(flags.title ? { title: flags.title } : {}),
        ...(flags.remoteHost ? { remoteHost: flags.remoteHost } : {}),
        ...(flags.noLaunch ? { autoLaunch: false } : {}),
      },
      payload,
    );
    // Always output an empty JSON object and exit 0 so host hooks remain fail-open.
    process.stdout.write("{}\n");
    return;
  }

  if (subcommand === "snippet") {
    const target = args[1];
    const cliPath = fileURLToPath(import.meta.url);
    const remote = flags.remote === true || client.isRemoteUnixTransport();
    const options = {
      cliPath,
      nodePath: process.execPath,
      ...(remote ? { remote: true } : {}),
      ...(!remote && flags.exe ? { executablePath: flags.exe } : {}),
    };
    if (target === "antigravity") {
      process.stdout.write(
        `=== mcp_config.json ===\n${JSON.stringify(antigravityMcpConfig(options), null, 2)}\n\n=== hooks.json ===\n${JSON.stringify(antigravityHooksConfig(options), null, 2)}\n\n=== Prompt ===\n${agentSetupPrompt("antigravity", options)}\n`,
      );
      return;
    }
    if (target === "codex") {
      process.stdout.write(
        `=== config.toml ===\n${codexConfigTomlSnippet(options)}\n\n=== hooks.json ===\n${JSON.stringify(codexHooksConfig(), null, 2)}\n\n=== Prompt ===\n${agentSetupPrompt("codex", options)}\n`,
      );
      return;
    }
    process.stderr.write("Usage: starlite-bridge snippet <antigravity|codex> [--exe <path>] [--remote]\n");
    process.exitCode = 1;
    return;
  }

  if (subcommand === "doctor") {
    const hubFile = await client.resolveHubFile();
    const hubSocket = client.resolveHubSocket();
    const executable = await client.resolveExecutable();
    const transport = await client.discoverTransport();
    process.stdout.write(
      `${JSON.stringify(
        {
          hubReachable: Boolean(transport),
          transport: transport?.kind ?? null,
          hubPort: transport?.kind === "tcp" ? transport.port : null,
          hubFileResolved: Boolean(hubFile),
          hubSocketResolved: Boolean(hubSocket),
          desktopExecutableFound: Boolean(executable || prepareExecutable),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  process.stderr.write(
    [
      "StarLite universal Agent bridge",
      "Usage:",
      "  starlite-bridge mcp --agent <slug> [--name <label>] [--title <title>] [--remote-host <host>] [--exe <path>] [--no-launch]",
      "  starlite-bridge hook --agent <slug> [--event <name>] [--state <state>] [--activity <act>] [--tool <name>] [--remote-host <host>] [--exe <path>] [--no-launch]",
      "  starlite-bridge relay [--socket <path>]",
      "  starlite-bridge ssh-install <ssh-host>",
      "  starlite-bridge snippet <antigravity|codex> [--exe <path>] [--remote]",
      "  starlite-bridge doctor",
    ].join("\n") + "\n",
  );
  process.exitCode = 1;
}

interface ParsedFlags {
  agent?: string;
  name?: string;
  title?: string;
  event?: string;
  state?: string;
  activity?: string;
  tool?: string;
  exe?: string;
  hubFile?: string;
  socket?: string;
  remoteHost?: string;
  remote?: boolean;
  noLaunch?: boolean;
}

function parseFlags(argv: string[]): ParsedFlags {
  const out: ParsedFlags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-launch") {
      out.noLaunch = true;
      continue;
    }
    if (arg === "--remote") {
      out.remote = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) continue;
    if (arg === "--agent") {
      out.agent = next;
      i += 1;
    } else if (arg === "--name") {
      out.name = next;
      i += 1;
    } else if (arg === "--title") {
      out.title = next;
      i += 1;
    } else if (arg === "--event") {
      out.event = next;
      i += 1;
    } else if (arg === "--state") {
      out.state = next;
      i += 1;
    } else if (arg === "--activity") {
      out.activity = next;
      i += 1;
    } else if (arg === "--tool") {
      out.tool = next;
      i += 1;
    } else if (arg === "--exe") {
      out.exe = next;
      i += 1;
    } else if (arg === "--hub-file") {
      out.hubFile = next;
      i += 1;
    } else if (arg === "--socket") {
      out.socket = next;
      i += 1;
    } else if (arg === "--remote-host") {
      out.remoteHost = next;
      i += 1;
    }
  }
  return out;
}

function readBoundedStdin(maxBytes: number): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, 400);
    timer.unref();
    process.stdin.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes + buf.length > maxBytes) {
        finish();
        return;
      }
      bytes += buf.length;
      chunks.push(buf);
    });
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
  });
}

void main().catch(() => {
  if (process.argv[2] === "hook") {
    process.stdout.write("{}\n");
    process.exitCode = 0;
  } else {
    process.exitCode = 1;
  }
});
