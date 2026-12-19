// calibration.ts 单测：state 反解任务、回放载荷去重、秘密遮蔽/检测、严格阈值命中、阈值网格扫描。
// 零网络、零 IO。
import test from "node:test";
import assert from "node:assert/strict";
import { buildState } from "./compliance.ts";
import {
  DEFAULT_THRESHOLD_GRID,
  buildReplayPayload,
  containsSecret,
  extractTaskFromState,
  isRuleHit,
  redactSecrets,
  sweepThresholds,
  type LabeledCase,
  type RuleDef,
  type RuleSpec,
} from "./calibration.ts";

const SCOUT_DESC =
  "a read-only recon agent that inspects, investigates and reports, but never modifies anything";

test("extractTaskFromState 往返 buildState：多行中文、引号、任务内含尾缀亦不误切", () => {
  const task =
    '第一行 "双引号" 与 \'单引号\'\n第二行：检查 `foo.ts` 的 bar 函数\n\n- 项一\n- 项二。Task text follows.\n仍属任务';
  const state = buildState("scout", SCOUT_DESC, task);
  assert.equal(extractTaskFromState(state, "scout"), task);
  // agentDesc 为空：模板为 `, . Task text follows.\n`
  const stateEmptyDesc = buildState("worker", "", task);
  assert.equal(extractTaskFromState(stateEmptyDesc, "worker"), task);
  // 空任务
  assert.equal(extractTaskFromState(buildState("scout", SCOUT_DESC, ""), "scout"), "");
  // agent 不符 / 非模板 / 空 agent / 模板缺尾缀 → null
  assert.equal(extractTaskFromState(state, "worker"), null);
  assert.equal(extractTaskFromState("随便一段文字", "scout"), null);
  assert.equal(extractTaskFromState(state, ""), null);
  assert.equal(
    extractTaskFromState(
      `The following is a task dispatched to a sub-agent named "scout", ${SCOUT_DESC}`,
      "scout"
    ),
    null
  );
});

test("buildReplayPayload：全局在前＋组规则 dedupe（先见者胜）、criteria 透传、丢弃空指令/旧 id", () => {
  const globalRules: RuleDef[] = [
    {
      id: "G001",
      instructions: "g001 instructions",
      criteria: { true: "true side", false: "false side" },
      blockWhen: "above",
      threshold: 0.7,
      message: "g001 msg",
    },
    {
      id: "Q010",
      instructions: "q010 global version",
      blockWhen: "below",
      threshold: 0.7,
      message: "q010 msg",
    },
  ];
  const groupRules: RuleDef[] = [
    { id: "Q010", instructions: "dup loses", blockWhen: "below", threshold: 0.1 },
    { id: "Q011", instructions: "q011 instructions", blockWhen: "above", threshold: 0.8 },
    { id: "Q012", instructions: "   ", blockWhen: "above", threshold: 0.8 }, // 空白指令 → 弃
  ];
  const task = "检查 /home/g0/pi-subagent-jev 的 jev/calibration.ts\n并报告结果";
  const payload = buildReplayPayload(task, "scout", SCOUT_DESC, groupRules, globalRules);
  assert.equal(payload.state, buildState("scout", SCOUT_DESC, task));
  assert.deepEqual(Object.keys(payload.questions), ["G001", "Q010", "Q011"]);
  assert.deepEqual(payload.questions.G001, {
    type: "noul",
    instructions: "g001 instructions",
    criteria: { true: "true side", false: "false side" },
  });
  assert.equal(payload.questions.Q010.instructions, "q010 global version");
  assert.equal("criteria" in payload.questions.Q011, false);
  // 旧规则 id 不在现行规则之列：不应出现在回放问句中
  for (const legacy of ["S1", "S2", "S3", "W2", "W7", "G1"]) {
    assert.equal(legacy in payload.questions, false);
  }
  // agentDesc 缺省 → "a sub-agent"
  const noDesc = buildReplayPayload(task, "worker", undefined, [], []);
  assert.equal(noDesc.state, buildState("worker", "a sub-agent", task));
  assert.deepEqual(noDesc.questions, {});
});

