// Evaluated document model shared by the Word (.docx), HTML and plain-text
// exports. The source Markdown is parsed once and the project's special syntax
// is resolved the same way the Typst/PDF pipeline (md-to-typst.ts +
// sfs-2487-2024.typ) resolves it:
//
// - headings are numbered "1", "1.1", "1.1.1" (with `features: [agenda]`
//   "1.", "1.1.", "1.1.1."); `{-}` / `{.unnumbered}` headings get no number
//   and do not step the counter; other attribute blocks ({#id}) are stripped;
// - ordered lists are always numbered from 1 with "N." at every nesting level
//   (md-to-typst emits Typst `+` items, which ignore the Markdown start number);
//   bullet items use the Finnish en dash marker;
// - definition lists and `::: {.marginlabel label="…"}` become labelled blocks;
// - `::: handsignature`, `::: esignatures` and `::: pagebreak` / `\newpage`
//   (page breaks are ignored in every export) are evaluated; unknown divs
//   pass their content through;
// - a ": Otsikko" / "Table: Otsikko" line before a table becomes a numbered
//   "Taulukko N" caption, an image alone in a paragraph a "Kuva N" figure;
// - "--" / "---" become en / em dashes and straight quotes Finnish quotes,
//   like Typst markup does;
// - footnotes are numbered in reference order;
// - front matter fields are rendered as the title block, end matter
//   (Liitteet / Jakelu / Tiedoksi) and contact area.
//
// Markdown export is NOT built on this model: it downloads the source as-is.

import MarkdownIt from "markdown-it";
import deflist from "markdown-it-deflist";
import footnote from "markdown-it-footnote";
import yaml from "js-yaml";
import type Token from "markdown-it/lib/token.mjs";
import {
  HEADING_ATTR_RE,
  isDividerRow,
  parseFeatures,
  parseHeadingAttributes,
  segmentDivs,
} from "./md-to-typst.ts";

export interface InlineFormat {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  href?: string;
  /** Footnote reference mark (text holds the footnote number). */
  footnote?: number;
}

/** A run of text sharing one format; "\n" in `text` is a hard line break. */
export interface InlineRun {
  text: string;
  format: InlineFormat;
}

export interface ListItem {
  /** Resolved marker: "1.", "2.", … for ordered lists, "–" for bullets. */
  marker: string;
  blocks: Block[];
}

export interface TableRow {
  cells: InlineRun[][];
  /** A divider row (---) preceded this row: draw a horizontal rule above it. */
  ruleBefore: boolean;
}

export type Block =
  | { type: "heading"; level: number; number: string | null; runs: InlineRun[] }
  | { type: "paragraph"; runs: InlineRun[] }
  | { type: "list"; ordered: boolean; items: ListItem[] }
  | { type: "labeled"; label: InlineRun[]; blocks: Block[] }
  | { type: "marginnote"; runs: InlineRun[] }
  | {
      type: "table";
      caption: { label: string; runs: InlineRun[] } | null;
      aligns: Array<"left" | "center" | "right">;
      header: InlineRun[][];
      rows: TableRow[];
    }
  | { type: "figure"; src: string; alt: string; label: string; runs: InlineRun[] }
  | { type: "code"; text: string }
  | { type: "blockquote"; blocks: Block[] }
  | { type: "handsignature"; lines: string[] }
  | { type: "esignatures"; sentence: string; signees: Array<{ name: string; email: string }> };

export interface DocumentHeader {
  doctype: string;
  date: string;
  docid: string;
  confidentiality: string;
  recipient: string[];
  extrametadata: string[];
  subject: string;
  title: string;
}

export interface EvaluatedDocument {
  meta: Record<string, unknown>;
  frontmatterYaml: string;
  /** `features: [agenda]`: heading numbers carry a trailing period. */
  agenda: boolean;
  header: DocumentHeader;
  blocks: Block[];
  /** Footnotes in reference order; `number` matches the InlineFormat.footnote mark. */
  footnotes: Array<{ number: number; blocks: Block[] }>;
  /** End matter labels (Liitteet / Jakelu / Tiedoksi) with their lines. */
  endmatter: Array<{ label: string; lines: string[] }>;
  contact: { name: string; lines: string[] } | null;
}

