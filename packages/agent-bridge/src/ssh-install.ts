import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { parseRemoteHost } from "@starcried/starlite-dsh-protocol";

export const STARLITE_CHARACTER_SKILL_MD = `---
name: starlite-character
description: Use the user's StarLite desktop character for an explicitly requested embodied conversation via named animations, short plain-text bubbles, and temporary stage placement.
---

# StarLite Character Interaction

Use this skill only when the user explicitly asks to interact through their StarLite desktop character. Respect the user's existing persona; never invent a new identity or claim that a model's likeness belongs to you.

1. Call \`starlite_inspect\` first. If \`enabled\` is \`false\`, ask the user to enable **Session control** in StarLite settings; never edit settings files or use shell commands to bypass it. If unavailable or busy, explain briefly and continue normal conversation.
2. Call \`starlite_control\` with \`{ "action": "acquire" }\`. Control expires after 5 minutes without valid control commands or owner activity. Release when done.
3. Use \`starlite_perform\` for one atomic animation (exact catalog name from \`starlite_inspect\`) and/or concise plain-text bubble (1–1000 characters, \`durationMs\` 1000–30000). Await completion before choosing the next gesture.
4. Use \`starlite_stage\` sparingly for requested temporary presentation changes (\`position.x/y\` in \`0–1\`, \`scale\` in \`0.5–1.5\`, \`pointerEnabled\`). All changes revert automatically on release.
5. Call \`starlite_control\` with \`{ "action": "release" }\` when done. User actions (dragging, pausing, hiding, switching models, privacy mode, or bubbles off) always take precedence.
`;

export const STARLITE_PLUGIN_MANIFEST = {
  name: "starlite",
  author: {
    name: "StarCried",
  },
  repository: {
    type: "git",
    url: "https://github.com/StarCried/starlite-dsh",
  },
} as const;

export interface RemotePluginFiles {
  readonly pluginDir: string;
  readonly pluginJson: string;
  readonly mcpConfigJson: string;
  readonly hooksJson: string;
  readonly skillMarkdown: string;
  readonly bridgeJs: string;
}

export function buildRemotePluginFiles(
  bridgeJs: string,
  remoteHome: string,
  remoteNodePath: string,
): RemotePluginFiles {
  const cleanHome = remoteHome.replace(/\/+$/u, "");
  const pluginDir = posix.join(cleanHome, ".gemini", "config", "plugins", "starlite");
  const bridgePath = posix.join(pluginDir, "bridge.mjs");
  const quotePosix = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;
  const hookCommand = `${quotePosix(remoteNodePath)} ${quotePosix(bridgePath)} hook --agent antigravity --no-launch`;

  const mcpConfig = {
    mcpServers: {
      starlite: {
        command: remoteNodePath,
        args: [bridgePath, "mcp", "--agent", "antigravity", "--no-launch"],
      },
    },
  };

  // Deliberately omit PreToolUse so StarLite never interferes with Antigravity tool permissions.
  const hooksConfig = {
    starlite: {
      SessionStart: [{ type: "command", command: hookCommand, timeout: 5 }],
      PreInvocation: [{ type: "command", command: hookCommand, timeout: 5 }],
      PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand, timeout: 5 }] }],
      PostInvocation: [{ type: "command", command: hookCommand, timeout: 5 }],
      Stop: [{ type: "command", command: hookCommand, timeout: 5 }],
    },
  };

  return {
    pluginDir,
    pluginJson: `${JSON.stringify(STARLITE_PLUGIN_MANIFEST, null, 2)}\n`,
    mcpConfigJson: `${JSON.stringify(mcpConfig, null, 2)}\n`,
    hooksJson: `${JSON.stringify(hooksConfig, null, 2)}\n`,
    skillMarkdown: STARLITE_CHARACTER_SKILL_MD,
    bridgeJs,
  };
}

