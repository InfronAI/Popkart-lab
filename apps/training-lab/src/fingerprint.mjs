import { transformSync } from 'esbuild';

// Parse before compacting so that automatic semicolon insertion, strings, and
// regular expressions retain their runtime meaning when layout changes.
export function canonicalCode(source, loader = 'js') {
  return transformSync(source, { loader, target: 'esnext', legalComments: 'none', minifyWhitespace: true,
    treeShaking: false, charset: 'utf8' }).code;
}
