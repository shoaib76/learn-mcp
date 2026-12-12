// An imported .md file is its text, as a string (scripts/text-modules.ts).
declare module "*.md" {
  const text: string;
  export default text;
}
