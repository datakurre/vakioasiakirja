import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import {
  evaluateDocument,
  extractFrontmatterAndBody,
  type Block,
  type EvaluatedDocument,
  type InlineRun,
} from "./export-model.ts";

export { extractFrontmatterAndBody };

export interface DocxExportOptions {
  title?: string;
  author?: string;
  date?: string;
}

export const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// Characters that are not allowed in XML 1.0 documents at all; a single one
// makes Word reject the whole file, so drop them.
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

function escapeXml(str: string): string {
  return str
    .replace(INVALID_XML_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseXml(xml: string): Document {
  if (typeof DOMParser !== "undefined") {
    return new DOMParser().parseFromString(xml, "application/xml");
  }
  const globalParser = (globalThis as any).DOMParser;
  if (globalParser) {
    return new globalParser().parseFromString(xml, "application/xml");
  }
  throw new Error("DOMParser is not available in the current environment.");
}

// Numbering instances (numbering.xml). Bullets share one instance; every
// ordered list gets its own instance so it restarts at 1, as in the PDF.
const NUM_BULLET = 1;
const NUM_ORDERED_DEFAULT = 2;
const NUM_HEADINGS = 3;
const FIRST_ORDERED_NUM = 10;

// Indentation (twips) of list level k: 720, 1080, 1440, …
const listIndent = (level: number) => 720 + 360 * level;

/**
 * Converts a W3CDTF/ISO or Finnish d.m.yyyy date into the W3CDTF form that
 * docProps/core.xml requires (Word rejects the package on an invalid date).
 */
function toW3cdtf(value: unknown): string {
  if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString().replace(/\.\d{3}Z$/, "Z");
  const s = typeof value === "string" ? value.trim() : "";
  const fi = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (fi) {
    const [, d, m, y] = fi;
    // Midday UTC keeps the calendar day stable in every time zone on import.
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T12:00:00Z`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(/T/.test(s) ? s : `${s}T12:00:00Z`);
    if (!isNaN(d.getTime())) return d.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

interface RenderContext {
  /** Extra left indentation (twips) for blocks nested in lists/quotes. */
  indent: number;
  /** Current list nesting depth (Word numbering level). */
  depth: number;
}

class DocxWriter {
  private orderedNums: Array<{ numId: number; ilvl: number }> = [];
  private links: string[] = [];
  private inFootnote = 0;
  readonly footnotesXml: string[] = [];
  private doc: EvaluatedDocument;

  constructor(doc: EvaluatedDocument) {
    this.doc = doc;
  }

  get hyperlinks(): string[] {
    return this.links;
  }

  get orderedNumbering(): Array<{ numId: number; ilvl: number }> {
    return this.orderedNums;
  }

  runs(runs: InlineRun[], extra: { bold?: boolean; italic?: boolean } = {}): string {
    let out = "";
    for (const r of runs) {
      if (r.format.footnote != null) {
        // Word cannot nest a footnote inside a footnote, so inside one a nested
        // note is marked with a superscript number.
        out += this.inFootnote
          ? `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>${r.format.footnote}</w:t></w:r>`
          : this.footnoteReference(r.format.footnote);
        continue;
      }
      const run = this.run(r.text, { ...r.format, bold: r.format.bold || extra.bold, italic: r.format.italic || extra.italic });
      const href = r.format.href;
      // A hyperlink needs a relationship in the part it appears in; footnotes
      // have none, so links inside a footnote are kept as plain text.
      if (href && !href.startsWith("#") && !this.inFootnote) {
        this.links.push(href);
        out += `<w:hyperlink r:id="rIdLink${this.links.length}" w:history="1">${run}</w:hyperlink>`;
      } else {
        out += run;
      }
    }
    return out;
  }

  private run(
    text: string,
    f: { bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean; href?: string },
  ): string {
    // CT_RPr children must appear in schema order or Word reports the file
    // as corrupt: rStyle, rFonts, b, i, strike, …, u, shd.
    const pr: string[] = [];
    if (f.href && !f.href.startsWith("#")) pr.push('<w:rStyle w:val="Hyperlink"/>');
    if (f.code) pr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>');
    if (f.bold) pr.push("<w:b/>");
    if (f.italic) pr.push("<w:i/>");
    if (f.strike) pr.push("<w:strike/>");
    if (f.code) pr.push('<w:shd w:val="clear" w:color="auto" w:fill="F4F4F4"/>');
    const rPr = pr.length ? `<w:rPr>${pr.join("")}</w:rPr>` : "";
    const body = text
      .split("\n")
      .map((p, idx) => (idx > 0 ? "<w:br/>" : "") + (p ? `<w:t xml:space="preserve">${escapeXml(p)}</w:t>` : ""))
      .join("");
    return `<w:r>${rPr}${body}</w:r>`;
  }

  private footnoteReference(n: number): string {
    const note = this.doc.footnotes.find((f) => f.number === n);
    const ref = '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>';
    const blocks = note?.blocks ?? [];
    this.inFootnote++;
    let body: string;
    if (blocks[0]?.type === "paragraph") {
      body =
        `<w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>${ref}${this.run(" ", {})}${this.runs(blocks[0].runs)}</w:p>` +
        blocks
          .slice(1)
          .map((b) => this.block(b, { indent: 0, depth: 0 }))
          .join("");
    } else {
      body =
        `<w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>${ref}</w:p>` +
        blocks.map((b) => this.block(b, { indent: 0, depth: 0 })).join("");
    }
    this.inFootnote--;
    this.footnotesXml.push(`<w:footnote w:id="${n}">${body}</w:footnote>`);
    return `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${n}"/></w:r>`;
  }

  private para(content: string, pPr: string[] = [], ctx?: RenderContext, styleId?: string): string {
    // CT_PPr children in schema order: pStyle, keepNext, numPr, spacing, ind, jc.
    const parts: string[] = [];
    if (styleId) parts.push(`<w:pStyle w:val="${styleId}"/>`);
    parts.push(...pPr);
    if (ctx && ctx.indent > 0 && !pPr.some((p) => p.startsWith("<w:ind") || p.startsWith("<w:numPr"))) {
      parts.push(`<w:ind w:left="${ctx.indent}"/>`);
    }
    const ppr = parts.length ? `<w:pPr>${parts.join("")}</w:pPr>` : "";
    return `<w:p>${ppr}${content}</w:p>`;
  }

  blocks(blocks: Block[], ctx: RenderContext): string {
    return blocks.map((b) => this.block(b, ctx)).join("\n");
  }

  block(b: Block, ctx: RenderContext): string {
    switch (b.type) {
      case "heading": {
        const style = `Heading${Math.min(b.level, 3)}`;
        const numPr =
          b.number != null
            ? [`<w:numPr><w:ilvl w:val="${Math.min(b.level - 1, 8)}"/><w:numId w:val="${NUM_HEADINGS}"/></w:numPr>`]
            : [];
        return this.para(this.runs(b.runs), numPr, undefined, style);
      }
      case "paragraph":
        return this.para(this.runs(b.runs), [], ctx);
      case "marginnote":
        return this.para(this.runs(b.runs, { bold: true }), [], ctx, "Marginlabel");
      case "list":
        return this.list(b, ctx);
      case "labeled": {
        // The term keeps its runs, so a footnote in it is still a real footnote.
        const label = this.runs(b.label, { bold: true }) + '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">: </w:t></w:r>';
        const [first, ...rest] = b.blocks;
        if (first?.type === "paragraph") {
          return [this.para(label + this.runs(first.runs), [], ctx), this.blocks(rest, ctx)].filter(Boolean).join("\n");
        }
        return [this.para(label, [], ctx), this.blocks(b.blocks, ctx)].filter(Boolean).join("\n");
      }
      case "table":
        return this.table(b);
      case "figure":
        return this.para(
          this.run(`${b.label} `, {}) + this.runs(b.runs),
          [],
          ctx,
          "Caption",
        );
      case "code":
        return b.text
          .split("\n")
          .map((line) =>
            this.para(this.run(line, { code: true }), ['<w:spacing w:before="40" w:after="40"/>'], ctx),
          )
          .join("\n");
      case "blockquote":
        return this.blocks(b.blocks, { ...ctx, indent: ctx.indent + 720 });
      case "handsignature":
        return b.lines
          .map((l) => this.para(this.run(l, {}), [], undefined, "Handsignature"))
          .join("\n");
      case "esignatures":
        return [
          this.para(this.run(b.sentence, {}), [], undefined, "Esignatures"),
          ...b.signees.map((s) => this.para(this.run(s.email ? `${s.name}\n${s.email}` : s.name, {}), [], undefined, "Esignee")),
        ].join("\n");
    }
  }

  private list(b: Extract<Block, { type: "list" }>, ctx: RenderContext): string {
    const ilvl = Math.min(ctx.depth, 8);
    let numId = NUM_BULLET;
    if (b.ordered) {
      numId = FIRST_ORDERED_NUM + this.orderedNums.length;
      this.orderedNums.push({ numId, ilvl });
    }
    const style = b.ordered ? "ListNumber" : "ListBullet";
    const numPr = `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`;
    const inner: RenderContext = { indent: listIndent(ilvl), depth: ctx.depth + 1 };
    const out: string[] = [];
    for (const item of b.items) {
      const [first, ...rest] = item.blocks;
      if (first?.type === "paragraph") {
        out.push(this.para(this.runs(first.runs), [numPr], undefined, style));
        if (rest.length) out.push(this.blocks(rest, inner));
      } else {
        // Item starting with a nested block: keep its marker on its own line.
        out.push(this.para("", [numPr], undefined, style));
        out.push(this.blocks(item.blocks, inner));
      }
    }
    return out.filter(Boolean).join("\n");
  }

  private table(b: Extract<Block, { type: "table" }>): string {
    const cols = Math.max(b.aligns.length, b.header.length, ...b.rows.map((r) => r.cells.length), 1);
    const margins =
      '<w:tcMar><w:top w:w="120" w:type="dxa"/><w:left w:w="160" w:type="dxa"/><w:bottom w:w="120" w:type="dxa"/><w:right w:w="160" w:type="dxa"/></w:tcMar>';
    const rule = '<w:tcBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="888888"/></w:tcBorders>';
    const cell = (runs: InlineRun[], col: number, header: boolean, ruleAbove: boolean) => {
      const align = b.aligns[col];
      const pPr: string[] = [];
      if (align === "right" || align === "center") pPr.push(`<w:jc w:val="${align}"/>`);
      return (
        `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${ruleAbove ? rule : ""}${margins}</w:tcPr>` +
        this.para(this.runs(runs), pPr, undefined, header ? "TableHeader" : undefined) +
        `</w:tc>`
      );
    };
    const row = (cells: InlineRun[][], header: boolean, ruleAbove: boolean) => {
      const filled = Array.from({ length: cols }, (_, c) => cells[c] ?? []);
      const trPr = header ? "<w:trPr><w:tblHeader/></w:trPr>" : "";
      return `<w:tr>${trPr}${filled.map((c, idx) => cell(c, idx, header, ruleAbove)).join("")}</w:tr>`;
    };
    const rows: string[] = [];
    if (b.header.length) rows.push(row(b.header, true, false));
    for (const r of b.rows) rows.push(row(r.cells, false, r.ruleBefore));

    const caption = b.caption
      ? this.para(this.run(`${b.caption.label} `, {}) + this.runs(b.caption.runs), ['<w:keepNext/>'], undefined, "Caption") + "\n"
      : "";
    return (
      caption +
      `<w:tbl>` +
      `<w:tblPr>` +
      `<w:tblW w:w="0" w:type="auto"/>` +
      `<w:tblBorders>` +
      `<w:top w:val="single" w:sz="6" w:space="0" w:color="888888"/>` +
      `<w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>` +
      `<w:bottom w:val="single" w:sz="6" w:space="0" w:color="888888"/>` +
      `<w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>` +
      `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E5E5"/>` +
      `<w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>` +
      `</w:tblBorders>` +
      `<w:tblLook w:val="0020" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>` +
      `</w:tblPr>` +
      // tblGrid is mandatory in CT_Tbl; Word refuses tables without it.
      `<w:tblGrid>${'<w:gridCol w:w="2000"/>'.repeat(cols)}</w:tblGrid>` +
      rows.join("") +
      `</w:tbl>` +
      // Two adjacent tables would merge in Word; keep a paragraph after each.
      `\n<w:p/>`
    );
  }

  header(): string {
    const h = this.doc.header;
    const out: string[] = [];
    const metaLines: string[] = [];
    if (h.doctype) metaLines.push(this.run(h.doctype, { bold: true }));
    for (const v of [h.date, h.docid, h.confidentiality]) if (v) metaLines.push(this.run(v, {}));
    if (metaLines.length) out.push(this.para(metaLines.join("<w:r><w:br/></w:r>"), [], undefined, "SfsMeta"));
    for (const lines of [h.extrametadata, h.recipient]) {
      if (lines.length) out.push(this.para(this.run(lines.join("\n"), {}), [], undefined, "SfsMeta"));
    }
    if (h.subject) out.push(this.para(this.run(h.subject, { bold: true }), [], undefined, "SfsMeta"));
    if (h.title) out.push(this.para(this.run(h.title, {}), [], undefined, "Title"));
    return out.join("\n");
  }

  endmatter(): string {
    const out: string[] = [];
    for (const e of this.doc.endmatter) {
      out.push(
        this.para(this.run(`${e.label}: `, { bold: true }) + this.run(e.lines.join("\n"), {}), [], undefined, "SfsEndmatter"),
      );
    }
    const c = this.doc.contact;
    if (c && (c.name || c.lines.length)) {
      out.push(
        this.para(
          this.run(c.name, { bold: true }) + (c.lines.length ? this.run("\n" + c.lines.join("\n"), {}) : ""),
          [],
          undefined,
          "SfsEndmatter",
        ),
      );
    }
    return out.join("\n");
  }
}

function numberingXml(agenda: boolean, orderedNums: Array<{ numId: number; ilvl: number }>): string {
  const levels = (fmt: (k: number) => { numFmt: string; text: string; font?: string }) =>
    Array.from({ length: 9 }, (_, k) => {
      const f = fmt(k);
      return (
        `    <w:lvl w:ilvl="${k}">\n` +
        `      <w:start w:val="1"/>\n` +
        `      <w:numFmt w:val="${f.numFmt}"/>\n` +
        `      <w:lvlText w:val="${f.text}"/>\n` +
        `      <w:lvlJc w:val="left"/>\n` +
        `      <w:pPr><w:ind w:left="${listIndent(k)}" w:hanging="360"/></w:pPr>\n` +
        (f.font ? `      <w:rPr><w:rFonts w:ascii="${f.font}" w:hAnsi="${f.font}" w:hint="default"/></w:rPr>\n` : "") +
        `    </w:lvl>\n`
      );
    }).join("");
  // Heading numbers as in the PDF: "1", "1.1", "1.1.1" (agenda: "1.", "1.1.", …).
  const headingLevels = Array.from({ length: 9 }, (_, k) => {
    const text = Array.from({ length: k + 1 }, (_, j) => `%${j + 1}`).join(".") + (agenda ? "." : "");
    return (
      `    <w:lvl w:ilvl="${k}">\n` +
      `      <w:start w:val="1"/>\n` +
      `      <w:numFmt w:val="decimal"/>\n` +
      `      <w:suff w:val="space"/>\n` +
      `      <w:lvlText w:val="${text}"/>\n` +
      `      <w:lvlJc w:val="left"/>\n` +
      `    </w:lvl>\n`
    );
  });

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
    `  <w:abstractNum w:abstractNumId="1">\n` +
    `    <w:multiLevelType w:val="hybridMultilevel"/>\n` +
    // Finnish convention (and the PDF): en dash bullets at every level.
    levels(() => ({ numFmt: "bullet", text: "–" })) +
    `  </w:abstractNum>\n` +
    `  <w:abstractNum w:abstractNumId="2">\n` +
    `    <w:multiLevelType w:val="hybridMultilevel"/>\n` +
    // Ordered lists show "N." at every nesting level (Typst enum default).
    levels((k) => ({ numFmt: "decimal", text: `%${k + 1}.` })) +
    `  </w:abstractNum>\n` +
    `  <w:abstractNum w:abstractNumId="3">\n` +
    `    <w:multiLevelType w:val="multilevel"/>\n` +
    headingLevels.join("") +
    `  </w:abstractNum>\n` +
    `  <w:num w:numId="${NUM_BULLET}"><w:abstractNumId w:val="1"/></w:num>\n` +
    `  <w:num w:numId="${NUM_ORDERED_DEFAULT}"><w:abstractNumId w:val="2"/></w:num>\n` +
    `  <w:num w:numId="${NUM_HEADINGS}"><w:abstractNumId w:val="3"/></w:num>\n` +
    orderedNums
      .map(
        (n) =>
          `  <w:num w:numId="${n.numId}"><w:abstractNumId w:val="2"/>` +
          `<w:lvlOverride w:ilvl="${n.ilvl}"><w:startOverride w:val="1"/></w:lvlOverride></w:num>\n`,
      )
      .join("") +
    `</w:numbering>`
  );
}

function paragraphStyle(id: string, name: string, pPr: string, rPr: string, extra = ""): string {
  return (
    `  <w:style w:type="paragraph" w:styleId="${id}">\n` +
    `    <w:name w:val="${name}"/>\n` +
    `    <w:basedOn w:val="Normal"/>\n` +
    extra +
    (pPr ? `    <w:pPr>${pPr}</w:pPr>\n` : "") +
    (rPr ? `    <w:rPr>${rPr}</w:rPr>\n` : "") +
    `  </w:style>\n`
  );
}

const STYLES_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
  `  <w:docDefaults>\n` +
  `    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="fi-FI"/></w:rPr></w:rPrDefault>\n` +
  `    <w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault>\n` +
  `  </w:docDefaults>\n` +
  `  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">\n` +
  `    <w:name w:val="Normal"/>\n` +
  `    <w:qFormat/>\n` +
  `  </w:style>\n` +
  paragraphStyle("Title", "Title", '<w:spacing w:before="120" w:after="240"/>', '<w:b/><w:sz w:val="28"/>', `    <w:next w:val="Normal"/>\n    <w:qFormat/>\n`) +
  paragraphStyle(
    "Heading1",
    "heading 1",
    '<w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/>',
    '<w:b/><w:sz w:val="24"/><w:color w:val="111111"/>',
    `    <w:next w:val="Normal"/>\n    <w:qFormat/>\n`,
  ) +
  paragraphStyle(
    "Heading2",
    "heading 2",
    '<w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/>',
    '<w:b/><w:sz w:val="22"/><w:color w:val="222222"/>',
    `    <w:next w:val="Normal"/>\n    <w:qFormat/>\n`,
  ) +
  paragraphStyle(
    "Heading3",
    "heading 3",
    '<w:keepNext/><w:spacing w:before="160" w:after="60"/><w:outlineLvl w:val="2"/>',
    '<w:b/><w:sz w:val="22"/><w:color w:val="333333"/>',
    `    <w:next w:val="Normal"/>\n    <w:qFormat/>\n`,
  ) +
  paragraphStyle("ListBullet", "List Bullet", '<w:spacing w:after="60"/>', "", `    <w:qFormat/>\n`) +
  paragraphStyle("ListNumber", "List Number", '<w:spacing w:after="60"/>', "", `    <w:qFormat/>\n`) +
  paragraphStyle("Caption", "caption", '<w:spacing w:before="120" w:after="120"/>', "", `    <w:qFormat/>\n`) +
  paragraphStyle("TableHeader", "Table Header", '<w:spacing w:after="0"/>', "<w:b/>") +
  paragraphStyle("Handsignature", "Handsignature", '<w:spacing w:before="720" w:after="80"/>', "") +
  paragraphStyle("Esignatures", "Esignatures", '<w:spacing w:before="240" w:after="80"/>', "") +
  paragraphStyle("Esignee", "Esignee", '<w:spacing w:before="160" w:after="80"/>', "") +
  paragraphStyle("Marginlabel", "Marginlabel", '<w:spacing w:before="120" w:after="80"/>', "<w:b/>") +
  paragraphStyle("SfsMeta", "SFS Metadata", '<w:spacing w:after="120"/>', "") +
  paragraphStyle("SfsEndmatter", "SFS End Matter", '<w:spacing w:before="240" w:after="120"/>', "") +
  paragraphStyle("FootnoteText", "footnote text", '<w:spacing w:after="0"/>', '<w:sz w:val="18"/>') +
  `  <w:style w:type="character" w:styleId="FootnoteReference">\n` +
  `    <w:name w:val="footnote reference"/>\n` +
  `    <w:rPr><w:vertAlign w:val="superscript"/></w:rPr>\n` +
  `  </w:style>\n` +
  `  <w:style w:type="character" w:styleId="Hyperlink">\n` +
  `    <w:name w:val="Hyperlink"/>\n` +
  `    <w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr>\n` +
  `  </w:style>\n` +
  `</w:styles>`;

/**
 * Converts Markdown source (with or without frontmatter) into a docx binary
 * buffer. The project's special syntax is evaluated (see export-model.ts).
 */
export function exportToDocx(markdownSource: string, options?: DocxExportOptions): Uint8Array {
  const doc = evaluateDocument(markdownSource);
  const { meta, frontmatterYaml } = doc;

  const title = String(options?.title || meta.title || meta.subject || "Asiakirja");
  const author = String(options?.author || meta.author || "");
  const dateIso = toW3cdtf(options?.date || meta.date);

  const writer = new DocxWriter(doc);
  const bodyParts = [writer.header(), writer.blocks(doc.blocks, { indent: 0, depth: 0 }), writer.endmatter()].filter(Boolean);
  // Word requires at least one paragraph
  if (bodyParts.length === 0) bodyParts.push("<w:p/>");

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">\n` +
    `<w:body>\n` +
    bodyParts.join("\n") +
    `\n<w:sectPr>` +
    `<w:pgSz w:w="11906" w:h="16838"/>` +
    `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>` +
    `</w:sectPr>\n` +
    `</w:body>\n` +
    `</w:document>`;

  const hasFootnotes = writer.footnotesXml.length > 0;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n` +
    `  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n` +
    `  <Default Extension="xml" ContentType="application/xml"/>\n` +
    `  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>\n` +
    `  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>\n` +
    `  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>\n` +
    (hasFootnotes
      ? `  <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>\n`
      : "") +
    `  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>\n` +
    `  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>\n` +
    `</Types>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>\n` +
    `  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>\n` +
    `  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>\n` +
    `</Relationships>`;

  const documentRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>\n` +
    `  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>\n` +
    (hasFootnotes
      ? `  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>\n`
      : "") +
    writer.hyperlinks
      .map(
        (href, idx) =>
          `  <Relationship Id="rIdLink${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(href)}" TargetMode="External"/>\n`,
      )
      .join("") +
    `</Relationships>`;

  const footnotesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">\n` +
    `<w:footnote w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:separator/></w:r></w:p></w:footnote>\n` +
    `<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>\n` +
    writer.footnotesXml.join("\n") +
    `\n</w:footnotes>`;

  const coreXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
    `xmlns:dcterms="http://purl.org/dc/terms/" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n` +
    `  <dc:title>${escapeXml(title)}</dc:title>\n` +
    `  <dc:creator>${escapeXml(author)}</dc:creator>\n` +
    `  <dc:description>${escapeXml(frontmatterYaml)}</dc:description>\n` +
    `  <dcterms:created xsi:type="dcterms:W3CDTF">${dateIso}</dcterms:created>\n` +
    `  <dcterms:modified xsi:type="dcterms:W3CDTF">${dateIso}</dcterms:modified>\n` +
    `</cp:coreProperties>`;

  const appXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">\n` +
    `  <Application>SFS 2487:2024 Web Editor</Application>\n` +
    `</Properties>`;

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(contentTypesXml),
    "_rels/.rels": strToU8(relsXml),
    "word/_rels/document.xml.rels": strToU8(documentRelsXml),
    "word/document.xml": strToU8(documentXml),
    "word/numbering.xml": strToU8(numberingXml(doc.agenda, writer.orderedNumbering)),
    "word/styles.xml": strToU8(STYLES_XML),
    "docProps/core.xml": strToU8(coreXml),
    "docProps/app.xml": strToU8(appXml),
  };
  if (hasFootnotes) files["word/footnotes.xml"] = strToU8(footnotesXml);
  return zipSync(files);
}


