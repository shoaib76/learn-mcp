// Wrangler turns an imported .md file into a string (see "rules" in wrangler.jsonc).
declare module "*.md" {
  const text: string;
  export default text;
}
