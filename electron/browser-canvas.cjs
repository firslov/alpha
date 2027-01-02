// No general-purpose coordinate input. Keep every event pinned to one canvas in
// the inspected main document, even if a handler moves it or opens a dialog.
function gesture(action, points, deltaX, deltaY, version, commit) {
  const state = globalThis.__alphaVision;
  if (!state || state.version !== version || state.observer.takeRecords().length) return 'changed';
  const hit = ([x,y]) => {
    let node = document.elementFromPoint(x, y);
    while (node?.shadowRoot) {
      const inner = node.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === node) break;
      node = inner;
    }
    return node;
  };
  const canvas = hit(points[0]);
  if (!(canvas instanceof HTMLCanvasElement) || window !== top) return 'unsupported';
  const unsafe = 'form,button,a,input,label,select,textarea,summary,[contenteditable],[inert],[aria-disabled=true],[role]:not([role=img]):not([role=presentation]):not([role=none]):not([role=application]):not([role=main]):not([role=region])';
  for (let el=canvas; el; el=el.assignedSlot || el.parentElement || el.getRootNode().host) {
    if (el.matches(unsafe)) return 'unsupported';
  }
  if (points.some(p => hit(p) !== canvas)) return 'unsupported';
  if (!commit) { state.target = canvas; return 'ready'; }
  if (canvas !== state.target) return 'changed';
  state.target = null;
  const emit = (type, point, buttons=0, detail=0) => {
    if (!canvas.isConnected || hit(point) !== canvas) throw Error('Canvas moved.');
    const Ctor = type === 'wheel' ? WheelEvent : type.startsWith('pointer') ? PointerEvent : MouseEvent;
    const init = { bubbles:true, composed:true, cancelable:true, view:window, clientX:point[0], clientY:point[1],
      pointerId:1, pointerType:'mouse', isPrimary:true, button:action === 'right_click' ? 2 : 0, buttons, detail, deltaX, deltaY };
    return canvas.dispatchEvent(new Ctor(type, init));
  };
  const start = points[0];
  const move = (p, buttons, mouse = true) => {
    emit('pointermove', p, buttons);
    if (mouse) emit('mousemove', p, buttons);
  };
  if (action === 'hover') move(start, 0);
  else if (action === 'wheel') emit('wheel', start);
  else {
    const buttons = action === 'right_click' ? 2 : 1;
    const end = points.at(-1);
    for (let count=1; count <= (action === 'double_click' ? 2 : 1); count++) {
      const mouse = emit('pointerdown', start, buttons);
      if (mouse) emit('mousedown', start, buttons, count);
      for (const p of points.slice(1)) move(p, buttons, mouse);
      emit('pointerup', end);
      if (mouse) emit('mouseup', end, 0, count);
      if (action !== 'drag') emit(action === 'right_click' ? 'contextmenu' : 'click', end, 0, count);
    }
    if (action === 'double_click') emit('dblclick', end, 0, 2);
  }
  return 'dispatched';
}

async function canvasGesture(ctx, request, frame, validate) {
  const { action, x, y, endX, endY, deltaX=0, deltaY=0 } = request;
  const { width, height, region, snapshot } = frame.meta;
  const valid = (a,b) => Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= 0 && a < width && b < height;
  const wheel = action === 'wheel', drag = action === 'drag';
  if (!['hover','click','double_click','right_click','drag','wheel'].includes(action) || !valid(x,y) ||
      (drag ? !valid(endX,endY) || (x === endX && y === endY) : endX !== undefined || endY !== undefined) ||
      (wheel ? ![deltaX,deltaY].every(d => Number.isInteger(d) && Math.abs(d) <= 1200) || !(deltaX || deltaY)
        : request.deltaX !== undefined || request.deltaY !== undefined)) throw Error('Invalid canvas gesture or pixel coordinates.');
  const point = (a,b) => [region.x+(a+0.5)*region.width/width, region.y+(b+0.5)*region.height/height];
  const points = drag ? Array.from({length:13}, (_,i) => point(x+(endX-x)*i/12, y+(endY-y)*i/12)) : [point(x,y)];
  const run = async commit => {
    const { id, viewport } = await validate();
    const masks = [...viewport.masks, ...frame.options.masks];
    if (points.some(([a,b]) => masks.some(r => a >= r.x-3 && b >= r.y-3 && a < r.x+r.width+3 && b < r.y+r.height+3)))
      throw Error('Masked pixels are not a target.');
    ctx.check();
    // A handler can mutate the page before the gesture finishes or its
    // acknowledgement arrives. Do not leave old controls live in either case.
    if (commit) ctx.page.refs.clear();
    let response;
    try {
      response = await ctx.page.command('Runtime.callFunctionOn', {
        executionContextId:id, functionDeclaration:gesture.toString(), returnByValue:true, timeout:1500,
        arguments:[action,points,deltaX,deltaY,viewport.version,commit].map(value => ({value})),
      });
      if (response.exceptionDetails) throw Error();
      ctx.check();
    } catch {
      throw Error(commit ? 'Could not confirm action: canvas gesture interrupted. Inspect the page. Do not replay.' : 'Canvas unavailable.');
    }
    if (response.result?.value !== (commit ? 'dispatched' : 'ready'))
      throw Error('Target changed or not an unobstructed canvas. Inspect again. Use observed controls for ordinary actions.');
  };
  await run(false);
  await ctx.approve('网页画布操作 / Canvas gesture', [
    ['站点 / Origin',ctx.page.origin], ['操作 / Action',action],
    ['图像坐标 / Image pixels', `${x},${y}${drag ? ` → ${endX},${endY}` : ''}${wheel ? ` Δ${deltaX},${deltaY}` : ''}`],
    ['截图 / Frame', JSON.stringify(frame.meta)], ['注意 / Notice','画布操作可能改变网页状态，请核对位置和影响。Check position and consequences before approving.'],
  ]);
  // Restore just the non-actionable crop after a confirmed dispatch.
  // resolveTarget rechecks its original node, AX state and live bounds.
  const ref = frame.options.ref, crop = ctx.page.refs.get(ref);
  await run(true);
  if (crop?.screenshotOnly) ctx.page.refs.set(ref, crop);
  return {status:'dispatched', snapshot, action, verified:false};
}
module.exports = { canvasGesture };
