# AGENTS.md — pi-subagent-jev 项目入口

跨宿主 JEV System One 合规门与治理包（**pi** / **CodeBuddy Code** / **Claude Code**；pi 包名 `pi-subagent-jev`，CodeBuddy / Claude 插件名 `subagent-jev`）。改动前必读并遵守 `.agents/rules/` 下两份项目规则。

## 必读规则

- [工程红线与协作纪律](.agents/rules/engineering.md) — 三条红线（无 key 泄露、不重发/不退避、全 fail-open）、测试纪律、备份与未提交改动保护、中文注释/commit 约定。
- [运行时与跨模块约束](.agents/rules/runtime.md) — 配置加载周期、合规规则唯一来源、思考深度配置化约束、运行监控边界、工具权限门越权防护与钩子契约。

## 模块地图

| 路径 | 职责 |
| --- | --- |
| `extensions/` | pi 扩展入口：`pi-subagent-jev.ts`（`jev_ask` + 派单拦截 + 运行监控 + 思考深度调整）及 opt-in 主会话扩展 |
| `jev/` | 核心纯逻辑与传输层：`client.ts`、`builtin-transport.ts`、`failover.ts`、`compliance.ts`、`warning-store.ts`、`depth.ts`、`monitor.ts`、`monitor-store.ts`、`permission.ts`、`guard-questions.ts`、`traininglog.ts` |
| `cb/` | CodeBuddy / Claude 钩子适配：`hook-main.ts`（`pre`/`post`）、`permission-main.ts`（`perm`）、`host.ts`、`warn-state.ts` |
| `bin/jev-hook`、`hooks/hooks.json` | 双宿主共用钩子入口与配置（CodeBuddy / Claude 插件清单分别在 `.codebuddy-plugin/`、`.claude-plugin/`） |
| `skills/` | 分宿主配置向导 skill：`skills/pi/`、`skills/codebuddy/`、`skills/claude/` |
| `scripts/` | 运维与校验脚本：`try-rules.ts`（探针/试规则）、`calibrate.ts`（真实请求校准）、`install-codebuddy.sh`、`prune-training.ts` |
| `examples/` | 运行时配置 schema 样例（非部署之源）：`compliance-rules.sample.json`、`upstreams.sample.json`、`monitor.sample.json` |

## 开发闭环

1. **读取现状** — 先读目标模块、相关规则与 `git diff`，不猜测接口或覆盖既有未提交改动。
2. **备份运行时档** — 涉及仓外运行时配置前先备份。
3. **聚焦修改** — 只改需求涉及处，遵循红线与模块边界。
4. **测试验证** — 跑 `npm test`（零真实请求，全绿方可提交）。
5. **按宿主生效**：
   - pi：本机注册于 `~/.pi/agent/settings.json`（`pi install ~/pi-subagent-jev`），改码或改规则/env 后在 pi 内 `/reload`。
   - CodeBuddy：持久安装跑 `bash scripts/install-codebuddy.sh`（默认 project scope，`JEV_PLUGIN_SCOPE=user` 可切用户范围），快照更新后 `/reload-plugins`；开发期可用 `codebuddy --plugin-dir ~/pi-subagent-jev`。

## 思考深度调整速记

- opt-in，配置于 `~/.pi/agent/jev-comp/compliance-rules.json` 的 `_global.thinkingDepth`（缺省关闭）。
- 支持 `agents.<name>.threshold`（`[0, 1]` 覆盖全局阈值）与 `agents.<name>.enabled: false`（仅关闭该 agent 自动调档，合规审核照常），均不得写死在代码中。
- 细节见 `docs/reference.md` 与 `jev/depth.ts`。

## 文档导航

- 完整功能、字段 schema、审计字段、传输双路、failover、运行监控 → [docs/reference.md](docs/reference.md)
- CodeBuddy 适配与工具权限自动审批门（`perm`） → [docs/codebuddy.md](docs/codebuddy.md)
- Claude Code 适配差异与限制 → [docs/claude-code.md](docs/claude-code.md)
- 术语表与文档分工 → [CONTEXT.md](CONTEXT.md)
- 架构决策记录 → [docs/adr/](docs/adr/)
- 判定流程权威简述 → [jev/compliance.ts](jev/compliance.ts) 档头注释
- 本地 laya 实测结论 → [docs/local-model-laya.md](docs/local-model-laya.md)
- 公开主仓：`https://cnb.cool/G0-0000/subagents-jev`

## 文档边界（防膨胀）

- **`.agents/rules/`** 管行为约束与红线（短、硬、跨任务生效）。
- **`docs/reference.md` / `docs/codebuddy.md` / `docs/claude-code.md`** 管功能说明与配置 schema。
- **`docs/adr/`** 管设计决策与权衡。
- **源码** 管最终现状；本文件仅作入口与导航，不再抄录长字段表或目录树。
