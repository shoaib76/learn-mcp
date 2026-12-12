/**
 * A small Vite plugin: `import text from "./file.md"` (or .html) gives the file's text as a string.
 *
 * Until step 17, Wrangler did this through "rules" in wrangler.jsonc. From step 18, Cloudflare's Vite
 * plugin builds the Worker, and Vite has no such rule, so this plugin does the same job. vite.config.ts
 * (dev and deploys) and vitest.config.ts (tests) both use it, so the code sees the same strings everywhere.
 *
 * Used for the skill files (skills/, step 10) and the built widgets (dist/widgets/*.html, step 9).
 */
import { readFile } from "node:fs/promises";
import type { Plugin } from "vite";

const TEXT_FILE = /\.(md|html)$/;

export function textModules(): Plugin {
  return {
    name: "stockroom-text-modules",
    // Before Vite's own handling, which would treat an .html file as a web page.
    enforce: "pre",
    async load(id) {
      const path = id.split("?")[0] ?? id;
      if (!TEXT_FILE.test(path)) return null;
      this.addWatchFile(path);
      return `export default ${JSON.stringify(await readFile(path, "utf8"))};`;
    },
  };
}
