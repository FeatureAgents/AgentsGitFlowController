import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
  },
  format: ['esm'],
  outDir: 'lib',
  dts: true,
  clean: true,
  deps: {
    alwaysBundle: ['comment-json'],
    onlyBundle: ['comment-json', 'esprima', 'array-timsort'],
  },
})
