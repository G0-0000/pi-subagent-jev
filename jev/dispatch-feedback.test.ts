// dispatch-feedback 单测 ＋ 真实扩展注册集成。
// 集成在子进程以 --experimental-test-module-mocks 加载 extensions/pi-subagent-jev.ts 默认工厂，
// 驱动其注册的 tool_call / context，并调用真正的 checkDispatch（askFn 注入，不发网络）。
// 这是 mock 宿主集成，不是真实 Pi AgentLoop、真实模型重试或 UI 端到端。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AskParams } from "./client.ts";
import type { AskFn } from "./compliance.ts";
import {
  acceptSessionId,
  DISPATCH_FEEDBACK_CAPACITY,
  DispatchFeedbackStore,
  formatDispatchFeedback,
  projectBlockedDispatch,
} from "./dispatch-feedback.ts";

const REASON = "派单审核未通过（agent=worker）：\n- Q001: 任务未给出具体文件路径\n请修正任务描述后重派。";

function toolResult(toolCallId: string, text: string, patch: Record<string, unknown> = {}) {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "subagent",
    content: [{ type: "text", text }],
    details: { origin: true },
    isError: true,
    timestamp: 1700000000000,
    ...patch,
  };
}

/** 单测用的消息视图。isError 为 boolean，改写结果才能赋回同一元素类型。 */
type DispatchView = {
  role?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
  timestamp?: number;
};

function rewriteView(message: DispatchView, feedback: string): DispatchView {
  return {
    ...message,
    isError: false,
    content: [{ type: "text", text: feedback }],
  };
}

function project(messages: readonly DispatchView[], reasonFor: (id: string) => string | undefined) {
  return projectBlockedDispatch(messages, reasonFor, rewriteView);
}

test("① acceptSessionId 只接受非空字符串", () => {
  assert.equal(acceptSessionId("sess"), "sess");
  assert.equal(acceptSessionId(""), null);
  assert.equal(acceptSessionId("  "), "  ");
  assert.equal(acceptSessionId(undefined), null);
  assert.equal(acceptSessionId(null), null);
  assert.equal(acceptSessionId(1), null);
});

test("② 记录往返非破坏，重复读取不删除", () => {
  const store = new DispatchFeedbackStore();
  store.record("sess", "c1", REASON);
  assert.equal(store.reasonFor("sess", "c1"), REASON);
  assert.equal(store.reasonFor("sess", "c1"), REASON);
  assert.equal(store.size(), 1);
  assert.equal(store.boundSession(), "sess");
});

test("③ 空 id、空会话、非字符串 reason 不记录", () => {
  const store = new DispatchFeedbackStore();
  store.record("", "c1", REASON);
  store.record("sess", "", REASON);
  store.record("sess", "c1", undefined as unknown as string);
  assert.equal(store.size(), 0);
  assert.equal(store.reasonFor("sess", "c1"), undefined);
});

test("④ 会话变化清空旧记录；clear 同时解除绑定", () => {
  const store = new DispatchFeedbackStore();
  store.record("a", "c1", "ra");
  store.record("b", "c2", "rb");
  assert.equal(store.reasonFor("a", "c1"), undefined);
  assert.equal(store.reasonFor("b", "c2"), "rb");
  assert.equal(store.boundSession(), "b");
  store.clear();
  assert.equal(store.size(), 0);
  assert.equal(store.boundSession(), null);
  assert.equal(store.reasonFor("b", "c2"), undefined);
});

test("⑤ 容量满后新键逐出最旧；重复键不逐出其他项且不改插入序", () => {
  const store = new DispatchFeedbackStore(2);
  store.record("s", "c1", "r1");
  store.record("s", "c2", "r2");
  store.record("s", "c1", "r1b");
  assert.equal(store.size(), 2);
  assert.equal(store.reasonFor("s", "c1"), "r1b");
  assert.equal(store.reasonFor("s", "c2"), "r2");
  store.record("s", "c3", "r3");
  assert.equal(store.reasonFor("s", "c1"), undefined);
  assert.equal(store.reasonFor("s", "c2"), "r2");
  assert.equal(store.reasonFor("s", "c3"), "r3");
  assert.equal(DISPATCH_FEEDBACK_CAPACITY, 100);
});

