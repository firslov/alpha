const CACHE = 'alpha-mobile-shell-v189';
const files = ['./appearance.js', './reply-share-render.js', './reply-share.js', './reply-share.css', './archive-history.js', './conversation-history.js', './composer-pcm.js', './composer-pcm-worklet.js', './composer-media.js', './composer-media.css', './plugin-resource-view.js', './math.js', './artifact-images.js', './katex/katex.min.js', './katex/katex.min.css', './katex/fonts/KaTeX_AMS-Regular.woff2', './katex/fonts/KaTeX_Caligraphic-Bold.woff2', './katex/fonts/KaTeX_Caligraphic-Regular.woff2', './katex/fonts/KaTeX_Fraktur-Bold.woff2', './katex/fonts/KaTeX_Fraktur-Regular.woff2', './katex/fonts/KaTeX_Main-Bold.woff2', './katex/fonts/KaTeX_Main-BoldItalic.woff2', './katex/fonts/KaTeX_Main-Italic.woff2', './katex/fonts/KaTeX_Main-Regular.woff2', './katex/fonts/KaTeX_Math-BoldItalic.woff2', './katex/fonts/KaTeX_Math-Italic.woff2', './katex/fonts/KaTeX_SansSerif-Bold.woff2', './katex/fonts/KaTeX_SansSerif-Italic.woff2', './katex/fonts/KaTeX_SansSerif-Regular.woff2', './katex/fonts/KaTeX_Script-Regular.woff2', './katex/fonts/KaTeX_Size1-Regular.woff2', './katex/fonts/KaTeX_Size2-Regular.woff2', './katex/fonts/KaTeX_Size3-Regular.woff2', './katex/fonts/KaTeX_Size4-Regular.woff2', './katex/fonts/KaTeX_Typewriter-Regular.woff2', './image-resources.js', './image-resources.css', './', './style.css', './conversation-scrollbar.css', './conversation-scrollbar.js', './app.js', './file-preview.js', './file-preview-renderers.js', './file-preview.css', './conversation-presentation.js', './approval-preview.js', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './manifest.webmanifest', './marked.min.js', './markdown-compat.js', './dompurify.min.js'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(files))));
// Retire both previous shell names on upgrade; leave other stores intact.
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys => Promise.all(keys
  .filter(k => k !== CACHE && (k.startsWith('alpha-mobile-shell-') || k.startsWith('ashub-mobile-shell-') || k === 'alpah-mobile-shell-v138'))
  .map(k => caches.delete(k))))));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url), base = new URL(self.registration.scope);
  if (e.request.method !== 'GET' || u.origin !== base.origin || !files.some(f => new URL(f, base).pathname === u.pathname)) return;
  if (u.search && (u.pathname === base.pathname || u.search !== `?v=${CACHE.split('-v').pop()}`)) return;
  const key = u.search ? u.origin + u.pathname : e.request;
  const cached = () => caches.match(key, { cacheName: CACHE });
  // A gateway outage can return an HTTP error rather than reject fetch.
  // Never substitute cached content for denials, missing files or API calls.
  e.respondWith(fetch(e.request).then(async response => {
    if (response.status < 500) return response;
    return (await cached().catch(() => undefined)) ?? response;
  }, cached));
});
