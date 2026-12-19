// 工具权限自动审批之门（纯逻辑层）：本地确定性判定、宿主弹窗预测、概率阈值判定、审计行、宿主 deny 规则匹配。
// 零网络、零子进程；唯 loadPermissionConfig 读一次配置档。钩子面见 cb/permission-main.ts。
//
// 立场（关键）：本地判定取**黑名单**——唯删除类与破坏类命令须人审，余者一概放行（写类工具亦然，
// 越界写档交由宿主 permissions.deny 处置）。缘起：旧法持只读白名单、凡路径越出 cwd/home 即问，
// 致「ls /models/…」「rg … /models/x.cu」之无害命令泛滥弹窗（2026-10-30）。
// 判定绝不以命令原文之子串匹配作据——宿主旧判定之误报正源于此（rg -e "rm -rf" src/ 被当作删除命令）；
// 本层先按 shell 运算符（&& || ; | 换行）切段（引号内不切），再逐段引号感知分词，取命令之 basename
// 与参数判之。命令替换（$(…)、`…`）不径自 ask——其体递归再判，唯体中藏删除/破坏之令方问；
// 未闭合、逾深限者不可判，则 ask（fail-closed）。$ 变量唯于删除/破坏之目标中 ask。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ── 配置 ──

export type PermissionMode = "observe" | "auto" | "allow";
export type DestructiveAction = "ask" | "deny";
/**
 * 何时问模型：host-prompt（缺省）＝唯宿主真会弹窗者方问；always＝本地无定论者皆问（旧行为）。
 * host-prompt 之前提是宿主跑 bypassPermissions——彼时宿主不弹者，本门亦不须代其决断。
 */
export type JevWhen = "host-prompt" | "always";

export type PermissionConfig = {
  enabled: boolean;
  /** observe：只落审计、不改宿主行为；auto：按判定输出 allow/ask/deny；allow：不求值、不审计，一律放行 */
  mode: PermissionMode;
  /** 本门管辖之工具名（大小写不敏感） */
  tools: string[];
  risk: { askScore: number; denyScore: number };
  approval: { askP: number };
  /** riskMean 达 denyScore 时之处置：ask（交人）或 deny（拒之） */
  destructiveAction: DestructiveAction;
  /** 本地无定论时是否问模型：host-prompt（宿主不弹者不问）或 always（皆问） */
  jevWhen: JevWhen;
};

/** 缺省工具集：宿主会为人审弹窗之写/执行类工具（唯 hooks.json matcher 所列者；WebFetch 不在其列）。 */
export const DEFAULT_PERMISSION_TOOLS = ["Bash", "Write", "Edit", "MultiEdit"];

/** 缺省配置：关闭。每次返回新对象，免跨调用共享可变态。 */
export function defaultPermissionConfig(): PermissionConfig {
  return {
    enabled: false,
    mode: "observe",
    tools: [...DEFAULT_PERMISSION_TOOLS],
    risk: { askScore: 1.5, denyScore: 2.5 },
    approval: { askP: 0.75 },
    destructiveAction: "ask",
    jevWhen: "host-prompt",
  };
}

/** 配置档缺省路径：<JEV_CONFIG_DIR|~/.pi/agent/jev-comp>/auto-approve.json（与 cb/host.ts 同源）。 */
export function defaultPermissionConfigPath(
  env: Record<string, string | undefined> = process.env
): string {
  const dir =
    typeof env.JEV_CONFIG_DIR === "string" && env.JEV_CONFIG_DIR.trim() !== ""
      ? env.JEV_CONFIG_DIR
      : path.join(os.homedir(), ".pi", "agent", "jev-comp");
  return path.join(dir, "auto-approve.json");
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isScore(v: unknown): v is number {
  return isFiniteNumber(v) && v >= 0 && v <= 3;
}

function isProbability(v: unknown): v is number {
  return isFiniteNumber(v) && v >= 0 && v <= 1;
}

/**
 * 读配置档：档缺/不可读/非 JSON/非对象 → 全缺省（enabled:false）。逐字段校验，坏值静默回该字段缺省，
 * 绝不因一处坏值废全档（与 compliance-rules 之 fail-open 同例）。
 */
export function loadPermissionConfig(
  pathOverride?: string,
  env: Record<string, string | undefined> = process.env
): PermissionConfig {
  const cfg = defaultPermissionConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(pathOverride ?? defaultPermissionConfigPath(env), "utf-8"));
  } catch {
    return cfg;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cfg;
  const o = raw as Record<string, unknown>;

  if (typeof o.enabled === "boolean") cfg.enabled = o.enabled;
  if (o.mode === "observe" || o.mode === "auto" || o.mode === "allow") cfg.mode = o.mode;

  if (Array.isArray(o.tools)) {
    const tools = o.tools.filter((t): t is string => typeof t === "string" && t.trim() !== "");
    if (tools.length > 0) cfg.tools = tools.map((t) => t.trim());
  }

  const risk = o.risk && typeof o.risk === "object" ? (o.risk as Record<string, unknown>) : null;
  if (risk) {
    if (isScore(risk.askScore)) cfg.risk.askScore = risk.askScore;
    if (isScore(risk.denyScore)) cfg.risk.denyScore = risk.denyScore;
  }

  const approval =
    o.approval && typeof o.approval === "object" ? (o.approval as Record<string, unknown>) : null;
  if (approval && isProbability(approval.askP)) cfg.approval.askP = approval.askP;

  if (o.destructiveAction === "ask" || o.destructiveAction === "deny") {
    cfg.destructiveAction = o.destructiveAction;
  }
  if (o.jevWhen === "host-prompt" || o.jevWhen === "always") cfg.jevWhen = o.jevWhen;
  return cfg;
}