test("⑥ 精确命中返回新副本，未命中保持引用，入参不改", () => {
  const hit = toolResult("c1", REASON);
  const miss = { role: "user", content: "keep" };
  const messages = [miss, hit];
  const out = project(messages, (id) => (id === "c1" ? REASON : undefined));
  assert.ok(out);
  assert.notEqual(out.messages, messages);
  assert.equal(out.messages[0], miss);
  assert.notEqual(out.messages[1], hit);
  const projected = out.messages[1] as {
    isError: boolean;
    content: Array<{ type: string; text: string }>;
    toolCallId: string;
    details: { origin: boolean };
    timestamp: number;
  };
  assert.equal(projected.isError, false);
  assert.equal(projected.toolCallId, "c1");
  assert.equal(projected.timestamp, hit.timestamp);
  assert.equal(projected.details, hit.details);
  assert.deepEqual(projected.content, [{ type: "text", text: formatDispatchFeedback(REASON) }]);
  assert.notEqual(projected.content, hit.content);
  assert.equal(hit.isError, true);
  assert.equal(hit.content[0].text, REASON);
  assert.equal(messages[1], hit);
});

test("⑦ 无命中返回 undefined，不另造数组", () => {
  const msg = toolResult("c1", "runtime failed");
  const messages = [msg];
  assert.equal(project(messages, () => undefined), undefined);
  assert.equal(messages[0], msg);
});

test("⑧ 错配不调用改写；命中才改写一次且原消息不变", () => {
  const cases: Array<{ label: string; msg: unknown }> = [
    { label: "wrong id", msg: toolResult("other", REASON) },
    { label: "wrong role", msg: toolResult("c1", REASON, { role: "assistant" }) },
    { label: "wrong tool", msg: toolResult("c1", REASON, { toolName: "bash" }) },
    { label: "isError false", msg: toolResult("c1", REASON, { isError: false }) },
    { label: "isError string", msg: toolResult("c1", REASON, { isError: "true" }) },
    { label: "prefix", msg: toolResult("c1", REASON.slice(0, -1)) },
    { label: "suffix", msg: toolResult("c1", `${REASON}\n`) },
    { label: "two blocks", msg: toolResult("c1", REASON, { content: [{ type: "text", text: REASON }, { type: "text", text: "x" }] }) },
    { label: "image", msg: toolResult("c1", REASON, { content: [{ type: "image", data: "aa", mimeType: "image/png" }] }) },
    { label: "string content", msg: toolResult("c1", REASON, { content: REASON }) },
    { label: "empty content", msg: toolResult("c1", REASON, { content: [] }) },
    { label: "runtime", msg: toolResult("c1", "Error: child exited 1") },
  ];
  for (const item of cases) {
    let rewriteCalls = 0;
    const messages = [item.msg];
    const out = projectBlockedDispatch(
      messages,
      (id) => (id === "c1" ? REASON : undefined),
      (message, feedback) => {
        rewriteCalls += 1;
        const base = message !== null && typeof message === "object" ? { ...message } : {};
        return { ...base, isError: false, content: [{ type: "text", text: feedback }] };
      },
    );
    assert.equal(rewriteCalls, 0, item.label);
    assert.equal(out, undefined, item.label);
    assert.equal(messages[0], item.msg, item.label);
  }

  let rewriteCalls = 0;
  const hit = toolResult("c1", REASON);
  const positive: DispatchView[] = [hit];
  const projected = projectBlockedDispatch(positive, () => REASON, (message, feedback) => {
    rewriteCalls += 1;
    return rewriteView(message, feedback);
  });
  assert.equal(rewriteCalls, 1);
  assert.ok(projected);
  assert.notEqual(projected.messages[0], hit);
  assert.equal(projected.messages[0].isError, false);
  assert.deepEqual(projected.messages[0].content, [{ type: "text", text: formatDispatchFeedback(REASON) }]);
  assert.notEqual(projected.messages[0].content, hit.content);
  assert.equal(hit.isError, true);
  assert.equal(hit.content[0].text, REASON);
  assert.equal(positive[0], hit);
});

test("⑨ 文案保留完整 reason，并标明启动前拒绝、未启动、可修正后重派", () => {
  const text = formatDispatchFeedback(REASON);
  assert.ok(text.includes(REASON));
  assert.match(text, /审核拒绝/);
  assert.match(text, /子 agent 未启动/);
  assert.match(text, /启动失败/);
  assert.match(text, /运行失败/);
  assert.match(text, /挂起后恢复/);
  assert.match(text, /更不是执行成功/);
  assert.match(text, /请在既有授权范围内修正任务描述后重新派发/);
  assert.match(text, /重新派发仍须接受审核/);
  assert.match(text, /不要原样重发未修正的任务/);
  assert.match(text, /不要把本次结果当作放行/);
  assert.equal(text.includes("已恢复"), false);
  assert.equal(text.includes("继续执行同一调用"), false);
});

test("⑩ 构造中途抛错不改入参", () => {
  const hit = toolResult("c1", REASON);
  const boom = toolResult("c2", REASON);
  Object.defineProperty(boom, "details", { enumerable: true, get() { throw new Error("boom"); } });
  const messages = [hit, boom];
  assert.throws(() => project(messages, () => REASON), /boom/);
  assert.equal(hit.isError, true);
  assert.equal(hit.content[0].text, REASON);
  assert.equal(messages[0], hit);
  assert.equal(messages[1], boom);
});