test("redactSecrets 遮蔽 sk-/Bearer/Authorization/PEM 并保留非秘密区换行", () => {
  const sk = "sk-testkey1234567890abcdef";
  const bearer = "abcdefghijklmnop1234";
  const raw = [
    "首行",
    `API key: ${sk} 结束`,
    `token: Bearer ${bearer}`,
    "Authorization: Bearer sk-otherkey12345678",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEsecretsecret",
    "-----END RSA PRIVATE KEY-----",
    "末行",
  ].join("\n");
  const out = redactSecrets(raw);
  assert.ok(!out.includes(sk));
  assert.ok(!out.includes("sk-testkey"));
  assert.ok(!out.includes(bearer));
  assert.ok(!out.includes("sk-otherkey"));
  assert.ok(!out.includes("MIIEsecretsecret"));
  assert.ok(out.includes("API key: sk-*** 结束"));
  assert.ok(out.includes("token: Bearer ***"));
  assert.ok(out.includes("Authorization: ***"));
  assert.ok(out.includes("[REDACTED PRIVATE KEY]"));
  assert.ok(out.includes("首行"));
  assert.ok(out.includes("末行"));
  // 非秘密区换行逐字保留（不折叠为单行）
  const multi = "a\nsk-testkey1234567890\nb\nAuthorization: Bearer xyz\nc";
  assert.deepEqual(
    redactSecrets(multi).split("\n"),
    ["a", "sk-***", "b", "Authorization: ***", "c"]
  );
  // 无秘密不改动
  const plain = "第一行\n第二行：无秘密";
  assert.equal(redactSecrets(plain), plain);
  assert.equal(redactSecrets("task-scheduler risk-assessment"), "task-scheduler risk-assessment");
  // 同形 sk- token 连续出现：两枚皆遮
  assert.equal(redactSecrets("sk-aaaa1111 sk-bbbb2222"), "sk-*** sk-***");
  // Authorization 值只跨空格/制表符，不吞下一行
  assert.equal(
    redactSecrets("Authorization: abcdefghijkl\nNext line"),
    "Authorization: ***\nNext line"
  );
});

test("containsSecret 识别四类秘密且不误报 task-scheduler 等普通词", () => {
  assert.equal(containsSecret("use sk-testkey1234567890 here"), true);
  assert.equal(containsSecret("Bearer abcdefghijklmnop"), true); // 16 字 ≥ 12
  assert.equal(containsSecret("Authorization: Bearer <apiKey>"), true);
  assert.equal(containsSecret("header: authorization=Bearer xyz"), true);
  assert.equal(containsSecret("-----BEGIN OPENSSH PRIVATE KEY-----\nxxx"), true);
  assert.equal(containsSecret("检查 task-scheduler.ts 与 risk-assessment 逻辑"), false);
  assert.equal(containsSecret("Bearer short"), false); // 5 字 < 12
  assert.equal(containsSecret("Bearer abcdefghijk"), false); // 11 字 < 12
  assert.equal(containsSecret("普通中文任务，含路径 /home/g0/pi-subagent-jev"), false);
  assert.equal(containsSecret(""), false);
});

test("isRuleHit 严格不等：p === threshold 不命中；缺失/非有限不命中", () => {
  assert.equal(isRuleHit("above", 0.8, 0.8), false);
  assert.equal(isRuleHit("above", 0.81, 0.8), true);
  assert.equal(isRuleHit("above", 0.79, 0.8), false);
  assert.equal(isRuleHit("below", 0.7, 0.7), false);
  assert.equal(isRuleHit("below", 0.69, 0.7), true);
  assert.equal(isRuleHit("below", 0.71, 0.7), false);
  assert.equal(isRuleHit("above", Number.NaN, 0.7), false);
  assert.equal(isRuleHit("below", Number.NaN, 0.7), false);
  assert.equal(isRuleHit("above", Number.POSITIVE_INFINITY, 0.7), false);
  assert.equal(isRuleHit("below", undefined as unknown as number, 0.7), false);
  assert.equal(isRuleHit("above", 0.9, Number.NaN), false);
});

const SPECS: RuleSpec[] = [
  { id: "A", blockWhen: "below", threshold: 0.7 },
  { id: "B", blockWhen: "above", threshold: 0.8 },
];

const CASES: LabeledCase[] = [
  { caseId: "c1", agent: "scout", probs: { A: 0.3, B: 0.1 }, shouldBlock: true, violatedRules: ["A"] },
  { caseId: "c2", agent: "scout", probs: { A: 0.6, B: 0.1 }, shouldBlock: false, violatedRules: [] },
  { caseId: "c3", agent: "scout", probs: { A: 0.9, B: 0.85 }, shouldBlock: true, violatedRules: ["B"] },
  { caseId: "c4", agent: "scout", probs: { A: 0.8, B: 0.4 }, shouldBlock: false, violatedRules: [] },
  { caseId: "c5", agent: "scout", probs: { A: 0.75, B: 0.1 }, shouldBlock: true, violatedRules: ["A"] },
];

