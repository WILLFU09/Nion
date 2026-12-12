# Nion · 无相

把对话、便签、文件和终端放在同一张无限画布上。用连线指定一段对话可以参考哪些内容。工作区保存在本机，调用外部模型时会向所选服务发送请求。

## 从源码运行

安装 Bun 1.4.5 后，在干净的仓库目录运行 `bun install --frozen-lockfile`，然后运行 `bun run dev`。在本机浏览器打开终端给出的地址。地址含临时访问令牌，请勿分享。

- `grow/ui` 是画布，`grow/brains` 是模型适配层，`core` 管理工作区、构建和本地服务。
- Windows 桌面入口在 `shell-rust/`。引擎获取与校验见 [Codeg 说明](engine/README.md)，打包脚本在 `scripts/`。
- Apple Silicon 预览版面向 macOS 14 及以上。安装 Xcode 命令行工具后，在干净副本运行 `bash mac/build.sh`，再运行 `bash mac/verify.sh`。验收从磁盘镜像复制应用，使用临时工作区检查水墨开场、画布、心跳、Codeg 和退出。构建产物在 `artifacts/`。预览版仅做本地签名，未经 Apple 公证。暂未移植 Windows 的全局热键、原生截屏和急救窗口。

请勿提交个人记忆、数据库、访问令牌或配置文件。

## 许可

Nion 自有代码按 [Apache-2.0](LICENSE) 发布。随附的 [Liquid Glass 组件](grow/ui/src/components/liquid-glass/LICENSE.md) 保留原 MIT 许可。Codeg 由[上游项目](https://github.com/spacering-net/codeg)提供，沿用[上游许可](engine/LICENSE)。其他第三方依赖遵循各自的许可。项目名称和标志不授予商标使用权。