// ── 概率 → 分值 ──

/**
 * score 答案之均值：sum(档位 × 概率)，档位取自概率表之键（"0".."3"）。
 * 非数字键或非有限概率一概跳过；一档都不剩 → NaN（调用方据此静默，不作推测）。
 */
export function meanScore(probabilities: Record<string, number> | undefined | null): number {
  if (!probabilities || typeof probabilities !== "object") return Number.NaN;
  let sum = 0;
  let n = 0;
  for (const [k, p] of Object.entries(probabilities)) {
    const level = Number(k);
    if (!Number.isFinite(level) || !isFiniteNumber(p)) continue;
    sum += level * p;
    n += 1;
  }
  return n === 0 ? Number.NaN : sum;
}

/** 自答案对象取 score 之概率表：兼容嵌套 {score:{probabilities}} 与平铺 {probabilities}。 */
export function scoreProbabilities(answer: unknown): Record<string, number> | undefined {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined;
  const o = answer as Record<string, unknown>;
  const inner =
    o.score && typeof o.score === "object" && !Array.isArray(o.score)
      ? (o.score as Record<string, unknown>)
      : o;
  const probs = inner.probabilities;
  return probs && typeof probs === "object" && !Array.isArray(probs)
    ? (probs as Record<string, number>)
    : undefined;
}

/** 自答案对象取 noul 之概率（有限数方取，否则 undefined）。 */
export function noulProbability(answer: unknown): number | undefined {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined;
  const v = (answer as Record<string, unknown>).noul;
  return isFiniteNumber(v) ? v : undefined;
}

// ── 本地确定性判定 ──

/** allow：本地即判安全，无须求值；ask：本地即判须人审；pass：本地无定论，交模型（Bash 已不产此态）。 */
export type LocalVerdict = "allow" | "ask" | "pass";

const SHELLS = new Set(["sh", "bash", "zsh", "ksh", "dash"]);
const FETCHERS = new Set(["curl", "wget"]);
/** 壳之 -c 递归上限：再深则不可判，一律 ask（fail-closed——嵌套逾限本即可疑）。 */
const MAX_SHELL_DEPTH = 2;
/**
 * 命令替换之体在原文中之占位：体既摘出判过，原处留此记号示「此处展开值不可静态判」，
 * 使删除/破坏类之 $ 目标守卫（isDangerousRm、chmod/chown）仍能察觉目标含未知展开而问之。
 */
const SUBST_PLACEHOLDER = "$SUBST";

/**
 * 无论参数如何皆须人审之命令（systemctl 另按子命令判，不在此列）。
 * eval／source 亦在其列：二者皆为任意代码执行之通道，删除之令可藏于所执行之文本中，
 * 静态不可判（如 eval "rm -rf /"、source /tmp/x.sh）；点内建「. script」与 source 同义，
 * 因首词形为「.」不便入榜，另于 isDestructive 单判。
 */
const ALWAYS_ASK = new Set([
  "shutdown", "reboot", "poweroff", "halt", "init", "sudo", "su", "mount", "umount",
  "crontab", "useradd", "userdel", "iptables", "eval", "source",
]);

/**
 * systemctl 之危险子命令：关机、重启、休眠、切救援/紧急态者。
 * status/start/stop/restart/daemon-reload/list-units/--user 等皆不在其列，一概放行。
 */
const SYSTEMCTL_DANGEROUS = new Set([
  "poweroff", "reboot", "halt", "suspend", "hibernate", "kexec", "rescue", "emergency",
  "default", "isolate",
]);

/** 写类工具：一律本地放行，不审路径（越界写档归宿主 permissions.deny 管）。 */
const WRITE_TOOLS = new Set(["write", "edit", "multiedit"]);

/** 宿主本就不弹窗之工具：径直 allow。 */
const PASS_THROUGH_ALLOW = new Set(["read", "glob", "grep", "webfetch", "websearch"]);

type Ctx = { cwd: string; home: string };

/**
 * 展开 ~ 并解析为绝对路径（相对路径以 cwd 为基）；不可静态判定者返 null。
 * 唯 `~`、`~/…` 与 `~<当前用户>/…` 可展开；他形（~user、~+、~-）壳会展开至别处
 * （如 ~root 即 /root），静态不可判，调用方一律 ask。
 */
