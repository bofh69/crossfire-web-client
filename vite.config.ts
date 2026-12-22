import path from "node:path";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { dependencies } from "./vite-plugin-dependencies.ts";

// https://vite.dev/config/
export default defineConfig(() => {
  const now = new Date();
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const hh = String(now.getUTCHours()).padStart(2, "0");
  const min = String(now.getUTCMinutes()).padStart(2, "0");
  const buildTime = `${yy}${mm}${dd}-${hh}:${min}`;

  return {
    plugins: [dependencies(), svelte()],
    define: {
      __BUILD_TIME__: JSON.stringify(buildTime),
    },
    build: {
      rollupOptions: {
        input: {
          main: path.resolve(import.meta.dirname, "index.html"),
          replay: path.resolve(import.meta.dirname, "replay.html"),
        },
      },
    },
  };
});
