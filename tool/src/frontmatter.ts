import YAML from "yaml";

export interface Parsed<T = Record<string, unknown>> {
  data: T;
  body: string;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Split a markdown file into YAML frontmatter and body. */
export function parseFrontmatter<T = Record<string, unknown>>(text: string): Parsed<T> {
  const m = FENCE.exec(text);
  if (!m) return { data: {} as T, body: text };
  const data = (YAML.parse(m[1]) ?? {}) as T;
  return { data, body: text.slice(m[0].length) };
}

/** Join frontmatter and body back into one file. Keys keep insertion order. */
export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null && v !== "") clean[k] = v;
  const yaml = YAML.stringify(clean, { lineWidth: 0 }).trimEnd();
  const b = body.replace(/^\n+/, "");
  return `---\n${yaml}\n---\n\n${b}${b.endsWith("\n") ? "" : "\n"}`;
}

/** Find the body of a "## Heading" section (up to the next "## "). */
export function getSection(body: string, heading: string): string | undefined {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break; }
  return lines.slice(start + 1, end).join("\n").trim();
}

/** Append a line at the end of a "## Heading" section, creating the section if missing. */
export function appendToSection(body: string, heading: string, line: string): string {
  const lines = body.replace(/\n+$/, "").split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return `${lines.join("\n")}\n\n## ${heading}\n\n${line}\n`;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break; }
  // insert after the last non-blank line of the section
  let insertAt = end;
  while (insertAt - 1 > start && lines[insertAt - 1].trim() === "") insertAt--;
  const needsGap = insertAt === start + 1;
  lines.splice(insertAt, 0, ...(needsGap ? ["", line] : [line]));
  return lines.join("\n") + "\n";
}

/** Replace the body of a "## Heading" section (creating it at the end if missing). */
export function setSection(body: string, heading: string, content: string): string {
  const lines = body.replace(/\n+$/, "").split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  const block = ["", ...content.replace(/\n+$/, "").split("\n"), ""];
  if (start < 0) return `${lines.join("\n")}\n\n## ${heading}\n${block.join("\n")}`;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^## /.test(lines[i])) { end = i; break; }
  lines.splice(start + 1, end - start - 1, ...block);
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}
