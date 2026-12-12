// An imported .html file is its text, as a string (scripts/text-modules.ts).
declare module "*.html" {
  const text: string;
  export default text;
}
