const test = require('node:test');
const assert = require('node:assert/strict');
const { env } = require('./harness.cjs');

test('alpha prompt describes the unified conversation surface without shared mutation', () => {
  const { ASHUB_IDENTITY, ASHUB_ACTION_SCOPE, buildAshubFrontendPrompt } = env().load('src/prompts/ashub.ts');
  const chat = buildAshubFrontendPrompt();
  assert.match(ASHUB_IDENTITY, /^你是 alpha 中的 AI 助手/);
  assert.match(chat, /桌面客户端或浏览器/);
  assert.match(chat, /当前是 alpha 的会话界面/);
  assert.equal(buildAshubFrontendPrompt(), chat);
  const limited = buildAshubFrontendPrompt(new Set());
  assert.doesNotMatch(limited, /定向回归|隔离判断/);
  assert.match(limited, /不是新授权/);
  assert.match(limited, /不自动回信/);
  assert.ok(chat.length < 1600, 'keep the stable frontend compact');
  assert.equal(buildAshubFrontendPrompt(new Set(['read_file','explore'])),
    buildAshubFrontendPrompt(new Set(['explore','read_file','project_work_plan'])));
  assert.match(chat, /优先复用或扩展[\s\S]*定向回归[\s\S]*不机械重复全量/);
  assert.match(chat, /用例身份、失败原因和输入版本[\s\S]*同数或同错不证明是假红/);
  assert.match(chat, /未决失败不自动放行，未运行不算通过/);
  assert.match(chat, /最终回复在保留重要信息的前提下尽量精炼/);
  assert.match(chat, /用户指定的篇幅、格式和深度优先/);
  assert.match(ASHUB_ACTION_SCOPE, /明确的创建、修改、修复或交付请求/);
  assert.match(ASHUB_ACTION_SCOPE, /实际工具权限、审批结果与用户设置始终有效/);
});
