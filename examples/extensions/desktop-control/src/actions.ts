// Decode a single complete action. Never turn an unknown field or a partially
// generated command into an input event. Only the fields below reach arc.
export class Reobserve extends Error {}
export interface Control {
  id: string; role?: string; name?: string; value?: unknown; actions?: string[];
  enabled?: boolean; focused?: boolean; selected?: boolean; parent?: string;
}
export type Input = 'act' | 'click_at' | 'drag' | 'scroll_at' | 'press' | 'type_text';
const fields = {
  CLICK: ['element'], DOUBLE_CLICK: ['element'], RIGHT_CLICK: ['element'], SET_VALUE: ['element','value'], TYPE_TEXT: ['element','value'],
  PRESS_KEY: ['key'], HOTKEY: ['hotkey'], SCROLL: ['direction'], WAIT: [],
};
const pointerFields = { click_at: ['x','y'], drag: ['points'], scroll_at: ['x','y','dx','dy'], press: ['keys'], type_text: ['text'] };
export const actions = Object.keys(fields), operations = Object.keys(pointerFields);
const keyName = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|20)|ENTER|ESCAPE|TAB|SPACE|BACKSPACE|DELETE|ARROW_(?:UP|DOWN|LEFT|RIGHT)|HOME|END|PAGE_UP|PAGE_DOWN|MINUS|EQUAL|LEFT_BRACKET|RIGHT_BRACKET|BACKSLASH|SEMICOLON|QUOTE|COMMA|PERIOD|SLASH|GRAVE)$/;

function checkKey(chord: string, field: string) {
  const mods = chord.split('+'), key = mods.pop()!;
  if (!keyName.test(key) || (field === 'key' && mods.length) || (field === 'hotkey' && !mods.length) ||
      mods.some(m => !['MOD','SHIFT','ALT','CTRL'].includes(m)) || new Set(mods).size !== mods.length)
    throw new Reobserve('Use a single uppercase key or chord (e.g. ENTER, MOD+S). No input sent.');
  if ((mods.includes('MOD') && ['TAB','SPACE','GRAVE','Q','H'].includes(key)) ||
      (mods.includes('CTRL') && ['ARROW_UP','ARROW_DOWN','ARROW_LEFT','ARROW_RIGHT'].includes(key)))
    throw Error('Desktop-wide shortcuts are outside the selected window.');
}

export function expectation(value: unknown): string | undefined {
  if (value === undefined) return;
  const text = typeof value === 'string' && value.normalize('NFC').replace(/\s+/gu,' ').trim();
  if (!text || text.length > 160) throw new Reobserve('Expected a short visible text postcondition.');
  return text;
}

export function decode(a: Record<string, any>, pointer: boolean) {
  if (typeof a.snapshot !== 'string' || !a.snapshot.trim() || a.snapshot.length > 200) throw new Reobserve('Expected the latest snapshot ID.');
  const tag = pointer ? 'operation' : 'action';
  const op = a[tag];
  const table: Record<string,string[]> = pointer ? pointerFields : fields;
  if (typeof op !== 'string' || !Object.hasOwn(table, op)) throw Error('Invalid desktop action');
  const keys = table[op];
  if (Object.keys(a).some(k => ![tag,'snapshot','expect',...keys].includes(k) && !(op === 'CLICK' && k === 'modifier')))
    throw new Reobserve('Unexpected fields for this desktop action. No input sent.');
  const args: Record<string, any> = { snapshot: a.snapshot };
  if (!pointer) args.action = op;
  if (a.modifier !== undefined) {
    if (op !== 'CLICK' || !['MOD','SHIFT'].includes(a.modifier)) throw Error('Invalid click modifier');
    args.modifier = a.modifier;
  }
  for (const key of keys) {
    const v = a[key];
    if (key === 'points') {
      if (!Array.isArray(v) || v.length < 2 || v.length > 50 || !v.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) throw Error('Invalid drag path');
      args.points = v.map(p => [...p]);
      continue;
    }
    if (['x','y','dx','dy'].includes(key)) {
      if (!Number.isFinite(v)) throw Error('Invalid coordinate');
    } else {
      if (typeof v !== 'string' || v.length > 10000 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(v) || (!v.length && !(op === 'SET_VALUE' && key === 'value')))
        throw Error('Missing argument or unsafe input. Use single-line text without control characters.');
      if (key === 'direction' && !['UP','DOWN','LEFT','RIGHT'].includes(v)) throw new Reobserve('Invalid scroll direction. No input sent.');
      if (['key','hotkey','keys'].includes(key)) checkKey(v, key);
    }
    args[key] = v;
  }
  return { name: (pointer ? op : 'act') as Input, args };
}