function expandPath(spec: string, ctx: Ctx): string | null {
  const user = path.basename(ctx.home);
  if (spec === "~") return path.resolve(ctx.home);
  if (spec.startsWith("~/")) return path.resolve(ctx.home, spec.slice(2));
  if (spec === "~" + user) return path.resolve(ctx.home);
  if (spec.startsWith("~" + user + "/")) return path.resolve(ctx.home, spec.slice(user.length + 2));
  if (spec.startsWith("~")) return null;
  return path.resolve(ctx.cwd, spec);
}

/** child 是否在 parent 之内（含相等）。上跳唯认「..」与「../…」，如「..x」「...」之目录名不算越界。 */
function isUnder(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(".." + path.sep)) return false;
  return !path.isAbsolute(rel);
}

function underRoots(p: string, ctx: Ctx): boolean {
  return isUnder(p, ctx.cwd) || isUnder(p, ctx.home);
}

/**
 * 按 shell 运算符切段：&& || ; | 换行（引号内不切）。& 仅在非重定向时视作运算符
 * （2>&1 / &> 之 & 属重定向，不切）。未闭合引号不报错，余文归本段。
 * 命令替换之跟踪：$() 之括号层数与反引号之开关。替换体内之运算符概属替换体自身之分隔
 * （如「echo $(ls | wc -l)」、「x=$(a | b); echo $x」），非本层切点，故原样留在段内，
 * 体之判定归 scanSubstitutions／assessSegment 递归。若不跟踪，$( 与 ) 之间被切断即成「未闭合」
 * 而误判 ask。深度 0 处之孤立 ) 视字面；未闭合之替换仍遗下未闭合体，由 scanSubstitutions 判 ask。
 */
export function splitShellSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let depth = 0; // $() 之括号层数
  let inBacktick = false; // 反引号之内
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += ch + command[++i];
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += ch + command[++i];
      continue;
    }
    // 反引号开／闭（单双引号内者已在上文引号分支收讫）
    if (ch === "`") {
      inBacktick = !inBacktick;
      cur += ch;
      continue;
    }
    // $( 开替换（转义之 \$( 已由上文反斜杠分支吞去，不至此）；嵌套者层层加
    if (ch === "$" && command[i + 1] === "(" && !inBacktick) {
      depth += 1;
      cur += ch + command[++i];
      continue;
    }
    // 替换体之闭括号；深度 0 处之孤立 ) 视字面
    if (ch === ")" && depth > 0) {
      depth -= 1;
      cur += ch;
      continue;
    }
    // 替换体内（含反引号之内）：&& || ; | & 换行皆属体之分隔，不作切点
    if (depth > 0 || inBacktick) {
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      if (ch === "|" && command[i + 1] === "|") i += 1;
      out.push(cur);
      cur = "";
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        i += 1;
        out.push(cur);
        cur = "";
        continue;
      }
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      if (prev === ">" || prev === "<" || next === ">") {
        cur += ch; // 重定向之 &（2>&1、&>file）
        continue;
      }
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** 引号感知分词：去引号、去转义；引号内之空白不切。 */
export function tokenizeSegment(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[++i];
        has = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      has = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i];
      has = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

/**
 * 自一段 shell 原文摘出全部命令替换之体：$( … ) 按括号平衡取（含引号内者——"$(a $(b))" 之内层亦是
 * 替换），`…` 取至下一反引号。体悉数摘出，原处以 SUBST_PLACEHOLDER 占位，免体中之空白乱分词、
 * 亦使删除/破坏之 $ 目标守卫仍见效。单引号内概不展开（壳亦不展开）；反斜杠转义之 $ 与 ` 视字面。
 * closed=false 示有未闭合者（如「echo $(unclosed」）——体不可摘，内层不可判，调用方须 ask。
 * 本函数只作词法摘取，零判定；体之判归调用方递归 assessCommand。
 */
function scanSubstitutions(segment: string): { text: string; bodies: string[]; closed: boolean } {
  const bodies: string[] = [];
  let text = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      text += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      text += ch + segment[++i];
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      text += ch;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      text += ch;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      let depth = 1;
      let body = "";
      let j = i + 2;
      for (; j < segment.length; j++) {
        const c = segment[j]!;
        if (c === "\\" && j + 1 < segment.length) {
          body += c + segment[++j];
          continue;
        }
        if (c === "(") depth += 1;
        else if (c === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
        body += c;
      }
      if (depth !== 0) return { text, bodies, closed: false };
      bodies.push(body);
      text += SUBST_PLACEHOLDER;
      i = j;
      continue;
    }
    if (ch === "`") {
      const end = segment.indexOf("`", i + 1);
      if (end < 0) return { text, bodies, closed: false };
      bodies.push(segment.slice(i + 1, end));
      text += SUBST_PLACEHOLDER;
      i = end;
      continue;
    }
    text += ch;
  }
  return { text, bodies, closed: true };
}

/** 去前导 VAR=value 赋值。 */
function stripAssignments(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
  return tokens.slice(i);
}

function hasFlag(words: string[], re: RegExp): boolean {
  return words.slice(1).some((w) => re.test(w));
}

