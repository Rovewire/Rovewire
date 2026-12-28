// The engine handles keydown before the editor gets its composing range.
// Keep IME confirmation with the browser, including the release after commit.
(() => {
  const confirming = new Set();
  window.addEventListener('keydown', event => {
    const code = event.code || event.key;
    if (code !== 'Enter' && code !== 'NumpadEnter') return;
    if (!event.repeat) confirming.delete(code);
    if ((event.isComposing || event.keyCode === 229) &&
        (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) {
      confirming.add(code);
    }
    if (confirming.has(code)) event.stopImmediatePropagation();
  }, true);
  window.addEventListener('keyup', event => {
    if (confirming.delete(event.code || event.key)) event.stopImmediatePropagation();
  }, true);
  window.addEventListener('blur', () => confirming.clear());
})();

{{flutter_js}}
{{flutter_build_config}}

_flutter.loader.load({
  config: {
    canvasKitBaseUrl: "canvaskit/",
    fontFallbackBaseUrl: new URL("assets/fonts/", document.baseURI).href
  }
});
