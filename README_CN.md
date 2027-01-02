# <img src="web/assets/brand/icon.svg" width="36" alt=""> alpha

在电脑上运行 AI 智能体，在手机上跟进任务、处理授权、分享回复。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="web/assets/brand/graphite.jpg">
  <img src="web/assets/brand/ivory.jpg" alt="alpha 工作台：项目成员、会话与协作进度">
</picture>

[下载 macOS、Windows 或 Linux 版](https://alpha.aihao.world/#download) · [打开远控端](https://alpha.aihao.world/mobile/) · [v0.3.1 源码](https://github.com/firslov/alpha/tree/v0.3.1)

**0.3.1 更新**：在桌面端，可以请视觉模型阅读内置浏览器里的 Canvas 和 WebGL 图表。新版还改进了 Codex 流式传输和重连后的图片恢复，并在执行前拦截参数异常膨胀的整批工具调用。[更新日志](CHANGELOG.md)

**额度查询**：余额查询已内置，无需开启。点击模型旁的 Codex 或 Google Antigravity 余量，查看剩余比例和重置时间。Codex 还会显示账号提供的 Credits。

**外观**：桌面端可切换象牙白、石墨灰和靛蓝。远控端自动跟随系统的浅色或深色模式。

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

1. 配置 API 凭据、登录 Codex，或使用 [Antigravity](#antigravity)。新建会话，选择模型和工作目录。费用与额度由提供商决定。
2. 先让智能体检查一个文件。你可以查看流式回复、展开工具调用、预览文件并处理审批请求。后续消息可以排队，也可以在当前轮次执行中补充指令。需要继续工作时，搜索并重新打开历史会话。
3. 需要并行处理时，将多个会话加入同一项目，分配不同任务并核对各成员的交付结果。

在单个会话内，主模型决定是否分工、角色与任务范围，以及何时并行或续跑。原生 `spawn_agent` 角色（`plan`、`explore`、`reviewer`、`research`、`worker`）沿用当前会话模型，不设独立子代理菜单。新任务默认继承推理档位、使用标准速度，可单独指定模型支持的 `thinking`。如明确要求 Codex Fast，可在单个任务或并行数组的相应任务中设置 `thinking: "low", fast: true`。Fast 可能消耗更多额度，每批单独确认一次；续接保留原推理档位，恢复标准速度。主模型可临时使用[自定义角色](docs/custom-subagents.md)；保存角色或预授权写入指定文件均须你明确要求并手动批准。

扩展可提供定时任务、语音输入、浏览器自动化和个人记忆等功能。实际可用性取决于安装情况、配置与系统权限。启用第三方代码前请阅读[插件安装指南](docs/plugin-installation.md)。

### 让模型读网页图表

在桌面端选用支持图片输入的模型，打开已授权的网页。试着问：「只放大光变曲线，描述亮度下降的规律，不要点击。」网页截图默认开启，会发送给模型并保存在对话历史中。可用网页面板的眼睛按钮关闭。自动遮挡不能识别所有敏感内容，请只截取必要区域，按需另加遮挡。保存 PNG 和操作 Canvas 都需要手动确认。[使用说明](examples/extensions/browser-automation/README.md)

### Codex 流式传输

内置 ChatGPT Codex 端点默认优先使用 WebSocket，升级不可用时回退到 HTTP/1.1 SSE。只有上次响应、历史前缀和请求设置一致时，复用连接才会只发送新增内容。启动前可设置 `ALPHA_CODEX_TRANSPORT=http1` 关闭 WebSocket，或用 `legacy` 对比原传输路径。两者均遵循对话的网络设置，不影响自定义端点及客户端本地 SSE。

### Antigravity

安装 [Antigravity CLI](https://antigravity.google/docs/cli/acp/)，在终端用 `agy acp --login` 登录 Google 账号。在对话的模型菜单中选择 **Google Antigravity** 下可用的模型和思考强度。新对话默认选择 CLI 当前模型，旧对话仍兼容 `antigravity-auto`。项目成员可单独选择模型。额度来自 CLI 登录账号，无需 Gemini API Key。Google 独立会话与项目协作分开，旧版专用评审对话仅供查看历史。

alpha 会将本轮所需的对话历史、图片和工具结果交给 CLI，并通过临时 MCP 服务提供当前智能体可用的工具。这些调用仍由 alpha 执行和审批。CLI 在临时目录中以沙盒模式启动，但不能保证其自带工具全部停用，请只使用可信的 CLI。若 CLI 未连接会话的 MCP 服务，alpha 会报错，不会自动改用其他提供商。

支持旧版 MCP 和新版按需加载。桌面和配套远控端可直接查看 `agy usage --json` 提供的剩余比例和重置时间（CLI 1.5.22 起），不会发起模型对话。切换 Google 账号后请手动刷新。协作用量中缓存读取已计入输入，思考已计入输出；未报告的历史明细不按零处理。

### 手机远控

在桌面端打开**移动访问**，注册或登录账号，为电脑命名，只授权需要访问的目录。退出前请保存恢复码。在手机上打开 <https://alpha.aihao.world/mobile/>，用同一账号登录，选择电脑和会话。任务仍由电脑执行，文件也保存在电脑上。请保持电脑唤醒、联网，并让 alpha 持续运行。

- **查看额度**：在支持的会话中，点按输入框上方的余量，查看 Codex 或 Google Antigravity 的额度详情。
- **分享回复**：点按模型回复下方的分享图标，预览并保存长图。图片只包含选中的回复，分享前请检查是否含有敏感信息。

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
