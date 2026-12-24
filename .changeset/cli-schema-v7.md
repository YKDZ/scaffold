---
"@ykdz/scaffold": minor
---

**破坏性变更**：将 `@ykdz/scaffold` 与 `ts-cli` 预设生成的 CLI 同步升级到 `@boringparts/cli-contract` `0.8.0`，原生 `--schema` 契约查询从 v6 切换为 v7，不再提供 v6 查询协议或兼容分支。

- **`--schema` 契约查询升级至 v7**：目录、命令摘要以及 `input`、`success:*`、`failures:*`、`wire:*` 分项查询均返回 `schemaVersion: "7"`，不再提供 v6 响应格式。
- **命令示例改为 `argv` 与可选 `outputMode`**：命令摘要 `examples` 中的每项不再包含 `shell` 字符串字段，改为直接提供可重放的参数数组 `argv` 与可选的 `outputMode`；帮助输出中的契约发现指引同步以 `argv` 参数数组呈现。接入方应直接按 `argv` 启动子进程，无需解析特定 shell 的命令文本。
- **普通结果与用法错误保持 v3**：常规结构化业务结果、业务失败与用法错误仍使用 `schemaVersion: "3"`。
- **`ts-cli` 共享命令旅程修复异常终止判定**：`references/ts-cli/test/e2e/run-journeys.ts` 将信号终止、启动失败和执行超时单独判为失败，并保留完整命令行、终止状态与标准流诊断，不再将 `null` 退出码归为 `1`。
