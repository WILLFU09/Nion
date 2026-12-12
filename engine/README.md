# 白境 Codeg 无头动力引擎（`engine/`）

本目录存放白境（Baijing）受控托管的官方 Apache-2.0 无头 Codeg 引擎二进制产物与许可证文件。

## 产物信息

| 项目 | 数值 |
| --- | --- |
| **上游项目** | `spacering-net/codeg` |
| **版本号** | `v0.52.0`（发布时间 `2026-12-06T10:16:37Z`） |
| **许可证** | Apache License 2.0（完整文本见同目录 [LICENSE](./LICENSE)） |
| **发布页 URL** | `https://github.com/spacering-net/codeg/releases/tag/v0.52.0` |
| **官方压缩包下载 URL** | `https://github.com/spacering-net/codeg/releases/download/v0.52.0/codeg-server-windows-x64.zip` |
| **官方校验文件 URL** | `https://github.com/spacering-net/codeg/releases/download/v0.52.0/codeg-server-windows-x64.zip.sha256` |
| **官方 LICENSE URL** | `https://raw.githubusercontent.com/spacering-net/codeg/v0.52.0/LICENSE` |
| **压缩包 SHA-256（与官方 `.sha256` 一致）** | `4057ee7dfe7e0f8699e3c24be9622c7d42b47e36993fc2fb4ccea33cd3317f9f` |
| **二进制文件** | `codeg-server.exe`（Windows x64，`162,952,704` 字节） |
| **`codeg-server.exe` SHA-256** | `3b6f151d3661018f49114ae4ab09b5a05b733c6b15ec63ea951a2c99547cf77e` |

> 说明：`.gitignore` 默认忽略 `engine/*.exe` 与 `engine/data/`，仅将 `engine/LICENSE` 与本 `engine/README.md` 纳入版本管理。如需重新获取二进制，可按上述官方 URL 下载并核对 SHA-256 后将 `codeg-server.exe` 解压至此目录。

## 实测启动与协议约定（供阶段 1 `core/codeg-bridge.ts` 复用）

1. **命令行参数**：
   - `codeg-server.exe --version`（或 `-V`）打印 `0.52.0` 后退出 `0`。
   - **无 `--help` 参数**：传入未知参数会被忽略并直接启动服务，全部运行配置通过环境变量注入。
2. **受控无头环境变量**：
   - `CODEG_HOST=127.0.0.1`（默认 `0.0.0.0`，白境托管必须锁定本地回环）。
   - `CODEG_PORT=0`（支持内核分配随机空闲端口；启动日志 `Listening on:` 后输出实际 `http://127.0.0.1:<port>`）。
   - `CODEG_DATA_DIR=<隔离目录>`（隔离数据库、日志、上传目录、CLI 发现文件与运行时排他锁；同步对齐 `CODEG_HOME` 可避免分裂目录告警）。
   - `CODEG_TOKEN`（留空时自动生成 32 位十六进制 Token 并仅打印到 `stderr` 行 `[SERVER] Token: <token>`；设置后则固定使用传入值）。
   - `CODEG_SUPERVISED=1`、`CODEG_EXIT_ON_STDIN_EOF=1`、`CODEG_REQUIRE_EXCLUSIVE_DATA_DIR=1`。
   - Windows 进程启动必须显式设置 `stdin: "pipe"` 与 `windowsHide: true`（杜绝黑窗，父进程退出或关闭 stdin 后立即零孤儿退出）。
3. **HTTP RPC 鉴权**：
   - 必须携带 `Authorization: Bearer <token>`（建议同时携带 `X-Requested-With: XMLHttpRequest`）；缺失或错误返回 `401 Unauthorized` 与 `WWW-Authenticate: Bearer realm="codeg"`。
4. **WebSocket `/ws/events` 握手与帧格式**：
   - 子协议：`['codeg-events', 'codeg-token.' + base64urlNoPad(token)]`，服务端协商返回 `codeg-events`。
   - 建连首帧：`{"channel":"__ready__","payload":null}`。
   - 全局广播事件：`{"channel":"<name>","payload":...}`，其中终端输出为 `terminal://output/<terminalId>`，载荷为 `{ terminal_id, data, seq, generation }`，配合 `POST /api/terminal_snapshot` 实现断线游标补帧。
   - `WebEventStream` 订阅补帧协议：客户端发送 `{"action":"attach","subscription_id":"...","connection_id":"...","since_seq":null|<u64>}` / `{"action":"detach","subscription_id":"..."}` / `{"action":"ping"}`，服务端返回 `type` 为 `snapshot` / `replay` / `event` / `detached` / `pong` 的结构化帧。

## 握手验收脚本

在仓库根目录运行：

```powershell
bun run D:\BaiJing\scripts\probe-codeg.ts
```
