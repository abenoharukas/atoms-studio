import { build } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

await build({
  root: rootDir,
  configFile: false,
  publicDir: false,
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    outDir: path.resolve(rootDir, 'public/vendor'),
    emptyOutDir: true,
    minify: true,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'vendor-entry.ts'),
      name: 'AtomsReactVendor',
      formats: ['iife'],
      fileName: () => 'atoms-react-runtime.js',
    },
  },
});

console.log('✓ Built public/vendor/atoms-react-runtime.js');
