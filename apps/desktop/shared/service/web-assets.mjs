import { resolve } from 'node:path';
import { layout } from './layout.mjs';
import { readFileSync } from 'node:fs';

const { webAppDir, uiPackageDir, brandDir } = layout;
const index = { file: resolve(webAppDir, 'index.html'), type: 'text/html' };

// Only publish the workbench entry and its dependency graph. Files placed next
// to a shared module (tests, prototypes, backups) must never become routes.
const assets = new Map([
  ['/', index],
  ['/index.html', index],
  ['/app.js', { file: resolve(webAppDir, 'app.js'), type: 'text/javascript' }],
  ['/favicon.svg', { file: brandDir ? resolve(brandDir, 'app-icon-dark.svg') : resolve(webAppDir, 'favicon.svg'), type: 'image/svg+xml' }],
  ['/wordmark.svg', { file: brandDir ? resolve(brandDir, 'horizontal-black.svg') : resolve(webAppDir, 'wordmark.svg'), type: 'image/svg+xml' }],
]);

for (const name of ['settings', 'sidebar', 'style', 'workbench', 'interactions', 'work-panel', 'workspace-tree']) {
  const file = resolve(uiPackageDir, name + '.css');
  assets.set('/packages/ui/' + name + '.css', { file, type: 'text/css' });
}

for (const name of [
  'accepted-message', 'agent-connections', 'attachments', 'background-tasks', 'catalog-pages', 'change-reader',
  'composer-candidates', 'composer-field',
  'context-index', 'context-view', 'conversation-header', 'conversation-view',
  'diagnostics-drawer', 'dom', 'execution-mode', 'icons', 'interaction-form', 'interaction-options', 'interaction-view',
  'markdown', 'message-recovery',
  'session-actions', 'session-controls', 'session-launcher', 'session-readback', 'session-recovery', 'session-refresh',
  'session-settings', 'session-stream',
  'settings-appearance', 'settings-page', 'settings-pairing', 'settings-view',
  'sidebar-list', 'sidebar-model', 'sidebar-view', 'state', 'theme', 'timeline-model', 'timeline-view', 'transport',
  'workbench', 'workbench-layout', 'workbench-navigation', 'work-panel', 'workspace-tree', 'workspace-view',
]) {
  const file = resolve(uiPackageDir, name + '.js');
  assets.set('/packages/ui/' + name + '.js', { file, type: 'text/javascript' });
}

export function workbenchAsset(pathname) {
  return assets.get(pathname);
}

export function loadAssets() {
  for (const asset of new Set(assets.values())) {
    asset.bytes = readFileSync(asset.file);
    if (!asset.bytes.length) throw Error('Empty web asset');
  }
}

export function webAssets() {
  return assets.entries();
}
