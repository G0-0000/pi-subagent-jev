# 运行时与跨模块约束

以下仅列出改动相关功能时必须守住的行为约束；完整字段 schema 与实现细节以 `docs/reference.md`、`docs/codebuddy.md`、`docs/adr/` 和源码为准，不在此重复抄录。

## 配置加载与生效周期

- **pi 侧**：规则档、env 档、`upstreams.json`、监控配置等在扩展加载时读取一次（含模块级缓存）；修改后须在 pi 内执行 `/reload` 方生效。
- **CodeBuddy / Claude 侧**：钩子为独立进程，每次触发重读配置，改档无须 `/reload`；但改插件代码后须重跑 `scripts/install-codebuddy.sh` 更新快照并执行 `/reload-plugins`。
- `JEV_CONFIG_DIR` 仅覆写规则、上游链、审计与警告目录，不覆写 env 档与 `training.jsonl`。

## 派单合规规则

- 自 v0.7.0 起代码零内建规则（`RULE_SETS` 为空），`~/.pi/agent/jev-comp/compliance-rules.json` 是合规规则唯一来源；缺档或坏档时零拦截全放行。
- 自 v0.8.0 起 `_questions` 每条自含判法，各组与 `_all` 的 `rules` 仅为问句编号字符串数组；顶层保留键 `_global`、`_questions`、`_all` 不视作 agent 名。
- 处置模式优先级：组级显式 `mode` > `_global.mode` > `block`；`warn` 不阻断，且警告收集与 `tool_result` 钩出错时不得扭曲真实工具结果。

## 思考深度调整（opt-in）

- 配置位于 `_global.thinkingDepth`；按 agent 的开关与阈值必须配置在 `_global.thinkingDepth.agents.<name>`（支持 `enabled: false` 与 `threshold` 覆盖），**不得在代码里写死 agent 名或阈值**。
- 显式传入派单 `model` 时不得改写；单个 agent 设 `enabled: false` 仅跳过思考深度预检、D001 与模型后缀改写，不影响该 agent 的合规审核。
- 任何配置坏值静默回退默认，任何 preflight、JEV 或调整异常均 fail-open。

## 运行监控（opt-in，仅 pi）

- **仅观察提醒，绝不处置**：命中仅通过 `pi.sendMessage({ triggerTurn: true })` 向主会话注入提醒，不打断、不停、不转向子 agent。
- **仅主会话武装**：`PI_SUBAGENT_CHILD=1` 加载时即拒，前台/fork 子会话经 `session_start` 档径判别后 disarm；判别异常向不武装 fail-safe。
- 证据仅取公开接口（控制事件与 RPC status transcript），不读私有 transcript、不改 `pi-subagents`；证据不足判 `unknown` 不告警。

## 工具权限自动审批门（opt-in，CodeBuddy / Claude）

- **必须先尊重宿主 `permissions.deny` / `permissions.ask`**：钩子的 `allow` 优先于宿主规则，命中宿主规则时必须沉默返回 `{}`，绝不可越权放行。
- 本地判定仅用引号感知分词与结构解析（黑名单立场），**不得以命令原文子串匹配判险**。
- 模型兜底要求 `risk` 与 `approval` 均为有限数才出决断；任一缺失、求值失败或异常一律沉默交还宿主。
- 所有钩子（`pre` / `post` / `perm`）恒 `exit 0`，`stdout` 至多输出一个 JSON 对象，任何错误 fail-open。