interface ParsedParagraph {
  text: string;
  isPageBreak: boolean;
  isHeading: number;
  isList: "bullet" | "ordered" | null;
  isHandsignature: boolean;
  isMarginlabel: boolean;
  /** Lower-cased paragraph style id. */
  style: string;
  /** The paragraph carries its own numbering (w:numPr). */
  hasNumPr: boolean;
  /** List nesting level (w:ilvl). */
  ilvl: number;
}

function parseNumberingXml(numberingXml: string): Map<string, "bullet" | "ordered"> {
  const map = new Map<string, "bullet" | "ordered">();
  try {
    const doc = parseXml(numberingXml);
    const abstractNums = doc.getElementsByTagNameNS("*", "abstractNum");
    const abstractNumTypes = new Map<string, "bullet" | "ordered">();
    for (let i = 0; i < abstractNums.length; i++) {
      const a = abstractNums[i];
      const aId = a.getAttribute("w:abstractNumId") || a.getAttribute("abstractNumId") || "";
      const numFmt = a.getElementsByTagNameNS("*", "numFmt")[0];
      const val = (numFmt?.getAttribute("w:val") || numFmt?.getAttribute("val") || "").toLowerCase();
      if (val === "bullet") {
        abstractNumTypes.set(aId, "bullet");
      } else {
        abstractNumTypes.set(aId, "ordered");
      }
    }
    const nums = doc.getElementsByTagNameNS("*", "num");
    for (let i = 0; i < nums.length; i++) {
      const n = nums[i];
      const numId = n.getAttribute("w:numId") || n.getAttribute("numId") || "";
      const aRef = n.getElementsByTagNameNS("*", "abstractNumId")[0];
      const aId = aRef?.getAttribute("w:val") || aRef?.getAttribute("val") || "";
      const type = abstractNumTypes.get(aId) || "bullet";
      map.set(numId, type);
    }
  } catch {
    // Ignore XML parsing errors
  }
  return map;
}