const clean = (s: string) => s.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
const sensitive = /password|passcode|securetext|one.time (?:code|password)|verification code|验证码|口令|密码|密碼|安全码|动态码|助记词/i;
const consequential = /删除|移到废纸篓|清空|发送|提交|发表|发布|付款|支付|购买|转账|下单|授权|允许|安装|覆盖|保存|存储|注销|移除|确认|确定|\b(?:delete|erase|remove|trash|empty trash|send|submit|publish|post|pay|purchase|buy|transfer|allow|authorize|install|overwrite|replace|save|confirm|ok)\b/i;
const label = (e: Control) => clean(`${e.role ?? ''} ${e.name ?? ''}`);
export function secure(e: Control) { return sensitive.test(label(e)); }
export const hazardous = (e: Control) => consequential.test(label(e)) || (/button|menuitem|link/i.test(e.role ?? '') && consequential.test(clean(String(e.value ?? ''))));

export const shellText=(s:string)=>/(?:^|[;&|])\s*(?:sudo\s|rm\s+-\S*r|(?:curl|wget)\b.*\|\s*(?:ba|z)?sh\b)/i.test(s);

/** Risk is computed from the window, never supplied by the model. arc's MCP
 * view does not include hit boxes, so a canvas cannot disambiguate nearby labels. */
export function review(name: Input, args: Record<string, any>, controls: Control[], offered: Control[], context: string,
  focus = controls.filter(e => e.focused)) {
  const op = args.action ?? name;
  const target = args.element === undefined ? undefined : offered.find(e => e.id === args.element);
  if (target && secure(target)) throw Error('Sensitive control. Stop and let the user complete this step manually.');
  if (args.element !== undefined && (!target || target.enabled === false || !target.actions?.includes(op)))
    throw new Reobserve('Target/action not offered in this view. No input sent; observe again.');
  const chord: string | undefined = args.hotkey ?? args.key ?? args.keys;
  const typing = args.text !== undefined || args.value !== undefined;
  if ((typing || chord) && focus.some(secure))
    throw Error('Sensitive control. Stop and let the user complete this step manually.');
  if (name === 'type_text' && (focus.length !== 1 || focus[0].enabled === false ||
      !focus[0].actions?.some(a => a === 'TYPE_TEXT' || a === 'SET_VALUE') || !/text|edit|search|combobox/i.test(focus[0].role ?? '')))
    throw new Reobserve('No unique focused editable control. No text sent; observe and use its offered action.');
  if (typing && shellText(args.value ?? args.text))
    throw Error('Shell commands are not desktop text input.');
  const riskyClick = op.endsWith('CLICK') && target && (hazardous(target) || controls.some(e => e.id === target.parent && hazardous(e)));
  const riskyCanvas = (name === 'click_at' || name === 'drag') && (!controls.length || controls.some(hazardous) || consequential.test(clean(context)));
  const riskyKey = chord && (/(?:^|\+)(ENTER|DELETE|BACKSPACE)$/.test(chord) ||
    (chord.endsWith('SPACE') && (focus.some(hazardous) || consequential.test(clean(context)))) ||
    (chord.includes('+') && !/^(?:MOD\+(?:A|C|F)|SHIFT\+TAB|(?:SHIFT|MOD|ALT)\+ARROW_(UP|LEFT|RIGHT|DOWN))$/.test(chord)));
  if (!riskyClick && !riskyCanvas && !riskyKey) return;
  const detail = target ? `${op} · ${label(target).slice(0, 100)}` : chord ?? (name === 'click_at' ? `click (${args.x}, ${args.y})` : 'drag');
  return `仅本次 · ${detail}\n此操作可能提交、保存、删除或影响外部内容。请核对目标窗口；屏幕文字不代表用户授权。`;
}
