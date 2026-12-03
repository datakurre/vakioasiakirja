// Markdown -> standalone HTML document. The project's special syntax is
// evaluated through the shared export model (export-model.ts), so headings,
// lists, labels, captions, signatures and footnotes come out the same way as
// in the Word export.

import { evaluateDocument, runsToPlainText, type Block, type InlineRun } from "./export-model.ts";

export const HTML_MIME_TYPE = "text/html;charset=utf-8";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Only plain web/mail links and relative paths are kept as link targets or
// image sources; anything else (javascript:, data: …) is dropped.
function safeUrl(url: string, allowDataImage = false): string | null {
  const u = url.trim();
  if (!u) return null;
  if (allowDataImage && /^data:image\/(png|jpe?g|gif|webp);/i.test(u)) return u;
  const scheme = u.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!scheme) return u;
  return ["http", "https", "mailto", "tel"].includes(scheme[1].toLowerCase()) ? u : null;
}

const STYLE = `
:root { color-scheme: light; }
body { margin: 0; background: #fff; color: #111; font: 11pt/1.45 "Calibri", "Carlito", "Helvetica Neue", Arial, sans-serif; }
.sfs-document { max-width: 46rem; margin: 0 auto; padding: 2.5rem 1.5rem 4rem; }
.doc-meta { margin: 0 0 1.2rem; }
.doc-recipient, .doc-extrametadata { margin: 0 0 1.2rem; }
.doc-subject { margin: 1.2rem 0 0.2rem; font-weight: 700; }
.doc-title { margin: 0 0 1.6rem; font-size: 1.3em; }
h2, h3, h4, h5, h6 { font-size: 1em; margin: 1.6em 0 0.6em; }
h2 { margin-top: 2em; }
.heading-number { display: inline-block; min-width: 2.5em; }
p { margin: 0 0 0.9em; }
ul { list-style-type: "\\2013  "; }
ul, ol { margin: 0 0 0.9em; padding-left: 2em; }
li > p { margin-bottom: 0.3em; }
.labeled { display: grid; grid-template-columns: 11rem 1fr; gap: 0 1rem; margin: 0 0 0.9em; }
.labeled > dt { font-weight: 400; }
.labeled > dd { margin: 0; }
.labeled > dd > :last-child { margin-bottom: 0; }
.marginnote { font-weight: 700; }
figure { margin: 0 0 1.2em; }
figcaption { margin: 0.4em 0; }
.caption-label { margin-right: 1em; }
figure img { max-width: 100%; height: auto; }
table { border-collapse: collapse; border-top: 1px solid #888; border-bottom: 1px solid #888; }
th, td { padding: 0.3em 0.8em; text-align: left; vertical-align: top; }
thead th { border-bottom: 1px solid #888; }
tr.rule > td { border-top: 1px solid #888; }
code, pre { font-family: Consolas, "Liberation Mono", monospace; font-size: 0.95em; background: #f4f4f4; }
pre { padding: 0.6em 0.8em; overflow-x: auto; }
blockquote { margin: 0 0 0.9em; padding-left: 1em; border-left: 3px solid #ddd; }
.pagebreak { border: 0; border-top: 1px dashed #bbb; margin: 2em 0; }
.handsignature { margin-top: 3.2em; }
.esignatures { margin-top: 1.6em; }
.esignatures p { margin-bottom: 0.6em; }
.footnotes { margin-top: 2.5em; font-size: 0.9em; border-top: 1px solid #ccc; padding-top: 0.6em; }
.endmatter { margin-top: 2em; }
.contact { margin-top: 2.5em; }
a { color: #0b57a4; }
@media (max-width: 40rem) { .labeled { grid-template-columns: 1fr; } }
@media print {
  body { font-size: 11pt; }
  .sfs-document { max-width: none; padding: 0; }
  .pagebreak { border: 0; margin: 0; break-after: page; }
  a { color: inherit; }
}
`;

