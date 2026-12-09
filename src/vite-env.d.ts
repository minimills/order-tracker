/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string
  readonly VITE_SUPABASE_ANON_KEY?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/** occt-import-js (STEP → mesh in the browser, src/lib/model3d.ts) ships no types. */
declare module 'occt-import-js' {
  const factory: (options?: { locateFile?: (file: string) => string }) => Promise<unknown>
  export default factory
}
