// Pixels never come from a desktop window, a renderer-supplied URL or a model-supplied page ID.
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { hash } = require('./browser-files.cjs');
const { resolveTarget } = require('./browser-dom.cjs');
const { canvasGesture } = require('./browser-canvas.cjs');

function resetVision(page, enabled = !!page.vision) {
  page.vision?.controller.abort();
  page.vision = enabled ? { controller: new AbortController() } : null;
}
const stale = () => Error('Screenshot expired or page changed. Take a new browser_screenshot. Do not replay input.');
const integer = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
function rectangle(r) {
  if (!r || !integer(r.x, 0, 32767) || !integer(r.y, 0, 32767) ||
      !integer(r.width, 1, 32768) || !integer(r.height, 1, 32768)) throw Error('Expected a positive rectangle in viewport CSS pixels.');
  return { x:r.x, y:r.y, width:r.width, height:r.height };
}
function options(request, previous) {
  const { region, ref, scale, masks, reuse, ifChanged, waitMs } = request;
  if ((ifChanged !== undefined && typeof ifChanged !== 'boolean') ||
      (waitMs !== undefined && (!ifChanged || !integer(waitMs, 0, 1000)))) throw Error('waitMs requires ifChanged and a limit of 0–1000 ms.');
  if (reuse !== undefined && typeof reuse !== 'boolean') throw Error('Invalid reuse option.');
  if (reuse) {
    if (!previous || [region, ref, scale, masks].some(v => v !== undefined)) throw Error('Reuse requires a previous frame and no new crop, scale or masks.');
    return previous.options;
  }
  if (ref !== undefined && (typeof ref !== 'string' || !ref.trim() || ref.length > 64 || region !== undefined)) throw Error('Use one observed ref or one rectangle.');
  if (scale !== undefined && !integer(scale, 1, 4)) throw Error('Scale must be 1–4.');
  if (masks !== undefined && (!Array.isArray(masks) || masks.length > 16)) throw Error('Expected up to 16 masks.');
  return { region: region === undefined ? undefined : rectangle(region), ref, scale: scale ?? 1, masks: Array.from(masks ?? [], rectangle) };
}

// Fixed code in the main frame's isolated world. No values, URLs or page script cross this boundary.
function inspectViewport() {
  if (window !== top || visualViewport.scale !== 1 || visualViewport.offsetLeft || visualViewport.offsetTop) return null;
  const { width, height } = visualViewport;
  let state = globalThis.__alphaVision;
  if (!state) {
    state = { version: 0, observer: new MutationObserver(() => state.version++) };
    state.observer.observe(document, { subtree:true, attributes:true, characterData:true, childList:true });
    globalThis.__alphaVision = state;
  }
  const masks = [];
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (!Element.prototype.matches.call(el, 'input:not([type=button i]):not([type=submit i]):not([type=reset i]),textarea,select,[contenteditable]:not([contenteditable=false i]),[role=textbox],iframe,frame,object,embed,[data-private]')) continue;
      for (const r of el.getClientRects()) {
        if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
        if (masks.length >= 128) return null;
        masks.push({ x:r.x-2, y:r.y-2, width:r.width+4, height:r.height+4 });
      }
    }
  }
  if (state.observer.takeRecords().length) state.version++;
  return { width:innerWidth, height:innerHeight, dpr:devicePixelRatio, visibleWidth:width, visibleHeight:height,
    scrollX, scrollY, masks, version:state.version };
}