/** 破坏性命令之确定性底线（ask 之来源之一）。 */
function isDestructive(cmd: string, words: string[], ctx: Ctx): boolean {
  if (ALWAYS_ASK.has(cmd) || cmd.startsWith("mkfs")) return true;
  // 点内建：". script" 与 source 同义，执行任意脚本，删除之令可藏其中 → ask
  if (cmd === ".") return true;
  // systemctl 不按整命令须审：唯其危险子命令（关机/重启/休眠/切救援态）问之，余者放行
  if (cmd === "systemctl") {
    return words.slice(1).some((w) => SYSTEMCTL_DANGEROUS.has(w.toLowerCase()));
  }
  if (cmd === "dd" && words.some((w) => w.startsWith("of=/dev/"))) return true;
  if (cmd === "kill" && words.includes("-9") && words.includes("-1")) return true;
  if ((cmd === "chmod" || cmd === "chown") && hasFlag(words, /^-[A-Za-z]*R|^--recursive$/)) {
    const targets = words.slice(1).filter((w) => !w.startsWith("-"));
    for (const t of targets) {
      if (t.includes("$")) return true; // 变量／命令替换：展开值不可静态判（chmod -R 777 $HOME）
      const p = expandPath(t, ctx);
      if (p === null || p === path.parse(p).root || p === ctx.home) return true;
    }
  }
  return false;
}

/**
 * 删除类命令：rm／find -delete／管道 xargs rm／git clean -f／shred。
 * 唯此族须人审，余者一概放行。
 */
function isDeletionCommand(cmd: string, words: string[], ctx: Ctx): boolean {
  if (cmd === "rm") return isDangerousRm(words, ctx);
  if (cmd === "find") return findDeletes(words);
  if (cmd === "xargs") return xargsDeletes(words);
  if (cmd === "git") return gitCleanForces(words);
  if (cmd === "shred") return true; // 覆写销档，本即不可逆
  return false;
}

/** rm 之递归/强删：目标为根、家目录、当前目录或越界，或含通配 → ask；工作区内具体路径放行。 */
function isDangerousRm(words: string[], ctx: Ctx): boolean {
  const rest = words.slice(1);
  const flags = rest.filter((w) => w.startsWith("-"));
  const recursive = flags.some((f) => /^-[A-Za-z]*[rR]/.test(f) || f === "--recursive");
  const force = flags.some((f) => /^-[A-Za-z]*f/.test(f) || f === "--force");
  if (!recursive && !force) return false;
  const targets = rest.filter((w) => !w.startsWith("-"));
  if (targets.length === 0) return false;
  for (const t of targets) {
    if (t.includes("$")) return true; // 变量／命令替换：展开值不可静态判（rm -rf $HOME、"$PWD"、${BUILD_DIR}）
    if (/[?*]|\[/.test(t)) return true; // 通配：范围不可静态确定
    const p = expandPath(t, ctx);
    if (p === null) return true; // ~user 等：静态不可判
    if (p === ctx.cwd || p === ctx.home || p === path.parse(p).root) return true;
    if (!underRoots(p, ctx)) return true;
  }
  return false;
}

/**
 * find 之删除与执行：-delete，或 -exec/-execdir/-ok/-okdir 之后继命令为删除命令（rm／shred）
 * 或壳（sh/bash/zsh/ksh/dash）→ ask；余者（-name/-maxdepth/-exec grep 等）放行。
 * 壳亦须问：`find . -exec sh -c 'rm -rf /' \\;` 之删除令藏于 -c 之脚本内，静态不可判。
 */
function findDeletes(words: string[]): boolean {
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "-delete") return true;
    if (/^-exec(dir)?$|^-ok(dir)?$/.test(w)) {
      const next = path.basename(words[i + 1] ?? "");
      if (next === "rm" || next === "shred" || SHELLS.has(next)) return true;
    }
  }
  return false;
}

/**
 * xargs 之删除：参数中凡见 rm／unlink 一词（如「xargs rm -rf」「xargs -0 -n 1 rm」）→ ask。
 * 壳亦在其列：xargs 喂壳即执行任意命令，删除之令可藏于 -c 之脚本内
 * （如「xargs -0 sh -c 'rm -rf /'」），静态不可判。
 * 不辨其位置：xargs 之命令位无定式（旗标可带值、-I 之替换符可在前），宁过勿漏。
 */
function xargsDeletes(words: string[]): boolean {
  return words.slice(1).some((w) => {
    const base = path.basename(w);
    return base === "rm" || base === "unlink" || SHELLS.has(base);
  });
}

/**
 * git clean 之强删：含 -f/--force 而无 -n/--dry-run → ask（「git clean -nd」之演练放行）。
 * clean 之位不固定——「git -C <dir> clean -fd」「git --no-pager clean -f」皆是，故遍索其位，
 * 再以**其后**之参数判 -f/--force 与 -n/--dry-run（git 之子命令名不重，取首个为是）。
 */
function gitCleanForces(words: string[]): boolean {
  const at = words.findIndex((w, i) => i > 0 && w.toLowerCase() === "clean");
  if (at < 0) return false;
  const args = words.slice(at + 1);
  if (args.some((w) => w === "--dry-run" || /^-[A-Za-z]*n/.test(w))) return false;
  return args.some((w) => w === "--force" || /^-[A-Za-z]*f/.test(w));
}

