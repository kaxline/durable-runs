import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    memory: 'src/stores/memory.ts',
    dexie: 'src/stores/dexie.ts',
    sqlite: 'src/stores/sqlite.ts',
    react: 'src/react.ts',
    testing: 'src/testing/index.ts',
  },
  format: ['esm'],
  dts: true,
  // One engine chunk shared by every entry, so `instanceof RunValueError` holds across them.
  splitting: true,
  external: ['dexie', 'react'],
  target: 'es2022',
  clean: true,
})