/**
 * Extracts frontmatter YAML block and markdown body.
 */
export function extractFrontmatterAndBody(source: string): {
  frontmatterYaml: string;
  meta: Record<string, unknown>;
  body: string;
} {
  const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    return { frontmatterYaml: "", meta: {}, body: source };
  }
  const frontmatterYaml = m[1].trim();
  let meta: Record<string, unknown> = {};
  try {
    const loaded = yaml.load(frontmatterYaml);
    meta = loaded && typeof loaded === "object" ? (loaded as Record<string, unknown>) : {};
  } catch {
    meta = {};
  }
  return { frontmatterYaml, meta, body: m[2].replace(/\r\n/g, "\n") };
}

// Same parser configuration as md-to-typst.ts so the exports see the same
// token stream as the PDF pipeline.
const md = new MarkdownIt({ html: false, linkify: false, typographer: false }).use(deflist).use(footnote);

const PAGEBREAK_PARAGRAPH_RE = /^\\(newpage|pagebreak|clearpage)(\{\})?$/i;
const INLINE_PAGEBREAK_RE = /(?:^|(?<=[\s.,;!?]))\\(?:newpage|pagebreak|clearpage)(?:\{\})?(?=(?:[\s.,;!?]|$))/i;

/** Typst markup typography: "---" em dash, "--" en dash, Finnish quotes. */
export function typographize(text: string): string {
  return text.replace(/---/g, "—").replace(/--/g, "–").replace(/"/g, "”").replace(/'/g, "’");
}

/** Plain text of a run list (footnote marks included as their numbers). */
export function runsToPlainText(runs: InlineRun[]): string {
  return runs.map((r) => r.text).join("");
}

function scalarString(v: unknown): string {
  if (v == null) return "";
  if (v instanceof Date) {
    // YAML parses an unquoted ISO date into a Date; show it the standard's way.
    return `${v.getUTCDate()}.${v.getUTCMonth() + 1}.${v.getUTCFullYear()}`;
  }
  return String(v);
}

function toLines(v: unknown): string[] {
  if (v == null) return [];
  const raw = Array.isArray(v) ? v : [v];
  const lines = raw.flatMap((item) => scalarString(item).split(/\r?\n/));
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

interface FootnoteEnv {
  footnotes?: { list?: Array<{ tokens?: Token[]; content?: string }> };
}

class Evaluator {
  private headingCounters: number[] = [];
  private tableCount = 0;
  private figureCount = 0;
  private footnoteCount = 0;
  private expandingNotes = new Set<number>();
  private pendingCaption: InlineRun[] | null = null;
  private env: FootnoteEnv = {};
  // Block content of reference footnotes ([^id]: …), keyed by footnote id.
  private refNotes = new Map<number, Token[]>();
  private footnoteDefs = "";
  readonly footnotes: Array<{ number: number; blocks: Block[] }> = [];
  private agenda: boolean;

  constructor(agenda: boolean) {
    this.agenda = agenda;
  }

  // ---- inline ----

  private inlines(tokens: Token[], base: InlineFormat = {}): InlineRun[] {
    const runs: InlineRun[] = [];
    const format: InlineFormat = { ...base };
    const push = (text: string, extra: InlineFormat = {}) => {
      if (text) runs.push({ text, format: { ...format, ...extra } });
    };
    for (const t of tokens) {
      switch (t.type) {
        case "text":
          push(format.code ? t.content : typographize(t.content));
          break;
        case "softbreak":
          push(" ");
          break;
        case "hardbreak":
          push("\n");
          break;
        case "strong_open":
          format.bold = true;
          break;
        case "strong_close":
          format.bold = base.bold;
          break;
        case "em_open":
          format.italic = true;
          break;
        case "em_close":
          format.italic = base.italic;
          break;
        case "s_open":
          format.strike = true;
          break;
        case "s_close":
          format.strike = base.strike;
          break;
        case "code_inline":
          push(t.content, { code: true });
          break;
        case "link_open":
          format.href = t.attrGet("href") ?? "";
          break;
        case "link_close":
          format.href = base.href;
          break;
        case "image":
          // An inline image (not alone in its paragraph) keeps its alt text.
          push(typographize(t.content || t.attrGet("alt") || ""));
          break;
        case "footnote_ref": {
          const n = this.registerFootnote(t);
          runs.push({ text: String(n), format: { footnote: n } });
          break;
        }
        default:
          if (t.children) runs.push(...this.inlines(t.children, format));
          else if (t.content) push(typographize(t.content));
      }
    }
    return mergeRuns(runs);
  }

  private registerFootnote(t: Token): number {
    const n = ++this.footnoteCount;
    const id = (t.meta as { id?: number } | undefined)?.id;
    const entry = id != null ? this.env.footnotes?.list?.[id] : undefined;
    let blocks: Block[] = [];
    // A note that refers back to itself, directly or through another note, is
    // numbered but its text is not expanded again, so the walk terminates.
    if (id == null || !this.expandingNotes.has(id)) {
      if (id != null) this.expandingNotes.add(id);
      try {
        if (entry?.tokens) {
          // Inline note ^[…]: its tokens are inline children.
          const runs = this.inlines(entry.tokens);
          blocks = runs.length ? [{ type: "paragraph", runs }] : [];
        } else if (id != null && this.refNotes.has(id)) {
          blocks = this.blocks(this.refNotes.get(id)!, { i: 0 });
        }
      } finally {
        if (id != null) this.expandingNotes.delete(id);
      }
    }
    this.footnotes.push({ number: n, blocks });
    return n;
  }

  // ---- block ----

  setFootnoteDefinitions(defs: string): void {
    this.footnoteDefs = defs;
  }

  parseMarkdown(markdown: string): Block[] {
    const env: FootnoteEnv = {};
    // Fenced divs split the body into separately parsed segments; append the
    // document's footnote definitions so a reference resolves in any segment.
    const tokens = md.parse(this.footnoteDefs ? `${markdown}\n\n${this.footnoteDefs}\n` : markdown, env);
    const prevEnv = this.env;
    const prevNotes = this.refNotes;
    this.env = env;
    this.refNotes = collectReferenceNotes(tokens);
    try {
      return this.blocks(tokens, { i: 0 });
    } finally {
      this.env = prevEnv;
      this.refNotes = prevNotes;
    }
  }

  private blocks(tokens: Token[], cur: { i: number }, stop?: string): Block[] {
    const out: Block[] = [];
    while (cur.i < tokens.length) {
      const t = tokens[cur.i];
      if (stop && t.type === stop) break;
      switch (t.type) {
        case "heading_open": {
          out.push(this.heading(t, tokens[cur.i + 1]));
          cur.i += 3;
          continue;
        }
        case "paragraph_open": {
          out.push(...this.paragraph(tokens[cur.i + 1], tokens, cur.i + 3));
          cur.i += 3;
          continue;
        }
        case "bullet_list_open":
        case "ordered_list_open":
          out.push(this.list(tokens, cur));
          continue;
        case "dl_open":
          out.push(...this.definitionList(tokens, cur));
          continue;
        case "table_open":
          out.push(this.table(tokens, cur));
          continue;
        case "blockquote_open": {
          cur.i++;
          const inner = this.blocks(tokens, cur, "blockquote_close");
          cur.i++;
          out.push({ type: "blockquote", blocks: inner });
          continue;
        }
        case "fence":
        case "code_block":
          out.push({ type: "code", text: (t.content || "").replace(/\n$/, "") });
          cur.i++;
          continue;
        case "footnote_block_open": {
          // Reference note bodies are rendered at their reference site.
          while (cur.i < tokens.length && tokens[cur.i].type !== "footnote_block_close") cur.i++;
          cur.i++;
          continue;
        }
        default:
          cur.i++;
      }
    }
    return out;
  }

  private heading(open: Token, inline: Token): Block {
    const level = Number(open.tag.slice(1)) || 1;
    let runs = this.inlines(inline.children ?? []);
    const attr = parseHeadingAttributes(inline.content ?? "");
    if (attr.hasAttributes) runs = stripTrailing(runs, HEADING_ATTR_RE);
    let number: string | null = null;
    if (!attr.unnumbered) {
      // Typst counter(heading): step this level, reset deeper ones.
      const c = this.headingCounters;
      while (c.length < level) c.push(0);
      c.length = level;
      c[level - 1]++;
      number = c.join(".") + (this.agenda ? "." : "");
    }
    return { type: "heading", level, number, runs };
  }

  private paragraph(inline: Token, tokens: Token[], next: number): Block[] {
    const content = (inline.content ?? "").trim();
    if (PAGEBREAK_PARAGRAPH_RE.test(content)) return [];
    const children = inline.children ?? [];
    const visible = children.filter((c) => c.type !== "softbreak");
    if (visible.length === 1 && visible[0].type === "image") {
      const img = visible[0];
      const alt = img.content || "";
      this.figureCount++;
      const runs = img.children?.length ? this.inlines(img.children) : [{ text: typographize(alt), format: {} }];
      return [{ type: "figure", src: img.attrGet("src") ?? "", alt, label: `Kuva ${this.figureCount}`, runs }];
    }
    const cap = content.match(/^(?:Table:|:)\s+([\s\S]+)$/);
    if (cap && nextBlockIsTable(tokens, next)) {
      this.pendingCaption = stripLeading(this.inlines(children), /^(?:Table:|:)\s+/);
      return [];
    }
    // A \newpage inside running text is a page break, which no export emits,
    // so it is dropped and the paragraph carries on.
    const runs = this.inlines(children).flatMap((run) => {
      if (run.format.code || !INLINE_PAGEBREAK_RE.test(run.text)) return [run];
      const text = run.text.replace(new RegExp("[ \\t]*" + INLINE_PAGEBREAK_RE.source, "gi"), "");
      return text ? [{ ...run, text }] : [];
    });
    const rest = trimRuns(runs);
    return rest.length ? [{ type: "paragraph", runs: rest }] : [];
  }

  private list(tokens: Token[], cur: { i: number }): Block {
    const ordered = tokens[cur.i].type === "ordered_list_open";
    const close = ordered ? "ordered_list_close" : "bullet_list_close";
    const items: ListItem[] = [];
    cur.i++;
    while (cur.i < tokens.length && tokens[cur.i].type !== close) {
      if (tokens[cur.i].type === "list_item_open") {
        cur.i++;
        const blocks = this.blocks(tokens, cur, "list_item_close");
        cur.i++;
        items.push({ marker: ordered ? `${items.length + 1}.` : "–", blocks });
      } else cur.i++;
    }
    cur.i++;
    return { type: "list", ordered, items };
  }

  private definitionList(tokens: Token[], cur: { i: number }): Block[] {
    const out: Block[] = [];
    cur.i++; // dl_open
    while (cur.i < tokens.length && tokens[cur.i].type !== "dl_close") {
      if (tokens[cur.i].type === "dt_open") {
        const label = this.inlines(tokens[cur.i + 1].children ?? []);
        cur.i += 3;
        const blocks: Block[] = [];
        while (cur.i < tokens.length && tokens[cur.i].type === "dd_open") {
          cur.i++;
          blocks.push(...this.blocks(tokens, cur, "dd_close"));
          cur.i++;
        }
        out.push({ type: "labeled", label, blocks });
      } else cur.i++;
    }
    cur.i++;
    return out;
  }

  private table(tokens: Token[], cur: { i: number }): Block {
    const aligns: Array<"left" | "center" | "right"> = [];
    const header: InlineRun[][] = [];
    const rows: TableRow[] = [];
    let inHeader = false;
    let cells: InlineRun[][] = [];
    let raw: string[] = [];
    let ruleBefore = false;
    cur.i++;
    while (cur.i < tokens.length && tokens[cur.i].type !== "table_close") {
      const t = tokens[cur.i];
      switch (t.type) {
        case "thead_open":
          inHeader = true;
          break;
        case "thead_close":
          inHeader = false;
          break;
        case "tr_open":
          cells = [];
          raw = [];
          break;
        case "tr_close":
          if (inHeader) header.push(...cells);
          else if (isDividerRow(raw)) ruleBefore = rows.length > 0;
          else {
            rows.push({ cells, ruleBefore });
            ruleBefore = false;
          }
          break;
        case "th_open":
        case "td_open": {
          if (inHeader) {
            const style = t.attrGet("style") ?? "";
            aligns.push(style.includes("right") ? "right" : style.includes("center") ? "center" : "left");
          }
          const inline = tokens[cur.i + 1];
          raw.push((inline?.content ?? "").trim());
          cells.push(trimRuns(this.inlines(inline?.children ?? [])));
          cur.i += 2;
          break;
        }
      }
      cur.i++;
    }
    cur.i++;
    let caption: { label: string; runs: InlineRun[] } | null = null;
    if (this.pendingCaption) {
      this.tableCount++;
      caption = { label: `Taulukko ${this.tableCount}`, runs: this.pendingCaption };
      this.pendingCaption = null;
    }
    return { type: "table", caption, aligns, header, rows };
  }

  // ---- fenced divs ----

  handsignature(inner: string): Block {
    const lines = inner
      .split("\n")
      .map((l) => l.replace(/\\\s*$/, "").trim())
      .filter((l) => l.length)
      .map(typographize);
    return { type: "handsignature", lines };
  }

  esignatures(inner: string): Block[] {
    const tokens = md.parse(inner, {});
    const signees: Array<{ name: string; email: string }> = [];
    let depth = 0;
    for (const t of tokens) {
      if (t.type === "list_item_open") depth++;
      else if (t.type === "list_item_close") depth--;
      else if (t.type === "inline" && depth > 0) {
        let email: string | undefined;
        const nameTokens: Token[] = [];
        let inLink = false;
        for (const c of t.children ?? []) {
          if (c.type === "link_open" && (c.attrGet("href") ?? "").startsWith("mailto:")) {
            email = (c.attrGet("href") ?? "").replace(/^mailto:/, "");
            inLink = true;
          } else if (c.type === "link_close") inLink = false;
          else if (!inLink && email === undefined) nameTokens.push(c);
        }
        const name = runsToPlainText(this.inlines(nameTokens)).replace(/[\s,]+$/, "");
        signees.push({ name, email: email ?? "" });
      }
    }
    // Malformed block (the PDF build rejects it): keep the content visible.
    if (!signees.length) return this.parseMarkdown(inner);
    return [{ type: "esignatures", sentence: "Tämä asiakirja on sähköisesti allekirjoitettu.", signees }];
  }
}

// Footnote definitions ("[^id]: text" plus indented continuation lines) of
// the whole body, so they can be resolved from every div segment.
function extractFootnoteDefinitions(body: string): string {
  const out: string[] = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/^ {0,3}\[\^[^\]\s]+\]:/.test(lines[i])) continue;
    const def = [lines[i]];
    while (i + 1 < lines.length && (/^( {4}|\t)/.test(lines[i + 1]) || (lines[i + 1].trim() === "" && /^( {4}|\t)/.test(lines[i + 2] ?? "")))) {
      def.push(lines[++i]);
    }
    out.push(def.join("\n"));
  }
  return out.join("\n\n");
}

