/**
 * Orchestrator 主会话工具裁剪/拦截（加载顺序最后）
 *
 * 只做工具面：按 blockedTools 裁剪主会话活动工具、拦截其调用、
 * 注册子 agent capability ceiling。不注入提示词。
 *
 * 子会话判别双原语：PI_SUBAGENT_CHILD=1（异步 runner）＋档径
 * （run-<N>/session.jsonl 或 forks/[<runId>/]<名>.jsonl）。命中即不启用。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CONFIG_FILE = join(homedir(), ".pi", "agent", "jev-comp", "orchestrator.json");

const DEFAULT_BLOCKED_TOOLS = [
  "bash",
  "find",
  "grep",
  "rg",
  "ls",
  "bash_output",
  "kill",
  "web_search",
  "web_fetch",
  "research_checkpoint",
  "gbrain_search",
  "gbrain_capture",
  "mcp",
  "mcp__gbrain",
];

interface ToolsConfig {
  blockedTools: Set<string>;
  ceiling: Record<string, unknown>;
}

function loadConfig(): ToolsConfig | null {
  let raw: string;
  try {
    raw = readFileSync(CONFIG_FILE, "utf-8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const blockedTools =
    Array.isArray(obj.blockedTools) && obj.blockedTools.every((t) => typeof t === "string")
      ? new Set<string>(obj.blockedTools as string[])
      : new Set<string>(DEFAULT_BLOCKED_TOOLS);

  const ceiling =
    typeof obj.ceiling === "object" && obj.ceiling !== null && !Array.isArray(obj.ceiling)
      ? (obj.ceiling as Record<string, unknown>)
      : { denyExtensions: false };

  return { blockedTools, ceiling };
}

function isSubagentChild(): boolean {
  return process.env.PI_SUBAGENT_CHILD === "1";
}

function isChildSessionFile(sessionFile: string | null | undefined): boolean {
  if (!sessionFile) return false;
  return /[\\/][^/\\]+[\\/]run-\d+[\\/]session\.jsonl$/.test(sessionFile)
      || /[\\/]forks[\\/](?:[^/\\]+[\\/])?[^/\\]+\.jsonl$/.test(sessionFile);
}

interface CapabilityCeilingModule {
  registerSubagentCapabilityCeiling: (entry: {
    sessionId: string;
    source: string;
    ceiling: { denyExtensions: boolean };
  }) => void;
}

async function importCapabilityCeiling(): Promise<CapabilityCeilingModule> {
  try {
    return (await import("pi-subagents/capability-ceiling")) as CapabilityCeilingModule;
  } catch {
    const hostRequire = createRequire(join(homedir(), ".pi", "agent", "npm", "noop.js"));
    const resolved = hostRequire.resolve("pi-subagents/capability-ceiling");
    return (await import(pathToFileURL(resolved).href)) as CapabilityCeilingModule;
  }
}

export default function (pi: ExtensionAPI) {
  if (isSubagentChild()) return;

  const config = loadConfig();
  if (!config) return;

  const pruneActiveTools = () => {
    const active = pi.getActiveTools();
    const filtered = active.filter((name: string) => !config.blockedTools.has(name));
    if (filtered.length < active.length) {
      pi.setActiveTools(filtered);
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    if (isSubagentChild() || isChildSessionFile(ctx.sessionManager.getSessionFile())) return;

    try {
      const { registerSubagentCapabilityCeiling } = await importCapabilityCeiling();
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) {
        registerSubagentCapabilityCeiling({
          sessionId: sessionFile,
          source: "orchestrator-ceiling",
          ceiling: config.ceiling as { denyExtensions: boolean },
        });
      }
    } catch (err) {
      if (ctx.hasUI) {
        ctx.ui.notify(`⚠️ 子 agent 豁免注册失败：${String(err)}`, "warning");
      }
    }

    pruneActiveTools();

    if (ctx.hasUI) {
      ctx.ui.notify(
        "🔒 Orchestrator — parent: read+subagent only, children: full power",
        "info",
      );
    }
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (isSubagentChild() || isChildSessionFile(ctx.sessionManager.getSessionFile())) return;
    pruneActiveTools();
  });

  pi.on("tool_call", (event, ctx) => {
    if (isSubagentChild() || isChildSessionFile(ctx.sessionManager.getSessionFile())) return;
    if (config.blockedTools.has(event.toolName)) {
      if (ctx.hasUI) {
        ctx.ui.notify(`🔒 "${event.toolName}" blocked — use subagent`, "info");
      }
      return {
        block: true,
        reason: `🔒 Orchestrator: "${event.toolName}" blocked. Delegate to subagent.`,
      };
    }
  });
}
