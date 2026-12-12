/** Reads the sample policies in policies/<set>/*.md, for npm run embed and eval:retrieval. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { passagesOf, type Passage } from "../src/policies.ts";

export const POLICY_SETS = ["standard", "enterprise"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

/** Every document in a set: its title (the "# ..." heading) and one passage per rule. */
export function readPolicySet(set: PolicySet): { title: string; passages: Passage[] }[] {
  const folder = join(import.meta.dirname, "..", "policies", set);
  return readdirSync(folder)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const text = readFileSync(join(folder, name), "utf8");
      const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
      if (!title) throw new Error(`policies/${set}/${name} needs a "# Title" line`);
      return { title, passages: passagesOf(text) };
    });
}
