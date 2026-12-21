import { resolve } from 'node:path';
import { layout } from '../../apps/desktop/shared/service/layout.mjs';
import * as paths from './paths.mjs';

Object.assign(layout, paths, {
  development:true,
  brandDir:resolve(paths.repoRoot,'assets/brand/kit/01-Swift-vector'),
  gatewayDir:paths.root,
  settingsFile:resolve(paths.root,'workspaces.json'),
  common:process.env.ROVEWIRE_COMMON || resolve(paths.packages,'common'),
});
