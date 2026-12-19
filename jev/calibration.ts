// JEV 合规校准纯逻辑层（零网络、零 IO，可测）：
//  - extractTaskFromState：从 buildState 产出之 state 还原任务原文（前缀逐字同 compliance.ts 之模板）
//  - buildReplayPayload：以现行规则重建回放载荷（`_all` 全局规则在前 ＋ agent 组，同 id 去重）
//  - redactSecrets / containsSecret：遮蔽并检测任务文本中之秘密（sk- 键、bearer、Authorization 头、PEM 私钥）
//  - isRuleHit：命中判定，逐字同生产（compliance.ts checkDispatch）——非有限概率不命中，边界为严格不等
//  - sweepThresholds：对单条全局阈值网格逐规则与派单级评估 TP/FP/FN/TN 及 precision/recall/F1
import { buildState } from "./compliance.ts";
import type { NoulQuestion } from "./client.ts";

/**
 * 规则定义（校准侧最小形状）：RuleConfig 可结构赋值。
 * message 于回放无用，故可选（仅渲染用）。
 */
export type RuleDef = {
  id: string;
  instructions: string;
  criteria?: { true?: string; false?: string };
  blockWhen: "above" | "below";
  threshold: number;
  message?: string;
};

export type ReplayPayload = {
  state: string;
  questions: Record<string, NoulQuestion>;
};

/** state 模板中 agent 名之后之固定尾缀（compliance.ts buildState 模板之逐字末段）。 */
const STATE_TAIL = ". Task text follows.\n";

/**
 * 从 buildState(agent, agentDesc, task) 产出之 state 还原 task。
 * 前缀须逐字吻合：`The following is a task dispatched to a sub-agent named "<agent>", `，
 * 其后为 agentDesc，再接 `. Task text follows.\n`，余下即任务原文（agentDesc 之内容不校，
 * 故历史行 agentDesc 与现行配置不同者亦可还原）。不合模板 → null。
 */
export function extractTaskFromState(state: string, agent: string): string | null {
  if (typeof state !== "string" || typeof agent !== "string" || agent === "") return null;
  const head = `The following is a task dispatched to a sub-agent named "${agent}", `;
  if (!state.startsWith(head)) return null;
  const idx = state.indexOf(STATE_TAIL, head.length);
  if (idx < 0) return null;
  return state.slice(idx + STATE_TAIL.length);
}

/**
 * 重建回放载荷：state 同生产模板（agentDesc 缺省写死 "a sub-agent"，同 checkDispatch），
 * questions 为 noul 映射——全局规则在前、agent 组规则在后，同 id 去重（先见者胜），
 * instructions 空白者跳过（同生产过滤）。仅收传入之规则，故旧规则 id 不会出现。
 */
export function buildReplayPayload(
  task: string,
  agent: string,
  agentDesc: string | undefined,
  rules: RuleDef[],
  globalRules: RuleDef[]
): ReplayPayload {
  const state = buildState(agent, agentDesc ?? "a sub-agent", task);
  const seen = new Set<string>();
  const combined: RuleDef[] = [];
  for (const r of [...globalRules, ...rules]) {
    if (seen.has(r.id)) continue; // 同 id 去重：全局在前，先见者胜
    seen.add(r.id);
    combined.push(r);
  }
  const questions: Record<string, NoulQuestion> = {};
  for (const r of combined) {
    if (typeof r.instructions !== "string" || r.instructions.trim() === "") continue;
    questions[r.id] = {
      type: "noul",
      instructions: r.instructions,
      ...(r.criteria ? { criteria: r.criteria } : {}),
    };
  }
  return { state, questions };
}

// ── 秘密遮蔽与检测 ──
// 与 permission.ts 之单行审计遮蔽不同，此处保留 \n（报告档可含多行任务原文）。

// sk- 键：须为独立 token（前置非 [A-Za-z0-9_-]），免将 task-scheduler / risk-assessment 误判
const SK_TOKEN = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/;
// bearer token：下界 12 字（同 permission.ts）
const BEARER_TOKEN = /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/i;
// Authorization 头：值不论长短整段遮蔽（引号值或至多两枚非空白 token，足以覆盖 "Bearer <token>"）
const AUTH_HEADER =
  /\bauthorization\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s"',;]+(?:[ \t]+[^\s"',;]+)?)/i;
/**
 * 遮蔽任务文本中之秘密：sk- 键 → sk-***；Bearer token → Bearer ***；
 * Authorization 头之值 → ***；PEM 私钥块 → [REDACTED PRIVATE KEY]。
 * 非秘密区域之换行 \n 逐字保留（不折叠空白）。
 */
