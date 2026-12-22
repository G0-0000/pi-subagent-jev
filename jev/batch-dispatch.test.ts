import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AuditedBatchStore,
  formatWorkflowBlockReason,
  formatWorkflowWarnNotice,
  settleBatchDispatch,
} from "./batch-dispatch.ts";

describe("AuditedBatchStore", () => {
  it("记录、非破坏查询与清空", () => {
    const store = new AuditedBatchStore(3);
    store.mark("call-1");
    assert.equal(store.size(), 1);
    assert.equal(store.has("call-1"), true);
    // 非破坏：重复查询（同一批多个 subagent_launch）仍命中
    assert.equal(store.has("call-1"), true);
    assert.equal(store.has("call-2"), false);
    store.clear();
    assert.equal(store.size(), 0);
    assert.equal(store.has("call-1"), false);
  });

  it("忽略空串与非字符串", () => {
    const store = new AuditedBatchStore(2);
    store.mark("");
    assert.equal(store.size(), 0);
    assert.equal(store.has(""), false);
    assert.equal(store.has(undefined), false);
    assert.equal(store.has(null), false);
    assert.equal(store.has(123), false);
  });

  it("满容 FIFO 逐出，重复 mark 已存在项不逐出其他项", () => {
    const store = new AuditedBatchStore(2);
    store.mark("a");
    store.mark("b");
    store.mark("a");
    assert.equal(store.size(), 2);
    assert.equal(store.has("a"), true);
    assert.equal(store.has("b"), true);
    store.mark("c");
    assert.equal(store.size(), 2);
    assert.equal(store.has("a"), false);
    assert.equal(store.has("b"), true);
    assert.equal(store.has("c"), true);
  });
});

