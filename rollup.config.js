import typescript from '@rollup/plugin-typescript';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';

export default {
  input: 'main.ts',
  output: {
    dir: '.',
    sourcemap: 'inline',
    format: 'cjs',
    exports: 'default',
  },
  // CORRECTED: This tells Rollup to treat Obsidian AND all CodeMirror packages as "external"
  external: [
    'obsidian',
    'electron',
    '@codemirror/view',
    '@codemirror/state',
    '@codemirror/language',
  ],
  plugins: [
    typescript(),
    nodeResolve({ browser: true }),
    commonjs(),
  ]
};