function collectReferenceNotes(tokens: Token[]): Map<number, Token[]> {
  const notes = new Map<number, Token[]>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== "footnote_open") continue;
    const id = (tokens[i].meta as { id?: number } | undefined)?.id;
    const body: Token[] = [];
    i++;
    while (i < tokens.length && tokens[i].type !== "footnote_close") {
      if (tokens[i].type !== "footnote_anchor") body.push(tokens[i]);
      i++;
    }
    if (id != null) notes.set(id, body);
  }
  return notes;
}

function nextBlockIsTable(tokens: Token[], j: number): boolean {
  while (j < tokens.length) {
    const ty = tokens[j].type;
    if (ty === "table_open") return true;
    if (ty.endsWith("_open") || ty === "hr" || ty === "fence" || ty === "code_block") return false;
    j++;
  }
  return false;
}

function sameFormat(a: InlineFormat, b: InlineFormat): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.code === !!b.code &&
    !!a.strike === !!b.strike &&
    a.href === b.href &&
    a.footnote === undefined &&
    b.footnote === undefined
  );
}

function mergeRuns(runs: InlineRun[]): InlineRun[] {
  const out: InlineRun[] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && sameFormat(last.format, r.format)) last.text += r.text;
    else out.push({ text: r.text, format: { ...r.format } });
  }
  return out;
}

