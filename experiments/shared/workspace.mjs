import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const workspaceUrl = new URL('../../', import.meta.url);
export const resultsDirectory = fileURLToPath(new URL('results/', workspaceUrl));
export const labUrl = new URL('apps/training-lab/', workspaceUrl);
export const requireLab = createRequire(new URL('package.json', labUrl));
