// Markdown -> plain text. The project's special syntax is evaluated through
// the shared export model (export-model.ts): heading numbers are resolved,
// numberless {-} headings print without a number, lists get their resolved
// markers, and labels, captions, signatures and footnotes are laid out as text.

import { evaluateDocument, type Block, type InlineRun } from "./export-model.ts";

export const TXT_MIME_TYPE = "text/plain;charset=utf-8";

const PAGEBREAK_LINE = "* * *";
const SIGNATURE_LINE = "_".repeat(32);

function runsToText(runs: InlineRun[]): string {
  return runs.map((r) => (r.format.footnote != null ? `[${r.format.footnote}]` : r.text)).join("");
}

// Prefix the first line with `first` and indent the following lines to match.
function hang(text: string, first: string, rest = " ".repeat(first.length)): string {
  return text
    .split("\n")
    .map((line, idx) => (line ? (idx === 0 ? first : rest) + line : idx === 0 ? first.trimEnd() : ""))
    .join("\n");
}

function indent(text: string, by: string): string {
  return text
    .split("\n")
    .map((line) => (line ? by + line : line))
    .join("\n");
}

function width(s: string): number {
  return Array.from(s).length;
}

function pad(s: string, w: number, align: "left" | "center" | "right" = "left"): string {
  const space = Math.max(0, w - width(s));
  if (align === "right") return " ".repeat(space) + s;
  if (align === "center") return " ".repeat(Math.floor(space / 2)) + s + " ".repeat(Math.ceil(space / 2));
  return s + " ".repeat(space);
}

class TextWriter {
  /** Blocks separated by one blank line. */
  blocks(blocks: Block[]): string {
    return blocks
      .map((b) => this.block(b))
      .filter((s) => s !== "")
      .join("\n\n");
  }

  block(b: Block): string {
    switch (b.type) {
      case "heading": {
        const text = (b.number != null ? `${b.number} ` : "") + runsToText(b.runs);
        if (b.level === 1) return `${text}\n${"=".repeat(width(text))}`;
        if (b.level === 2) return `${text}\n${"-".repeat(width(text))}`;
        return text;
      }
      case "paragraph":
        return runsToText(b.runs);
      case "marginnote":
        return runsToText(b.runs);
      case "list": {
        // Tight items (one paragraph each) stay on consecutive lines.
        const tight = b.items.every((it) => it.blocks.length <= 1 || it.blocks.slice(1).every((x) => x.type === "list"));
        const markerWidth = Math.max(...b.items.map((it) => width(it.marker))) + 1;
        return b.items
          .map((item) => {
            const marker = pad(item.marker, markerWidth);
            const body = item.blocks.map((x) => this.block(x)).join(tight ? "\n" : "\n\n");
            return hang(body || " ", marker, " ".repeat(markerWidth));
          })
          .join(tight ? "\n" : "\n\n");
      }
      case "labeled":
        return this.labeled(runsToText(b.label), b.blocks);
      case "table":
        return this.table(b);
      case "figure":
        return `${b.label}  ${runsToText(b.runs)}`;
      case "code":
        return indent(b.text, "    ");
      case "blockquote":
        return this.blocks(b.blocks)
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n");
      case "pagebreak":
        return PAGEBREAK_LINE;
      case "handsignature":
        // Room for the hand-written signature above each printed line.
        return b.lines.map((l) => `\n\n${SIGNATURE_LINE}\n${l}`).join("\n\n");
      case "esignatures":
        return [b.sentence, ...b.signees.map((s) => (s.email ? `${s.name}\n${s.email}` : s.name))].join("\n\n");
    }
  }

  labeled(label: string, blocks: Block[]): string {
    const [first, ...rest] = blocks;
    if (first?.type === "paragraph") {
      // "Label: text", continuation lines aligned under the text.
      const head = hang(runsToText(first.runs), `${label}: `);
      return rest.length ? `${head}\n\n${indent(this.blocks(rest), " ".repeat(width(label) + 2))}` : head;
    }
    return blocks.length ? `${label}:\n${indent(this.blocks(blocks), "    ")}` : `${label}:`;
  }

  table(b: Extract<Block, { type: "table" }>): string {
    const cols = Math.max(b.aligns.length, b.header.length, ...b.rows.map((r) => r.cells.length), 1);
    const cellText = (cells: InlineRun[][]) =>
      Array.from({ length: cols }, (_, c) => runsToText(cells[c] ?? []).replace(/\n/g, " "));
    const header = b.header.length ? cellText(b.header) : null;
    const rows = b.rows.map((r) => ({ cells: cellText(r.cells), ruleBefore: r.ruleBefore }));
    const widths = Array.from({ length: cols }, (_, c) =>
      Math.max(3, header ? width(header[c]) : 0, ...rows.map((r) => width(r.cells[c]))),
    );
    const line = (cells: string[]) =>
      cells
        .map((cell, c) => pad(cell, widths[c], b.aligns[c] ?? "left"))
        .join("  ")
        .trimEnd();
    const rule = widths.map((w) => "-".repeat(w)).join("  ");
    const out: string[] = [];
    if (b.caption) out.push(`${b.caption.label}  ${runsToText(b.caption.runs)}`);
    out.push(rule);
    if (header) out.push(line(header), rule);
    for (const r of rows) {
      if (r.ruleBefore) out.push(rule);
      out.push(line(r.cells));
    }
    out.push(rule);
    return out.join("\n");
  }
}

/**
 * Converts Markdown source (with or without front matter) into plain text
 * with the special syntax evaluated.
 */
export function exportToTxt(markdownSource: string): string {
  const doc = evaluateDocument(markdownSource);
  const h = doc.header;
  const w = new TextWriter();
  const parts: string[] = [];

  const meta = [h.doctype, h.date, h.docid, h.confidentiality].filter(Boolean);
  if (meta.length) parts.push(meta.join("\n"));
  if (h.extrametadata.length) parts.push(h.extrametadata.join("\n"));
  if (h.recipient.length) parts.push(h.recipient.join("\n"));
  const title = [h.subject, h.title].filter(Boolean);
  if (title.length) parts.push(title.join("\n"));

  const body = w.blocks(doc.blocks);
  if (body) parts.push(body);

  if (doc.endmatter.length) {
    parts.push(doc.endmatter.map((e) => hang(e.lines.join("\n"), `${e.label}: `)).join("\n\n"));
  }
  if (doc.contact && (doc.contact.name || doc.contact.lines.length)) {
    parts.push([doc.contact.name, ...doc.contact.lines].filter(Boolean).join("\n"));
  }
  if (doc.footnotes.length) {
    parts.push(
      "----\n" +
        doc.footnotes
          .map((f) => hang(w.blocks(f.blocks) || " ", `[${f.number}] `))
          .join("\n"),
    );
  }

  return parts.join("\n\n").replace(/[ \t]+$/gm, "") + "\n";
}
