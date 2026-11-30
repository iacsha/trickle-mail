// Templates are plain letters with a small frontmatter block:
//
//   ---
//   subject: Hello {{first_name}}
//   ---
//   Hi {{first_name}},
//
//   Body text. Blank lines are paragraphs. https:// links are tracked.
//
// {{name}} is filled from the recipient's CSV columns. Every placeholder must
// resolve to a non-empty value or the whole campaign refuses to queue: a
// literal "{{first_name}}" in someone's inbox is worse than no mail.
// HTML comments are notes to yourself and are stripped before sending.

export type Template = { subject: string; body: string };
export type Vars = Record<string, string>;

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export function parseTemplate(raw: string): Template {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw.replace(/\r\n/g, "\n"));
  if (!m) throw new Error("template: missing the --- frontmatter block");
  const subject = /^subject:\s*(.+)$/m.exec(m[1])?.[1]?.trim();
  if (!subject) throw new Error("template: frontmatter has no subject");
  const body = m[2].replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!body) throw new Error("template: body is empty");
  return { subject, body };
}

export function placeholders(t: Template): string[] {
  return [...new Set([...`${t.subject}\n${t.body}`.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

function fill(text: string, vars: Vars, where: string): string {
  const missing = new Set<string>();
  const out = text.replace(PLACEHOLDER, (_, key: string) => {
    const v = vars[key];
    if (v === undefined || v === null || String(v).trim() === "") {
      missing.add(key);
      return "";
    }
    return String(v);
  });
  if (missing.size) throw new Error(`${where}: no value for ${[...missing].join(", ")}`);
  return out;
}

export function render(t: Template, vars: Vars): { subject: string; body: string } {
  const subject = fill(t.subject, vars, "subject");
  // A header must be one line. A value with a newline in it would let a CSV
  // cell inject headers.
  if (/[\r\n]/.test(subject)) throw new Error("subject: a value contains a line break");
  return { subject, body: fill(t.body, vars, "body") };
}