// Bound reads individually. A cancelled or timed-out Chromium reply cannot publish a frame or send input.
async function read(ctx, fn) {
  ctx.check();
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(3500)]);
  let reject;
  const interrupted = new Promise((_, fail) => { reject = () => fail(signal.reason); });
  signal.addEventListener('abort', reject, {once:true});
  try {
    const result = await Promise.race([interrupted, fn()]);
    ctx.check();
    return result;
  } finally { signal.removeEventListener('abort', reject); }
}
async function world(ctx) {
  const { frameTree } = await read(ctx, () => ctx.page.command('Page.getFrameTree'));
  const { executionContextId } = await read(ctx, () => ctx.page.command('Page.createIsolatedWorld', {
    frameId:frameTree.frame.id, worldName:'alpha browser vision',
  }));
  return executionContextId;
}
async function inspect(ctx, executionContextId) {
  const result = await read(ctx, () => ctx.page.command('Runtime.callFunctionOn', {
    executionContextId, functionDeclaration:inspectViewport.toString(), returnByValue:true, timeout:1000,
  }));
  const v = result.result?.value;
  if (result.exceptionDetails || !v || !v.width || !v.height || !v.dpr || v.width*v.height*v.dpr**2 > 16_800_000)
    throw Error('Cannot safely inspect this viewport. Reset pinch zoom, or use a smaller pane.');
  return v;
}
async function cropBounds(ctx, target, viewport, opts) {
  if (target) {
    const box = await read(ctx, () => target.call('bounds'));
    if (box.blocked) throw Error(box.blocked);
    const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
    const right = Math.min(viewport.width, Math.ceil(box.x + box.width));
    const bottom = Math.min(viewport.height, Math.ceil(box.y + box.height));
    if (right <= x || bottom <= y) throw Error('Element is outside the visible viewport.');
    return rectangle({ x, y, width:right-x, height:bottom-y });
  }
  return opts.region ?? { x:0, y:0, width:viewport.width, height:viewport.height };
}

async function capture(ctx, opts, target, attempt = 0) {
  const id = await world(ctx);
  const before = await inspect(ctx, id);
  const region = await cropBounds(ctx, target, before, opts);
  for (const r of [region, ...opts.masks]) {
    if (r.x+r.width > before.width || r.y+r.height > before.height)
      throw Error(`Rectangle outside viewport (${before.width}×${before.height} CSS pixels).`);
  }
  const image = await read(ctx, () => ctx.page.contents.capturePage());
  // On first mount Blink can report layout before the compositor has a surface.
  // Only retry an empty read; re-measure masks/geometry, never repeat an input.
  if (image.isEmpty() && attempt < 4) {
    await delay(30*(attempt+1), undefined, {signal:ctx.signal});
    return capture(ctx, opts, target, attempt+1);
  }
  const after = await inspect(ctx, id);
  const area = await cropBounds(ctx, target, after, opts);
  // Ignore unrelated DOM updates while reading live prices; never accept moving masks or a moving crop.
  const layout = v => JSON.stringify({ ...v, version:undefined });
  if (layout(before) !== layout(after) || JSON.stringify(region) !== JSON.stringify(area)) throw stale();
  const scaleFactor = Math.max(...image.getScaleFactors());
  const { width, height } = image.getSize(scaleFactor);
  if (image.isEmpty() || !width || !height || width*height > 16_800_000 ||
      Math.abs(width - after.width*after.dpr) > after.dpr+1 || Math.abs(height - after.height*after.dpr) > after.dpr+1)
    throw Error(`Capture geometry changed (${width}x${height} vs ${after.width}x${after.height} at ${after.dpr}x). Wait for a stable visible pane.`);
  const raw = image.toBitmap({ scaleFactor });
  if (raw.length !== width*height*4) throw Error('Unexpected browser bitmap.');
  const stamp = JSON.stringify([ctx.page.revision, id, after, width, height, hash(raw)]);
  return { id, viewport:after, region, width, height, raw, stamp, stable: before.version === after.version };
}

function render(nativeImage, frame, opts) {
  const { raw, width, height, viewport:v, region:r } = frame;
  const sx = width / v.width, sy = height / v.height;
  // Round masks outwards and apply before any filtering. Never ship the unmasked source.
  for (const m of [...v.masks, ...opts.masks]) {
    const l = Math.max(0, Math.floor(m.x*sx)-2), t = Math.max(0, Math.floor(m.y*sy)-2);
    const right = Math.min(width, Math.ceil((m.x+m.width)*sx)+2), bottom = Math.min(height, Math.ceil((m.y+m.height)*sy)+2);
    for (let y=t; y<bottom; y++) raw.fill(0xff, (y*width+l)*4, (y*width+right)*4);
  }
  const x = Math.round(r.x*sx), y = Math.round(r.y*sy);
  const w = Math.round((r.x+r.width)*sx)-x, h = Math.round((r.y+r.height)*sy)-y;
  if (w <= 0 || h <= 0) throw Error('Crop is too small.');
  const crop = Buffer.allocUnsafe(w*h*4);
  for (let row=0; row<h; row++) {
    const offset = ((y+row)*width+x)*4;
    raw.copy(crop, row*w*4, offset, offset+w*4);
  }
  const pixels = nativeImage.createFromBitmap(crop, {width:w, height:h});
  const edge = opts.scale > 1 ? 2560 : 1568;
  let scale = Math.min(opts.scale, edge/Math.max(r.width,r.height), Math.sqrt(4_000_000/(r.width*r.height)));
  for (;;) {
    const size = { width: Math.max(1, Math.round(r.width*scale)), height: Math.max(1, Math.round(r.height*scale)) };
    const png = (w === size.width && h === size.height ? pixels : pixels.resize({...size, quality:'best'})).toPNG();
    if (!png.length) throw Error('Empty browser capture.');
    if (png.length <= 5*1024*1024) return { png, ...size };
    scale *= 0.75;
  }
}

