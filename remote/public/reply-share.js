/* Local reply preview. Only the renderer receives conversation content. */
(() => {
  let closeActive;

  window.openReplyShare = function (article, question, valid = () => true) {
    closeActive?.();
    const dialog = document.createElement('dialog');
    dialog.className = 'reply-share';
    dialog.setAttribute('aria-label', '分享回复长图');
    dialog.innerHTML = `
      <header>
        <h2>分享长图</h2>
        <button type="button" class="icon-button" aria-label="关闭预览" autofocus>×</button>
      </header>
      <div class="rs-stage" tabindex="0" role="region" aria-label="长图预览">
        <div class="rs-state">
          <span role="status"></span>
          <button type="button" hidden>重新生成</button>
        </div>
      </div>
      <div class="rs-tools">
        <div class="rs-pages" role="group" aria-label="翻页">
          <button type="button" aria-label="上一页">‹</button>
          <span aria-live="polite"></span>
          <button type="button" aria-label="下一页">›</button>
        </div>
        <div class="rs-zoom" role="group" aria-label="预览缩放">
          <button type="button" aria-label="缩小">−</button>
          <button type="button" aria-label="恢复适合宽度" title="恢复适合宽度">100%</button>
          <button type="button" aria-label="放大">+</button>
        </div>
      </div>
      <div class="rs-panel">
        <div class="rs-themes" role="group" aria-label="图片主题">
          <button type="button" value="ivory">象牙</button>
          <button type="button" value="graphite">石墨</button>
          <button type="button" value="white">纯白</button>
        </div>
        <div class="rs-options">
          <label><input type="checkbox" name="question">包含提问</label>
        </div>
        <p>图片在本地生成，分享前请逐页检查个人信息、密钥等敏感内容。</p>
        <p class="rs-notice" role="status"></p>
        <div class="rs-actions">
          <button type="button">保存 PNG</button>
          <button type="button" class="primary">系统分享</button>
        </div>
      </div>`;
    const get = selector => dialog.querySelector(selector);
    const stage = get('.rs-stage'), state = get('.rs-state'), retry = get('.rs-state button');
    const themes = dialog.querySelectorAll('.rs-themes button');
    const include = get('[name=question]');
    const [prev, next] = dialog.querySelectorAll('.rs-pages button');
    const [minus, fit, plus] = dialog.querySelectorAll('.rs-zoom button');
    const [save, share] = dialog.querySelectorAll('.rs-actions button');
    const notice = get('.rs-notice');
    include.disabled = typeof question !== 'string' || !question.trim();
    include.parentElement.hidden = include.disabled;

    let theme = 'ivory', zoom = 100, index = 0, pages = [];
    let controller, image, timer, sharing = false, downloadTimer;
    function release() {
      sharing = false;
      if (!image) return;
      image.onload = image.onerror = null;
      image.remove();
      const url = image.src;
      if (downloadTimer) {
        clearTimeout(downloadTimer);
        downloadTimer = null;
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      else if (url) URL.revokeObjectURL(url);
      image = null;
    }
    function close() {
      if (closeActive !== close) return;
      closeActive = null;
      clearInterval(timer);
      window.removeEventListener('pagehide', close);
      controller?.abort();
      release();
      pages = [];
      dialog.close();
      dialog.remove();
    }
    function current() {
      if (closeActive !== close) return false;
      try {
        if (dialog.open && dialog.isConnected && article?.isConnected && valid()) return true;
      } catch { /* A disposed conversation is no longer shareable. */ }
      close();
      return false;
    }
    function controls() {
      const ready = !!image && !image.hidden;
      prev.disabled = !index;
      next.disabled = index + 1 >= pages.length;
      get('.rs-pages span').textContent = pages.length ? `${index + 1} / ${pages.length}` : '—';
      minus.disabled = !ready || zoom <= 25;
      plus.disabled = !ready || zoom >= 300;
      fit.disabled = !ready;
      fit.textContent = `${zoom}%`;
      save.disabled = !ready;
      share.disabled = !ready || sharing;
      save.textContent = pages.length > 1 ? '保存本页 PNG' : '保存 PNG';
      share.textContent = pages.length > 1 ? `分享全部 ${pages.length} 页` : '系统分享';
      for (const button of themes) button.setAttribute('aria-pressed', String(button.value === theme));
    }
    function message(text, failed = false) {
      state.hidden = false;
      get('.rs-state span').textContent = text;
      retry.hidden = !failed;
      controls();
    }
    function showPage(number) {
      if (!current() || !pages[number]) return;
      release();
      index = number;
      notice.textContent = '';
      stage.scrollTo(0, 0);
      message('正在加载预览…');
      const img = new Image();
      image = img;
      img.hidden = true;
      img.alt = `回复长图，第 ${number + 1} 页`;
      img.style.width = `${zoom}%`;
      img.onload = () => {
        if (image !== img || !current()) return;
        state.hidden = true;
        img.hidden = false;
        controls();
      };
      img.onerror = () => {
        if (image !== img || !current()) return;
        release();
        message('无法显示图片，请重新生成。', true);
      };
      stage.append(img);
      img.src = URL.createObjectURL(pages[index]);
    }
    async function render() {
      if (!current()) return;
      controller?.abort();
      controller = new AbortController();
      const {signal} = controller;
      release();
      pages = [];
      index = 0;
      notice.textContent = '';
      message('正在本地生成长图…');
      try {
        const result = await window.renderReplyPages(article, {
          theme, question: include.checked && !include.disabled ? question : '', signal
        });
        if (signal.aborted || !current()) return;
        if (!Array.isArray(result) || !result.length || !result.every(page => page instanceof Blob && page.size)) {
          throw Error('Invalid reply pages');
        }
        pages = result;
        showPage(0);
      } catch (error) {
        if (signal.aborted || !current()) return;
        release();
        pages = [];
        message(error instanceof RangeError ? '回复过长，请缩短后再分享。' : '长图生成失败，请重试。', true);
      }
    }
    function scale(value) {
      if (!current() || !image) return;
      const ratio = value / zoom;
      const top = stage.scrollTop, left = stage.scrollLeft;
      zoom = value;
      image.style.width = `${zoom}%`;
      stage.scrollTop = top * ratio;
      stage.scrollLeft = (left + stage.clientWidth / 2) * ratio - stage.clientWidth / 2;
      controls();
    }
    const filename = i => `reply-${String(i + 1).padStart(2, '0')}.png`;
    save.onclick = () => {
      if (!current() || save.disabled) return;
      const link = document.createElement('a');
      link.download = filename(index);
      link.href = image.src;
      dialog.append(link);
      try {
        // A download may start asynchronously after the preview is closed or replaced.
        clearTimeout(downloadTimer);
        downloadTimer = setTimeout(() => { downloadTimer = null; }, 50);
        link.click();
        notice.textContent = '若未下载，可长按或右键保存预览图。';
      } finally { link.remove(); }
    };
    share.onclick = async () => {
      if (!current() || share.disabled) return;
      const preview = image;
      sharing = true;
      notice.textContent = '';
      controls();
      try {
        // Keep the native share call in the activating click, without awaiting a render.
        const files = pages.map((blob, i) => new File([blob], filename(i), {type:'image/png'}));
        if (!navigator.share || !navigator.canShare?.({files})) throw Error('File sharing unavailable');
        await navigator.share({files});
      } catch (error) {
        if (image === preview && current() && error?.name !== 'AbortError') {
          notice.textContent = pages.length > 1 ? '系统分享不可用，请逐页保存 PNG 后分享。' : '系统分享不可用，请保存 PNG 后分享。';
        }
      } finally {
        if (image === preview && current()) {
          sharing = false;
          controls();
        }
      }
    };
    for (const button of themes) button.onclick = () => {
      if (button.value === theme) return;
      theme = button.value;
      render();
    };
    include.onchange = retry.onclick = render;
    prev.onclick = () => showPage(index - 1);
    next.onclick = () => showPage(index + 1);
    minus.onclick = () => scale(zoom - 25);
    plus.onclick = () => scale(zoom + 25);
    fit.onclick = () => scale(100);
    get('.icon-button').onclick = dialog.onclose = dialog.oncancel = close;
    dialog.onkeydown = dialog.onclick = event => event.stopPropagation();
    document.body.append(dialog);
    closeActive = close;
    dialog.showModal();
    window.addEventListener('pagehide', close);
    // Also invalidate a completed preview while the conversation changes behind it.
    timer = setInterval(current, 500);
    render();
  };
})();
