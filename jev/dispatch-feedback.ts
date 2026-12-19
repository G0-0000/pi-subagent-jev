// 真实 block 的模型请求投影（纯逻辑，零 IO）：扩展实例持有记录，context 钩非破坏读取。
// 只匹配本实例记下的 sessionId + 完整 toolCallId + 逐字 reason；不按前缀、工具名或 isError 猜测所有权。
// 容量 100、FIFO：被逐出的历史结果会重新显示原错误，不表示永久保留。记录不落盘；
// reload 新实例没有所有权。投影只构造新数组/新消息，绝不改入参。

export const DISPATCH_FEEDBACK_CAPACITY = 100;

export type BlockRecord = {
  sessionId: string;
  toolCallId: string;
  reason: string;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** 仅接受非空字符串会话 id；缺省、空白与其他类型一律视为不可用。 */
export function acceptSessionId(value: unknown): string | null {
  return isNonEmptyString(value) ? value : null;
}

function recordKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\0${toolCallId}`;
}

/**
 * 扩展实例内的 block 所有权表。非模块全局，避免跨实例污染。
 * 重复键只更新 reason，不逐出其他项，也不改变插入序。
 * reasonFor 非破坏：重复 context 仍可投影，不因某次请求暂不含该消息而删除。
 */
export class DispatchFeedbackStore {
  private readonly records = new Map<string, BlockRecord>();
  private sessionId: string | null = null;
  private readonly capacity: number;

  constructor(capacity = DISPATCH_FEEDBACK_CAPACITY) {
    this.capacity = capacity;
  }

  boundSession(): string | null {
    return this.sessionId;
  }

  size(): number {
    return this.records.size;
  }

  /**
   * 会话变化即清空旧记录。切换并发或清理后不再投影，属安全回退，
   * 不把另一会话的拒绝说成当前会话所有。
   */
  noteSession(sessionId: string): void {
    if (!isNonEmptyString(sessionId)) return;
    if (this.sessionId !== null && this.sessionId !== sessionId) {
      this.records.clear();
    }
    this.sessionId = sessionId;
  }

  /** id 非空才记录。已存在的键满容时不逐出其他项。 */
  record(sessionId: string, toolCallId: string, reason: string): void {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(toolCallId)) return;
    if (typeof reason !== "string") return;
    this.noteSession(sessionId);
    const key = recordKey(sessionId, toolCallId);
    if (this.records.has(key)) {
      this.records.set(key, { sessionId, toolCallId, reason });
      return;
    }
    if (this.records.size >= this.capacity) {
      const oldest = this.records.keys().next().value;
      if (oldest !== undefined) this.records.delete(oldest);
    }
    this.records.set(key, { sessionId, toolCallId, reason });
  }

  /** 非破坏读取。会话或 id 不一致则 undefined，调用方保留原结果。 */
  reasonFor(sessionId: string, toolCallId: string): string | undefined {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(toolCallId)) return undefined;
    const rec = this.records.get(recordKey(sessionId, toolCallId));
    if (!rec || rec.sessionId !== sessionId || rec.toolCallId !== toolCallId) return undefined;
    return rec.reason;
  }

  clear(): void {
    this.records.clear();
    this.sessionId = null;
  }
}

/**
 * 模型请求投影文案。逐字附上原 reason（含具体违规），标明启动前拒绝、子 agent 未启动，
 * 并与启动/运行失败、挂起恢复、执行成功区分。只建议在既有审核权限内修正后重新派发。
 */
export function formatDispatchFeedback(reason: string): string {
  return (
    "此条不是子 agent 的启动失败或运行失败，也不是同一次调用被挂起后恢复，更不是执行成功。" +
    "该次派单在启动子 agent 之前已被审核拒绝，子 agent 未启动，本次调用没有执行。\n" +
    "完整拒绝原因：\n" +
    reason +
    "\n请在既有授权范围内修正任务描述后重新派发。重新派发仍须接受审核；不要原样重发未修正的任务，也不要把本次结果当作放行。"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isExactReasonContent(content: unknown, reason: string): boolean {
  if (!Array.isArray(content) || content.length !== 1) return false;
  const block: unknown = content[0];
  if (!isRecord(block)) return false;
  return block.type === "text" && block.text === reason;
}

/** 命中则返回已记录的完整 reason；否则 undefined。不改入参。 */
function matchedReason(
  msg: unknown,
  reasonFor: (toolCallId: string) => string | undefined,
): string | undefined {
  if (!isRecord(msg)) return undefined;
  if (msg.role !== "toolResult") return undefined;
  if (msg.toolName !== "subagent") return undefined;
  if (msg.isError !== true) return undefined;
  if (!isNonEmptyString(msg.toolCallId)) return undefined;
  const reason = reasonFor(msg.toolCallId);
  if (typeof reason !== "string") return undefined;
  if (!isExactReasonContent(msg.content, reason)) return undefined;
  return reason;
}

/**
 * 无命中返回 undefined（调用方保留原 messages）。命中则返回新数组：
 * 未命中项保持原引用；命中项由 rewrite 生成，类型与入参元素相同，故结果可赋回调用方的消息数组。
 * 不修改入参。读取、匹配或构造抛错时异常外传，调用方须丢弃未返回的局部结果并回退。
 * 本函数不依赖 Pi 运行时；调用方用自身消息类型实现 rewrite，避免把结果收成 unknown[]。
 */
export function projectBlockedDispatch<T>(
  messages: readonly T[],
  reasonFor: (toolCallId: string) => string | undefined,
  rewrite: (message: T, feedback: string) => T,
): { messages: T[] } | undefined {
  if (!Array.isArray(messages)) {
    throw new TypeError("context messages 必须是数组");
  }
  let hit = false;
  const next: T[] = [];
  for (const msg of messages) {
    const reason = matchedReason(msg, reasonFor);
    if (reason === undefined) {
      next.push(msg);
      continue;
    }
    const projected = rewrite(msg, formatDispatchFeedback(reason));
    if (projected !== msg) hit = true;
    next.push(projected);
  }
  if (!hit) return undefined;
  return { messages: next };
}