async function screenshot(ctx, request) {
  const state = ctx.page.vision, prev = state.last;
  const opts = options(request, prev);
  const wait = request.waitMs ?? 0;
  let target;
  if (opts.ref) {
    const lookup = resolveTarget(ctx.page, opts.ref, ctx.check, ctx.signal);
    try { target = await read(ctx, () => lookup); }
    catch (error) {
      // Chromium can still hand back an object handle after the caller cancelled.
      void lookup.then(late => late.release(), () => {});
      throw error;
    }
  }
  try {
    const deadline = performance.now()+wait;
    for (let i=0; ; i++) {
      const frame = await capture(ctx, opts, target);
      const { png, width, height } = render(ctx.nativeImage, frame, opts);
      const { region, viewport:v, stamp } = frame;
      const digest = hash(png);
      const key = JSON.stringify([opts,region,v.width,v.height,digest]);
      ctx.check();
      if (!request.ifChanged || key !== prev?.key) {
        const meta = { snapshot:randomUUID(), revision:ctx.page.revision, capturedAt:new Date().toISOString(),
          viewport:{width:v.width,height:v.height}, region, width, height, masks:v.masks.length+opts.masks.length };
        state.last = { meta, options:opts, key, stamp, png, digest, spent:!frame.stable };
        return { meta, png:png.toString('base64') };
      }
      if (stamp !== prev.stamp || !frame.stable) prev.spent = true;
      const left = deadline-performance.now();
      if (i >= 3 || left <= 0) return { status:'unchanged', ...(prev.spent ? {} : {snapshot:prev.meta.snapshot}) };
      await delay(Math.ceil(left/(3-i)), undefined, {signal:ctx.signal});
    }
  } finally { target?.release(); }
}

async function save(ctx, frame) {
  if (!ctx.cwd || !path.isAbsolute(ctx.cwd)) throw Error('This conversation has no local working directory.');
  const root = fs.realpathSync(ctx.cwd), stat = fs.statSync(root);
  const file = path.join(root, `browser-${frame.meta.snapshot}.png`);
  await ctx.approve('保存已遮挡的网页截图 / Save masked screenshot', [
    ['站点 / Origin',ctx.page.origin], ['截图 / Frame', JSON.stringify(frame.meta)],
    ['文件 / File',file], ['Bytes',frame.png.length], ['SHA-256',frame.digest],
  ]);
  ctx.check();
  const current = fs.statSync(root);
  if (fs.realpathSync(ctx.cwd) !== root || stat.dev !== current.dev || stat.ino !== current.ino) throw Error('Workspace changed.');
  fs.writeFileSync(file, frame.png, {flag:'wx',mode:0o600});
  return { status:'saved', path:file, sha256:frame.digest, ...frame.meta };
}

async function runVision(ctx, request) {
  ctx.check();
  const last = ctx.page.vision.last;
  if (request.op === 'screenshot') {
    if (Object.keys(request).some(k => !['op','region','ref','scale','masks','reuse','ifChanged','waitMs'].includes(k)))
      throw Error('Unexpected screenshot option. Capture is read-only.');
    return screenshot(ctx, request);
  }
  if (!last || request.snapshot !== last.meta.snapshot) throw stale();
  if (request.op === 'saveScreenshot') return save(ctx, last);
  if (request.op !== 'pointer' || last.spent) throw stale();
  last.spent = true;
  return canvasGesture(ctx, request, last, async () => {
    const frame = await capture(ctx, {region:last.meta.region, masks:last.options.masks});
    if (!frame.stable || frame.stamp !== last.stamp) throw stale();
    return {id:frame.id, viewport:frame.viewport};
  });
}
module.exports = { runVision, resetVision };