/**
 * Parses a paragraph DOM element into markdown text.
 */
function parseParagraphElement(
  p: Element,
  numberingMap?: Map<string, "bullet" | "ordered">,
  footnoteTexts?: Map<string, string>,
  linkTargets?: Map<string, string>,
): ParsedParagraph {
  // Check for page break
  const brElements = p.getElementsByTagNameNS("*", "br");
  for (let b = 0; b < brElements.length; b++) {
    const brType = brElements[b].getAttribute("w:type") || brElements[b].getAttribute("type");
    if (brType === "page") {
      return {
        text: "\\newpage",
        isPageBreak: true,
        isHeading: 0,
        isList: null,
        isHandsignature: false,
        isMarginlabel: false,
        style: "",
        hasNumPr: false,
        ilvl: 0,
      };
    }
  }

  // Check style for heading or list
  let isHeading = 0;
  let isList: "bullet" | "ordered" | null = null;

  const pStyleEl = p.getElementsByTagNameNS("*", "pStyle")[0];
  const styleVal = (pStyleEl?.getAttribute("w:val") || pStyleEl?.getAttribute("val") || "").toLowerCase();

  const isHandsignature = styleVal === "handsignature";
  const isMarginlabel = styleVal === "marginlabel";

  if (styleVal.includes("heading 1") || styleVal === "heading1" || styleVal === "otsikko 1" || styleVal === "otsikko1") {
    isHeading = 1;
  } else if (styleVal.includes("heading 2") || styleVal === "heading2" || styleVal === "otsikko 2" || styleVal === "otsikko2") {
    isHeading = 2;
  } else if (styleVal.includes("heading 3") || styleVal === "heading3" || styleVal === "otsikko 3" || styleVal === "otsikko3") {
    isHeading = 3;
  } else if (styleVal.includes("heading") || styleVal.includes("otsikko")) {
    isHeading = 3;
  }

  const numPrEl = p.getElementsByTagNameNS("*", "numPr")[0];
  const ilvlEl = numPrEl?.getElementsByTagNameNS("*", "ilvl")[0];
  const ilvl = parseInt(ilvlEl?.getAttribute("w:val") || ilvlEl?.getAttribute("val") || "0", 10) || 0;
  if (numPrEl) {
    const numIdEl = numPrEl.getElementsByTagNameNS("*", "numId")[0];
    const numIdVal = numIdEl?.getAttribute("w:val") || numIdEl?.getAttribute("val") || "";
    if (numberingMap?.has(numIdVal)) {
      isList = numberingMap.get(numIdVal)!;
    } else if (numIdVal === "2") {
      isList = "ordered";
    } else {
      isList = "bullet";
    }
  } else if (styleVal.includes("bullet") || styleVal.includes("luettelo")) {
    isList = "bullet";
  } else if (styleVal.includes("number") || styleVal.includes("numero")) {
    isList = "ordered";
  }

  // Parse runs
  let runsMd = "";
  const childNodes = Array.from(p.childNodes);

  for (const node of childNodes) {
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const localName = el.localName || el.nodeName.split(":").pop();

    if (localName === "r") {
      const rPr = el.getElementsByTagNameNS("*", "rPr")[0];
      const isBold = rPr ? rPr.getElementsByTagNameNS("*", "b").length > 0 : false;
      const isItalic = rPr ? rPr.getElementsByTagNameNS("*", "i").length > 0 : false;
      const isStrike = rPr ? rPr.getElementsByTagNameNS("*", "strike").length > 0 : false;
      const rFonts = rPr?.getElementsByTagNameNS("*", "rFonts")[0];
      const fontName = (rFonts?.getAttribute("w:ascii") || rFonts?.getAttribute("ascii") || "").toLowerCase();
      const isCode = fontName.includes("consolas") || fontName.includes("courier") || fontName.includes("mono");

      let runText = "";
      const rChildren = Array.from(el.childNodes);
      for (const rChild of rChildren) {
        if (rChild.nodeType !== 1) continue;
        const rEl = rChild as Element;
        const rName = rEl.localName || rEl.nodeName.split(":").pop();
        if (rName === "t") {
          runText += rEl.textContent || "";
        } else if (rName === "footnoteReference" && footnoteTexts) {
          const id = rEl.getAttribute("w:id") || rEl.getAttribute("id") || "";
          const note = footnoteTexts.get(id);
          if (note) runText += `^[${note}]`;
        } else if (rName === "br") {
          const brType = rEl.getAttribute("w:type") || rEl.getAttribute("type");
          if (brType !== "page") {
            runText += "\\\n";
          }
        }
      }

      if (!runText) continue;

      let formatted = runText;

      if (isCode) {
        formatted = `\`${formatted}\``;
      } else {
        if (isBold && isItalic) {
          formatted = formatInline(formatted, "***");
        } else if (isBold) {
          formatted = formatInline(formatted, "**");
        } else if (isItalic && !isHandsignature) {
          formatted = formatInline(formatted, "*");
        }
        if (isStrike) {
          formatted = formatInline(formatted, "~~");
        }
      }

      runsMd += formatted;
    } else if (localName === "hyperlink") {
      // Inline runs within hyperlink
      let linkText = "";
      const rEls = el.getElementsByTagNameNS("*", "r");
      for (let r = 0; r < rEls.length; r++) {
        const tEls = rEls[r].getElementsByTagNameNS("*", "t");
        for (let t = 0; t < tEls.length; t++) {
          linkText += tEls[t].textContent || "";
        }
      }
      const rId = el.getAttribute("r:id") || el.getAttributeNS?.(RELS_NS, "id") || "";
      const target = linkTargets?.get(rId);
      runsMd += target && linkText ? `[${linkText}](${target})` : linkText;
    }
  }

  return {
    text: runsMd.trim(),
    isPageBreak: false,
    isHeading,
    isList,
    isHandsignature,
    isMarginlabel,
    style: styleVal,
    hasNumPr: Boolean(numPrEl),
    ilvl,
  };
}

