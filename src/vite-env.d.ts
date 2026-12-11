/// <reference types="vite/client" />

declare module '*.css';

interface ImportMetaEnv {
  /** Wisp endpoint(s) for the guest's network, comma-separated. Default wss://wisp.ttysvc.cc */
  readonly VITE_WISP_URL?: string;
  /** Alpine image URL. Default distros/alpine.erofs next to the app. */
  readonly VITE_DISTRO_URL?: string;
  /** Guest resolvers, comma-separated. Default 1.1.1.1,8.8.8.8; empty keeps the stack's placeholders. */
  readonly VITE_DNS_SERVERS?: string;
  /** Guest memory in MiB. Default: the SDK picks a size for the device. */
  readonly VITE_MEMORY_MIB?: string;
  /** Supabase project URL for the Realtime room. Default: none. */
  readonly VITE_SUPABASE_URL?: string;
  /** Supabase anon/publishable key for the Realtime room. Default: none. */
  readonly VITE_SUPABASE_KEY?: string;
  /** Realtime room joined at load. Default: none. */
  readonly VITE_SUPABASE_ROOM?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
