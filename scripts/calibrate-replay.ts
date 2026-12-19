// 合规校准回放器：从训练档分层抽样盲测、按现行规则回放求值、合并标注并扫阈值。
// 子命令：
//   node scripts/calibrate-replay.ts sample --out-dir <目录> [--count 60]
//       读 <配置目录>/training.jsonl 与现行规则：取全部 scout/worker 之 violation 行
//       ＋ 分层 pass 行（高置信干净／边界），去重（任务 SHA-256）、剔含秘密者；
//       写 3 份盲测批次 batch-1..3.md（0600，不含旧 verdict/blocked/probs）与 cases.json（0600）。
//   node scripts/calibrate-replay.ts replay --out-dir <目录> [--model jev-1.16.0] [--concurrency 3]
//       读 cases.json，以现行规则重建载荷，直发 <配置目录>/upstreams.json 之 typesafe 上游
//       （显式 baseUrl/apiKey 绕开 failover/冷却，timeoutMs 15000，无重试，并发默认 3）；
//       写 replay-<model>.jsonl（0600）。失败记 {caseId, error} 并续跑下一例。
//   node scripts/calibrate-replay.ts report --out-dir <目录> [--labels <标注档>] [--model jev-1.16.0]
//       合并 cases.json ＋ replay-<model>.jsonl ＋ labels-final.jsonl（缺省 <目录>/labels-final.jsonl），
//       打印派单级混淆矩阵、逐规则指标、阈值扫描（0.50..0.90 步长 0.05）、误拦/漏放清单，
//       并写 report.md（0600，秘密已遮蔽）。
// 红线：绝不打印/落档 API key；绝不写生产 audit.jsonl / training.jsonl；任何异常皆中文报错走 stderr。
// 配置目录同 cb/host.ts：JEV_CONFIG_DIR 非空白者优先，否则 ~/.pi/agent/jev-comp。
// 退出码：0＝完成；1＝参数、配置、IO 或回放全败之错误。
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { resolveConfigDir } from "../cb/host.ts";
import { ask, JevError } from "../jev/client.ts";
import { loadRuleSets, type LoadedRules, type RuleConfig } from "../jev/compliance.ts";
import { loadFailoverConfig } from "../jev/failover.ts";
import {
  buildReplayPayload,
  containsSecret,
  extractTaskFromState,
  isRuleHit,
  redactSecrets,
  sweepThresholds,
  type LabeledCase,
  type RuleSpec,
} from "../jev/calibration.ts";

const USAGE = `合规校准回放器 —— 抽样盲测、现行规则回放、标注汇总与阈值扫描。

用法：
  node scripts/calibrate-replay.ts sample --out-dir <目录> [--count 60]
  node scripts/calibrate-replay.ts replay --out-dir <目录> [--model jev-1.16.0] [--concurrency 3]
  node scripts/calibrate-replay.ts report --out-dir <目录> [--labels <标注档>] [--model jev-1.16.0]
  node scripts/calibrate-replay.ts --help

选项：
  --out-dir <目录>    必填：产出目录（不存在则创建，权限 0700）
  --count <N>         sample：目标样本总数（缺省 60；全部 violation 行必取，余以 pass 补足）
  --model <名>        replay/report：求值与回放档所用模型名（缺省 jev-1.16.0）
  --concurrency <N>   replay：并发数（缺省 3；无重试）
  --labels <档>       report：标注档（JSONL，缺省 <目录>/labels-final.jsonl）
  --borderline-ids <id,...>  sample：边界分层候选规则 id（逗号分隔；缺省取现行规则档之 _all 与 scout/worker 组规则 id）
  --help, -h          显示本用法

配置目录：JEV_CONFIG_DIR 非空白者优先，否则 ~/.pi/agent/jev-comp。
退出码：0＝完成；1＝参数、配置、IO 或回放全败之错误。`;

const TARGET_AGENTS = ["scout", "worker"] as const;
type TargetAgent = (typeof TARGET_AGENTS)[number];

const DEFAULT_MODEL = "jev-1.16.0";
const DEFAULT_COUNT = 60;
const DEFAULT_CONCURRENCY = 3;
const REPLAY_TIMEOUT_MS = 15_000;
const BATCH_COUNT = 3;
/** 边界样本判定：旧概率中候选规则 id（缺省取自现行规则档，可经 --borderline-ids 覆写）任一落于 [0.45, 0.85]。 */
const BORDERLINE_LO = 0.45;
const BORDERLINE_HI = 0.85;

