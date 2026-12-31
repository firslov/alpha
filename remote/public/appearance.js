// Run in <head> before the stylesheet and main application load.
(() => {
  const system = matchMedia('(prefers-color-scheme:dark)');
  function sync() {
    const dark = system.matches;
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute('content', dark ? 'black-translucent' : 'default');
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#272824' : '#f4f2ec');
  }
  sync();
  if (system.addEventListener) system.addEventListener('change', sync);
  else system.addListener?.(sync);
  window.addEventListener('pageshow', sync);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
})();
