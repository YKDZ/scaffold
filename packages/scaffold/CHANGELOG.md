# 变更记录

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
