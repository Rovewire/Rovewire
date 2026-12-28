import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { webFiles } from '../flutter-site.mjs';

export function siteFixture(dir) {
  const root = join(dir,'web');
  for (const name of webFiles) {
    const path = join(root,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,name,{flag:'wx'});
  }
  return root;
}
