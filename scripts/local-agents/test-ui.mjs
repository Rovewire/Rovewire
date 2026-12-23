import { layout } from '../../apps/desktop/shared/service/layout.mjs';
import { fileURLToPath } from 'node:url';

layout.uiPackageDir = fileURLToPath(new URL('../../packages/ui/',import.meta.url));