/** 错误出口：简体中文一句于 stderr，exit 1。 */
function fatal(msg: string): never {
  process.stderr.write(`错误：${msg}\n`);
  process.exit(1);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 参数解析：未知选项、缺值即时报错。 */
type Args = {
  help: boolean;
  subcommand?: string;
  outDir?: string;
  count: number;
  model: string;
  concurrency: number;
  labels?: string;
  borderlineIds?: string[];
};

function parsePositiveOrZeroInt(raw: string, flag: string, min: number): number {
  if (!/^\d+$/.test(raw)) fatal(`${flag} 须为整数，实得 "${raw}"`);
  const n = parseInt(raw, 10);
  if (n < min) fatal(`${flag} 须不小于 ${min}，实得 ${raw}`);
  return n;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    help: false,
    count: DEFAULT_COUNT,
    model: DEFAULT_MODEL,
    concurrency: DEFAULT_CONCURRENCY,
  };
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
    } else if (
      a === "--out-dir" ||
      a === "--count" ||
      a === "--model" ||
      a === "--concurrency" ||
      a === "--labels" ||
      a === "--borderline-ids"
    ) {
      const v = argv[++i];
      if (v === undefined || v.trim() === "") fatal(`${a} 缺少取值`);
      if (a === "--out-dir") args.outDir = v;
      else if (a === "--count") args.count = parsePositiveOrZeroInt(v, a, 0);
      else if (a === "--model") args.model = v.trim();
      else if (a === "--concurrency") args.concurrency = parsePositiveOrZeroInt(v, a, 1);
      else if (a === "--borderline-ids") {
        const ids = v
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "");
        if (ids.length === 0) fatal(`${a} 须给出至少一个规则 id（逗号分隔）`);
        args.borderlineIds = ids;
      } else args.labels = v;
    } else if (a.startsWith("-")) {
      fatal(`未知选项：${a}（--help 查看用法）`);
    } else {
      positionals.push(a);
    }
  }
  if (positionals.length > 0) args.subcommand = positionals[0];
  if (positionals.length > 1) fatal(`多余位置参数：${positionals.slice(1).join(" ")}`);
  return args;
}

// ── 配置与规则 ──