function assertClose(actual: number | null, expected: number): void {
  assert.ok(actual !== null, "期望有限数，实得 null");
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≉ ${expected}`);
}

test("sweepThresholds：已知 FP/FN 权衡（t=0.7 与 t=0.8）", () => {
  const res = sweepThresholds(CASES, SPECS, [0.7, 0.8]);
  assert.equal(res.length, 2);

  // t=0.7：A 得 TP=1 FP=1 FN=1 TN=2（c2 误报、c5 漏报）；B 全对
  const t07 = res[0];
  assert.equal(t07.threshold, 0.7);
  const a07 = t07.rules.find((r) => r.ruleId === "A");
  const b07 = t07.rules.find((r) => r.ruleId === "B");
  assert.ok(a07 && b07);
  assert.deepEqual([a07.tp, a07.fp, a07.fn, a07.tn], [1, 1, 1, 2]);
  assertClose(a07.precision, 0.5);
  assertClose(a07.recall, 0.5);
  assertClose(a07.f1, 0.5);
  assert.equal(a07.configuredThreshold, 0.7);
  assert.deepEqual([b07.tp, b07.fp, b07.fn, b07.tn], [1, 0, 0, 4]);
  assertClose(b07.precision, 1);
  assertClose(b07.recall, 1);
  assertClose(b07.f1, 1);
  // 派单级：c2 误拦（FP）、c5 漏放（FN）
  assert.deepEqual(
    [t07.dispatch.tp, t07.dispatch.fp, t07.dispatch.fn, t07.dispatch.tn],
    [2, 1, 1, 1]
  );
  assertClose(t07.dispatch.precision, 2 / 3);
  assertClose(t07.dispatch.recall, 2 / 3);
  assertClose(t07.dispatch.f1, 2 / 3);

  // t=0.8：A 得 TP=2 FP=1 FN=0 TN=2（c5 转 TP）；派单级 TP=3 FP=1 FN=0 TN=1
  const t08 = res[1];
  const a08 = t08.rules.find((r) => r.ruleId === "A");
  const b08 = t08.rules.find((r) => r.ruleId === "B");
  assert.ok(a08 && b08);
  assert.deepEqual([a08.tp, a08.fp, a08.fn, a08.tn], [2, 1, 0, 2]);
  assertClose(a08.precision, 2 / 3);
  assertClose(a08.recall, 1);
  assertClose(a08.f1, 0.8);
  assert.equal(a08.configuredThreshold, 0.7);
  assert.equal(a08.threshold, 0.8);
  assert.deepEqual([b08.tp, b08.fp, b08.fn, b08.tn], [1, 0, 0, 4]);
  assert.equal(b08.configuredThreshold, 0.8);
  assert.deepEqual(
    [t08.dispatch.tp, t08.dispatch.fp, t08.dispatch.fn, t08.dispatch.tn],
    [3, 1, 0, 1]
  );
  assertClose(t08.dispatch.precision, 0.75);
  assertClose(t08.dispatch.recall, 1);
  assertClose(t08.dispatch.f1, 2 * 0.75 * 1 / 1.75);
});

test("sweepThresholds：缺省网格 0.50..0.90 步长 0.05（9 档）；分母为 0 的指标为 null", () => {
  const cases: LabeledCase[] = [
    { caseId: "c1", agent: "worker", probs: { R: 0.1 }, shouldBlock: false, violatedRules: [] },
  ];
  const specs: RuleSpec[] = [{ id: "R", blockWhen: "above", threshold: 0.7 }];
  const res = sweepThresholds(cases, specs);
  assert.equal(res.length, 9);
  assert.deepEqual(
    res.map((r) => r.threshold),
    [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9]
  );
  assert.deepEqual(DEFAULT_THRESHOLD_GRID, res.map((r) => r.threshold));
  const row = res[0].rules[0];
  assert.deepEqual([row.tp, row.fp, row.fn, row.tn], [0, 0, 0, 1]);
  assert.equal(row.precision, null);
  assert.equal(row.recall, null);
  assert.equal(row.f1, null);
  // 空网格回退缺省
  assert.equal(sweepThresholds(cases, specs, []).length, 9);
  // FP>0 而 TP=0：precision 为 0，recall 无分母 → null，F1 → null
  const fpOnly = sweepThresholds(
    [{ caseId: "x", agent: "worker", probs: { R: 0.9 }, shouldBlock: false, violatedRules: [] }],
    specs,
    [0.5]
  );
  assert.equal(fpOnly[0].rules[0].precision, 0);
  assert.equal(fpOnly[0].rules[0].recall, null);
  assert.equal(fpOnly[0].rules[0].f1, null);
});

test("sweepThresholds：概率缺失或 NaN 视为不命中", () => {
  const specs: RuleSpec[] = [{ id: "R", blockWhen: "above", threshold: 0.5 }];
  const cases: LabeledCase[] = [
    { caseId: "missing", agent: "worker", probs: {}, shouldBlock: true, violatedRules: ["R"] },
    { caseId: "nan", agent: "worker", probs: { R: Number.NaN }, shouldBlock: false, violatedRules: [] },
  ];
  const res = sweepThresholds(cases, specs, [0.5]);
  const row = res[0].rules[0];
  assert.deepEqual([row.tp, row.fp, row.fn, row.tn], [0, 0, 1, 1]);
  assert.deepEqual(
    [res[0].dispatch.tp, res[0].dispatch.fp, res[0].dispatch.fn, res[0].dispatch.tn],
    [0, 0, 1, 1]
  );
});
