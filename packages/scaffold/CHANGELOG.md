# 变更记录

## 0.3.2

- `vue-app`、`vue-hono-app` 和 `vike-app` 预设统一使用 Tailwind CSS v4 和 Reka UI。每个前端包都提供 `Button` 和 `Input`，页面随系统切换深浅色。生成仓的 `AGENTS.md` 明确要求优先复用已有组件。
- 计数器支持归零，服务状态页可重新检查并展开查看响应时间，待办清单支持按回车键添加待办。三个示例分别演示 Reka UI 的 Tooltip、Collapsible 和 Field。
- 修复 Vike 开发服务器加载依赖时返回 500 的问题。若在生成仓根目录运行 `pnpm dev` 时遇到 Turbo 递归调用提示，可用 `pnpm dev --filter='./apps/*'` 启动应用。

## 0.3.1

- `rust-bin` 预设默认保留回溯文件名和行号，减少开发和测试构建的调试信息。Turbo 不再归档整个 `target/debug`，构建产物由 Cargo 管理。
- 临时工作树可运行 `CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 pnpm check:full` 关闭增量编译和调试信息。Rust 的构建、检查和测试任务都会接收这两个变量，切换配置后会重新执行检查和测试。

## 0.3.0

- **破坏性变更（CLI `--schema` v7）**：`@ykdz/scaffold` 与 `ts-cli` 预设同步升级到 `@boringparts/cli-contract` `0.8.0`，原生 `--schema` 查询切换为 `schemaVersion: "7"`，不再提供 v6 响应格式；命令示例由 `shell` 字符串改为可重放的 `argv` 参数数组与可选 `outputMode`；常规业务结果与用法错误保持 `schemaVersion: "3"`。
- **破坏性变更（退场 Verule 与框架大版本升级）**：
  - 生成工作区全面退场 Verule 与 `tssae`，包级边界与单向导入约束由 `turbo boundaries` 与 `oxlint`（`no-restricted-imports`）承担，不再生成 `verule.config.ts` 或旧自定义规则文件。
  - Vike 预设对齐 `vike ^0.5.1`、`vike-vue ^0.9.18` 与 `@vikejs/hono ^0.4.4`，修复新生成 Vike 项目首次无锁安装构建失败问题。
  - Web 与后端预设升级至 `hono ^5.0.5`、`@hono/node-server ^2.1.13`、`vite ^8.4.5`、`@vitejs/plugin-vue ^6.1.2`、`vue ^3.5.48`、`pinia ^4.1.1`、`vue-tsc ^3.4.4`、`srvx ^1.0.11` 与 `telefunc ^0.4.2`。
- **运行时、工具链与上游元框架升级**：
  - 消费 `@boringparts/template` `^0.6.1`，消除多单例声明顺序差异，前置拦截文件与目录前缀冲突，并在普通写入失败时回滚已创建文件与目录以支持安全原地重试。
  - 生成工作区升级至 Node.js `26.15.1`（公开库与 CLI 仍按 Node.js `24.0.0` 下界验收）、`pnpm@12.30.1`、`turbo 2.11.17`、`oxlint 1.99.0`、`oxfmt 0.84.0`、`typescript-7 7.1.2`、`tsrs 7.1.0`、`playwright 1.66.1`、`@changesets/cli 3.2.0` 与 `changesets/action@2.2.0`。
- **门禁与测试隔离加固**：
  - 必选验证任务（`test`、`test:*`、`lint`、`typecheck`、`format:check`、`boundaries` 与验证类 `check*`）强制归属 `quality:light` 或 `quality:heavy`，不再允许误标或跳过。
  - `vue-app` 与 `vike-web` 改用服务端分配随机端口（`PORT=0`）；Vike 退场共享 `test` / `e2e` SQLite 数据库文件，每次 `test:e2e` 分配独立 `runId`、临时数据库与报告目录以支持同工作区并发运行，启动时以只读方式校验必需数据列（缺失返回 `DATABASE_NOT_READY`），独立部署检查验证挂载卷跨重启持久化并修复部署包 `typecheck` 与 Dockerfile `pruner` 缓存层顺序。
  - `ts-lib` 与 `node-lib` 预设新增 Node.js `24.0.0` 打包消费与严格类型检查（`skipLibCheck: false`），并恢复确定性 `build` 缓存；`ts-cli` 命令旅程校验将信号终止、启动失败与超时单独判为失败；`vue-hono-web` 将服务端 API Node 测试纳入轻层门禁。

## 0.2.3

新生成项目的发布工作流会等待 npm 提供本次发布的精确版本及其 tarball，再创建 GitHub Release。最多等待 20 分钟。

## 0.2.2

- 新生成的项目使用 Node.js 26.14.0 和 pnpm 12.25.1 开发。公开 Node.js 库和 CLI 继续在 Node.js 24.0.0 上验收。
- Web 预设将 Playwright 测试运行器和浏览器工具统一到 1.65.1，更新 Hono 至 4.13.23、Telefunc 至 0.4.1。Vike 部署镜像使用 Dockerfile 语法前端 1.29。
- Rust 预设更新到 Rust 1.100.1 和 anyhow 1.0.105。生成仓的 CI 使用 actions/upload-artifact 7.0.2 上传诊断文件。

## 0.2.1

新生成的项目按子包启用 Verule 规则。以下旧 ID 已拆分，每项约束可单独运行和豁免。

| 旧 ID                    | 新 ID                                     | 检查内容                                           |
| ------------------------ | ----------------------------------------- | -------------------------------------------------- |
| `cli-stdio-purity`       | `cli-no-global-output`                    | `runCli` 调用链绕过注入的输出接口                  |
| `cli-stdio-purity`       | `cli-no-process-exit`                     | `runCli` 调用链直接退出进程                        |
| `vike-server-invariants` | `telefunc-validate-input-before-db-write` | Telefunc 入参未经校验就写入数据库                  |
| `vike-server-invariants` | `vike-before-hono-routes`                 | 同一 Hono 实例先注册业务路由，再挂载 Vike          |
| `vike-server-invariants` | `vike-db-connection-cleanup`              | 局部数据库连接在退出时既未关闭，也未交给返回的应用 |

已有项目可自行同步这些规则。同步时，按调用点的实际用途更新 `verule-ignore-next-code-line` 的规则 ID，将 `verule check --rule` 的参数换成要检查的新 ID，并把配置中的规则导入路径改为对应的 `./rules/<新 ID>.ts`。从工具配置包导入时，使用对应的 `/rules/<新 ID>` 子路径。

## 0.2.0

- 生成仓的 `pnpm check` 统一运行根 Verule 门禁，按预设启用文件系统边界、CLI 标准流、Drizzle 列投影和 Vike 服务端规则。
- Vike 应用在同一实例内复用 SQLite 连接。数据库包支持显式释放，待办远程函数在写库前验证并修剪标题。
- 更新生成仓的代理说明，明确语义门禁、规则与行为摘要的维护位置及行内豁免写法。