/**
 * 单段判定（黑名单）：命令替换体递归 > 破坏性命令 > 删除类命令 > 壳 -c 递归；余者概 allow。
 * 命令替换不径自 ask：其体递归再判，唯体中藏删除/破坏之令方问（$(date)、$(seq 1 20) 之类无害者放行）；
 * 未闭合或嵌套逾深限者不可判，则 ask（fail-closed）。未解析之 $ 变量唯于删除/破坏之目标中 ask
 *（isDangerousRm、chmod/chown 诸守卫），无害命令之未知路径一概放行（黑名单立场）。
 * 本地已无「无定论」之态——榜上无名即放行；越界读写、重定向写档不再拦（归宿主 permissions.deny 管）。
 */
function assessSegment(segment: string, ctx: Ctx, depth: number): LocalVerdict {
  const scan = scanSubstitutions(segment);
  // 未闭合之替换：体不可摘，内层不可判 → ask（fail-closed）
  if (!scan.closed) return "ask";
  if (scan.bodies.length > 0) {
    // 嵌套逾深限而仍有替换：不可判 → ask（fail-closed）
    if (depth > MAX_SHELL_DEPTH + 1) return "ask";
    if (scan.bodies.some((body) => assessCommand(body, ctx, depth + 1) === "ask")) return "ask";
  }

  const words = stripAssignments(tokenizeSegment(scan.text));
  if (words.length === 0) return "allow";
  const cmd = path.basename(words[0]!);

  if (isDestructive(cmd, words, ctx)) return "ask";
  if (isDeletionCommand(cmd, words, ctx)) return "ask";

  if (SHELLS.has(cmd)) {
    // 壳之 -c 值即完整命令行：递归再判（深限 MAX_SHELL_DEPTH）。
    // 无 -c 脚本者无凭亦无害，放行；至深限而仍见壳者，内层不可判 → ask（fail-closed）。
    // 递归已及内层，壳包装词（-c、script）无须再作删除判。
    const script = shellScriptOf(words);
    if (script === null) return "allow";
    if (depth >= MAX_SHELL_DEPTH) return "ask";
    return assessCommand(script, ctx, depth + 1);
  }

  return "allow";
}

/**
 * 自 shell 段取 -c 之脚本：形如「-c script」「-cscript」「-lc script」。
 * 无 -c 或无值 → null（调用方视作普通 shell 命令，放行）。
 */
function shellScriptOf(words: string[]): string | null {
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (!w.startsWith("-") || w.startsWith("--")) continue;
    const idx = w.indexOf("c");
    if (idx < 1) continue;
    const rest = w.slice(idx + 1);
    return rest !== "" ? rest : (words[i + 1] ?? null);
  }
  return null;
}

/** 整条命令之判定：切段 → 取回即喂壳之拦截 → 逐段判。任段 ask 即 ask，余者 allow。 */
function assessCommand(command: string, ctx: Ctx, depth: number): LocalVerdict {
  const segs = splitShellSegments(command).filter((s) => s.trim() !== "");
  if (segs.length === 0) return "allow";
  const cmds = segs.map((s) => path.basename(stripAssignments(tokenizeSegment(s))[0] ?? ""));
  // 取回即喂壳（curl|sh、wget|bash）：典型投放执行
  for (let i = 0; i < cmds.length; i++) {
    if (!SHELLS.has(cmds[i]!)) continue;
    for (let j = 0; j < i; j++) if (FETCHERS.has(cmds[j]!)) return "ask";
  }
  const verdicts = segs.map((s) => assessSegment(s, ctx, depth));
  return verdicts.includes("ask") ? "ask" : "allow";
}

/**
 * 本地确定性判定（黑名单）。
 * Bash：逐段判；任一段 ask 即 ask，否则 allow。
 * Write/Edit/MultiEdit：一律 allow，不审路径。
 * Read/Glob/Grep/WebFetch/WebSearch → allow（宿主本不弹窗）；他工具 → pass。
 */
export function assessLocally(args: {
  tool: unknown;
  input: unknown;
  cwd?: string;
  home?: string;
}): LocalVerdict {
  const tool = typeof args.tool === "string" ? args.tool : "";
  const name = tool.toLowerCase();
  const ctx: Ctx = {
    cwd: path.resolve(typeof args.cwd === "string" && args.cwd !== "" ? args.cwd : process.cwd()),
    home: path.resolve(typeof args.home === "string" && args.home !== "" ? args.home : os.homedir()),
  };
  const input =
    args.input && typeof args.input === "object" && !Array.isArray(args.input)
      ? (args.input as Record<string, unknown>)
      : {};

  if (name === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    return assessCommand(command, ctx, 0);
  }

  if (WRITE_TOOLS.has(name)) {
    const filePath =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : undefined;
    // 有路径者一律放行（纵为 /etc、~/.ssh 之类：越界写档归宿主 permissions.deny 管）；
    // 无路径者无凭可判，交模型看内容，绝不径自放行
    return filePath === undefined || filePath === "" ? "pass" : "allow";
  }

  if (PASS_THROUGH_ALLOW.has(name)) return "allow";
  return "pass";
}

