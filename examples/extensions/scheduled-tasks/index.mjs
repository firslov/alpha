const invoke = 'ashub:resource:invoke';
const properties = {
    title: { type: 'string', minLength: 1, maxLength: 120, description: '便于识别的任务名称。' },
    message: { type: 'string', minLength: 1, maxLength: 8000, description: '届时投递到当前对话的任务内容，不要再次要求创建计划。可用 {{scheduled_date}}、{{scheduled_time}}、{{triggered_time}}。' },
    cadence: { type: 'string', enum: ['once', 'daily', 'weekdays', 'weekly', 'interval'] },
    onceAt: { type: 'string', description: '仅 once 必填，未来的本地日期和时间 YYYY-MM-DD HH:mm。' },
    time: { type: 'string', description: 'daily、weekdays（周一至周五）、weekly 必填，24 小时制 HH:mm。' },
    weekday: { type: 'integer', minimum: 0, maximum: 6, description: '仅 weekly 必填。0 为星期日，1 为星期一，依此类推。' },
    intervalMinutes: { type: 'integer', minimum: 5, maximum: 10080, description: '仅 interval 必填，从创建起每隔指定分钟数执行。' },
    timezone: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai。省略使用当前系统时区。' },
    until: { type: 'string', description: '可选截止时间（不含），本地 YYYY-MM-DD HH:mm。' },
    missed: { type: 'string', enum: ['skip', 'catchup'], description: '默认跳过；仅用户要求时在期限内补最近一次。' },
    graceMinutes: { type: 'integer', minimum: 1, maximum: 1440, description: '允许延迟分钟数，含排队，默认 30。' },
};
const timing = { once: ['onceAt'], daily: ['time'], weekdays: ['time'], weekly: ['time', 'weekday'], interval: ['intervalMinutes'] };

function createValues(input) {
    if (!input || !Object.hasOwn(timing, input.cadence) || Object.keys(input).some(k => !Object.hasOwn(properties, k)))
        throw Error('仅可为当前对话新建定时任务，请检查时间规则和参数');
    const values = {};
    for (const [key, field] of Object.entries(properties)) {
        if (!Object.hasOwn(input, key)) continue;
        const value = input[key];
        if (field.type === 'integer' ? !Number.isInteger(value) || value < field.minimum || value > field.maximum
            : typeof value !== 'string' || !value.trim() || value.length > field.maxLength || (field.enum && !field.enum.includes(value)))
            throw Error(`无效参数：${key}`);
        values[key] = typeof value === 'string' ? value.trim() : value;
    }
    const fields = timing[values.cadence];
    if (!values.title || !values.message || !fields || ['time', 'onceAt', 'weekday', 'intervalMinutes'].some(k => fields.includes(k) !== Object.hasOwn(values, k)))
        throw Error('请填写任务名称、内容和对应时间规则所需的字段，不要混用多种时间规则');
    values.timezone ??= Intl.DateTimeFormat().resolvedOptions().timeZone;
    return values;
}

export default function activate(ctx) {
    if (!ctx.agent || !ctx.list().includes(invoke)) return;
    const pending = new Set();
    ctx.agent.registerTool({
        name: 'scheduled_task_create',
        description: '仅在用户明确要求时，为当前对话创建单次或周期任务；不会立即执行。时间或重复规则不明确先询问。由宿主按插件设置授权；拒绝或结果不明不得自动重试。',
        readOnly: false, modifiesFiles: false,
        input_schema: { type: 'object', properties, required: ['title', 'message', 'cadence'], additionalProperties: false },
        async execute(args, _onChunk, execution) {
            try {
                const signal = execution?.signal;
                signal?.throwIfAborted();
                if (!ctx.list().includes(invoke)) throw Error('当前对话无法创建定时任务');
                const values = createValues(args), key = JSON.stringify(values);
                if (pending.has(key)) throw Error('同一任务正在申请创建，请等待原请求');
                pending.add(key);
                try {
                    const result = await ctx.call(invoke, { resource: 'tasks', action: 'save', values, signal });
                    if (result?.created !== true) throw Error('创建未确认，请在定时任务面板核对，不要自动重试');
                    return { content: JSON.stringify({ created: true, title: values.title, timezone: values.timezone }), exitCode: 0 };
                } finally { pending.delete(key); }
            } catch (error) {
                return { content: String(error), exitCode: 1, isError: true };
            }
        },
    });
}
