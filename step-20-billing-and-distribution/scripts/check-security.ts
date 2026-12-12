/**
 * npm run check:security (step 16). Reads the code, runs nothing. CI runs it on every push.
 *
 * It fails when:
 *  1. a widget writes raw HTML (dangerouslySetInnerHTML, innerHTML, outerHTML, insertAdjacentHTML,
 *     document.write) or runs text as code (eval, new Function). React escapes every value we show
 *     as text, so a customer name like "<img onerror=...>" is shown, never run. Raw HTML would undo that.
 *  2. a secret is written into the code or config: a connection string with a password, a Stripe
 *     or other live-looking key, or a value given to BETTER_AUTH_SECRET or CONFIRM_KEY.
 *  3. a log line could print a token, a secret or a password (console.* naming one of them).
 * Each rule says why it failed and where, so the fix is clear.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", ".wrangler", ".cloudflare", "dist", ".git"]);

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, ext) : ext.test(name) ? [path] : [];
  });
}

type Rule = { why: string; pattern: RegExp; where: string[] };
const code = [...files(join(root, "src"), /\.tsx?$/), ...files(join(root, "widgets"), /\.tsx?$/), ...files(join(root, "scripts"), /\.ts$/)];
const config = ["cloudflare.config.ts", "stages.ts", "vite.config.ts", "package.json", ".dev.vars.example"].map((f) => join(root, f));

const rules: Rule[] = [
  {
    why: "A widget must not write raw HTML or run text as code: show values as React text, which is escaped.",
    pattern: /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/,
    where: files(join(root, "widgets"), /\.tsx?$/),
  },
  {
    why: "A secret is written into the code. Keep it in .dev.vars (local) or a Worker secret (Cloudflare).",
    pattern: /postgres(ql)?:\/\/[^:\s"'`]+:[^@\s"'`$]+@|\bsk_(live|test)_[A-Za-z0-9]{10,}|\bnpg_[A-Za-z0-9]{8,}|["'`]?(BETTER_AUTH_SECRET|CONFIRM_KEY)["'`]?\s*[:=]\s*["'`]?(?!replace-|test-only-)[A-Za-z0-9+/=_-]{20,}/,
    where: [...code, ...config],
  },
  {
    why: "A log line must never print a token, a secret or a password.",
    pattern: /console\.(log|error|warn|info|debug|trace)\([^;]*\b(token|secret|password|authorization|CONFIRM_KEY|BETTER_AUTH_SECRET)\b(?!_)/i,
    where: files(join(root, "src"), /\.ts$/),
  },
];

// Not secrets: test-only values, and the placeholders in .dev.vars.example (PASSWORD@HOST).
const allowed = (line: string) => /test-only-|:PASSWORD@HOST\//.test(line);

let failures = 0;
for (const rule of rules) {
  for (const file of rule.where) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (rule.pattern.test(line) && !allowed(line)) {
          failures++;
          console.error(`${relative(root, file)}:${i + 1}: ${rule.why}\n    ${line.trim().slice(0, 160)}`);
        }
      });
  }
}
if (failures > 0) {
  console.error(`\n${failures} problem(s) found.`);
  process.exit(1);
}
console.log(`Security checks passed: ${code.length + config.length} files read.`);
