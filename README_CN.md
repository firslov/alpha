# alpha

[下载 macOS、Windows 或 Linux 版](https://alpha.aihao.world/#download) · [打开远控端](https://alpha.aihao.world/mobile/) · [v0.0.2 源码](https://github.com/firslov/alpha/tree/v0.0.2)

**0.0.2 更新**：Atlas 界面统一了会话、项目和工具菜单的排版。展开「处理记录」即可查看工具执行详情。启用定时任务插件后，可以在原对话里查询、修改或删除任务，例如「把工作日的复盘提醒改到上午 10 点」。

[English](README.md) · 简体中文

alpha 是在本机运行的 AI 智能体工作台。你可以启动 `agent-sh` 会话或连接兼容 ACP 的后端，在 Electron 桌面端或本地浏览器中查看执行过程。alpha 源自 asHub，原项目仓库已转为私有。alpha 从 v0.0.1 开始独立发布。

桌面端本地数据目录为 `~/.alpha`。

## macOS 安装与首次打开

将 alpha.app 拖入「应用程序」。若首次打开提示 Apple 无法验证，请先尝试「系统设置 → 隐私与安全性 → 仍要打开」。仅在确认安装包来源可信、文件完整时，才可在终端执行以下命令移除该应用的隔离标记。

```bash
xattr -dr com.apple.quarantine /Applications/alpha.app
open /Applications/alpha.app
```

## 从源码启动

建议使用 npm 和 Node.js 22.23.3（见 [.nvmrc](.nvmrc)）。根包要求 Node.js `>=22.12.0 <26`。在项目根目录执行：

```sh
npm ci
npm run build
npm start
```

在本机浏览器打开 `http://127.0.0.1:7879`。如果端口已占用，可改用 `npm start -- --port 8080` 并访问对应地址。建议只监听本机回环地址，手机远控不需要对外开放此端口。

使用桌面端时，将 `npm start` 换成 `npm run electron:dev`。该命令会先构建宿主，在 macOS 上还会构建桌面控制辅助程序。

## 使用智能体

1. 用自己的 API 凭据配置模型提供商，或使用受支持的 Codex 登录方式。新建会话，选择模型和工作目录。费用与额度由提供商决定。
2. 先让智能体检查一个文件。你可以查看流式回复、展开工具调用、预览文件并处理审批请求。后续消息可以排队，也可以在当前轮次执行中补充指令。需要继续工作时，搜索并重新打开历史会话。
3. 需要并行处理时，将多个会话加入同一项目，分配不同任务并核对各成员的交付结果。需要在会话内复用特定角色时，可配置[自定义子代理](docs/custom-subagents.md)。

扩展可提供定时任务、语音输入、浏览器自动化和个人记忆等功能。实际可用性取决于安装情况、配置与系统权限。启用第三方代码前请阅读[插件安装指南](docs/plugin-installation.md)。

### 手机远控

在桌面端打开**移动访问**，注册或登录账号，为电脑命名，只授权需要访问的目录。退出前请保存恢复码。在手机上打开 <https://alpha.aihao.world/mobile/>，用同一账号登录，选择电脑和会话。任务仍由电脑执行，文件也保存在电脑上。请保持电脑唤醒、联网，并让 alpha 持续运行。

## 开发检查与测试

首次构建后，在根目录按需执行以下命令。完整脚本见 [package.json](package.json)。

| 命令 | 范围 |
| --- | --- |
| `npm run typecheck` / `npm run typecheck:web` | 分别检查宿主和 Web 客户端的类型。 |
| `npm test` | 依次运行 `test:main`、`test:architecture` 和 `test:routing`。 |
| `npm run test:http` | 检查项目、消息队列、插件等 HTTP 接口。 |
| `npm run test:kernel` | 重新构建，检查内核兼容性、模型提供商集成和插件运行时。 |

移动网关有独立的[包配置](remote/package.json)，要求 Node.js 22.13.0 或更高版本。开发网关时，在 `remote/` 下执行 `npm ci`，再用 `npm test` 运行默认测试，或用 `npm start` 启动网关。使用上述线上远控页面无需自建网关。

## 源码目录

| 路径 | 用途 |
| --- | --- |
| `src/cli.ts`、`src/hub.ts` | 本地服务入口与宿主初始化。 |
| `src/bridges/`、`src/services/`、`src/transport/` | 智能体适配、会话与项目逻辑、HTTP 接口及事件流。 |
| `src/history/`、`src/workflows/` | 历史回放、上下文压缩、Python 与调试工作流。 |
| `web/`、`electron/` | 共用客户端与桌面外壳，包括原生文件操作和浏览器集成。 |
| `src/remote/`、`remote/` | 桌面端主动连接模块、网关和移动 Web 客户端。 |
| `src/extensions/`、`examples/extensions/` | 扩展宿主接口与示例实现。 |
| `scripts/`、`tests/`、`benchmarks/`、`docs/` | 构建工具、回归测试、基准评测与设计文档。 |

## 兼容性与许可

为保持兼容，请保留现有协议标识和插件清单文件名 `ashub-plugin.json`。详见[插件宿主 API](docs/plugin-host-api.md)。

[MIT 许可证](LICENSE) · Copyright (c) 2024-2026 firslov