function trimRuns(runs: InlineRun[]): InlineRun[] {
  const out = runs.map((r) => ({ ...r }));
  while (out.length && !out[0].format.code && !out[0].text.trimStart()) out.shift();
  while (out.length && !out[out.length - 1].format.code && !out[out.length - 1].text.trimEnd()) out.pop();
  if (out.length && !out[0].format.code) out[0].text = out[0].text.trimStart();
  if (out.length && !out[out.length - 1].format.code) out[out.length - 1].text = out[out.length - 1].text.trimEnd();
  return out;
}

function stripTrailing(runs: InlineRun[], re: RegExp): InlineRun[] {
  const out = runs.map((r) => ({ ...r }));
  const last = out[out.length - 1];
  if (last) last.text = last.text.replace(re, "");
  return trimRuns(out);
}

function stripLeading(runs: InlineRun[], re: RegExp): InlineRun[] {
  const out = runs.map((r) => ({ ...r }));
  if (out[0]) out[0].text = out[0].text.replace(re, "");
  return trimRuns(out);
}

function isAgenda(meta: Record<string, unknown>): boolean {
  try {
    return parseFeatures(meta).agenda === true;
  } catch {
    // Invalid feature list (the PDF build reports it); be lenient here.
    const f = meta.features;
    return (Array.isArray(f) ? f.map(String) : [String(f ?? "")]).includes("agenda");
  }
}

