// 批量派单（subagent({ tasks })）与工作流子代理（subagent_launch）之纯逻辑层（零 IO、零 Pi 运行时依赖）：
// 1. AuditedBatchStore：记录已由顶层 subagent({ tasks }) 审核放行之 toolCallId（有界 FIFO），
//    供后续嵌套 subagent_launch 经 parentToolCallId 精确去重，避免同批任务被双审。
// 2. settleBatchDispatch：把批内逐项审核结果归类为「整批放行（可含部分剔除/warn 提示）」或「全部拒绝」。
// 3. 格式化辅助：生成部分剔除提示、全部拒绝 reason、batch warn 提示，以及工作流 block/warn 文案。

export const AUDITED_BATCH_CAPACITY = 100;

/**
 * 扩展实例内的已审批次 toolCallId 表（有界 FIFO）。
 * 非破坏读取：同批 N 个子代理会触发 N 次携带同一 parentToolCallId 的 subagent_launch，
 * 故 has() 不可删键。重复 mark 已存在键不逐出其他项。
 */
export class AuditedBatchStore {
  private readonly ids = new Set<string>();
  private readonly capacity: number;

  constructor(capacity = AUDITED_BATCH_CAPACITY) {
    this.capacity = capacity;
  }

  mark(toolCallId: string): void {
    if (typeof toolCallId !== "string" || toolCallId === "") return;
    if (this.ids.has(toolCallId)) return;
    if (this.ids.size >= this.capacity) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    this.ids.add(toolCallId);
  }

  has(toolCallId: unknown): boolean {
    return typeof toolCallId === "string" && toolCallId !== "" && this.ids.has(toolCallId);
  }

  size(): number {
    return this.ids.size;
  }

  clear(): void {
    this.ids.clear();
  }
}

export type BatchItemSummary = {
  index: number;
  agent: string;
  label?: string;
  violations: readonly string[];
};

export type BatchItemOutcome<T> =
  | { status: "pass"; index: number; item: T; agent?: string; label?: string; adjustedModel?: string }
  | { status: "warn"; index: number; item: T; agent: string; label?: string; violations: string[] }
  | { status: "block"; index: number; item: T; agent: string; label?: string; violations: string[] };

export type BatchDisposition<T> =
  | { kind: "allow"; tasks: T[]; notice?: string }
  | { kind: "block_all"; reason: string };

function formatBatchItemHeader(item: { index: number; agent: string; label?: string }): string {
  const labelPart = item.label ? ` (${item.label})` : "";
  return `#${item.index + 1}${labelPart} [agent=${item.agent}]`;
}

function formatBatchItemLines(items: readonly BatchItemSummary[]): string[] {
  const lines: string[] = [];
  for (const item of items) {
    lines.push(formatBatchItemHeader(item));
    for (const v of item.violations) {
      lines.push(`  - ${v}`);
    }
  }
  return lines;
}

/** 批量派单全部被拒时之阻断 reason（供 tool_call block 与 context 投影共用）。 */
export function formatBatchBlockAllReason(blocked: readonly BatchItemSummary[]): string {
  return [
    `批量派单审核未通过（共 ${blocked.length} 项全部被拒，均未启动）：`,
    ...formatBatchItemLines(blocked),
    "请修正任务描述后重派。",
  ].join("\n");
}

/** 批量派单部分剔除时之 tool_result 尾注（其余合规项已照常派发）。 */
export function formatBatchPartialRejectNotice(
  blocked: readonly BatchItemSummary[],
  dispatchedCount: number,
  totalCount: number,
): string {
  return [
    `批量派单部分审核未通过（共 ${totalCount} 项：${dispatchedCount} 项已照常派发，以下 ${blocked.length} 项在启动前已被剔除且未启动）：`,
    ...formatBatchItemLines(blocked),
    `请仅修正被剔除的任务后单独重派，不要重复派发已启动的 ${dispatchedCount} 项。`,
  ].join("\n");
}

/** 批量派单 warn 观察模式之 tool_result 尾注。 */
export function formatBatchWarnNotice(warned: readonly BatchItemSummary[]): string {
  return [
    "批量派单审核提示（warn 观察模式——未阻断，对应子代理已照常派发，请主 agent 自行决断）：",
    ...formatBatchItemLines(warned),
  ].join("\n");
}

/** 工作流子代理（subagent_launch）block 拒绝文案。 */
export function formatWorkflowBlockReason(input: {
  agent: string;
  key?: string;
  violations: readonly string[];
}): string {
  const keyPart = input.key ? `，key=${input.key}` : "";
  return [
    `派单审核未通过（agent=${input.agent}${keyPart}）：`,
    ...input.violations.map((m) => `- ${m}`),
    "请修正任务描述后重派。",
  ].join("\n");
}

/** 工作流子代理（subagent_launch）warn 观察模式即时通知文案。 */
export function formatWorkflowWarnNotice(input: {
  agent: string;
  key?: string;
  workflowRunId?: string;
  violations: readonly string[];
}): string {
  const childDesc = input.key ? `${input.key} (agent=${input.agent})` : `agent=${input.agent}`;
  const lines = [
    "派单审核提示（工作流子代理，warn 观察模式——未阻断，子代理已照常派发，请主 agent 自行决断）：",
    `Workflow child: ${childDesc}`,
  ];
  if (input.workflowRunId) lines.push(`Workflow run: ${input.workflowRunId}`);
  for (const m of input.violations) {
    lines.push(`- ${m}`);
  }
  return lines.join("\n");
}

/**
 * 归并批内各子项审核结果（保持原顺序）：
 * - 全部被拒 → block_all（整批不启动）；
 * - 否则 allow，仅保留 pass 与 warn 项（pass 项若有 adjustedModel 则产出浅拷贝覆盖 model，不改原对象），
 *   并将部分剔除说明与 warn 提示合并写入 notice（无则省略）。
 */
export function settleBatchDispatch<T extends Record<string, unknown>>(
  outcomes: readonly BatchItemOutcome<T>[],
): BatchDisposition<T> {
  const passedTasks: T[] = [];
  const blockedItems: BatchItemSummary[] = [];
  const warnItems: BatchItemSummary[] = [];

  for (const outcome of outcomes) {
    if (outcome.status === "pass") {
      passedTasks.push(
        outcome.adjustedModel ? { ...outcome.item, model: outcome.adjustedModel } : outcome.item,
      );
      continue;
    }
    if (outcome.status === "warn") {
      passedTasks.push(outcome.item);
      warnItems.push({
        index: outcome.index,
        agent: outcome.agent,
        ...(outcome.label ? { label: outcome.label } : {}),
        violations: outcome.violations,
      });
      continue;
    }
    blockedItems.push({
      index: outcome.index,
      agent: outcome.agent,
      ...(outcome.label ? { label: outcome.label } : {}),
      violations: outcome.violations,
    });
  }

  if (blockedItems.length > 0 && passedTasks.length === 0) {
    return { kind: "block_all", reason: formatBatchBlockAllReason(blockedItems) };
  }

  const noticeParts: string[] = [];
  if (blockedItems.length > 0) {
    noticeParts.push(
      formatBatchPartialRejectNotice(blockedItems, passedTasks.length, outcomes.length),
    );
  }
  if (warnItems.length > 0) {
    noticeParts.push(formatBatchWarnNotice(warnItems));
  }

  return {
    kind: "allow",
    tasks: passedTasks,
    ...(noticeParts.length > 0 ? { notice: noticeParts.join("\n\n") } : {}),
  };
}
