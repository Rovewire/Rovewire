import { resolve } from 'node:path';
import { repoRoot, webAppDir, uiPackageDir } from './paths.mjs';

const brandDir = resolve(repoRoot, 'assets/brand/kit/01-Swift-vector');
const index = { file: resolve(webAppDir, 'index.html'), type: 'text/html' };

// Only publish the workbench entry and its dependency graph. Files placed next
// to a shared module (tests, prototypes, backups) must never become routes.
const assets = new Map([
  ['/', index],
  ['/index.html', index],
  ['/app.js', { file: resolve(webAppDir, 'app.js'), type: 'text/javascript' }],
  ['/favicon.svg', { file: resolve(brandDir, 'app-icon-dark.svg'), type: 'image/svg+xml' }],
  ['/wordmark.svg', { file: resolve(brandDir, 'horizontal-black.svg'), type: 'image/svg+xml' }],
  ['/packages/ui/style.css', { file: resolve(uiPackageDir, 'style.css'), type: 'text/css' }],
]);

for (const name of [
  'attachments', 'conversation-view', 'diagnostics-drawer', 'dom', 'icons', 'markdown',
  'session-launcher', 'session-recovery', 'session-stream', 'sidebar-view', 'state',
  'timeline-model', 'transport',
]) {
  const file = resolve(uiPackageDir, name + '.js');
  assets.set('/packages/ui/' + name + '.js', { file, type: 'text/javascript' });
}

export function workbenchAsset(pathname) {
  return assets.get(pathname);
}