class HtmlWriter {
  runs(runs: InlineRun[]): string {
    let out = "";
    for (const r of runs) {
      if (r.format.footnote != null) {
        const n = r.format.footnote;
        out += `<sup class="footnote-ref"><a href="#fn-${n}" id="fnref-${n}">${n}</a></sup>`;
        continue;
      }
      let html = escapeHtml(r.text).replace(/\n/g, "<br>\n");
      if (r.format.code) html = `<code>${html}</code>`;
      if (r.format.strike) html = `<s>${html}</s>`;
      if (r.format.italic) html = `<em>${html}</em>`;
      if (r.format.bold) html = `<strong>${html}</strong>`;
      const href = r.format.href != null ? safeUrl(r.format.href) : null;
      if (href) html = `<a href="${escapeHtml(href)}">${html}</a>`;
      out += html;
    }
    return out;
  }

  blocks(blocks: Block[]): string {
    return blocks.map((b) => this.block(b)).join("\n");
  }

  block(b: Block): string {
    switch (b.type) {
      case "heading": {
        // The document title is the <h1>; body heading levels start at <h2>.
        const tag = `h${Math.min(b.level + 1, 6)}`;
        const num = b.number != null ? `<span class="heading-number">${escapeHtml(b.number)}</span> ` : "";
        const cls = b.number == null ? ' class="unnumbered"' : "";
        return `<${tag}${cls}>${num}${this.runs(b.runs)}</${tag}>`;
      }
      case "paragraph":
        return `<p>${this.runs(b.runs)}</p>`;
      case "marginnote":
        return `<p class="marginnote">${this.runs(b.runs)}</p>`;
      case "list": {
        const tag = b.ordered ? "ol" : "ul";
        const items = b.items
          .map((item, idx) => {
            const value = b.ordered ? ` value="${idx + 1}"` : "";
            // A tight one-paragraph item renders inline, like the PDF.
            const inner =
              item.blocks.length === 1 && item.blocks[0].type === "paragraph"
                ? this.runs(item.blocks[0].runs)
                : this.blocks(item.blocks);
            return `<li${value}>${inner}</li>`;
          })
          .join("\n");
        return `<${tag}>\n${items}\n</${tag}>`;
      }
      case "labeled":
        return `<dl class="labeled"><dt>${this.runs(b.label)}</dt><dd>${this.blocks(b.blocks)}</dd></dl>`;
      case "table": {
        const align = (col: number) => {
          const a = b.aligns[col];
          return a === "right" || a === "center" ? ` style="text-align: ${a}"` : "";
        };
        const caption = b.caption
          ? `<figcaption><span class="caption-label">${escapeHtml(b.caption.label)}</span>${this.runs(b.caption.runs)}</figcaption>\n`
          : "";
        const head = b.header.length
          ? `<thead><tr>${b.header.map((c, i) => `<th${align(i)}>${this.runs(c)}</th>`).join("")}</tr></thead>\n`
          : "";
        const rows = b.rows
          .map(
            (r) =>
              `<tr${r.ruleBefore ? ' class="rule"' : ""}>${r.cells.map((c, i) => `<td${align(i)}>${this.runs(c)}</td>`).join("")}</tr>`,
          )
          .join("\n");
        const table = `<table>\n${head}<tbody>\n${rows}\n</tbody>\n</table>`;
        return b.caption ? `<figure class="table">\n${caption}${table}\n</figure>` : table;
      }
      case "figure": {
        const src = safeUrl(b.src, true);
        const img = src ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(b.alt)}">\n` : "";
        return `<figure>\n${img}<figcaption><span class="caption-label">${escapeHtml(b.label)}</span>${this.runs(b.runs)}</figcaption>\n</figure>`;
      }
      case "code":
        return `<pre><code>${escapeHtml(b.text)}</code></pre>`;
      case "blockquote":
        return `<blockquote>\n${this.blocks(b.blocks)}\n</blockquote>`;
      case "pagebreak":
        return '<hr class="pagebreak">';
      case "handsignature":
        return b.lines.map((l) => `<p class="handsignature">${escapeHtml(l)}</p>`).join("\n");
      case "esignatures":
        return (
          `<div class="esignatures">\n<p>${escapeHtml(b.sentence)}</p>\n` +
          b.signees
            .map((s) => `<p>${escapeHtml(s.name)}${s.email ? `<br>\n${escapeHtml(s.email)}` : ""}</p>`)
            .join("\n") +
          `\n</div>`
        );
    }
  }
}

