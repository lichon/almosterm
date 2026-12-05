/// <reference types="vite/client" />

declare module '*.css';

interface ImportMetaEnv {
  /** Wisp endpoint(s) for the guest's network, comma-separated. Default wss://wisp.ttysvc.cc */
  readonly VITE_WISP_URL?: string;
  /** Alpine image URL. Default distros/alpine.erofs next to the app. */
  readonly VITE_DISTRO_URL?: string;
  /** Guest memory in MiB. Default: the SDK picks a size for the device. */
  readonly VITE_MEMORY_MIB?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
