/**
 * Turns each React widget in widgets/ into ONE self-contained HTML file in
 * dist/widgets/, with all its JavaScript and CSS inside. It must be one file:
 * the frame a widget runs in may not load anything from the network.
 *
 *   npm run build:widgets
 *
 * You rarely need to run it: `npm run dev` (scripts/dev.ts), every build and
 * deploy (the build scripts in package.json), and `npm test` run it first.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { build, type Plugin } from "esbuild";

// Zod (inside the MCP Apps library) carries its messages in about 50 languages. The widgets need one.
const englishOnly: Plugin = {
  name: "english-only",
  setup(b) {
    // The dots also match the \ in Windows paths.
    b.onLoad({ filter: /zod.v4.locales.index.js$/ }, ({ path }) => ({ contents: 'export { default as en } from "./en.js";', resolveDir: dirname(path) }));
  },
};

const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status", "dashboard", "plan"];

await mkdir("dist/widgets", { recursive: true });
for (const name of WIDGETS) {
  const result = await build({
    entryPoints: [`widgets/${name}.tsx`],
    outdir: "dist/widgets", // only names the outputs: write is false
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [englishOnly],
    tsconfig: "widgets/tsconfig.json",
  });
  const output = (type: string) => result.outputFiles.find((file) => file.path.endsWith(type))?.text ?? "";
  // "</script" inside the code would end the tag early. esbuild already escapes it; this makes sure.
  const js = output(".js").replaceAll(/<\/script/gi, "<\\/script");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Stockroom</title>
<style>${output(".css")}</style>
</head>
<body><div id="root"></div><script>${js}</script></body>
</html>
`;
  await writeFile(`dist/widgets/${name}.html`, html);
  console.log(`dist/widgets/${name}.html  ${Math.round(html.length / 1024)} kB`);
}
