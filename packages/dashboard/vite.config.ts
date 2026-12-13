import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Where `pnpm dev` forwards API and WebSocket calls: the monitor started by `yardmaster up`. */
const monitor = process.env["YARDMASTER_MONITOR_URL"] ?? "http://127.0.0.1:4317";

export default defineConfig({
  plugins: [react()],
  // The monitor serves the built files from its own root, so asset URLs stay relative.
  base: "./",
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": { target: monitor, ws: true },
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