export function redactSecrets(text: string): string {
  if (typeof text !== "string" || text === "") return text;
  return (
    text
      // PEM 私钥块：先闭合块，再未闭合之 BEGIN（余下全遮）
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        "[REDACTED PRIVATE KEY]"
      )
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g, "[REDACTED PRIVATE KEY]")
      .replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
      .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***")
      .replace(
        /(\bauthorization\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;]+(?:[ \t]+[^\s"',;]+)?)/gi,
        "$1***"
      )
  );
}

/** 文本是否含疑似秘密（sk- 键、bearer ≥12 字 token、Authorization 头、PEM 私钥块）。 */
export function containsSecret(text: string): boolean {
  if (typeof text !== "string" || text === "") return false;
  return (
    SK_TOKEN.test(text) ||
    BEARER_TOKEN.test(text) ||
    AUTH_HEADER.test(text) ||
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)
  );
}

/**
 * 命中判定，逐字镜像生产（compliance.ts checkDispatch 之 `p < threshold` / `p > threshold`）：
 * 概率缺失或非有限 → false；below → 严格小于；above → 严格大于。p === threshold 不算命中。
 */
export function isRuleHit(
  blockWhen: "above" | "below",
  prob: number,
  threshold: number
): boolean {
  if (typeof prob !== "number" || !Number.isFinite(prob)) return false;
  if (typeof threshold !== "number" || !Number.isFinite(threshold)) return false;
  return blockWhen === "below" ? prob < threshold : prob > threshold;
}

export type LabeledCase = {
  caseId: string;
  agent: string;
  probs: Record<string, number>;
  shouldBlock: boolean;
  violatedRules: string[];
};

export type RuleSpec = {
  id: string;
  blockWhen: "above" | "below";
  threshold: number;
};

export type Metrics = {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  /** 分母为 0 → null */
  precision: number | null;
  recall: number | null;
  f1: number | null;
};

export type RuleSweepRow = Metrics & {
  ruleId: string;
  blockWhen: "above" | "below";
  /** 本次扫描所用全局阈值 */
  threshold: number;
  /** 现行配置之基线阈值（仅参考，不参与本次扫描判定） */
  configuredThreshold: number;
};

export type DispatchSweepRow = Metrics & {
  threshold: number;
};

export type SweepResult = {
  threshold: number;
  rules: RuleSweepRow[];
  dispatch: DispatchSweepRow;
};

/** 缺省阈值网格：0.50..0.90，步长 0.05（9 档）。 */
export const DEFAULT_THRESHOLD_GRID: readonly number[] = [
  0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9,
];

function computeMetrics(tp: number, fp: number, fn: number, tn: number): Metrics {
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : null;
  return { tp, fp, fn, tn, precision, recall, f1 };
}

/**
 * 阈值网格扫描：对网格中每个阈值 t（同一全局值施于全部规则）——
 *  - 逐规则：实际正例 = violatedRules.includes(id)，预测正例 = isRuleHit(blockWhen, probs[id], t)，
 *    计 TP/FP/FN/TN ＋ precision/recall/F1（分母为 0 记 null）；
 *  - 派单级：实际 = shouldBlock，预测 = 任一规则命中（同 t），计同上。
 * 缺省网格为 DEFAULT_THRESHOLD_GRID；空网格回退缺省。返回与网格同序。
 */
export function sweepThresholds(
  cases: LabeledCase[],
  ruleSpecs: RuleSpec[],
  grid: readonly number[] = DEFAULT_THRESHOLD_GRID
): SweepResult[] {
  const thresholds = grid.length > 0 ? grid : DEFAULT_THRESHOLD_GRID;
  return thresholds.map((t) => {
    const rules: RuleSweepRow[] = ruleSpecs.map((spec) => {
      let tp = 0;
      let fp = 0;
      let fn = 0;
      let tn = 0;
      for (const c of cases) {
        const actual = c.violatedRules.includes(spec.id);
        const predicted = isRuleHit(spec.blockWhen, c.probs[spec.id], t);
        if (actual && predicted) tp++;
        else if (!actual && predicted) fp++;
        else if (actual && !predicted) fn++;
        else tn++;
      }
      return {
        ruleId: spec.id,
        blockWhen: spec.blockWhen,
        threshold: t,
        configuredThreshold: spec.threshold,
        ...computeMetrics(tp, fp, fn, tn),
      };
    });
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const c of cases) {
      const actual = c.shouldBlock;
      const predicted = ruleSpecs.some((spec) =>
        isRuleHit(spec.blockWhen, c.probs[spec.id], t)
      );
      if (actual && predicted) tp++;
      else if (!actual && predicted) fp++;
      else if (actual && !predicted) fn++;
      else tn++;
    }
    return {
      threshold: t,
      rules,
      dispatch: { threshold: t, ...computeMetrics(tp, fp, fn, tn) },
    };
  });
}