describe("settleBatchDispatch", () => {
  it("全部通过：保序、无 notice，adjustedModel 仅写入浅拷贝", () => {
    const t1 = { agent: "scout", task: "scan a" };
    const t2 = { agent: "worker", task: "fix b" };
    const res = settleBatchDispatch([
      { status: "pass", index: 0, item: t1, agent: "scout", adjustedModel: "p/m:high" },
      { status: "pass", index: 1, item: t2, agent: "worker" },
    ]);
    assert.equal(res.kind, "allow");
    assert.equal(res.notice, undefined);
    assert.equal(res.tasks.length, 2);
    assert.deepEqual(res.tasks[0], { agent: "scout", task: "scan a", model: "p/m:high" });
    assert.equal("model" in t1, false);
    assert.equal(res.tasks[1], t2);
  });

  it("全部拒绝：返回 block_all 并含序号、可选 label、agent 与违规", () => {
    const res = settleBatchDispatch([
      {
        status: "block",
        index: 0,
        item: { agent: "worker", task: "bad1" },
        agent: "worker",
        label: "API 修改",
        violations: ["R1: 缺少目标路径"],
      },
      {
        status: "block",
        index: 1,
        item: { agent: "scout", task: "bad2" },
        agent: "scout",
        violations: ["R2: 目标不清", "G1: 越界"],
      },
    ]);
    assert.equal(res.kind, "block_all");
    assert.match(res.reason, /共 2 项全部被拒/);
    assert.match(res.reason, /#1 \(API 修改\) \[agent=worker\]/);
    assert.match(res.reason, /- R1: 缺少目标路径/);
    assert.match(res.reason, /#2 \[agent=scout\]/);
    assert.match(res.reason, /- R2: 目标不清/);
    assert.match(res.reason, /- G1: 越界/);
    assert.match(res.reason, /请修正任务描述后重派。/);
  });

  it("部分拒绝：剔除违规项、保留合规项（含 adjustedModel）并生成部分剔除 notice", () => {
    const t1 = { agent: "scout", task: "ok1" };
    const t2 = { agent: "worker", task: "bad2" };
    const t3 = { agent: "reviewer", task: "ok3" };
    const res = settleBatchDispatch([
      { status: "pass", index: 0, item: t1, agent: "scout", adjustedModel: "p/m:low" },
      {
        status: "block",
        index: 1,
        item: t2,
        agent: "worker",
        label: "改鉴权",
        violations: ["R1: 缺少验证步骤"],
      },
      { status: "pass", index: 2, item: t3, agent: "reviewer" },
    ]);
    assert.equal(res.kind, "allow");
    assert.equal(res.tasks.length, 2);
    assert.deepEqual(res.tasks[0], { agent: "scout", task: "ok1", model: "p/m:low" });
    assert.equal(res.tasks[1], t3);
    assert.ok(res.notice);
    assert.match(res.notice, /共 3 项：2 项已照常派发，以下 1 项在启动前已被剔除且未启动/);
    assert.match(res.notice, /#2 \(改鉴权\) \[agent=worker\]/);
    assert.match(res.notice, /- R1: 缺少验证步骤/);
    assert.match(res.notice, /不要重复派发已启动的 2 项/);
  });

  it("混合 pass + warn + block：保留 pass/warn，notice 同时含剔除段与 warn 段", () => {
    const t1 = { agent: "scout", task: "ok" };
    const t2 = { agent: "reviewer", task: "warned" };
    const t3 = { agent: "worker", task: "blocked" };
    const res = settleBatchDispatch([
      { status: "pass", index: 0, item: t1, agent: "scout" },
      {
        status: "warn",
        index: 1,
        item: t2,
        agent: "reviewer",
        label: "审测试",
        violations: ["W1: 范围偏宽"],
      },
      {
        status: "block",
        index: 2,
        item: t3,
        agent: "worker",
        violations: ["R1: 缺少路径"],
      },
    ]);
    assert.equal(res.kind, "allow");
    assert.equal(res.tasks.length, 2);
    assert.equal(res.tasks[0], t1);
    assert.equal(res.tasks[1], t2);
    assert.ok(res.notice);
    assert.match(res.notice, /批量派单部分审核未通过/);
    assert.match(res.notice, /#3 \[agent=worker\]/);
    assert.match(res.notice, /批量派单审核提示（warn 观察模式/);
    assert.match(res.notice, /#2 \(审测试\) \[agent=reviewer\]/);
    assert.match(res.notice, /- W1: 范围偏宽/);
  });

  it("仅 warn + pass：全部保留，notice 仅含 warn 段", () => {
    const t1 = { agent: "scout", task: "ok" };
    const t2 = { agent: "reviewer", task: "warned" };
    const res = settleBatchDispatch([
      { status: "pass", index: 0, item: t1, agent: "scout" },
      {
        status: "warn",
        index: 1,
        item: t2,
        agent: "reviewer",
        violations: ["W1: 缺少边界"],
      },
    ]);
    assert.equal(res.kind, "allow");
    assert.equal(res.tasks.length, 2);
    assert.ok(res.notice);
    assert.doesNotMatch(res.notice, /部分审核未通过/);
    assert.match(res.notice, /批量派单审核提示（warn 观察模式/);
    assert.match(res.notice, /#2 \[agent=reviewer\]/);
  });
});

describe("工作流文案格式化", () => {
  it("formatWorkflowBlockReason 支持有无 key", () => {
    const withKey = formatWorkflowBlockReason({
      agent: "worker",
      key: "fix-api",
      violations: ["R1: 未指明文件"],
    });
    assert.equal(
      withKey,
      "派单审核未通过（agent=worker，key=fix-api）：\n- R1: 未指明文件\n请修正任务描述后重派。",
    );
    const noKey = formatWorkflowBlockReason({
      agent: "scout",
      violations: ["R2: 目标不清"],
    });
    assert.equal(
      noKey,
      "派单审核未通过（agent=scout）：\n- R2: 目标不清\n请修正任务描述后重派。",
    );
  });

  it("formatWorkflowWarnNotice 支持有无 key 与 workflowRunId", () => {
    const full = formatWorkflowWarnNotice({
      agent: "reviewer",
      key: "rev-1",
      workflowRunId: "wf-123",
      violations: ["W1: 缺少判据"],
    });
    assert.match(full, /工作流子代理，warn 观察模式/);
    assert.match(full, /Workflow child: rev-1 \(agent=reviewer\)/);
    assert.match(full, /Workflow run: wf-123/);
    assert.match(full, /- W1: 缺少判据/);

    const minimal = formatWorkflowWarnNotice({
      agent: "scout",
      violations: ["W2: 任务过宽"],
    });
    assert.match(minimal, /Workflow child: agent=scout/);
    assert.doesNotMatch(minimal, /Workflow run:/);
    assert.match(minimal, /- W2: 任务过宽/);
  });
});