/**
 * Parses a Markdown document (with or without front matter) and evaluates the
 * project's special syntax into a format-neutral block model.
 */
export function evaluateDocument(source: string): EvaluatedDocument {
  const { frontmatterYaml, meta, body } = extractFrontmatterAndBody(source);
  const agenda = isAgenda(meta);
  const ev = new Evaluator(agenda);
  ev.setFootnoteDefinitions(extractFootnoteDefinitions(body));
  const blocks: Block[] = [];
  for (const seg of segmentDivs(body)) {
    const name = (seg.name ?? "").toLowerCase();
    if (seg.kind === "markdown") blocks.push(...ev.parseMarkdown(seg.text));
    else if (name === "handsignature") blocks.push(ev.handsignature(seg.text));
    else if (name === "esignatures") blocks.push(...ev.esignatures(seg.text));
    else if (name === "marginlabel") {
      const inner = ev.parseMarkdown(seg.text);
      if (seg.label != null) {
        blocks.push({ type: "labeled", label: [{ text: typographize(seg.label), format: {} }], blocks: inner });
      } else {
        // Label-less form (`::: marginlabel` + text): a bold note at the margin.
        for (const b of inner) blocks.push(b.type === "paragraph" ? { type: "marginnote", runs: b.runs } : b);
      }
    } else if (name === "pagebreak" || name === "newpage") {
      // Page breaks are ignored in every export; any content is kept.
      if (seg.text.trim()) blocks.push(...ev.parseMarkdown(seg.text));
    } else blocks.push(...ev.parseMarkdown(seg.text));
  }

  const s = (k: string) => typographize(scalarString(meta[k]));
  const header: DocumentHeader = {
    doctype: s("doctype"),
    date: s("date"),
    docid: s("docid"),
    confidentiality: s("confidentiality"),
    recipient: toLines(meta.recipient).map(typographize),
    extrametadata: toLines(meta.extrametadata).map(typographize),
    subject: s("subject"),
    title: s("title"),
  };

  const endmatter: Array<{ label: string; lines: string[] }> = [];
  for (const [key, label] of [
    ["attachments", "Liitteet"],
    ["distribution", "Jakelu"],
    ["forinformation", "Tiedoksi"],
  ] as const) {
    const lines = toLines(meta[key]).map(typographize);
    if (lines.length) endmatter.push({ label, lines });
  }

  let contact: EvaluatedDocument["contact"] = null;
  if (meta.contact != null && typeof meta.contact === "object") {
    const c = meta.contact as Record<string, unknown>;
    contact = { name: typographize(scalarString(c.name)), lines: toLines(c.lines).map(typographize) };
  }

  return { meta, frontmatterYaml, agenda, header, blocks, footnotes: ev.footnotes, endmatter, contact };
}