const RELS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/**
 * Reads word/_rels/document.xml.rels into relationship id -> external target.
 */
function parseHyperlinkTargets(relsXml: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const doc = parseXml(relsXml);
    const rels = doc.getElementsByTagNameNS("*", "Relationship");
    for (let i = 0; i < rels.length; i++) {
      const rel = rels[i];
      if (!(rel.getAttribute("Type") || "").endsWith("/hyperlink")) continue;
      map.set(rel.getAttribute("Id") || "", rel.getAttribute("Target") || "");
    }
  } catch {
    // Ignore XML parsing errors
  }
  return map;
}

/**
 * Reads word/footnotes.xml into footnote id -> inline Markdown text.
 */
function parseFootnotesXml(footnotesXml: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const doc = parseXml(footnotesXml);
    const notes = doc.getElementsByTagNameNS("*", "footnote");
    for (let i = 0; i < notes.length; i++) {
      const note = notes[i];
      const type = note.getAttribute("w:type") || note.getAttribute("type");
      if (type === "separator" || type === "continuationSeparator") continue;
      const id = note.getAttribute("w:id") || note.getAttribute("id") || "";
      const paras = note.getElementsByTagNameNS("*", "p");
      const texts: string[] = [];
      for (let j = 0; j < paras.length; j++) {
        const t = parseParagraphElement(paras[j]).text;
        if (t) texts.push(t);
      }
      map.set(id, texts.join(" "));
    }
  } catch {
    // Ignore XML parsing errors
  }
  return map;
}