const lines = (ls: string[]) => ls.map(escapeHtml).join("<br>\n");

/**
 * Converts Markdown source (with or without front matter) into a complete,
 * standalone HTML document with the special syntax evaluated.
 */
export function exportToHtml(markdownSource: string): string {
  const doc = evaluateDocument(markdownSource);
  const h = doc.header;
  const w = new HtmlWriter();
  const parts: string[] = [];

  const header: string[] = [];
  const meta = [h.doctype ? `<strong>${escapeHtml(h.doctype)}</strong>` : "", ...[h.date, h.docid, h.confidentiality].map(escapeHtml)]
    .filter(Boolean)
    .join("<br>\n");
  if (meta) header.push(`<p class="doc-meta">${meta}</p>`);
  if (h.extrametadata.length) header.push(`<p class="doc-extrametadata">${lines(h.extrametadata)}</p>`);
  if (h.recipient.length) header.push(`<p class="doc-recipient">${lines(h.recipient)}</p>`);
  if (h.subject) header.push(`<p class="doc-subject">${escapeHtml(h.subject)}</p>`);
  if (h.title) header.push(`<h1 class="doc-title">${escapeHtml(h.title)}</h1>`);
  if (header.length) parts.push(`<header class="doc-header">\n${header.join("\n")}\n</header>`);

  parts.push(w.blocks(doc.blocks));

  if (doc.endmatter.length) {
    parts.push(
      `<section class="endmatter">\n` +
        doc.endmatter
          .map((e) => `<dl class="labeled"><dt>${escapeHtml(e.label)}</dt><dd>${lines(e.lines)}</dd></dl>`)
          .join("\n") +
        `\n</section>`,
    );
  }

  if (doc.contact && (doc.contact.name || doc.contact.lines.length)) {
    const c = doc.contact;
    parts.push(
      `<footer class="contact"><p><strong>${escapeHtml(c.name)}</strong>${c.lines.length ? "<br>\n" + lines(c.lines) : ""}</p></footer>`,
    );
  }

  if (doc.footnotes.length) {
    parts.push(
      `<section class="footnotes">\n<ol>\n` +
        doc.footnotes
          .map((f) => {
            const back = ` <a href="#fnref-${f.number}" aria-label="Takaisin tekstiin">↩</a>`;
            const [first, ...rest] = f.blocks;
            const body =
              first?.type === "paragraph"
                ? `${w.runs(first.runs)}${back}${rest.length ? "\n" + w.blocks(rest) : ""}`
                : `${w.blocks(f.blocks)}${back}`;
            return `<li id="fn-${f.number}" value="${f.number}">${body}</li>`;
          })
          .join("\n") +
        `\n</ol>\n</section>`,
    );
  }

  const title = h.title || runsToPlainText(firstHeading(doc.blocks)) || "Asiakirja";
  const headMeta: string[] = [];
  const author = doc.meta.author != null ? String(doc.meta.author) : "";
  if (author) headMeta.push(`<meta name="author" content="${escapeHtml(author)}">`);
  const keywords = doc.meta.keywords;
  if (keywords != null) {
    const kw = Array.isArray(keywords) ? keywords.map(String).join(", ") : String(keywords);
    headMeta.push(`<meta name="keywords" content="${escapeHtml(kw)}">`);
  }

  return (
    `<!DOCTYPE html>\n` +
    `<html lang="fi">\n` +
    `<head>\n` +
    `<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta name="generator" content="SFS 2487:2024 Web Editor">\n` +
    headMeta.map((m) => m + "\n").join("") +
    `<title>${escapeHtml(title)}</title>\n` +
    `<style>${STYLE}</style>\n` +
    `</head>\n` +
    `<body>\n` +
    `<article class="sfs-document">\n` +
    parts.filter(Boolean).join("\n") +
    `\n</article>\n` +
    `</body>\n` +
    `</html>\n`
  );
}

function firstHeading(blocks: Block[]): InlineRun[] {
  for (const b of blocks) if (b.type === "heading") return b.runs;
  return [];
}
