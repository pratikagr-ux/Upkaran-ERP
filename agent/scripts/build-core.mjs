// Bundles the ERP's store.js (+ its data files) into dist/erp-core.mjs for Node. Re-run after the ERP changes.
import { build } from '../../node_modules/esbuild/lib/main.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [path.join(here, '../src/erp-entry.js')],
  outfile: path.join(here, '../dist/erp-core.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node20', logLevel: 'info',
  define: { 'import.meta.env': '{}' },
  loader: { '.png': 'dataurl', '.jpg': 'dataurl', '.svg': 'dataurl' },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log('built dist/erp-core.mjs');
