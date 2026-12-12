/**
 * Skills over MCP (step 10): know-how that travels with the server.
 *
 * - monthly-sales-review  the same for every company: the files in skills/
 * - company-playbook      built from the caller's company's row in Neon (playbook.ts).
 *                         Listed only when that company has a playbook.
 *
 * The SDK's SkillsExtension answers skills/list, skills/get and resources/read, and
 * skillEntry works out each file's digest. What is left for us is this
 * file: WHICH skills this caller gets. One extension is made per request, so
 * it only ever knows one company.
 *
 * Everything is cacheScope "private" (no cache may hand one company's answer to
 * another) and ttlMs 0 (apps ask again, so an admin's change shows at once).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import reviewSkill from "../skills/monthly-sales-review/SKILL.md";
import reviewTemplate from "../skills/monthly-sales-review/references/review-template.md";
import { isEmpty, playbookSkill, readPlaybook } from "./playbook";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";

const BASE = "skill://stockroom";
const REVIEW = "monthly-sales-review";
const PLAYBOOK = "company-playbook";

/** A skill's files: the path inside its folder, and the text. */
type Files = Record<string, string>;

// Windows may check files out with other line endings. Same text, same digest, wherever it is deployed from.
const unix = (text: string) => text.replaceAll("\r\n", "\n");
const REVIEW_FILES: Files = { "SKILL.md": unix(reviewSkill), "references/review-template.md": unix(reviewTemplate) };

export function registerSkills(server: McpServer, { tenant, data }: { tenant: TenantContext; data: TenantData }): void {
  const failed = (where: string, error: unknown) => {
    // Only the Postgres code: its message can quote a row.
    const code = (error as { code?: unknown } | null)?.code;
    console.error(JSON.stringify({ event: "skill_error", where, requestId: tenant.requestId, orgId: tenant.orgId, code: typeof code === "string" ? code : "unknown" }));
  };

  /** The caller's company's playbook, or undefined when it has none. */
  const playbookFiles = async (): Promise<Files | undefined> => {
    const playbook = await data.run((query) => readPlaybook(query, tenant.orgId), { readOnly: true });
    return isEmpty(playbook) ? undefined : { "SKILL.md": playbookSkill(playbook) };
  };

  /** The files of one skill for this caller. There is no company in the address, so none can be guessed. */
  const filesOf = async (name: string): Promise<Files | undefined> => {
    if (name === REVIEW) return REVIEW_FILES;
    if (name !== PLAYBOOK) return undefined;
    try {
      return await playbookFiles();
    } catch (error) {
      failed("playbook", error);
      // Our own words: the SDK sends an error's message to the app.
      throw new Error("The company playbook could not be read just now. Try again in a moment.");
    }
  };

  const entry = (name: string, files: Files) => skillEntry(name, files, { baseUri: BASE });

  /** Splits skill://stockroom/<name>/<path>, or undefined for any other address. */
  const parse = (uri: string) => {
    const [, name, path] = /^skill:\/\/stockroom\/([a-z-]+)\/(.+)$/.exec(uri) ?? [];
    return name && path ? { name, path } : undefined;
  };

  const source: SkillSource = {
    async list() {
      const skills = [await entry(REVIEW, REVIEW_FILES)];
      try {
        const files = await playbookFiles();
        if (files) skills.push(await entry(PLAYBOOK, files));
      } catch (error) {
        // The shared skill needs no database, so it is still offered.
        failed("list", error);
      }
      return { skills };
    },
    async get(uri) {
      const at = parse(uri);
      const files = at?.path === "SKILL.md" ? await filesOf(at.name) : undefined;
      return at && files ? entry(at.name, files) : undefined;
    },
    async read(uri) {
      const at = parse(uri);
      const files = at && (await filesOf(at.name));
      return at && files && Object.hasOwn(files, at.path) ? { text: files[at.path]!, mimeType: "text/markdown" } : undefined;
    },
  };

  new SkillsExtension({ source, baseUri: BASE, strict: true, cacheHint: { ttlMs: 0, cacheScope: "private" } }).attach(server);
}