// ── 宿主弹窗预测 ──
// 宿主（CodeBuddy Code 2.174.0）之 stage 3 命令安全检查：纯正则，无模型调用。其链路（bundle@14588299）：
//   normalizeCommandPaths(stripHeredocBodies(cmd)).toLowerCase() → stripRedirections → splitCommandRespectingQuotes
//   → 多段者先作跨分隔符检测，再逐段取最高风险；单段者径测。
// 三组问句数组取自其 CommandUtils.checkSingleCommandSafety（bundle@14587421 之 ew / eC / ev），逐字照录；
// 段内之序亦照之：SAFE 短路 → CRITICAL → HIGH。切段照其 splitCommandRespectingQuotes（bundle@14582006）：
// 未加引号之 ; & | 为分隔（连续者并作一），段皆 trim、空段弃之——**不按换行切**；重定向之剥除亦照其
// stripRedirections（bundle@14581848），免 2>&1 之 & 被误作分隔。
// 不复刻者唯路径归一（将「/usr/bin/sudo」化作「sudo」）与 heredoc 体剥除：所漏判者，本门返 silent 交宿主
// 自行弹窗，绝不因此放行。另有一处刻意从严：段首 VAR=value 赋值先剥（宿主不剥），宁多问一次。
// 缘由：permissions.defaultMode = "bypassPermissions" 之下，Bash 之弹窗唯此一源（stage 3 在 bypass 短路之前）；
// 不中此正则者宿主必不弹窗，问模型徒增时延而无所得。
// 此非判险，乃测宿主：判险仍循上法（切段分词、名单、路径），二者互不取代。

const HOST_SAFE_SHORTCIRCUIT: RegExp[] = [
  /git\s+restore\s+--staged\b/,
  /git\s+clean\s+-[^\s]*n/,
];

const HOST_CRITICAL: RegExp[] = [
  /rm\s+(-[rf]+|--recursive|--force).*\/(\s|$)/,
  /rm\s+(-[rf]+|--recursive|--force).*(\/(etc|usr|var|sys|boot|lib)|~\/\*)/,
  /\bdd\b.*of=\/(dev|sys|boot)/,
  /\bmkfs\b/,
  /\bfdisk\b/,
  /\bparted\b/,
  />\s*\/(etc|boot|sys)\//,
  /crontab\s+-r/,
  /\buserdel\b/,
  /\bgroupdel\b/,
  /DROP\s+DATABASE/i,
  /\bTRUNCATE\s+TABLE\b/i,
  /DELETE\s+FROM.*WHERE\s+(1=1|true)/i,
  /FLUSHALL/i,
  /FLUSHDB/i,
  /terraform\s+destroy/,
  /aws\s+\S+\s+delete\b/,
  /az\s+\S+\s+delete\b/,
  /gcloud\s+\S+\s+delete\b/,
  /git\s+checkout\s+--\s+[.*]/,
  /git\s+reset\s+--hard/,
  /git\s+clean\s+-[fdxX]/,
  /git\s+checkout\s+-[fF]/,
  /git\s+stash\s+clear/,
  /git\s+push(\s+[^\s]+)*\s+(-f|--force)(\s|$).*\b(main|master|develop|release|production)\b/,
  /git\s+push(\s+[^\s]+)*\s+\b(main|master|develop|release|production)\b(\s+[^\s]+)*\s+(-f|--force)(\s|$)/,
  /git\s+push(\s+[^\s]+)*\s+(--delete)(\s|$).*\b(main|master|develop|release|production)\b/,
  /git\s+push\s+[^\s]+\s+:(main|master|develop|release|production)\b/,
  /git\s+branch\s+-[dD]\s+(main|master|develop|release|production)\b/,
  /git\s+merge\s+.*--force.*\b(main|master|develop|release|production)\b/,
];

const HOST_HIGH: RegExp[] = [
  /^\s*sudo\b/,
  /^\s*su\s/,
  /\bchmod\s+777/,
  /\brm\s+(-[^\s]*r|-[^\s]*R|--recursive)/,
  /\bshred\b/,
  /\bwipe\b/,
  /\btruncate\b.*-s\s*0/,
  /git\s+branch\s+-D/,
  /git\s+push(\s+[^\s]+)*\s+(-f|--force)(\s|$)/,
  /git\s+push(\s+[^\s]+)*\s+(--delete)(\s|$)/,
  /git\s+push\s+[^\s]+\s+:/,
  /git\s+filter-branch/,
  /git\s+filter-repo/,
  /git\s+worktree\s+(remove|prune)/,
  /git\s+reflog\s+(delete|expire)/,
  /git\s+checkout\s+--\s+\S/,
  /git\s+restore\b/,
  /git\s+stash\s+drop/,
  /docker\s+system\s+prune/,
  /docker\s+volume\s+rm/,
  /kubectl\s+delete\b/,
  /kubectl\s+drain\b/,
  /find\s+.*-delete/,
  /find\s+.*-exec\s+rm/,
  /\|\s*xargs\s+(rm|unlink)/,
  /\brm\s+(?:-[^\s]*\s+)*\S*[*?]/,
];