function formatInline(str: string, wrapper: string): string {
  const m = str.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!m || !m[2]) return str;
  return `${m[1]}${wrapper}${m[2]}${wrapper}${m[3]}`;
}

/**
 * Parses a table DOM element into markdown GFM table.
 */
function parseTableElement(tbl: Element): string {
  const rows = tbl.getElementsByTagNameNS("*", "tr");
  if (rows.length === 0) return "";

  const tableData: string[][] = [];
  let maxCols = 0;

  for (let r = 0; r < rows.length; r++) {
    const rowEl = rows[r];
    const cells = rowEl.getElementsByTagNameNS("*", "tc");
    const rowData: string[] = [];
    for (let c = 0; c < cells.length; c++) {
      const cellEl = cells[c];
      const pEls = cellEl.getElementsByTagNameNS("*", "p");
      const pTexts: string[] = [];
      for (let p = 0; p < pEls.length; p++) {
        const parsed = parseParagraphElement(pEls[p]);
        if (parsed.text) pTexts.push(parsed.text);
      }
      const cellText = pTexts.join(" ").replace(/\|/g, "\\|").trim();
      rowData.push(cellText);
    }
    maxCols = Math.max(maxCols, rowData.length);
    tableData.push(rowData);
  }

  if (tableData.length === 0 || maxCols === 0) return "";

  // Normalize column count
  for (const row of tableData) {
    while (row.length < maxCols) {
      row.push("");
    }
  }

  const lines: string[] = [];
  // Header row
  lines.push(`| ${tableData[0].join(" | ")} |`);
  lines.push(`| ${Array(maxCols).fill("---").join(" | ")} |`);

  // Data rows
  for (let i = 1; i < tableData.length; i++) {
    lines.push(`| ${tableData[i].join(" | ")} |`);
  }

  return lines.join("\n");
}

