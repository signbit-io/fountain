import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  // Buffer and stream only. bitcoinjs/bip32/descriptors and src/lib use Buffer; `stream` is
  // needed by bip32@4 → wif → bs58check@2 → create-hash → cipher-base (`require('stream')
  // .Transform` at module load, so without it the app dies on startup; `vite build` warns
  // "externalized for browser compatibility" if it goes missing). `crypto` (and `vm`) are NOT
  // polyfilled, on purpose (0.6.7): every primitive comes from @noble (scrypt, sha256, AES-GCM,
  // randomBytes), the same module under Vitest and in the webview. Polyfilling crypto put
  // crypto-browserify, with elliptic and pbkdf2 and their open advisories, into the bundle.
  // crypto.compat.test.ts fails if `crypto` comes back here or an app file imports it.
  plugins: [nodePolyfills({ include: ["buffer", "stream"], globals: { Buffer: true } }), react()],

  // Strip console.* and debugger from the PRODUCTION bundle (`tauri build`) — a signer must
  // not leak anything to a console. `drop` only applies to the minified build, so `tauri dev`
  // keeps full logging. Belt-and-suspenders alongside devtools being off in release builds.
  esbuild: {
    drop: ["debugger"],
    pure: ["console.log", "console.info", "console.debug", "console.warn"],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
