# alpha 官网

独立静态站，无构建步骤、运行时脚本或发行数据依赖。`index.html` 为入口，`download.html` 保留旧路径兼容，内容与首页一致。当前没有独立发行包或公开仓库地址，不提供下载、更新或仓库跳转。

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

仅部署两个 HTML 入口和以下本地依赖，保留相对路径。历史脚本、样式和未使用素材已从独立项目中移除。不要注入旧发行数据或更改远控协议。

- `assets/alpha-workspace.css`
- `assets/brand-20261102.svg`
- `assets/showcase-projects-v0.22.3-zh.jpg`
- `assets/showcase-workflow-v0.22.3-zh.jpg`
- `assets/showcase-workflow-history-v0.22.3-zh.jpg`
- `fonts/geist-latin.woff2`

© 2026 alpha · Copyright (c) 2024-2026 firslov · MIT License（见仓库根目录 LICENSE）。