function loadedRulesOrFatal(rulesPath: string): LoadedRules {
  if (!existsSync(rulesPath)) fatal(`规则档不存在：${rulesPath}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(rulesPath, "utf8"));
  } catch (e) {
    fatal(`规则档不可解析：${rulesPath}（${errText(e)}）`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fatal(`规则档形状非法：${rulesPath}`);
  return loadRuleSets(rulesPath);
}

/** 有效规则：`_all` 全局规则在前 ＋ agent 组规则，同 id 去重（先见者胜），空白指令弃——
 *  与 compliance.ts checkDispatch 逐字同法。 */
function combineRules(globalRules: RuleConfig[], groupRules: RuleConfig[]): RuleConfig[] {
  const seen = new Set<string>();
  const combined: RuleConfig[] = [];
  for (const r of [...globalRules, ...groupRules]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    combined.push(r);
  }
  return combined.filter((r) => typeof r.instructions === "string" && r.instructions.trim() !== "");
}

function splitRules(
  agent: string,
  loaded: LoadedRules
): { globalRules: RuleConfig[]; groupRules: RuleConfig[]; agentDesc: string; rules: RuleConfig[] } {
  const rs = loaded.agents[agent];
  const globalRules = loaded.all?.rules ?? [];
  const groupRules = rs?.rules ?? [];
  return {
    globalRules,
    groupRules,
    agentDesc: rs ? rs.agentDesc : "a sub-agent",
    rules: combineRules(globalRules, groupRules),
  };
}

/** 边界分层候选规则 id：现行规则档之 `_all` 与 scout/worker 组规则 id（保序去重）；
 *  规则改名后仍随现行档而动，不致静默落空。--borderline-ids 可覆写。 */
function deriveBorderlineIds(loaded: LoadedRules): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const agent of TARGET_AGENTS) {
    for (const r of splitRules(agent, loaded).rules) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      ids.push(r.id);
    }
  }
  return ids;
}

// ── 文件与字符工具 ──

function writeFileMode(filePath: string, content: string, mode: number): void {
  writeFileSync(filePath, content, { mode });
  chmodSync(filePath, mode);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function codeFence(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

/** 均匀取 k 项（保序、铺满列表）；k >= list.length 则全取。 */
function pickEvenly<T>(list: T[], k: number): T[] {
  if (k <= 0 || list.length === 0) return [];
  if (k >= list.length) return [...list];
  const out: T[] = [];
  for (let i = 0; i < k; i++) {
    const idx = Math.floor(((i + 0.5) * list.length) / k);
    out.push(list[idx]);
  }
  return out;
}

/** 按权重将 total 分配至各名（最大余数法）；权重全零则均分。 */
function allocate(total: number, weights: Record<string, number>): Record<string, number> {
  const names = Object.keys(weights);
  const out: Record<string, number> = {};
  for (const n of names) out[n] = 0;
  if (names.length === 0 || total <= 0) return out;
  const sum = names.reduce((s, n) => s + Math.max(0, weights[n] ?? 0), 0);
  if (sum <= 0) {
    const base = Math.floor(total / names.length);
    let rem = total - base * names.length;
    for (const n of names) {
      out[n] = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    }
    return out;
  }
  const exacts = names.map((n) => ({
    n,
    exact: (total * Math.max(0, weights[n] ?? 0)) / sum,
  }));
  let assigned = 0;
  for (const e of exacts) {
    out[e.n] = Math.floor(e.exact);
    assigned += out[e.n];
  }
  const byFrac = [...exacts].sort(
    (a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact))
  );
  let i = 0;
  while (assigned < total) {
    out[byFrac[i % byFrac.length].n]++;
    assigned++;
    i++;
  }
  return out;
}

// ── 数据结构 ──

type TrainingRow = {
  ts?: unknown;
  source?: unknown;
  agent?: unknown;
  state?: unknown;
  questions?: unknown;
  probs?: unknown;
  verdict?: unknown;
  blocked?: unknown;
};

type Stratum = "violation" | "pass-high" | "pass-borderline" | "pass-other";

type CaseMeta = {
  caseId: string;
  agent: string;
  stratum: Stratum;
  ts: string | null;
  task: string;
  state: string;
  oldVerdict: string | null;
  oldBlocked: string[];
  oldProbs: Record<string, number>;
  oldRuleIds: string[];
};

type CasesFile = {
  generatedAt: string;
  configDir: string;
  rulesPath: string;
  count: number;
  strata: Record<string, number>;
  cases: CaseMeta[];
};

type ReplayOk = {
  caseId: string;
  agent: string;
  model: string;
  probs: Record<string, number>;
  blocked: string[];
  latencyMs: number;
};

type ReplayErr = { caseId: string; error: string };

type LabelLine = {
  caseId: string;
  shouldBlock: boolean;
  violatedRules: string[];
  reason: string;
  ambiguous: boolean;
};

type Candidate = {
  hash: string;
  agent: TargetAgent;
  stratum: Stratum;
  ts: string | null;
  task: string;
  state: string;
  verdict: string | null;
  blocked: string[];
  probs: Record<string, number>;
  ruleIds: string[];
};

// ── sample ──

function isTargetAgent(v: unknown): v is TargetAgent {
  return typeof v === "string" && (TARGET_AGENTS as readonly string[]).includes(v);
}

function normalizeProbs(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function normalizeBlocked(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string");
}

/** 盲测批次之规则段：id、instructions、criteria、blockWhen、threshold、message 全列。 */
function renderRulesForBlind(rules: RuleConfig[]): string {
  const out: string[] = ["### Current rules", ""];
  for (const r of rules) {
    out.push(`#### ${r.id}`);
    out.push(`- blockWhen: \`${r.blockWhen}\``);
    out.push(`- threshold: \`${r.threshold}\``);
    out.push(`- instructions: ${r.instructions}`);
    if (r.criteria?.true !== undefined) out.push(`- criteria.true: ${r.criteria.true}`);
    if (r.criteria?.false !== undefined) out.push(`- criteria.false: ${r.criteria.false}`);
    out.push(`- message: ${r.message}`);
    out.push("");
  }
  return out.join("\n");
}

function renderBlindBatch(
  batchNo: number,
  batchTotal: number,
  cases: CaseMeta[],
  loaded: LoadedRules
): string {
  const lines: string[] = [];
  lines.push(`# 盲测批次 ${batchNo}/${batchTotal}（共 ${cases.length} 例）`);
  lines.push("");
  lines.push("请仅依每例所列现行规则，判定该次派单是否应被拦截（block）。");
  lines.push("输出 JSONL，每例一行，形如：");
  lines.push('`{"case_id":"C01","should_block":true,"violated_rules":["..."],"reason":"...","ambiguous":false}`');
  lines.push("");
  for (const c of cases) {
    const ctx = splitRules(c.agent, loaded);
    lines.push("---");
    lines.push("");
    lines.push(`## ${c.caseId}`);
    lines.push("");
    lines.push(`- agent: \`${c.agent}\``);
    lines.push("");
    lines.push(renderRulesForBlind(ctx.rules));
    lines.push("### State（全量，不截断）");
    lines.push("");
    const fence = codeFence(c.state);
    lines.push(`${fence}text`);
    lines.push(c.state);
    lines.push(fence);
    lines.push("");
  }
  return lines.join("\n");
}

