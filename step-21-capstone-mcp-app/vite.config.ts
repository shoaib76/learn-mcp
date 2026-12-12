/**
 * How the Worker is built (step 18): Cloudflare's Vite plugin reads cloudflare.config.ts, and
 * `cf dev`, `cf build` and `cf deploy` all go through it.
 */
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { textModules } from "./scripts/text-modules.ts";

export default defineConfig({
  plugins: [textModules(), cloudflare()],
  // The same local address as steps 1 to 17 (BETTER_AUTH_URL in .dev.vars says so too).
  server: { port: 8787, strictPort: true },
});