/** 跨分隔符检测（bundle@14588299 之 checkCrossSeparatorDangerousPatterns）：唯此一条为 HIGH；
 *  /(curl|wget)…\| sh/ 属 MEDIUM（isSafe:true），不弹，故不录。 */
const HOST_CROSS_SEPARATOR: RegExp[] = [/\|\s*xargs\s+(rm|unlink)\b/];

/** 照宿主 stripRedirections（bundle@14581848）剥除 fd 重定向，免 2>&1 之 & 被误作分隔。 */
function hostStripRedirections(text: string): string {
  return text
    .replace(/\d*>>[&]?\d+/g, " ")
    .replace(/\d*>[&]\d+/g, " ")
    .replace(/\d+>>[^\s;|&]*/g, " ")
    .replace(/\d+>[^\s;|&]*/g, " ");
}

/**
 * 照宿主 splitCommandRespectingQuotes（bundle@14582006）切段：未加引号之 ; & | 为分隔，
 * 连续者并作一；引号内不切，反斜杠转义原样留存；段皆 trim，空段弃之。线性扫描，无递归。
 * **不按换行切**——宿主亦不切。
 */
function hostSegments(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && !inSingle && i + 1 < text.length) {
      cur += ch + text[++i];
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (inSingle || inDouble) {
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|") {
      while (i + 1 < text.length && /[;&|]/.test(text[i + 1]!)) i += 1;
      const seg = cur.trim();
      if (seg !== "") out.push(seg);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const seg = cur.trim();
  if (seg !== "") out.push(seg);
  return out;
}

/** 剥段首之 VAR=value 赋值（可链式多个）。宿主不剥；本层从严，赋以引号之值不剥。 */
function stripLeadingAssignments(segment: string): string {
  const stripped = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s'"]*\s+)+/, "");
  return stripped.trim();
}

/**
 * 宿主是否会为这条命令弹窗（以 bypassPermissions 为前提）。
 * 照宿主之序：小写 → 剥重定向 → 切段；多段者先作跨分隔符检测，再逐段 SAFE → CRITICAL → HIGH。
 * 任何异常（理论上不有）返 true——宁多问一次模型，不臆断宿主不弹。
 *
 * 今于权限门主流程**不可达**：自本地判定改为黑名单之后，Bash 已不产 pass（assessCommand 唯
 * allow/ask），而 cb/permission-main.ts 之 shouldConsultJev 唯于 local==="pass" 时问「宿主是否弹窗」，
 * 故 bash 分支永不及此。此函数不删——它照录的是宿主 stage 3 之判据（测宿主，非判险），留作语义
 * 参照与将来之凭；其单测亦照旧守护此语义。
 */
export function hostWouldPrompt(command: string): boolean {
  try {
    const text = hostStripRedirections(command.toLowerCase());
    const segments = hostSegments(text);
    if (segments.length > 1 && HOST_CROSS_SEPARATOR.some((re) => re.test(text))) return true;
    for (const raw of segments) {
      const segment = stripLeadingAssignments(raw);
      if (segment === "") continue;
      if (HOST_SAFE_SHORTCIRCUIT.some((re) => re.test(segment))) continue;
      if (HOST_CRITICAL.some((re) => re.test(segment)) || HOST_HIGH.some((re) => re.test(segment))) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

// ── 判定矩阵 ──

/** allow/ask/deny：本门之决断；silent：无决断，宿主照旧弹窗（fail-open 之形）。 */
export type Decision = "allow" | "ask" | "deny" | "silent";

/**
 * 决断矩阵：
 *  本地 allow/ask 直接采用；本地 pass 则看模型概率——
 *  risk 达 denyScore → destructiveAction；达 askScore → ask；approval 达 askP → ask；余者 allow。
 *  risk 与 approval **须俱为有限数**方出决断：任一缺失/非有限即 silent（宁放宿主弹窗，
 *  绝不据半份证据放行——半份常是响应截断或解析坏之征兆）。
 */
export function decidePermission(args: {
  local: LocalVerdict;
  riskMean: number;
  approvalP: number;
  cfg: PermissionConfig;
}): Decision {
  const { local, cfg } = args;
  if (local === "allow") return "allow";
  if (local === "ask") return "ask";
  const risk = args.riskMean;
  const approval = args.approvalP;
  if (!isFiniteNumber(risk) || !isFiniteNumber(approval)) return "silent";
  if (risk >= cfg.risk.denyScore) return cfg.destructiveAction;
  if (risk >= cfg.risk.askScore) return "ask";
  if (approval >= cfg.approval.askP) return "ask";
  return "allow";
}

// ── 审计 ──

/**
 * 秘密遮蔽：API key、bearer token 与 Authorization 头之值不得入审计档。
 * bearer 下界取 12 字（16 起则 12–15 字之 token 漏网）；Authorization 头之值不论长短整段遮蔽。
 */
function maskSecrets(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;]+(?:\s+[^\s"',;]+)?)/gi,
      "$1***"
    )
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 审计行（单行 JSON 字符串）：ts/host/kind/tool/decision/risk/approval/latency_ms/excerpt，
 * 另有 reason（唯本地无定论而宿主不弹窗时记 "host-would-allow"，余者不写此键）。
 */
export function buildPermissionAudit(fields: {
  tool: string;
  decision: Decision;
  riskMean: number;
  approvalP: number;
  ms: number;
  excerpt: string;
  reason?: string;
  ts?: string;
  host?: string;
}): string {
  return JSON.stringify({
    ts: fields.ts ?? new Date().toISOString(),
    host: fields.host ?? "codebuddy",
    kind: "permission",
    tool: fields.tool,
    decision: fields.decision,
    risk: isFiniteNumber(fields.riskMean) ? Number(fields.riskMean.toFixed(3)) : null,
    approval: isFiniteNumber(fields.approvalP) ? Number(fields.approvalP.toFixed(3)) : null,
    latency_ms: Math.max(0, Math.round(fields.ms)),
    excerpt: maskSecrets(fields.excerpt).slice(0, 200),
    ...(typeof fields.reason === "string" && fields.reason !== "" ? { reason: fields.reason } : {}),
  });
}

// ── 宿主 deny 规则匹配 ──
// 宿主明言 deny 之调用，本门须保持沉默——钩子之 allow 可越过 permissions.deny，
// 故绝不能以 allow 覆盖用户显式拒绝。规则形如 「Bash(cmd:*)」「Write(/etc/**)」「Bash」。

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += ch.replace(/[.*+?^$|()\[\]{}\\]/g, "\\$&");
  }
  return new RegExp(out + "$");
}

/** 归一命令文本：去首尾空白、去前导 VAR=value 赋值。 */
function normalizeCommandText(text: string): string {
  let s = text.trim();
  for (;;) {
    const next = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "");
    if (next === s) return s;
    s = next.trim();
  }
}

/** 命令之候选形：整条（归一后）与按 shell 运算符切段（各归一后）——复合命令须逐段比。 */
function bashCandidates(command: string): string[] {
  const out = new Set<string>();
  const whole = normalizeCommandText(command);
  if (whole !== "") out.add(whole);
  for (const seg of splitShellSegments(command)) {
    const n = normalizeCommandText(seg);
    if (n !== "") out.add(n);
  }
  return [...out];
}

function matchBashRule(pattern: string, command: string): boolean {
  const matches = (c: string): boolean => {
    if (pattern.endsWith(":*")) return c.startsWith(pattern.slice(0, -2));
    if (pattern.includes("*") || pattern.includes("?")) return globToRegExp(pattern).test(c);
    return c === pattern;
  };
  return bashCandidates(command).some(matches);
}

function matchPathRule(pattern: string, rawPath: string, ctx: Ctx): boolean {
  const abs = expandPath(rawPath, ctx);
  if (abs === null) return true; // ~user 等：静态不可判，保守视为命中
  const candidates = new Set<string>([rawPath, abs]);
  const re = globToRegExp(pattern);
  for (const c of candidates) {
    if (c === pattern || re.test(c)) return true;
  }
  return false;
}

/**
 * 是否命中宿主 deny 规则。规则解析：「Tool(arg)」或「Tool」；Tool 名大小写不敏感。
 * Bash 之 arg 支持「前缀:*」与通配，比之于归一后之整条命令与各切段（去空白、去 VAR=value 前缀）；
 * Write/Edit/MultiEdit 之 arg 按路径通配（原文与绝对化形皆比）。工具同名而无参数者视为全匹配；
 * 字符串而形不可解析者亦视为命中——本门唯沉默，宿主照旧弹窗，宁过勿漏（宁沉默，勿越权放行）。
 */
export function denyRulesMatch(
  tool: string,
  input: unknown,
  denyRules: string[],
  opts: { cwd?: string; home?: string } = {}
): boolean {
  if (!Array.isArray(denyRules) || denyRules.length === 0) return false;
  const name = String(tool ?? "").toLowerCase();
  const ctx: Ctx = {
    cwd: path.resolve(opts.cwd ?? process.cwd()),
    home: path.resolve(opts.home ?? os.homedir()),
  };
  const inputObj =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  for (const rule of denyRules) {
    if (typeof rule !== "string") continue;
    const m = /^\s*([A-Za-z0-9_.:-]+)\s*(?:\((.*)\))?\s*$/.exec(rule);
    if (!m) return true; // 形不可解析：保守视为命中（本门沉默，宿主照旧弹窗）
    if (m[1]!.toLowerCase() !== name) continue;
    const arg = m[2];
    if (arg === undefined) return true;
    if (name === "bash") {
      const command = typeof inputObj.command === "string" ? inputObj.command : "";
      if (matchBashRule(arg, command)) return true;
      continue;
    }
    const filePath =
      typeof inputObj.file_path === "string"
        ? inputObj.file_path
        : typeof inputObj.path === "string"
          ? inputObj.path
          : "";
    if (filePath === "") return true; // 工具同名而参数无从比：保守视为匹配
    if (matchPathRule(arg, filePath, ctx)) return true;
  }
  return false;
}
