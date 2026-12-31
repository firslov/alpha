import './reply-share-render.js';

// The dialog owns the canvas result and releases it when the source disappears.
export function preview(reply, zh) {
  const dialog = document.createElement('dialog');
  dialog.className = 'reply-preview';
  dialog.setAttribute('aria-labelledby', 'reply-preview-title');
  dialog.innerHTML = `<header><strong id="reply-preview-title">${zh ? '分享长图' : 'Share as image'}</strong><button type="button" aria-label="${zh ? '关闭' : 'Close'}" autofocus>×</button></header>
    <div class="reply-paper" tabindex="0"><span role="status">${zh ? '正在生成…' : 'Rendering…'}</span></div>
    <footer hidden><div><button type="button" aria-label="${zh ? '上一页' : 'Previous page'}">‹</button><span aria-live="polite"></span><button type="button" aria-label="${zh ? '下一页' : 'Next page'}">›</button></div>
    <span role="status"></span><button type="button">${zh ? '复制图片' : 'Copy image'}</button><a download>${zh ? '保存 PNG' : 'Save PNG'}</a></footer>`;
  const [close, prev, next, copy] = dialog.querySelectorAll('button');
  const paper = dialog.querySelector('.reply-paper');
  const footer = dialog.querySelector('footer');
  const save = footer.querySelector('a');
  const feedback = footer.querySelector('[role=status]');
  const controller = new AbortController();
  const owner = reply.closest('session-view');
  const watch = new MutationObserver(() => {
    if (!reply.isConnected || reply.closest('[hidden]')) dialog.close();
  });
  let url, page = 0;
  function release() {
    if (url) URL.revokeObjectURL(url);
    url = null;
  }
  close.onclick = () => dialog.close();
  dialog.onclose = () => { controller.abort(); watch.disconnect(); release(); dialog.remove(); };
  document.body.append(dialog);
  dialog.showModal();
  watch.observe(owner || reply, {attributes:true, attributeFilter:['hidden']});
  watch.observe(document.body, {childList:true, subtree:true});
  const theme = document.documentElement.dataset.theme === 'dark' ? 'graphite' : 'ivory';
  window.renderReplyPages(reply, {theme, signal:controller.signal}).then(pages => {
    if (!dialog.open) return;
    const img = new Image();
    img.alt = zh ? '回复长图预览' : 'Reply preview';
    paper.replaceChildren(img);
    footer.hidden = false;
    prev.parentElement.hidden = pages.length === 1;
    copy.hidden = !navigator.clipboard?.write || !window.ClipboardItem;
    let copyVersion = 0;
    const show = i => {
      ++copyVersion; // Returning to the same page must not revive an earlier copy.
      release();
      page = i;
      prev.disabled = i === 0;
      next.disabled = i === pages.length - 1;
      prev.nextElementSibling.textContent = `${i+1} / ${pages.length}`;
      feedback.textContent = '';
      url = URL.createObjectURL(pages[i]);
      save.download = `alpha-${i+1}.png`;
      save.href = img.src = url;
      paper.scrollTop = 0;
    };
    prev.onclick = () => show(page - 1);
    next.onclick = () => show(page + 1);
    copy.onclick = async () => {
      const version = ++copyVersion;
      let message;
      try {
        await navigator.clipboard.write([new ClipboardItem({'image/png':pages[page]})]);
        message = zh ? '已复制' : 'Copied';
      } catch {
        message = zh ? '请保存 PNG' : 'Save PNG instead';
      }
      if (dialog.open && version === copyVersion) feedback.textContent = message;
    };
    show(0);
  }).catch(error => {
    if (dialog.open) paper.firstElementChild.textContent = zh ? '生成失败：' + error.message : 'Could not render this reply.';
  });
}
