interface ImportMetaEnv {
  readonly KILN_BUILD_SHA: string
  readonly KILN_VERSION: string
  readonly KILN_RELEASE_BUILD: boolean
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
