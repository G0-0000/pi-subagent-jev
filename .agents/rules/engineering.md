# 工程红线与协作纪律

## 红线三条（贯穿一切改动）

1. **Key 绝不入仓、入日志、入错误文本** — API key 的值不得出现在仓库内任何文件、日志、错误消息或返回文本中。仓外运行时配置档（env 档、`upstreams.json`，均须 `600` 权限）持有 key 属既定先例，不在禁列。
2. **同一 upstream 的同一 POST 绝不重发、不退避** — 连接失败、超时、HTTP 5xx、429、401、403、404 或坏体时，按序切换至下一 upstream，每级最多一发；429 仅解析并上报 `retryAfterMs`（来自 `Retry-After`）入审计，不睡眠、不退避；全链失败则 fail-open（`verdict: "error"` 放行）。`builtin` 传输同样每级恒 `maxRetries: 0`。
3. **任何错误 fail-open** — JEV 出错、配置档缺失或损坏、概率缺失或 `noul` 字段非有限数时一律放行（该规则标 `unknown` 不拦），绝不阻断派发、绝不外抛。`checkDispatch` 捕获一切异常返回 `verdict: "error"` 且 violations 为空。

## 测试纪律

- `npm test`（`node --test --test-reporter=dot jev/*.test.ts cb/*.test.ts`）**全绿方可提交**。
- 测试不得向真实 JEV 端点发请求：
  - `jev/client.test.ts` 起本地 `127.0.0.1` 随机端口 mock HTTP server；
  - `jev/failover.test.ts`、`jev/monitor*.test.ts`、`jev/depth.test.ts` 用纯逻辑、注入函数或假时钟；
  - `jev/compliance.test.ts` 与 `cb/*.test.ts` 注入 `askFn` 与临时配置目录；
  - 真实请求仅限独立校准脚本 `scripts/calibrate.ts`（不进测试）。

## 修改纪律

- 改动前先读相关源码与现有 `git diff`，保护工作区内已有的未提交改动，不回退或顺手修改未要求的功能。
- 修改仓外运行时配置（如 `~/.pi/agent/jev-comp/*.json` 或 `~/.config/jev-comp/env`）前先备份。
- 运行时配置、审计日志（`audit.jsonl`）、训练记录（`training.jsonl`）与暂存状态均不入库；仓库内仅存样例与代码。
- 注释与 commit message 使用简体中文；代码标识符、既有英文 `instructions`、错误 `kind` 等保持原文。
