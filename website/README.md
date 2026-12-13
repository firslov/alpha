# alpha 官网

独立静态站，无构建步骤。`index.html` 为入口，`download.html` 保留旧路径兼容，内容与首页一致。

- `#download`：从 `/updates/downloads.json` 读取 `version`（首版 `0.0.1`）和 `files` 数组。每项包含文件名 `name`、同源绝对或根相对地址 `url`（严格对应 `/updates/alpha-*`）和 64 位十六进制 `sha256`。无有效条目时只提供[源码](https://github.com/firslov/alpha)，不预置下载数据。

- `#projects`：项目成员与协调对话的分工。
- `#workflow`：任务依赖、验收和多轮评审。Atlas 截图是流程示例，不代表发行版本。
- `#mobile`：设备互联前提、共享范围和传输说明。官网 https://alpha.aihao.world/ ，远控 https://alpha.aihao.world/mobile/ 。

## 本地预览

在独立仓库根目录执行：

```sh
cmp website/index.html website/download.html
python3 -m http.server 8090 --bind 127.0.0.1 --directory website
```

访问 `http://127.0.0.1:8090/` 和 `/download.html`。检查窄屏导航、键盘焦点、原图链接、折叠说明和远控地址。布局在 850px 及以下转为单列，600px 及以下导航独占一行。

## 发布范围

Electron generic 更新基址为 `https://alpha.aihao.world/updates/`，对应桶 `ALPHA_COS_BUCKET`（`ap-guangzhou`）。`latest*.yml`、版本化安装包和 `downloads.json` 同级；包名只将前缀 `asHub` 换为 `alpha`，保留其余格式。仅在真实文件可用后发布清单。

仅部署两个 HTML 入口和以下本地依赖，保留相对路径。历史脚本、样式和未使用素材已从独立项目中移除。不要注入旧发行数据或更改远控协议。

- `assets/downloads.js`
- `assets/alpha-workspace.css`
- `assets/brand-20261102.svg`
- `assets/showcase-projects-v0.22.3-zh.jpg`
- `assets/showcase-workflow-v0.22.3-zh.jpg`
- `assets/showcase-workflow-history-v0.22.3-zh.jpg`
- `fonts/geist-latin.woff2`

© 2026 alpha · Copyright (c) 2024-2026 firslov · MIT License（见仓库根目录 LICENSE）。
