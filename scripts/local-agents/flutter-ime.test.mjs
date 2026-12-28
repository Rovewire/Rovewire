import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

function browser() {
  class HTMLTextAreaElement extends EventTarget {}
  class HTMLInputElement extends EventTarget {}
  const window = new EventTarget();
  const editor = new HTMLTextAreaElement();
  const received = [];
  const bootstrap = readFileSync(new URL('../../apps/web/web/flutter_bootstrap.js', import.meta.url), 'utf8');
  runInNewContext(bootstrap.replace('{{flutter_js}}', '').replace('{{flutter_build_config}}', ''), {
    window, HTMLTextAreaElement, HTMLInputElement, URL,
    document: { baseURI: 'http://localhost/' },
    _flutter: { loader: { load() {
      for (const name of ['keydown', 'keyup']) {
        window.addEventListener(name, e => received.push(e.type), true);
      }
    } } },
  });
  function key(type, fields = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), { code: 'Enter', ...fields });
    Object.defineProperty(event, 'target', { value: editor });
    assert.ok(window.dispatchEvent(event), 'the browser must retain native input handling');
  }
  return { window, received, key };
}

test('IME confirmation and its release stay out of the Flutter shortcut handler', () => {
  for (const code of ['Enter', 'NumpadEnter']) {
    for (const signal of [{ isComposing: true }, { keyCode: 229 }]) {
      const { key, received } = browser();
      key('keydown', { code, ...signal });
      key('keydown', { code, repeat: true });
      key('keyup', { code });
      assert.deepEqual(received, []);
      key('keydown', { code });
      key('keyup', { code });
      assert.deepEqual(received, ['keydown', 'keyup']);
    }
  }
});

test('a missed key release or blur cannot swallow the next Enter', () => {
  const { window, key, received } = browser();
  key('keydown', { isComposing: true });
  key('keydown', { shiftKey: true });
  key('keyup');
  key('keydown', { isComposing: true });
  window.dispatchEvent(new Event('blur'));
  key('keydown', { ctrlKey: true });
  key('keyup');
  assert.deepEqual(received, ['keydown', 'keyup', 'keydown', 'keyup']);
});