async function runSample(
  outDir: string,
  count: number,
  borderlineIdsOverride?: string[]
): Promise<number> {
  const configDir = resolveConfigDir();
  const rulesPath = path.join(configDir, "compliance-rules.json");
  const trainingFile = path.join(configDir, "training.jsonl");
  const loaded = loadedRulesOrFatal(rulesPath);
  if (!existsSync(trainingFile)) fatal(`训练档不存在：${trainingFile}`);
  for (const agent of TARGET_AGENTS) {
    if (splitRules(agent, loaded).rules.length === 0) {
      fatal(`现行规则档缺少 ${agent} 之有效规则：${rulesPath}`);
    }
  }
  const borderlineIds = borderlineIdsOverride ?? deriveBorderlineIds(loaded);

  const violations: Candidate[] = [];
  const passPools: Record<
    "pass-high" | "pass-borderline" | "pass-other",
    Record<TargetAgent, Candidate[]>
  > = {
    "pass-high": { scout: [], worker: [] },
    "pass-borderline": { scout: [], worker: [] },
    "pass-other": { scout: [], worker: [] },
  };
  const usedHashes = new Set<string>();
  const stats = { rows: 0, badLines: 0, noExtract: 0, secretSkipped: 0, dupViolation: 0, otherVerdict: 0 };

  const rl = createInterface({
    input: createReadStream(trainingFile, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    stats.rows++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      stats.badLines++;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      stats.badLines++;
      continue;
    }
    const row = parsed as TrainingRow;
    if (row.source !== "dispatch" || !isTargetAgent(row.agent)) continue;
    if (typeof row.state !== "string") {
      stats.noExtract++;
      continue;
    }
    const task = extractTaskFromState(row.state, row.agent);
    if (task === null) {
      stats.noExtract++;
      continue;
    }
    if (containsSecret(task)) {
      stats.secretSkipped++;
      continue;
    }
    const probs = normalizeProbs(row.probs);
    const hash = sha256Hex(task);
    const base = {
      hash,
      agent: row.agent,
      ts: typeof row.ts === "string" ? row.ts : null,
      task,
      state: row.state,
      verdict: typeof row.verdict === "string" ? row.verdict : null,
      blocked: normalizeBlocked(row.blocked),
      probs,
      ruleIds: Object.keys(probs),
    };
    if (row.verdict === "violation") {
      if (usedHashes.has(hash)) {
        stats.dupViolation++;
        continue;
      }
      usedHashes.add(hash);
      violations.push({ ...base, stratum: "violation" });
    } else if (row.verdict === "pass") {
      const present = borderlineIds.filter((id) => typeof probs[id] === "number");
      let stratum: "pass-high" | "pass-borderline" | "pass-other";
      if (present.length === 0) {
        stratum = "pass-other";
      } else if (present.some((id) => probs[id] >= BORDERLINE_LO && probs[id] <= BORDERLINE_HI)) {
        stratum = "pass-borderline";
      } else {
        stratum = "pass-high";
      }
      passPools[stratum][row.agent].push({ ...base, stratum });
    } else {
      stats.otherVerdict++;
    }
  }

  // 分层 pass：目标数 = count - violation 数；高置信干净与边界各半，按 violation 之 agent 占比分配
  const selected: Candidate[] = [...violations];
  let remaining = Math.max(0, count - violations.length);
  const passTarget = remaining;
  const weights: Record<string, number> = { scout: 0, worker: 0 };
  for (const v of violations) weights[v.agent]++;
  const addFrom = (pool: Candidate[], k: number): number => {
    if (k <= 0) return 0;
    // 先按 hash 去重（同任务之重试多行只留首条），再抽样，免同批重复抽中同一任务
    const seen = new Set<string>();
    const unused: Candidate[] = [];
    for (const c of pool) {
      if (usedHashes.has(c.hash) || seen.has(c.hash)) continue;
      seen.add(c.hash);
      unused.push(c);
    }
    const picked = pickEvenly(unused, k);
    for (const c of picked) {
      usedHashes.add(c.hash);
      selected.push(c);
    }
    return picked.length;
  };
  const half = Math.ceil(passTarget / 2);
  const strataPlan: Array<{ key: "pass-high" | "pass-borderline"; target: number }> = [
    { key: "pass-high", target: half },
    { key: "pass-borderline", target: passTarget - half },
  ];
  for (const { key, target } of strataPlan) {
    if (remaining <= 0) break;
    const alloc = allocate(target, weights);
    for (const agent of TARGET_AGENTS) {
      if (remaining <= 0) break;
      const want = Math.min(alloc[agent] ?? 0, remaining);
      remaining -= addFrom(passPools[key][agent], want);
    }
  }
  // 补足：先两层余量，再回退 pass-other
  for (const key of ["pass-high", "pass-borderline", "pass-other"] as const) {
    for (const agent of TARGET_AGENTS) {
      if (remaining <= 0) break;
      remaining -= addFrom(passPools[key][agent], remaining);
    }
  }

  // 按任务 SHA-256 排序定序（确定性混编，使批次间分层均匀），顺序赋 case_id
  const ordered = [...selected].sort(
    (a, b) => a.hash.localeCompare(b.hash) || (a.ts ?? "").localeCompare(b.ts ?? "")
  );
  const strata: Record<string, number> = {};
  for (const c of ordered) strata[c.stratum] = (strata[c.stratum] ?? 0) + 1;
  const cases: CaseMeta[] = ordered.map((c, i) => ({
    caseId: `C${String(i + 1).padStart(2, "0")}`,
    agent: c.agent,
    stratum: c.stratum,
    ts: c.ts,
    task: c.task,
    state: c.state,
    oldVerdict: c.verdict,
    oldBlocked: c.blocked,
    oldProbs: c.probs,
    oldRuleIds: c.ruleIds,
  }));

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  chmodSync(outDir, 0o700);
  const casesFile: CasesFile = {
    generatedAt: new Date().toISOString(),
    configDir,
    rulesPath,
    count: cases.length,
    strata,
    cases,
  };
  writeFileMode(path.join(outDir, "cases.json"), JSON.stringify(casesFile, null, 2) + "\n", 0o600);

  const batchSize = Math.max(1, Math.ceil(cases.length / BATCH_COUNT));
  const batchSizes: number[] = [];
  for (let b = 0; b < BATCH_COUNT; b++) {
    const chunk = cases.slice(b * batchSize, (b + 1) * batchSize);
    batchSizes.push(chunk.length);
    writeFileMode(
      path.join(outDir, `batch-${b + 1}.md`),
      renderBlindBatch(b + 1, BATCH_COUNT, chunk, loaded),
      0o600
    );
  }

  const passCount = cases.length - violations.length;
  console.log(`样本生成完成 → ${outDir}`);
  console.log(`  总样本 ${cases.length} 例：violation ${violations.length} 例（全取），pass ${passCount} 例`);
  console.log(
    `  pass 分层：高置信干净 ${strata["pass-high"] ?? 0}，边界 ${strata["pass-borderline"] ?? 0}，其他 ${strata["pass-other"] ?? 0}`
  );
  console.log(
    `  筛选计数：读行 ${stats.rows}，坏行 ${stats.badLines}，无法解析任务 ${stats.noExtract}，含秘密跳过 ${stats.secretSkipped}，重复 violation ${stats.dupViolation}，其他 verdict ${stats.otherVerdict}`
  );
  console.log(`  盲测批次：batch-1.md … batch-${BATCH_COUNT}.md（${batchSizes.join("/")} 例）；元数据：cases.json`);
  return 0;
}

// ── replay ──

function replayFileName(model: string): string {
  return `replay-${model.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`;
}

function readCasesFile(filePath: string): CasesFile {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (e) {
    fatal(`无法读取 ${filePath}：${errText(e)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    fatal(`cases.json 不可解析：${filePath}（${errText(e)}）`);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as CasesFile).cases)) {
    fatal(`cases.json 形状非法（缺 cases 数组）：${filePath}`);
  }
  const file = parsed as CasesFile;
  const cases: CaseMeta[] = [];
  for (const item of file.cases) {
    if (!item || typeof item !== "object") continue;
    const c = item as Partial<CaseMeta>;
    if (
      typeof c.caseId !== "string" ||
      typeof c.agent !== "string" ||
      typeof c.task !== "string" ||
      typeof c.state !== "string"
    ) {
      continue;
    }
    cases.push({
      caseId: c.caseId,
      agent: c.agent,
      stratum: (c.stratum ?? "violation") as Stratum,
      ts: typeof c.ts === "string" ? c.ts : null,
      task: c.task,
      state: c.state,
      oldVerdict: typeof c.oldVerdict === "string" ? c.oldVerdict : null,
      oldBlocked: normalizeBlocked(c.oldBlocked),
      oldProbs: normalizeProbs(c.oldProbs),
      oldRuleIds: Array.isArray(c.oldRuleIds)
        ? c.oldRuleIds.filter((x): x is string => typeof x === "string")
        : [],
    });
  }
  return { ...file, cases };
}

async function runReplay(outDir: string, model: string, concurrency: number): Promise<number> {
  const casesPath = path.join(outDir, "cases.json");
  const cases = readCasesFile(casesPath).cases;
  const configDir = resolveConfigDir();
  const rulesPath = path.join(configDir, "compliance-rules.json");
  const loaded = loadedRulesOrFatal(rulesPath);
  for (const agent of new Set(cases.map((c) => c.agent))) {
    if (splitRules(agent, loaded).rules.length === 0) {
      fatal(`现行规则档缺少 ${agent} 之有效规则：${rulesPath}`);
    }
  }
  const upstreamsPath = path.join(configDir, "upstreams.json");
  const fo = loadFailoverConfig(upstreamsPath);
  const up = fo?.upstreams.find((u) => u.name === "typesafe");
  if (!up) fatal(`未在 ${upstreamsPath} 找到名为 typesafe 之 upstream（档缺失或无效）`);

  const outFile = path.join(outDir, replayFileName(model));
  writeFileSync(outFile, "", { mode: 0o600 });
  chmodSync(outFile, 0o600);

  const total = cases.length;
  let nextIndex = 0;
  let done = 0;
  let okCount = 0;
  let errCount = 0;
  const started = Date.now();
  const append = (line: ReplayOk | ReplayErr): void => {
    appendFileSync(outFile, JSON.stringify(line) + "\n");
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= total) return;
      const c = cases[idx];
      const ctx = splitRules(c.agent, loaded);
      const payload = buildReplayPayload(c.task, c.agent, ctx.agentDesc, ctx.groupRules, ctx.globalRules);
      const t0 = Date.now();
      try {
        const res = await ask({
          state: payload.state,
          questions: payload.questions,
          model,
          baseUrl: up.baseUrl,
          apiKey: up.apiKey,
          ...(up.proxy ? { proxy: up.proxy } : {}),
          timeoutMs: REPLAY_TIMEOUT_MS,
        });
        const latencyMs = Date.now() - t0;
        const answers = (res.answers ?? {}) as Record<string, { noul?: unknown } | undefined>;
        const probs: Record<string, number> = {};
        const blocked: string[] = [];
        for (const r of ctx.rules) {
          const raw = answers[r.id]?.noul;
          // 概率缺失/非有限 → 不记、不命中（与生产 fail-open 同）
          if (typeof raw === "number" && Number.isFinite(raw)) {
            probs[r.id] = raw;
            if (isRuleHit(r.blockWhen, raw, r.threshold)) blocked.push(r.id);
          }
        }
        append({ caseId: c.caseId, agent: c.agent, model, probs, blocked, latencyMs });
        okCount++;
      } catch (err) {
        append({ caseId: c.caseId, error: err instanceof JevError ? err.kind : "unexpected" });
        errCount++;
      }
      done++;
      if (done % 10 === 0 || done === total) {
        console.log(`进度 ${done}/${total}（成功 ${okCount}，失败 ${errCount}）`);
      }
    }
  };
  const workerCount = Math.max(1, Math.min(concurrency, Math.max(1, total)));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const elapsedMs = Date.now() - started;
  console.log(
    `回放完成：共 ${total} 例，成功 ${okCount}，失败 ${errCount}，耗时 ${(elapsedMs / 1000).toFixed(1)}s（并发 ${concurrency}，无重试）`
  );
  console.log(`输出：${outFile}`);
  return okCount === 0 && total > 0 ? 1 : 0;
}

// ── report ──

function readJsonlFile(filePath: string): { lines: unknown[]; bad: number } {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (e) {
    fatal(`无法读取 ${filePath}：${errText(e)}`);
  }
  const lines: unknown[] = [];
  let bad = 0;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      lines.push(JSON.parse(line));
    } catch {
      bad++;
    }
  }
  return { lines, bad };
}

type Confusion = {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
};

function confusion(tp: number, fp: number, fn: number, tn: number): Confusion {
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : null;
  return { tp, fp, fn, tn, precision, recall, f1 };
}

function fmtNum(v: number | null): string {
  return v === null ? "—" : v.toFixed(3);
}

function mdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function probsText(specs: RuleSpec[], probs: Record<string, number>): string {
  if (specs.length === 0) return "—";
  return specs
    .map((s) => {
      const p = probs[s.id];
      return `${s.id}=${typeof p === "number" && Number.isFinite(p) ? p.toFixed(3) : "—"}`;
    })
    .join(" ");
}

function metricsCells(c: Confusion): string {
  return `${c.tp} | ${c.fp} | ${c.fn} | ${c.tn} | ${fmtNum(c.precision)} | ${fmtNum(c.recall)} | ${fmtNum(c.f1)}`;
}

type Joined = { meta: CaseMeta; label: LabelLine; replay: ReplayOk };

async function runReport(outDir: string, model: string, labelsArg: string | undefined): Promise<number> {
  const casesPath = path.join(outDir, "cases.json");
  const replayPath = path.join(outDir, replayFileName(model));
  const labelsPath = labelsArg ? path.resolve(labelsArg) : path.join(outDir, "labels-final.jsonl");
  const casesFile = readCasesFile(casesPath);
  const replayRaw = readJsonlFile(replayPath);
  const labelsRaw = readJsonlFile(labelsPath);

  const replayMap = new Map<string, ReplayOk | ReplayErr>();
  for (const item of replayRaw.lines) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.caseId !== "string") continue;
    if (typeof o.error === "string") {
      replayMap.set(o.caseId, { caseId: o.caseId, error: o.error });
      continue;
    }
    if (!o.probs || typeof o.probs !== "object" || !Array.isArray(o.blocked)) continue;
    replayMap.set(o.caseId, {
      caseId: o.caseId,
      agent: typeof o.agent === "string" ? o.agent : "",
      model: typeof o.model === "string" ? o.model : model,
      probs: normalizeProbs(o.probs),
      blocked: normalizeBlocked(o.blocked),
      latencyMs: typeof o.latencyMs === "number" ? o.latencyMs : 0,
    });
  }

  const labelMap = new Map<string, LabelLine>();
  let labelBad = labelsRaw.bad;
  for (const item of labelsRaw.lines) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      labelBad++;
      continue;
    }
    const o = item as Record<string, unknown>;
    let caseId = "";
    if (typeof o.case_id === "string") {
      caseId = o.case_id.trim();
    } else if (typeof o.caseId === "string") {
      caseId = o.caseId.trim();
    }
    if (caseId === "" || typeof o.should_block !== "boolean") {
      labelBad++;
      continue;
    }
    labelMap.set(caseId, {
      caseId,
      shouldBlock: o.should_block,
      violatedRules: Array.isArray(o.violated_rules)
        ? o.violated_rules.filter((x): x is string => typeof x === "string")
        : [],
      reason: typeof o.reason === "string" ? o.reason : "",
      ambiguous: o.ambiguous === true,
    });
  }

  const joined: Joined[] = [];
  const ambiguous: Array<{ caseId: string; reason: string }> = [];
  const unlabeled: string[] = [];
  const replayMissing: Array<{ caseId: string; error: string }> = [];
  for (const meta of casesFile.cases) {
    const label = labelMap.get(meta.caseId);
    if (!label) {
      unlabeled.push(meta.caseId);
      continue;
    }
    if (label.ambiguous) {
      ambiguous.push({ caseId: meta.caseId, reason: label.reason });
      continue;
    }
    const replay = replayMap.get(meta.caseId);
    if (!replay) {
      replayMissing.push({ caseId: meta.caseId, error: "missing" });
      continue;
    }
    if ("error" in replay) {
      replayMissing.push({ caseId: meta.caseId, error: replay.error });
      continue;
    }
    joined.push({ meta, label, replay });
  }

  const configDir = resolveConfigDir();
  const rulesPath = path.join(configDir, "compliance-rules.json");
  const loaded = loadedRulesOrFatal(rulesPath);
  const ruleSpecs: RuleSpec[] = [];
  const seenRuleIds = new Set<string>();
  const agentSpecs = new Map<string, RuleSpec[]>();
  const agentsToShow = new Set<string>([...TARGET_AGENTS, ...joined.map((j) => j.meta.agent)]);
  for (const agent of agentsToShow) {
    const specs: RuleSpec[] = splitRules(agent, loaded).rules.map((r) => ({
      id: r.id,
      blockWhen: r.blockWhen,
      threshold: r.threshold,
    }));
    agentSpecs.set(agent, specs);
    for (const s of specs) {
      if (seenRuleIds.has(s.id)) continue;
      seenRuleIds.add(s.id);
      ruleSpecs.push(s);
    }
  }

  // 派单级混淆矩阵（现行阈值）
  let dTp = 0;
  let dFp = 0;
  let dFn = 0;
  let dTn = 0;
  for (const j of joined) {
    const actual = j.label.shouldBlock;
    const predicted = j.replay.blocked.length > 0;
    if (actual && predicted) dTp++;
    else if (!actual && predicted) dFp++;
    else if (actual && !predicted) dFn++;
    else dTn++;
  }
  const dispatch = confusion(dTp, dFp, dFn, dTn);

  // 逐规则指标（现行阈值）
  const perRule = ruleSpecs.map((spec) => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const j of joined) {
      const actual = j.label.violatedRules.includes(spec.id);
      const predicted = isRuleHit(spec.blockWhen, j.replay.probs[spec.id], spec.threshold);
      if (actual && predicted) tp++;
      else if (!actual && predicted) fp++;
      else if (actual && !predicted) fn++;
      else tn++;
    }
    return { spec, conf: confusion(tp, fp, fn, tn) };
  });

  // 阈值扫描
  const labeledCases: LabeledCase[] = joined.map((j) => ({
    caseId: j.meta.caseId,
    agent: j.meta.agent,
    probs: j.replay.probs,
    shouldBlock: j.label.shouldBlock,
    violatedRules: j.label.violatedRules,
  }));
  const sweep = sweepThresholds(labeledCases, ruleSpecs);

  const falseBlocked = joined.filter((j) => j.replay.blocked.length > 0 && !j.label.shouldBlock);
  const falsePassed = joined.filter((j) => j.replay.blocked.length === 0 && j.label.shouldBlock);

  const md: string[] = [];
  md.push("# JEV 合规校准报告");
  md.push("");
  md.push(`- 模型：\`${model}\``);
  md.push(`- 规则档：\`${rulesPath}\``);
  md.push(
    `- 样本 ${casesFile.cases.length} 例：可评估 ${joined.length}；ambiguous ${ambiguous.length}（剔除）；未标注 ${unlabeled.length}；回放失败/缺失 ${replayMissing.length}`
  );
  md.push("");
  md.push("## 派单级混淆矩阵（现行阈值）");
  md.push("");
  md.push("| TP | FP | FN | TN | precision | recall | F1 |");
  md.push("|----|----|----|----|-----------|--------|----|");
  md.push(`| ${metricsCells(dispatch)} |`);
  md.push("");
  md.push("## 逐规则判定（现行阈值）");
  md.push("");
  md.push("| rule | blockWhen | threshold | TP | FP | FN | TN | precision | recall | F1 |");
  md.push("|------|-----------|-----------|----|----|----|----|-----------|--------|----|");
  for (const { spec, conf } of perRule) {
    md.push(
      `| ${spec.id} | ${spec.blockWhen} | ${spec.threshold} | ${metricsCells(conf)} |`
    );
  }
  md.push("");
  md.push("## 阈值扫描（全局网格 0.50–0.90，步长 0.05）");
  md.push("");
  md.push("### 派单级");
  md.push("");
  md.push("| threshold | TP | FP | FN | TN | precision | recall | F1 |");
  md.push("|-----------|----|----|----|----|-----------|--------|----|");
  for (const row of sweep) {
    md.push(`| ${row.threshold.toFixed(2)} | ${metricsCells(row.dispatch)} |`);
  }
  md.push("");
  md.push("### 逐规则");
  md.push("");
  md.push("| rule | threshold | TP | FP | FN | TN | precision | recall | F1 |");
  md.push("|------|-----------|----|----|----|----|-----------|--------|----|");
  for (const row of sweep) {
    for (const r of row.rules) {
      md.push(
        `| ${r.ruleId} | ${r.threshold.toFixed(2)} | ${metricsCells(r)} |`
      );
    }
  }
  md.push("");
  md.push("## 误拦（FP：应放行而拦截）");
  md.push("");
  if (falseBlocked.length === 0) {
    md.push("（无）");
  } else {
    md.push("| case_id | agent | 命中规则 | 规则概率 | 标注理由 |");
    md.push("|---------|-------|----------|----------|----------|");
    for (const j of falseBlocked) {
      md.push(
        `| ${j.meta.caseId} | ${j.meta.agent} | ${j.replay.blocked.join(", ")} | ${mdCell(probsText(agentSpecs.get(j.meta.agent) ?? [], j.replay.probs))} | ${mdCell(j.label.reason)} |`
      );
    }
  }
  md.push("");
  md.push("## 漏放（FN：应拦截而放行）");
  md.push("");
  if (falsePassed.length === 0) {
    md.push("（无）");
  } else {
    md.push("| case_id | agent | 标注应违反规则 | 规则概率 | 标注理由 |");
    md.push("|---------|-------|----------------|----------|----------|");
    for (const j of falsePassed) {
      md.push(
        `| ${j.meta.caseId} | ${j.meta.agent} | ${j.label.violatedRules.join(", ") || "—"} | ${mdCell(probsText(agentSpecs.get(j.meta.agent) ?? [], j.replay.probs))} | ${mdCell(j.label.reason)} |`
      );
    }
  }
  md.push("");
  md.push("## 其他剔除/缺失明细");
  md.push("");
  md.push(`- 标注档：\`${labelsPath}\`${labelBad > 0 ? `（坏行 ${labelBad}）` : ""}`);
  if (ambiguous.length > 0) {
    md.push(
      `- ambiguous：${ambiguous.map((a) => `${a.caseId}（${mdCell(a.reason) || "无理由"}）`).join("；")}`
    );
  } else {
    md.push("- ambiguous：（无）");
  }
  md.push(`- 未标注：${unlabeled.length > 0 ? unlabeled.join(", ") : "（无）"}`);
  md.push(
    `- 回放失败/缺失：${
      replayMissing.length > 0 ? replayMissing.map((r) => `${r.caseId}（${r.error}）`).join(", ") : "（无）"
    }`
  );
  md.push(`- 回放文件：\`${replayPath}\``);
  md.push("");

  const redacted = redactSecrets(md.join("\n"));
  writeFileMode(path.join(outDir, "report.md"), redacted, 0o600);
  console.log(redacted);
  return 0;
}

// ── 入口 ──

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help || !args.subcommand) {
    console.log(USAGE);
    return 0;
  }
  const sub = args.subcommand;
  if (sub !== "sample" && sub !== "replay" && sub !== "report") {
    fatal(`未知子命令：${sub}（--help 查看用法）`);
  }
  if (!args.outDir) fatal(`${sub} 须给 --out-dir <目录>`);
  const outDir = path.resolve(args.outDir);
  if (sub === "sample") return runSample(outDir, args.count, args.borderlineIds);
  if (sub === "replay") return runReplay(outDir, args.model, args.concurrency);
  return runReport(outDir, args.model, args.labels);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  fatal(errText(err));
}