export function buildRemoteNodeInstallerSource(): string {
  return [
    'const fs=require("node:fs"),path=require("node:path"),os=require("node:os");',
    "const chunks=[];",
    'process.stdin.on("data",c=>chunks.push(c));',
    'process.stdin.on("end",()=>{',
    'const input=JSON.parse(Buffer.concat(chunks).toString("utf8"));',
    'const dir=path.posix.join(os.homedir(),".gemini","config","plugins","starlite");',
    'const skillDir=path.posix.join(dir,"skills","starlite-character");',
    "fs.mkdirSync(skillDir,{recursive:true});",
    'const bridgePath=path.posix.join(dir,"bridge.mjs");',
    "const nodeBin=process.execPath;",
    "const sq=String.fromCharCode(39),bs=String.fromCharCode(92);",
    "const q=v=>sq+String(v).split(sq).join(sq+bs+sq+sq)+sq;",
    'const cmd=q(nodeBin)+" "+q(bridgePath)+" hook --agent antigravity --no-launch";',
    'const mcp={mcpServers:{starlite:{command:nodeBin,args:[bridgePath,"mcp","--agent","antigravity","--no-launch"]}}};',
    'const h=[{type:"command",command:cmd,timeout:5}];',
    'const hooks={starlite:{SessionStart:h,PreInvocation:h,PostToolUse:[{matcher:"*",hooks:h}],PostInvocation:h,Stop:h}};',
    'fs.writeFileSync(path.posix.join(dir,"plugin.json"),JSON.stringify(input.pluginManifest,null,2)+String.fromCharCode(10),"utf8");',
    'fs.writeFileSync(path.posix.join(dir,"mcp_config.json"),JSON.stringify(mcp,null,2)+String.fromCharCode(10),"utf8");',
    'fs.writeFileSync(path.posix.join(dir,"hooks.json"),JSON.stringify(hooks,null,2)+String.fromCharCode(10),"utf8");',
    'fs.writeFileSync(path.posix.join(skillDir,"SKILL.md"),input.skillMarkdown,"utf8");',
    'fs.writeFileSync(bridgePath,input.bridgeJs,{encoding:"utf8",mode:0o755});',
    "fs.chmodSync(bridgePath,0o755);",
    'process.stdout.write(JSON.stringify({installed:true,pluginDir:dir,nodePath:nodeBin})+String.fromCharCode(10));',
    "});",
  ].join("");
}

/**
 * POSIX shell snippet that discovers Node.js on a remote Linux host (including
 * Antigravity's own bundled remote server Node if Node is not on the default
 * non-interactive PATH) and executes an inline Node installer reading the JSON
 * payload from stdin.
 */
export function buildRemoteInstallShellCommand(): string {
  const nodeInstaller = buildRemoteNodeInstallerSource();
  const finder = [
    "N=$(command -v node 2>/dev/null || true)",
    'if [ -z "$N" ]; then for c in "$HOME"/.antigravity-hub-server/*/node "$HOME"/.antigravity-hub-server/*/bin/node "$HOME"/.antigravity-server/*/node "$HOME"/.antigravity-server/*/bin/node "$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do if [ -x "$c" ]; then N="$c"; break; fi; done; fi',
    'if [ -z "$N" ]; then echo "node-not-found" >&2; exit 43; fi',
    `exec "$N" --input-type=commonjs -e "${nodeInstaller.replace(/"/gu, '\\"')}"`,
  ].join("; ");

  return `sh -lc '${finder}'`;
}

export interface SshInstallResult {
  readonly installed: true;
  readonly host: string;
  readonly pluginDir: string;
  readonly nodePath: string;
}

export interface SshInstallOptions {
  readonly bridgePath: string;
  readonly sshExecutable?: string;
}

export async function runSshInstall(
  rawHost: string,
  options: SshInstallOptions,
): Promise<SshInstallResult> {
  const host = parseRemoteHost(rawHost.trim());
  const bridgeJs = await readFile(options.bridgePath, "utf8");
  const payload = JSON.stringify({
    pluginManifest: STARLITE_PLUGIN_MANIFEST,
    skillMarkdown: STARLITE_CHARACTER_SKILL_MD,
    bridgeJs,
  });
  const remoteCmd = buildRemoteInstallShellCommand();
  const sshBin = options.sshExecutable ?? "ssh";

  return new Promise((resolve, reject) => {
    const child = spawn(
      sshBin,
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, remoteCmd],
      { shell: false, stdio: ["pipe", "pipe", "pipe"] },
    );
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.once("error", err => {
      reject(new Error(`Failed to start ssh (${sshBin}): ${err.message}`));
    });
    child.once("close", code => {
      const stdout = Buffer.concat(outChunks).toString("utf8").trim();
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      if (code === 43 || stderr.includes("node-not-found")) {
        reject(
          new Error(
            `Node.js was not found on remote host "${host}". Install Node.js 20+ or connect Antigravity SSH once first so its remote runtime is provisioned.`,
          ),
        );
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `SSH install failed for "${host}" (exit ${code ?? -1}). Ensure "${host}" is in ~/.ssh/config with public-key or ssh-agent auth.${stderr ? `\n${stderr}` : ""}`,
          ),
        );
        return;
      }
      const lastLine = stdout.split(/\r?\n/u).filter(Boolean).pop() ?? "";
      try {
        const parsed = JSON.parse(lastLine) as {
          installed?: unknown;
          pluginDir?: unknown;
          nodePath?: unknown;
        };
        if (
          parsed.installed === true &&
          typeof parsed.pluginDir === "string" &&
          typeof parsed.nodePath === "string"
        ) {
          resolve({
            installed: true,
            host,
            pluginDir: parsed.pluginDir,
            nodePath: parsed.nodePath,
          });
          return;
        }
      } catch {
        // fall through
      }
      reject(new Error(`Unexpected response from remote installer on "${host}".`));
    });
    child.stdin.end(payload, "utf8");
  });
}
