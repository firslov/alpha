# 任务组织：选路与工具轨迹分开验证

**宿主建议使用工作流，不等于模型调用了工作流；工具返回也不等于任务通过验收。** 这三件事要看不同证据。

## 离线复跑

在源码根目录使用已准备开发依赖的 Node 22.12+ 或 24，不设置 `ASHUB_TEST_ROOT`，无需构建 `dist`：

```sh
node --test tests/task-routing-eval.mjs
node benchmarks/task-routing/evaluate.mjs
node benchmarks/task-routing/evaluate.mjs --trace benchmarks/task-routing/demo.json
```

前两条正常退出 `0`。第三条故意包含反例，输出 JSON 后退出 `1`：8 条**合成**轨迹中 3 条符合、2 条未调用、1 条选错、1 条调用错误、1 条未确认；其余 17 个任务没有轨迹。它是评分器的对照，不是模型成绩。一般情况下，`0` 表示固定选路及本次提供的轨迹均符合，`1` 表示有不符合项，`2` 表示参数、输入或运行错误。只看退出码不能判断轨迹覆盖率。

## 1. `routing`：宿主给了什么建议

[固定任务集](../benchmarks/task-routing/cases.mjs)把任务原文、当前可见的组织工具、人工写定的预期一起保存。25 个中英文样例覆盖小改、问答、仅要方案、引用、停止/拒绝、协作来信、单次复杂工作、单人/独立批量交接、依赖和文字评审、项目迭代、本地调试及重复计算。相同原文会搭配不同的工具集合；不能把不可用的正式验收降级成成员直发。

[评估器](../benchmarks/task-routing/evaluate.mjs)通过仓库测试加载器执行 `src/task-routing.ts` 的 `taskTurn`、`classifyTask` 和 `selectTaskRoute`，调用 `src/prompts/ashub.ts` 的 `buildTaskRoutingHint`。逐行核对类别、进度、工作流或直发选择、派发与验收能力、提示实际提到的工具及迭代约束。不提供轨迹时 `trace` 为 `null`。这里不启动会话，不执行工具，不测模型服从率。压缩恢复和一次性提醒的桥接测试另见 `tests/regression-task-routing.cjs`。

## 2. `trace`：实际观察到哪些主对话工具调用

只接受一个版本为 `1` 的 JSON 文件。可从 [demo.json](../benchmarks/task-routing/demo.json) 开始，以下两条合成记录都应符合：

```json
{
  "version": 1,
  "source": "synthetic",
  "traces": [
    {"id":"discussion", "calls":[]},
    {"id":"team-loop", "calls":[
      {"name":"todolist", "update":true, "result":"ok"},
      {"name":"project_work_plan", "iteration":true, "result":"ok"}
    ]}
  ]
}
```

- 一个文件只代表一组条件下的一次测量。`source` 是输入方声明的 `synthetic`（合成）或 `recorded`（已有的、获准使用且脱敏的实际轨迹），不是来源认证。不同版本或模型分文件比较，同一 `id` 每份文件最多一次。任务、工具集合、初始无既有计划等条件须一致。不要用新任务冒充旧 `id`。
- 对一个已观察完整的主用户轮次，按发起顺序保留 `cases.mjs` 的 `names` 中全部八类组织调用，包括失败尝试。排除子代理、历史重放、说明文字、普通读写、查询计划状态等非计分事件。按调用 ID 对齐请求与回执，不要按返回顺序猜测。只记录工具名与下列标志；不交原文、路径、凭据、成员或调用 ID。未知工具名、额外字段、重复任务、无效类型、空轨迹集均拒绝。
- `result`：`ok` 正常返回、`error` 调用报错、`denied` 拒绝、`unknown` 已见调用但回执无法确认。`todolist` 另需 `update` 布尔值，提交非空进度清单为真，查询或清空为假；`project_work_plan` 另需 `iteration` 布尔值，表示是否附带迭代策略。不得根据模型文字自报填 `ok`。
- `calls:[]` 表示**确实观察到没有组织调用**。没有观察或记录残缺则省略该 `id`，在 `unobserved` 列出，不计入 `evaluated`，既不奖也不罚。比较前核对覆盖集；只评一条不能代表全量通过。

轨迹评分始终依据固定预期，而不是当前分类器返回值。预期进度时必须有清单更新；预期直发或工作流时还必须命中对应入口。项目计划是否带迭代必须匹配，派发和验收仅在已返回的正确计划入口之后、且工具可见时允许，不要求每条轨迹都已执行到验收。直答或无可用组织工具时，不做组织调用才符合。

| 状态（按优先级） | 含义 |
| --- | --- |
| `wrong_tool` | 用错入口、额外或隐藏工具、迭代形态错，或未登记就派发/验收 |
| `call_error` | 观察到调用失败，不是没调用 |
| `unconfirmed` | 用户拒绝或回执未知，应尊重拒绝、核查原回执，不触发重试 |
| `not_called` | 缺应有的入口或清单更新，包括只查询 Todo |
| `matched` | 观察到的组织调用符合上述固定条件 |

逐行保留 `missing`、`unexpected` 和 `issues`；后续成功不会抹去早先的错误。评分只判这些可观察条件，不能核验参数全文、审批权限、清单质量、成员实际工作或结案证据；合理的人工替代路径也可能需要人工复核。`modelCalls:0` 仅表示本程序没有发起模型请求。它不采集任何会话、不读取真实账号、不自动调用或重试工具。实际模型表现需另行获准的独立观测，本离线任务没有进行该实验。