/**
 * Converts a docx file (Uint8Array or ArrayBuffer) into a full Markdown document string.
 */
export function importFromDocx(docxBytes: Uint8Array | ArrayBuffer): string {
  const u8 = docxBytes instanceof Uint8Array ? docxBytes : new Uint8Array(docxBytes);
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(u8);
  } catch (err) {
    throw new Error(
      `Ei kelvollinen Word (.docx) -tiedosto: virheellinen tiedostomuoto (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  const documentXmlBytes = unzipped["word/document.xml"];
  if (!documentXmlBytes) {
    throw new Error("Ei kelvollinen Word (.docx) -tiedosto: word/document.xml puuttuu.");
  }

  const documentXml = strFromU8(documentXmlBytes);
  const doc = parseXml(documentXml);

  // Extract metadata from docProps/core.xml if present
  let titleFromCore = "";
  let authorFromCore = "";
  let dateFromCore = "";
  let frontmatterFromCore = "";

  const coreXmlBytes = unzipped["docProps/core.xml"];
  if (coreXmlBytes) {
    try {
      const coreXml = strFromU8(coreXmlBytes);
      const coreDoc = parseXml(coreXml);
      titleFromCore = coreDoc.getElementsByTagNameNS("*", "title")[0]?.textContent || "";
      authorFromCore = coreDoc.getElementsByTagNameNS("*", "creator")[0]?.textContent || "";
      frontmatterFromCore = coreDoc.getElementsByTagNameNS("*", "description")[0]?.textContent || "";
      const createdStr = coreDoc.getElementsByTagNameNS("*", "created")[0]?.textContent || "";
      if (createdStr) {
        const d = new Date(createdStr);
        if (!isNaN(d.getTime())) {
          const dd = String(d.getDate()).padStart(2, "0");
          const mm = String(d.getMonth() + 1).padStart(2, "0");
          const yyyy = d.getFullYear();
          dateFromCore = `${dd}.${mm}.${yyyy}`;
        }
      }
    } catch {
      // Ignore metadata parsing error
    }
  }

  const numberingXmlBytes = unzipped["word/numbering.xml"];
  const numberingMap = numberingXmlBytes
    ? parseNumberingXml(strFromU8(numberingXmlBytes))
    : new Map<string, "bullet" | "ordered">();

  const footnotesXmlBytes = unzipped["word/footnotes.xml"];
  const footnoteTexts = footnotesXmlBytes
    ? parseFootnotesXml(strFromU8(footnotesXmlBytes))
    : new Map<string, string>();

  const docRelsBytes = unzipped["word/_rels/document.xml.rels"];
  const linkTargets = docRelsBytes ? parseHyperlinkTargets(strFromU8(docRelsBytes)) : new Map<string, string>();

  // A document exported by this editor keeps its front matter in core.xml;
  // its title block, end matter and contact area are generated from it.
  const isOwnExport = Boolean(frontmatterFromCore && frontmatterFromCore.includes("doctype:"));

  const bodyEl = doc.getElementsByTagNameNS("*", "body")[0];
  if (!bodyEl) {
    throw new Error("Ei kelvollinen Word (.docx) -tiedosto: body-elementti puuttuu.");
  }

  const bodyLines: string[] = [];
  const children = Array.from(bodyEl.childNodes);

  // Ordered item counters per list level.
  let orderedCounters: number[] = [];
  let inList = false;
  let handsignatureBuffer: string[] = [];
  let esigneeBuffer: string[] = [];

  const flushHandsignatures = () => {
    if (handsignatureBuffer.length > 0) {
      bodyLines.push(`::: handsignature\n${handsignatureBuffer.join("\n")}\n:::\n`);
      handsignatureBuffer = [];
    }
    if (esigneeBuffer.length > 0) {
      bodyLines.push(`::: esignatures\n${esigneeBuffer.join("\n")}\n:::\n`);
      esigneeBuffer = [];
    }
  };

  // A block after a list needs a blank line, or Markdown would read it as a
  // lazy continuation of the last list item.
  const endList = () => {
    if (inList) bodyLines.push("");
    inList = false;
    orderedCounters = [];
  };

  for (const node of children) {
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const localName = el.localName || el.nodeName.split(":").pop();

    if (localName === "p") {
      const parsed = parseParagraphElement(el, numberingMap, footnoteTexts, linkTargets);

      // Generated from front matter (or a fixed sentence): not body content.
      if (
        parsed.style === "sfsmeta" ||
        parsed.style === "sfsendmatter" ||
        parsed.style === "esignatures" ||
        (isOwnExport && parsed.style === "title")
      ) {
        continue;
      }

      if (parsed.style === "esignee") {
        endList();
        if (handsignatureBuffer.length) flushHandsignatures();
        const [name, email] = parsed.text.split(/\\\r?\n/).map((s) => s.trim());
        esigneeBuffer.push(email ? `- ${name} <${email}>` : `- ${name}`);
        continue;
      }

      if (parsed.isHandsignature) {
        endList();
        if (esigneeBuffer.length) flushHandsignatures();
        handsignatureBuffer.push(parsed.text);
        continue;
      } else {
        flushHandsignatures();
      }

      if (parsed.isList && parsed.text && parsed.isHeading === 0) {
        const level = parsed.ilvl;
        const indent = "    ".repeat(level);
        orderedCounters.length = level + 1;
        if (parsed.isList === "bullet") {
          orderedCounters[level] = 0;
          bodyLines.push(`${indent}- ${parsed.text}`);
        } else {
          orderedCounters[level] = (orderedCounters[level] || 0) + 1;
          bodyLines.push(`${indent}${orderedCounters[level]}. ${parsed.text}`);
        }
        inList = true;
        continue;
      }

      if (!parsed.text) {
        // Empty paragraph: acts as vertical space
        endList();
        continue;
      }

      endList();

      if (parsed.isMarginlabel) {
        bodyLines.push(`::: marginlabel\n${parsed.text}\n:::\n`);
        continue;
      }

      if (parsed.isPageBreak) {
        bodyLines.push("\\newpage\n");
        continue;
      }

      if (parsed.isHeading > 0) {
        const prefix = "#".repeat(parsed.isHeading);
        // Our exports number headings through Word numbering; a heading
        // without it was a numberless {-} heading in the source.
        const unnumbered = isOwnExport && !parsed.hasNumPr ? " {-}" : "";
        bodyLines.push(`${prefix} ${parsed.text}${unnumbered}\n`);
        continue;
      }

      // Table caption ("Taulukko N" + caption) back to the pandoc ": " form.
      const caption = parsed.style === "caption" ? parsed.text.match(/^Taulukko\s+\d+\s+([\s\S]+)$/) : null;
      if (caption) {
        bodyLines.push(`: ${caption[1].trim()}\n`);
        continue;
      }

      // Check if paragraph is formatted as definition list (starts with bold term and colon)
      const defMatch = parsed.text.match(/^\*\*([^*:]+):\*\*\s*([\s\S]*)$/);
      if (defMatch) {
        const term = defMatch[1].trim();
        const rawDef = defMatch[2].trim();
        const defLines = rawDef
          .split(/\\?\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const formattedDef = defLines.join("\\\n    ");
        bodyLines.push(`${term}\n:   ${formattedDef}\n`);
        continue;
      }

      bodyLines.push(`${parsed.text}\n`);
    } else if (localName === "tbl") {
      flushHandsignatures();
      endList();
      const tblMd = parseTableElement(el);
      if (tblMd) {
        bodyLines.push(`${tblMd}\n`);
      }
    }
  }

  flushHandsignatures();

  const bodyContent = bodyLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // If core.xml contained the original preserved YAML frontmatter, restore it losslessly!
  if (isOwnExport) {
    return `---\n${frontmatterFromCore}\n---\n\n${bodyContent}\n`;
  }

  // Otherwise, construct clean, standard SFS 2487 frontmatter
  const today = new Date();
  const todayStr = `${String(today.getDate()).padStart(2, "0")}.${String(today.getMonth() + 1).padStart(2, "0")}.${today.getFullYear()}`;
  const effectiveTitle = titleFromCore || "Asiakirja";
  const effectiveAuthor = authorFromCore || "Etunimi Sukunimi";
  const effectiveDate = dateFromCore || todayStr;

  const synthesizedFrontmatter =
    `---\n` +
    `doctype: Muistio\n` +
    `title: ${effectiveTitle}\n` +
    `date: ${effectiveDate}\n` +
    `author: ${effectiveAuthor}\n` +
    `features: [no-endmatter-newpage]\n` +
    `---`;

  return `${synthesizedFrontmatter}\n\n${bodyContent}\n`;
}

/**
 * Client-side helper to trigger download of a generated docx file in the browser.
 */
export function downloadDocxFile(docxBytes: Uint8Array, fileName: string): void {
  const blob = new Blob([docxBytes as BlobPart], { type: DOCX_MIME_TYPE });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName.endsWith(".docx") ? fileName : `${fileName}.docx`;
  a.click();
  URL.revokeObjectURL(url);
}