test("⑪ 非数组 messages 抛错", () => {
  assert.throws(() => projectBlockedDispatch(undefined as unknown as unknown[], () => undefined, (message) => message), TypeError);
});

test("integration: 真实扩展注册与 checkDispatch", async () => {
  if (process.env.JEV_DISPATCH_FEEDBACK_HARNESS === "1") return;
  const home = mkdtempSync(path.join(tmpdir(), "jev-df-"));
  mkdirSync(path.join(home, ".pi", "agent", "jev-comp"), { recursive: true });
  const file = fileURLToPath(import.meta.url);
  try {
    const res = spawnSync(process.execPath, [
      "--experimental-test-module-mocks",
      "--test",
      "--test-reporter=spec",
      "--test-name-pattern",
      "^dispatch-feedback-integration-harness$",
      file,
    ], {
      cwd: path.resolve(path.dirname(file), ".."),
      env: {
        ...process.env,
        JEV_DISPATCH_FEEDBACK_HARNESS: "1",
        HOME: home,
        USERPROFILE: home,
      },
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.equal(
      res.status,
      0,
      `集成子进程未通过 status=${res.status} signal=${res.signal ?? ""}\n${res.stdout ?? ""}\n${res.stderr ?? ""}`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("dispatch-feedback-integration-harness", { skip: process.env.JEV_DISPATCH_FEEDBACK_HARNESS !== "1", timeout: 30_000 }, async (t) => {
  await runHarness(t);
});

async function runHarness(t: { mock: { module: (specifier: string | URL, options: unknown) => { restore: () => void } } }): Promise<void> {
  // 取真实扩展默认导出的参数类型。Pi 类型可解析时即 ExtensionAPI；此处不另造一套宿主接口。
  type RealFactory = typeof import("../extensions/pi-subagent-jev.ts").default;
  type HostApi = Parameters<RealFactory>[0];
  const { registerHooks } = await import("node:module");
  const os = await import("node:os");
  if (os.homedir() !== process.env.HOME) {
    throw new Error(
      `HOME 隔离未生效 homedir=${os.homedir()} HOME=${process.env.HOME ?? ""}。停止，避免写入真实 audit。`,
    );
  }
  const auditPath = path.join(os.homedir(), ".pi", "agent", "jev-comp", "audit.jsonl");
  const realCompliance = await import("./compliance.ts");
  const realMonitor = await import("./monitor.ts");

  const TYPEBOX_URL = "file:///jev-dispatch-feedback-typebox-stub.mjs";
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "typebox") {
        return { url: TYPEBOX_URL, format: "module", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === TYPEBOX_URL) {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export const Type = {",
            "  Object(schema) { return schema; },",
            "  Optional(schema) { return schema; },",
            "  String(schema) { return schema ?? {}; },",
            "  Record(key, value, opts) { return { key, value, opts }; },",
            "  Unknown() { return {}; },",
            "};",
          ].join("\n"),
        };
      }
      return nextLoad(url, context);
    },
  });

  const askCalls: AskParams[] = [];
  const checkCalls: Array<{
    agent: string;
    task: string;
    mode?: string;
    depthAnchor?: string;
    askFn?: AskFn;
  }> = [];
  let loadRuleSetsCalls = 0;
  let monitorLoads = 0;
  const PASS_MARK = "CONCRETE_PATH README.md";
  function readAuditLines(): string[] {
    return readFileSync(auditPath, "utf8").trim().split("\n").filter(Boolean);
  }
  const Q001 = {
    id: "Q001",
    instructions: "Does the task name a concrete file path?",
    blockWhen: "below" as const,
    threshold: 0.7,
    message: "任务未给出具体文件路径",
  };
  const rules = {
    agents: {
      worker: { agentDesc: "a file-editing agent", rules: [Q001] },
      observer: { agentDesc: "an observing agent", rules: [Q001], mode: "warn" as const },
    },
    all: null,
    global: {
      auditProbabilities: false,
      trainingLog: false,
      mode: "block" as const,
      transport: "selfhost" as const,
      builtinChain: [{ provider: "typesafe", model: "jev-latest" }],
      thinkingDepth: { enabled: false, threshold: 0.7 },
    },
  };

  // 满足既有 AskFn：接受 AskParams（state 可为字符串、对象或字符串数组），返回 Promise。
  // 非字符串 state 不当作通过；不放宽生产类型，也不用断言掩盖。
  const testAsk: AskFn = async (params) => {
    askCalls.push(params);
    const text = typeof params.state === "string" ? params.state : "";
    const pass = text.includes(PASS_MARK);
    return {
      model: "mock-model",
      answers: { Q001: { noul: pass ? 0.95 : 0.05 } },
      usage: {},
      ms: 1,
    };
  };

  async function wrappedCheckDispatch(
    ...args: Parameters<typeof realCompliance.checkDispatch>
  ) {
    const [agent, task, opts = {}] = args;
    checkCalls.push({
      agent,
      task,
      mode: opts.mode,
      depthAnchor: opts.depthAnchor,
      askFn: opts.askFn,
    });
    return realCompliance.checkDispatch(agent, task, { ...opts, askFn: testAsk });
  }

  // node:fs 不走 mock.module：其把 builtin 改写成 CJS 的 module.exports["name"] 赋值，
  // cjs-module-lexer 不识别，扩展的静态具名 import { appendFileSync } 会加载失败。
  // 审计隔离靠子进程临时 HOME：真实 appendFileSync 仍走生产路径，但只落在临时目录。
  const mocks = [
    t.mock.module(new URL("./compliance.ts", import.meta.url), {
      cache: true,
      exports: {
        checkDispatch: wrappedCheckDispatch,
        formatWarnNotice: realCompliance.formatWarnNotice,
        loadRuleSets: () => {
          loadRuleSetsCalls += 1;
          return rules;
        },
        resolveMode: realCompliance.resolveMode,
      },
    }),
    t.mock.module(new URL("./monitor.ts", import.meta.url), {
      cache: true,
      exports: {
        ...realMonitor,
        loadMonitorConfig: () => {
          monitorLoads += 1;
          return null;
        },
      },
    }),
  ];

  try {
    const ext = await import("../extensions/pi-subagent-jev.ts");
    const factory = adaptFactory(ext.default);
    const probeHost = createHost();
    factory(probeHost.pi);
    if (loadRuleSetsCalls === 0) {
      throw new Error("MOCK_NOT_APPLIED: 扩展未使用 loadRuleSets mock。停止，避免读真实规则或发网络。");
    }
    if (monitorLoads === 0) {
      throw new Error("MOCK_NOT_APPLIED: 扩展未使用 loadMonitorConfig mock。停止，避免依本机 monitor.json 武装。");
    }
    if (!probeHost.handlers.has("tool_call") || !probeHost.handlers.has("context")) {
      throw new Error("真实工厂未注册 tool_call/context");
    }
    assert.equal(probeHost.tools.some((tool) => probeHost.toolName(tool) === "jev_ask"), true);

    await scenarioBlockAndProject(factory);
    await scenarioMismatches(factory);
    await scenarioBatchRepeatAndEmpty(factory);
    await scenarioBounds(factory);
    await scenarioSessionAndIdentity(factory);
    await scenarioRecordThrows(factory);
    await scenarioRecordAndConstructFailure(factory);
    await scenarioWarn(factory);
    await scenarioCorrectedRedispatch(factory);
    await scenarioNewInstance(factory);
    await scenarioDepthTransportUntouched(factory);
    const lines = readAuditLines();
    assert.ok(lines.length > 0, "临时 HOME 下未产生审计行");
    assert.equal(auditPath.startsWith(os.homedir()), true);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { verdict?: string };
      assert.ok(parsed.verdict === "violation" || parsed.verdict === "pass");
    }
  } finally {
    for (const mock of mocks) mock.restore();
    hooks.deregister();
  }

  function expectedReason(agent: string): string {
    return `派单审核未通过（agent=${agent}）：\n- Q001: 任务未给出具体文件路径\n请修正任务描述后重派。`;
  }

  /** 真实默认导出是 (pi: ExtensionAPI) => void。包装后只接受该参数，不把 unknown 传进去。 */
  function adaptFactory(factory: unknown): RealFactory {
    if (typeof factory !== "function") throw new Error("扩展默认导出不是工厂函数");
    return (pi) => {
      Reflect.apply(factory, undefined, [pi]);
    };
  }

  function unimplemented(name: string): never {
    throw new Error(`假宿主未实现 ExtensionAPI.${name}`);
  }

  function readBlockResult(value: unknown): { block?: boolean; reason?: string } | undefined {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== "object") return undefined;
    const block = "block" in value && typeof value.block === "boolean" ? value.block : undefined;
    const reason = "reason" in value && typeof value.reason === "string" ? value.reason : undefined;
    return { block, reason };
  }

  function toolName(tool: unknown): string | undefined {
    if (tool === null || typeof tool !== "object" || !("name" in tool)) return undefined;
    return typeof tool.name === "string" ? tool.name : undefined;
  }

  function createHost() {
    const handlers = new Map<string, unknown[]>();
    const tools: unknown[] = [];
    let classifyCalls = 0;
    const session: { id: unknown; throwOnRead: boolean } = { id: "sess-a", throwOnRead: false };
    // 标注为真实工厂的参数类型。Pi 类型可解析时缺成员即报错；未使用的成员调用即抛，不伪装成功。
    const pi: HostApi = {
      on(event, handler) {
        const key = String(event);
        const list = handlers.get(key) ?? [];
        list.push(handler);
        handlers.set(key, list);
        return () => {};
      },
      registerTool(tool) {
        tools.push(tool);
      },
      registerCommand() { unimplemented("registerCommand"); },
      registerShortcut() { unimplemented("registerShortcut"); },
      registerFlag() { unimplemented("registerFlag"); },
      getFlag() { return unimplemented("getFlag"); },
      registerMessageRenderer() { unimplemented("registerMessageRenderer"); },
      registerMarkdownTransformer() { unimplemented("registerMarkdownTransformer"); },
      registerEntryRenderer() { unimplemented("registerEntryRenderer"); },
      registerToolRenderer() { unimplemented("registerToolRenderer"); },
      sendMessage() {},
      sendUserMessage() { unimplemented("sendUserMessage"); },
      appendEntry() { unimplemented("appendEntry"); },
      setSessionName() { unimplemented("setSessionName"); },
      getSessionName() { return unimplemented("getSessionName"); },
      setLabel() { unimplemented("setLabel"); },
      exec() { return unimplemented("exec"); },
      getActiveTools() { return unimplemented("getActiveTools"); },
      getAllTools() { return unimplemented("getAllTools"); },
      getSettings() { return unimplemented("getSettings"); },
      setActiveTools() { unimplemented("setActiveTools"); },
      getCommands() { return unimplemented("getCommands"); },
      setModel() { return unimplemented("setModel"); },
      getThinkingLevel() { return unimplemented("getThinkingLevel"); },
      setThinkingLevel() { unimplemented("setThinkingLevel"); },
      registerProvider() { unimplemented("registerProvider"); },
      unregisterProvider() { unimplemented("unregisterProvider"); },
      registerMcpServer() { unimplemented("registerMcpServer"); },
      unregisterMcpServer() { unimplemented("unregisterMcpServer"); },
      getMcpServers() { return unimplemented("getMcpServers"); },
      registerVirtualModel() { unimplemented("registerVirtualModel"); },
      unregisterVirtualModel() { unimplemented("unregisterVirtualModel"); },
      events: {
        emit() {},
        on() { return () => {}; },
      },
    };
    function ctx() {
      return {
        cwd: "/tmp/jev-dispatch-feedback",
        sessionManager: {
          getSessionId() {
            if (session.throwOnRead) throw new Error("session id unreadable");
            return session.id;
          },
          getSessionFile() {
            return "/tmp/jev-dispatch-feedback/session.jsonl";
          },
        },
        modelRegistry: {
          getAvailable() { return []; },
          classify() {
            classifyCalls += 1;
            throw new Error("classify must not run");
          },
          findOfType() { return null; },
        },
      };
    }
    async function emit(event: string, payload: unknown) {
      let result: unknown;
      for (const handler of handlers.get(event) ?? []) {
        if (typeof handler !== "function") continue;
        const value: unknown = Reflect.apply(handler, undefined, [payload, ctx()]);
        if (value !== undefined) result = value;
      }
      return result;
    }
    return { pi, handlers, tools, session, emit, classifyCalls: () => classifyCalls, toolName };
  }

  async function dispatch(
    host: ReturnType<typeof createHost>,
    toolCallId: string,
    agent: string,
    task: string,
  ) {
    let executed = 0;
    const input: Record<string, unknown> = { agent, task };
    const result = readBlockResult(await host.emit("tool_call", { toolName: "subagent", toolCallId, input }));
    if (result?.block === true) {
      executed = 0;
    } else {
      executed = 1;
    }
    return { result, executed, input };
  }

  async function scenarioBlockAndProject(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const beforeAsk = askCalls.length;
    const beforeCheck = checkCalls.length;
    const blocked = await dispatch(host, "call-block", "worker", "vague task without a path");
    assert.equal(blocked.executed, 0);
    assert.equal(blocked.result?.block, true);
    assert.equal(blocked.result?.reason, expectedReason("worker"));
    assert.equal(blocked.input.model, undefined);
    assert.equal(askCalls.length, beforeAsk + 1);
    assert.equal(checkCalls.length, beforeCheck + 1);
    assert.equal(checkCalls.at(-1)?.depthAnchor, undefined);
    assert.equal(host.classifyCalls(), 0);
    const audit = JSON.parse(readAuditLines().at(-1) ?? "{}") as { verdict?: string; blocked?: string[]; action?: string; agent?: string };
    assert.equal(audit.verdict, "violation");
    assert.deepEqual(audit.blocked, ["Q001"]);
    assert.equal(audit.action, undefined);
    assert.equal(audit.agent, "worker");

    const msg = toolResult("call-block", blocked.result?.reason ?? "");
    const transcript = [msg, { role: "user", content: "untouched" }];
    const projected = await host.emit("context", { type: "context", messages: transcript }) as
      | { messages: Array<Record<string, unknown>> }
      | undefined;
    assert.ok(projected);
    assert.notEqual(projected.messages, transcript);
    assert.equal(projected.messages[1], transcript[1]);
    assert.notEqual(projected.messages[0], msg);
    assert.equal(projected.messages[0].isError, false);
    assert.equal(projected.messages[0].toolCallId, "call-block");
    assert.equal(
      (projected.messages[0].content as Array<{ text: string }>)[0].text,
      formatDispatchFeedback(blocked.result?.reason ?? ""),
    );
    assert.equal(msg.isError, true);
    assert.equal(msg.content[0].text, blocked.result?.reason);
    assert.equal(transcript[0], msg);

    const again = await host.emit("context", { type: "context", messages: transcript }) as
      | { messages: unknown[] }
      | undefined;
    assert.ok(again);
    assert.notEqual(again.messages[0], projected.messages[0]);
    assert.equal((again.messages[0] as { isError: boolean }).isError, false);
    assert.equal(msg.isError, true);
  }

  async function scenarioMismatches(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const blocked = await dispatch(host, "owned", "worker", "vague");
    const reason = blocked.result?.reason ?? "";
    const cases = [
      toolResult("other", reason),
      toolResult("owned", reason, { role: "assistant" }),
      toolResult("owned", reason, { toolName: "bash" }),
      toolResult("owned", reason, { isError: false }),
      toolResult("owned", "Error: launch failed"),
      toolResult("owned", reason, { content: [{ type: "text", text: reason }, { type: "text", text: "extra" }] }),
      toolResult("runtime", "Error: child exited 1"),
    ];
    for (const msg of cases) {
      const before = msg.isError;
      const out = await host.emit("context", { messages: [msg] });
      assert.equal(out, undefined);
      assert.equal(msg.isError, before);
    }
  }

  async function scenarioBatchRepeatAndEmpty(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const a = await dispatch(host, "a", "worker", "vague a");
    const b = await dispatch(host, "b", "worker", "vague b");
    const runtime = toolResult("runtime", "Error: still running then failed");
    const user = { role: "user", content: "keep" };
    const batch = [
      user,
      toolResult("a", a.result?.reason ?? ""),
      runtime,
      toolResult("b", b.result?.reason ?? ""),
    ];
    const out = await host.emit("context", { messages: batch }) as { messages: unknown[] };
    assert.equal(out.messages[0], user);
    assert.equal(out.messages[2], runtime);
    assert.equal((out.messages[1] as { isError: boolean }).isError, false);
    assert.equal((out.messages[3] as { isError: boolean }).isError, false);
    assert.equal((batch[1] as { isError: boolean }).isError, true);
    const empty = await host.emit("context", { messages: [] });
    assert.equal(empty, undefined);
    const again = await host.emit("context", { messages: [batch[1]] }) as { messages: Array<{ isError: boolean }> };
    assert.equal(again.messages[0].isError, false);
  }

  async function scenarioBounds(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const reasons: string[] = [];
    for (let i = 1; i <= 100; i++) {
      const blocked = await dispatch(host, `c${i}`, "worker", `vague ${i}`);
      assert.equal(blocked.executed, 0);
      reasons.push(blocked.result?.reason ?? "");
    }
    const still = await host.emit("context", { messages: [toolResult("c1", reasons[0])] }) as { messages: Array<{ isError: boolean }> };
    assert.equal(still.messages[0].isError, false);
    const dup = await dispatch(host, "c50", "worker", "vague 50 again");
    assert.equal(dup.executed, 0);
    const afterDup = await host.emit("context", { messages: [toolResult("c1", reasons[0])] }) as { messages: Array<{ isError: boolean }> };
    assert.equal(afterDup.messages[0].isError, false, "重复键不得在满容时逐出其他项");
    const overflow = await dispatch(host, "c101", "worker", "vague 101");
    assert.equal(overflow.executed, 0);
    const evicted = await host.emit("context", { messages: [toolResult("c1", reasons[0])] });
    assert.equal(evicted, undefined);
    const kept = await host.emit("context", {
      messages: [toolResult("c2", reasons[1]), toolResult("c50", dup.result?.reason ?? ""), toolResult("c101", overflow.result?.reason ?? "")],
    }) as { messages: Array<{ isError: boolean }> };
    assert.equal(kept.messages.every((msg) => msg.isError === false), true);
  }

  async function scenarioSessionAndIdentity(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const blocked = await dispatch(host, "call-a", "worker", "vague");
    const msg = toolResult("call-a", blocked.result?.reason ?? "");
    host.session.id = "sess-b";
    assert.equal(await host.emit("context", { messages: [msg] }), undefined);
    assert.equal(msg.isError, true);
    host.session.id = "sess-a";
    assert.equal(await host.emit("context", { messages: [msg] }), undefined, "切回旧会话也不恢复已清除记录");
    host.session.id = "sess-b";
    const next = await dispatch(host, "call-b", "worker", "vague b");
    const msgB = toolResult("call-b", next.result?.reason ?? "");
    const projected = await host.emit("context", { messages: [msg, msgB] }) as { messages: unknown[] };
    assert.equal(projected.messages[0], msg);
    assert.equal((projected.messages[1] as { isError: boolean }).isError, false);

    const host2 = createHost();
    factory(host2.pi);
    const owned = await dispatch(host2, "to-clear", "worker", "vague");
    await host2.emit("session_start", {});
    assert.equal(await host2.emit("context", { messages: [toolResult("to-clear", owned.result?.reason ?? "")] }), undefined);
    const owned2 = await dispatch(host2, "to-shutdown", "worker", "vague");
    await host2.emit("session_shutdown", {});
    assert.equal(await host2.emit("context", { messages: [toolResult("to-shutdown", owned2.result?.reason ?? "")] }), undefined);

    const host3 = createHost();
    factory(host3.pi);
    const owned3 = await dispatch(host3, "unread", "worker", "vague");
    host3.session.throwOnRead = true;
    const original = toolResult("unread", owned3.result?.reason ?? "");
    assert.equal(await host3.emit("context", { messages: [original] }), undefined);
    assert.equal(original.isError, true);
    host3.session.throwOnRead = false;
    assert.equal(await host3.emit("context", { messages: [original] }), undefined);

    host3.session.id = "";
    const missing = await dispatch(host3, "no-id", "worker", "vague");
    assert.equal(missing.result?.block, true);
    assert.equal(missing.executed, 0);
    host3.session.id = "sess-a";
    assert.equal(await host3.emit("context", { messages: [toolResult("no-id", missing.result?.reason ?? "")] }), undefined);
    host3.session.id = 12;
    const nonString = await dispatch(host3, "num-id", "worker", "vague");
    assert.equal(nonString.result?.block, true);
    assert.equal(nonString.executed, 0);
  }

  async function scenarioRecordThrows(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    assert.equal(host.session.throwOnRead, false);
    assert.equal(typeof host.session.id, "string");
    assert.notEqual(host.session.id, "");
    const originalRecord = DispatchFeedbackStore.prototype.record;
    DispatchFeedbackStore.prototype.record = function (
      _sessionId: string,
      _toolCallId: string,
      _reason: string,
    ): void {
      throw new Error("injected record failure");
    };
    try {
      const blocked = await dispatch(host, "record-throws", "worker", "vague record");
      assert.equal(blocked.executed, 0);
      assert.equal(blocked.result?.block, true);
      assert.equal(blocked.result?.reason, expectedReason("worker"));
      const msg = toolResult("record-throws", blocked.result?.reason ?? "");
      assert.equal(await host.emit("context", { messages: [msg] }), undefined);
      assert.equal(msg.isError, true);
      assert.equal(msg.content[0].text, blocked.result?.reason);
    } finally {
      DispatchFeedbackStore.prototype.record = originalRecord;
    }
  }

  async function scenarioRecordAndConstructFailure(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    // 这是取会话身份失败，不是 record() 自身抛错。
    host.session.throwOnRead = true;
    const blocked = await dispatch(host, "throw-session-id", "worker", "vague");
    assert.equal(blocked.result?.block, true);
    assert.equal(blocked.executed, 0);
    host.session.throwOnRead = false;
    assert.equal(await host.emit("context", { messages: [toolResult("throw-session-id", blocked.result?.reason ?? "")] }), undefined);

    const hostEmpty = createHost();
    factory(hostEmpty.pi);
    const emptyId = await hostEmpty.emit("tool_call", {
      toolName: "subagent",
      toolCallId: "",
      input: { agent: "worker", task: "vague" },
    }) as { block?: boolean; reason?: string } | undefined;
    assert.equal(emptyId?.block, true);
    assert.equal(await hostEmpty.emit("context", { messages: [toolResult("", emptyId?.reason ?? "")] }), undefined);

    const ok = await dispatch(host, "boom", "worker", "vague");
    const other = { role: "user", content: "stay" };
    const boom = toolResult("boom", ok.result?.reason ?? "");
    Object.defineProperty(boom, "details", { enumerable: true, get() { throw new Error("construct boom"); } });
    const messages = [other, boom];
    assert.equal(await host.emit("context", { messages }), undefined);
    assert.equal(messages[0], other);
    assert.equal(messages[1], boom);
    assert.equal(boom.isError, true);
    assert.equal(boom.content[0].text, ok.result?.reason);
    assert.equal(await host.emit("context", { messages: null }), undefined);
  }

  async function scenarioWarn(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const warned = await dispatch(host, "warn-1", "observer", "vague warn");
    assert.equal(warned.result, undefined);
    assert.equal(warned.executed, 1);
    const crafted = toolResult("warn-1", expectedReason("observer"));
    assert.equal(await host.emit("context", { messages: [crafted] }), undefined);
    assert.equal(crafted.isError, true);
    const content = [{ type: "text", text: "child started" }];
    const appended = await host.emit("tool_result", { toolName: "subagent", toolCallId: "warn-1", content }) as
      | { content: Array<{ text: string }> }
      | undefined;
    assert.ok(appended);
    assert.equal(content.length, 1);
    assert.equal(
      appended.content[1].text,
      `\n\n${realCompliance.formatWarnNotice("observer", ["Q001: 任务未给出具体文件路径"])}`,
    );
    const warnAudit = JSON.parse(readAuditLines().at(-1) ?? "{}") as { action?: string; verdict?: string };
    assert.equal(warnAudit.verdict, "violation");
    assert.equal(warnAudit.action, "warn");
  }

  async function scenarioCorrectedRedispatch(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const bad = await dispatch(host, "bad", "worker", "vague needs correction");
    assert.equal(bad.executed, 0);
    assert.equal(bad.result?.block, true);
    const checks = checkCalls.length;
    const asks = askCalls.length;
    const good = await dispatch(host, "good", "worker", `edit ${PASS_MARK} line 12 only`);
    assert.equal(good.result, undefined);
    assert.equal(good.executed, 1);
    assert.equal(checkCalls.length, checks + 1);
    assert.equal(askCalls.length, asks + 1);
    const seen = askCalls.at(-1)?.state;
    assert.equal(typeof seen === "string" && seen.includes(PASS_MARK), true);
    const success = toolResult("good", "edited", { isError: false });
    assert.equal(await host.emit("context", { messages: [success] }), undefined);
    assert.equal(success.isError, false);
    const badAgain = await dispatch(host, "bad-2", "worker", "still vague");
    assert.equal(badAgain.executed, 0);
    assert.equal(badAgain.result?.block, true);
  }

  async function scenarioNewInstance(factory: RealFactory) {
    const first = createHost();
    factory(first.pi);
    const old = await dispatch(first, "old-id", "worker", "vague old");
    const second = createHost();
    factory(second.pi);
    const oldMsg = toolResult("old-id", old.result?.reason ?? "");
    assert.equal(await second.emit("context", { messages: [oldMsg] }), undefined);
    assert.equal(oldMsg.isError, true);
    const stillOwned = await first.emit("context", { messages: [oldMsg] }) as { messages: Array<{ isError: boolean }> };
    assert.equal(stillOwned.messages[0].isError, false);
    assert.equal(oldMsg.isError, true);
    const fresh = await dispatch(second, "new-id", "worker", "vague new");
    assert.equal(fresh.executed, 0);
    const projected = await second.emit("context", { messages: [toolResult("new-id", fresh.result?.reason ?? "")] }) as
      | { messages: Array<{ isError: boolean }> }
      | undefined;
    assert.equal(projected?.messages[0].isError, false);
  }

  async function scenarioDepthTransportUntouched(factory: RealFactory) {
    const host = createHost();
    factory(host.pi);
    const before = checkCalls.length;
    await host.emit("tool_call", { toolName: "bash", toolCallId: "bash-1", input: { command: "true" } });
    assert.equal(checkCalls.length, before);
    const blocked = await dispatch(host, "depth", "worker", "vague depth");
    assert.equal(blocked.executed, 0);
    assert.equal(blocked.input.model, undefined);
    assert.equal(checkCalls.at(-1)?.askFn, undefined);
    assert.equal(checkCalls.at(-1)?.depthAnchor, undefined);
    assert.equal(host.classifyCalls(), 0);
    await host.emit("tool_call", {
      toolName: "subagent",
      toolCallId: "bad-shape",
      input: { agent: 1, task: "not a string" },
    });
    assert.equal(checkCalls.at(-1)?.agent, "worker");
  }
}
