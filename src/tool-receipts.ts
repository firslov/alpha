// Receipt checks are not a tool policy. Only recognize complete, short commands;
// keep task titles for comparison only, never as part of a reminder.
type Expected = { name: string; title?: string };

function commands(query: string): Expected[] {
  const text = query.trim();
  if (!text || text.length > 240 || /[\r\n`?？]/.test(text)) return [];
  // Ignore a final output-format clause, not arbitrary trailing instructions.
  if (/[不勿禁若假或]|无需|取消|否则|除非|如果|示例|举例|解释|分析|评审|讨论|引用|条件|仅供|可以吗|同意|确认|批准|授权|征得|等待|前先|之后才能/.test(text)) return [];
  const body = text.replace(/[。！!]\s*(?:只输出|最终只返回|仅返回|仅输出)[^。！!]+[。！!]?$/, '');
  const expected: Expected[] = [];
  for (const part of body.replace(/[。.!！]$/, '').split(/[，,；;。]/)) {
    const command = part.trim().replace(/^请\s*/, '').replace(/^(?:首先|先|然后|接着|最后|再)\s*/, '');
    const match = /^(?:只|仅)?(?:调用|使用|用)\s*(?:一次\s*)?(todolist|read_files|read_file|ls|glob|grep|bash)(.*)$/.exec(command);
    if (!match) return [];
    const [, name, tail] = match;
    const detail = tail.trim();
    const read = ['read_files','read_file','ls','glob','grep'].includes(name) &&
      /^(?:同时|并行|分别)?(?:读取|搜索|查找|列出|查看)[^“”「」『』"'<>]+$/.test(detail);
    if (!detail || detail === '一次' || read) {
      expected.push({ name });
      continue;
    }
    const done = /^(?:将|把)唯一任务\s*“([^“”]{1,64})”\s*标记(?:为)?\s*done$/.exec(detail);
    if (name !== 'todolist' || !done) return [];
    const title = done[1].trim();
    if (!title) return [];
    expected.push({ name, title });
  }
  return expected;
}

export class ToolReceipts {
  private pending: Expected[];
  private received = false;
  private prepared = false;
  private warned = false;

  constructor(query: string) { this.pending = commands(query); }

  record(name: string, args: Record<string, unknown> | undefined, error: boolean): void {
    this.received = true;
    this.prepared = false;
    // An unsuccessful attempt is still a receipt. Never suggest repeating it.
    if (error) {
      const index = this.pending.findIndex(item => item.name === name);
      if (index >= 0) this.pending.splice(index, 1);
      // Never nudge another call of a failed tool, even with a separate obligation.
      if (this.pending.some(item => item.name === name)) this.warned = true;
      return;
    }
    const todos = args?.todos;
    const todo = Array.isArray(todos) && todos.length === 1 ? todos[0] : undefined;
    const index = this.pending.findIndex(item => item.name === name &&
      (item.title === undefined || (typeof todo?.title === 'string' && todo.title.trim() === item.title && todo.status === 'done')));
    if (index >= 0) this.pending.splice(index, 1);
  }

  hint(visible: ReadonlySet<string>): string {
    const names = this.pending.filter(item => visible.has(item.name)).map(item => item.name);
    this.prepared = this.received && !this.warned && names.length > 0;
    return this.prepared ? `工具回执核对：尚未收到匹配的 ${names.join('、')} 回执。仅供核对，不代表授权或必须调用；失败不重试，无法完成请如实说明。` : '';
  }

  sent(): void {
    if (this.prepared) this.warned = true;
    this.prepared = false;
  }

  missing(): string {
    return this.pending.length ? `未收到匹配的工具回执：${this.pending.map(item => item.name).join('、')}。` : '';
  }
}
