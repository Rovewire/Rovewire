import { createReadStream, realpathSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { repoRoot } from './paths.mjs';

// Keep this list specific to the offline JavaScript / CanvasKit release.
// Never map an arbitrary request path into the checkout or serve build metadata.
const lucide = 'assets/packages/lucide_icons_flutter/assets/';
const ui = 'assets/packages/rovewire_ui/';
export const webFiles = Object.freeze([
  'index.html', 'flutter_bootstrap.js', 'main.dart.js', 'rovewire.svg',
  ...['', 'chromium/', 'webparagraph/'].flatMap(dir =>
    ['js','wasm'].map(ext => 'canvaskit/'+dir+'canvaskit.'+ext)),
  'assets/AssetManifest.bin.json', 'assets/AssetManifest.bin', 'assets/FontManifest.json',
  'assets/NOTICES', 'assets/shaders/ink_sparkle.frag', 'assets/shaders/stretch_effect.frag',
  'assets/fonts/MaterialIcons-Regular.otf', 'assets/fonts/Roboto-Regular.ttf',
  'assets/fonts/Noto-COLRv1.ttf', 'assets/fonts/NotoEmoji_LICENSE.txt',
  'assets/fonts/Roboto_LICENSE.txt', ui+'fonts/NotoSansSC.ttf', ui+'fonts/OFL.txt',
  ui+'licenses/lobe-icons.txt', lucide+'lucide.ttf',
  ...[100,200,300,400,500,600].map(w => lucide+'build_font/LucideVariable-w'+w+'.ttf'),
]);
const types = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
  '.json':'application/json', '.wasm':'application/wasm', '.svg':'image/svg+xml',
  '.otf':'font/otf', '.ttf':'font/ttf', '.txt':'text/plain; charset=utf-8',
  '':'text/plain; charset=utf-8', '.frag':'application/octet-stream', '.bin':'application/octet-stream',
};
const policy = [
  "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "media-src 'self' blob:", "font-src 'self' data: blob:",
  "connect-src 'self' blob:", "worker-src 'self' blob:", "frame-ancestors 'none'",
  "object-src 'none'", "base-uri 'self'",
].join('; ');

export function flutterSite(root = process.env.ROVEWIRE_WEB_ROOT || join(repoRoot,'apps/web/build/web')) {
  const routes = new Map();
  try {
    const dir = realpathSync.native(root);
    for (const name of webFiles) {
      const file = join(dir,name);
      const type = types[extname(name)];
      const stat = statSync(file);
      if (!type || !stat.isFile() || !stat.size || realpathSync.native(file) !== file) throw Error(name);
      routes.set('/'+name,{file,type});
    }
    routes.set('/',routes.get('/index.html'));
  } catch (cause) {
    throw Error('Incomplete Flutter Web release. Run ./start.sh build before starting the source service.',{cause});
  }

  return async (pathname,res) => {
    const route = routes.get(pathname);
    if (!route) return false;
    try {
      if (realpathSync.native(route.file) !== route.file) throw Error();
      if (route.type.startsWith('text/html')) res.setHeader('Content-Security-Policy',policy);
      res.setHeader('Content-Type',route.type);
      await pipeline(createReadStream(route.file),res);
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(503).end();
      else res.destroy();
    }
    return true;
  };
}
