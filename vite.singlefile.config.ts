import path from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { dependencies } from "./vite-plugin-dependencies.ts";

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const now = new Date();
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const hh = String(now.getUTCHours()).padStart(2, "0");
  const min = String(now.getUTCMinutes()).padStart(2, "0");
  const buildTime = `${yy}${mm}${dd}-${hh}:${min}`;
  const input =
    mode === "singlefile-replay"
      ? path.resolve(import.meta.dirname, "replay.html")
      : path.resolve(import.meta.dirname, "index.html");

  return {
    plugins: [
      dependencies(),
      svelte(),
      viteSingleFile({ removeViteModuleLoader: true }),
    ],
    define: {
      __BUILD_TIME__: JSON.stringify(buildTime),
    },
    build: {
      emptyOutDir: mode !== "singlefile-replay",
      outDir: "dist-singlefile",
      rollupOptions: {
        input,
      },
    },
  };
});
