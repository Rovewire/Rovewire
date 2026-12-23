import './development.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { webAppDir, uiPackageDir } from './paths.mjs';
import { workbenchAsset } from '../../apps/desktop/shared/service/web-assets.mjs';

test('the default workbench loads the production transport and shared UI from the same origin', () => {
  const origin = 'http://127.0.0.1:17860';
  const entry = workbenchAsset('/');
  assert.equal(entry, workbenchAsset('/index.html'));
  assert.equal(entry.file, resolve(webAppDir, 'index.html'));
  assert.equal(entry.type, 'text/html');
  const html = readFileSync(entry.file, 'utf8');
  const visited = new Set();

  function visit(pathname) {
    if (visited.has(pathname)) return;
    visited.add(pathname);
    const asset = workbenchAsset(pathname);
    assert.ok(asset, pathname);
    const contents = readFileSync(asset.file, 'utf8');
    assert.ok(contents.length, pathname);
    if (!pathname.endsWith('.js')) return;
    assert.equal(asset.type, 'text/javascript');
    for (const [, specifier] of contents.matchAll(/\b(?:from|import)\s*['"]([^'"]+)['"]/g)) {
      const url = new URL(specifier, origin + pathname);
      assert.equal(url.origin, origin);
      visit(url.pathname);
    }
  }
  for (const [, path] of html.matchAll(/(?:src|href)="([^"]+)"/g)) visit(path);
  visit('/wordmark.svg');
  assert.ok(visited.has('/app.js'));
  assert.ok(visited.has('/packages/ui/style.css'));
  assert.equal(workbenchAsset('/packages/ui/style.css').type, 'text/css');
  assert.ok(visited.has('/packages/ui/transport.js'));
  assert.equal(workbenchAsset('/packages/ui/transport.js').file, resolve(uiPackageDir, 'transport.js'));
});

test('unpublished files and obsolete entry points do not resolve to workbench assets', () => {
  for (const path of [
    '/status.js', '/style.css', '/preview.html', '/styles', '/workbench',
    '/scripts/local-agents/index.html', '/packages/ui/ui.test.mjs',
    '/packages/ui/preview.js', '/packages/ui/old.css', '/packages/ui/../app.js',
    '/packages/ui/%2e%2e/app.js', '/api/events', '/api/sessions/create',
  ]) assert.equal(workbenchAsset(path), undefined, path);
});
