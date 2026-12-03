import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { unzipSync, zipSync, strFromU8 } from "fflate";

// Setup DOMParser for Node test environment
const jsdom = new JSDOM();
(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = jsdom.window.DOMParser;

import { exportToDocx, importFromDocx, extractFrontmatterAndBody } from "../src/docx.ts";
import { exportToHtml } from "../src/html-export.ts";
import { exportToTxt } from "../src/txt-export.ts";

test("extractFrontmatterAndBody: splits YAML frontmatter from document body", () => {
  const source = `---
doctype: Muistio
title: Testiasiakirja
date: 17.11.2026
author: Etunimi Sukunimi
---

# Otsikko

Tämä on kappale.`;

  const { frontmatterYaml, meta, body } = extractFrontmatterAndBody(source);
  assert.equal(meta.doctype, "Muistio");
  assert.equal(meta.title, "Testiasiakirja");
  assert.equal(meta.date, "17.11.2026");
  assert.equal(meta.author, "Etunimi Sukunimi");
  assert.ok(frontmatterYaml.includes("doctype: Muistio"));
  assert.ok(body.includes("# Otsikko"));
});

test("exportToDocx: generates valid docx zip with expected XML parts", () => {
  const md = `---
doctype: Muistio
title: Hallituksen kokous
author: Sihteeri Sukunimi
date: 17.11.2026
---

# 1 Kokouksen avaus

Puheenjohtaja avasi kokouksen klo 18.00.

## 2 Läsnäolijat

- Etunimi Sukunimi, puheenjohtaja
- Toinen Sukunimi, sihteeri

1. Ensimmäinen asia
2. Toinen asia

| Nimi | Rooli |
| --- | --- |
| Matti Meikäläinen | Jäsen |
| Maija Meikäläinen | Varajäsen |

\\newpage

Aika ja paikka
: Helsinki 17.11.2026

::: handsignature
Etunimi Sukunimi, puheenjohtaja
:::
`;

  const docxBytes = exportToDocx(md);
  assert.ok(docxBytes.length > 500, "Docx file size should be substantial");

  const unzipped = unzipSync(docxBytes);
  assert.ok(unzipped["[Content_Types].xml"], "Content_Types.xml must exist");
  assert.ok(unzipped["_rels/.rels"], "_rels/.rels must exist");
  assert.ok(unzipped["word/_rels/document.xml.rels"], "document.xml.rels must exist");
  assert.ok(unzipped["word/document.xml"], "word/document.xml must exist");
  assert.ok(unzipped["word/styles.xml"], "word/styles.xml must exist");
  assert.ok(unzipped["word/numbering.xml"], "word/numbering.xml must exist");
  assert.ok(unzipped["docProps/core.xml"], "docProps/core.xml must exist");

  const docXml = strFromU8(unzipped["word/document.xml"]);
  assert.ok(docXml.includes('w:val="Heading1"'), "Document must contain Heading1 style");
  assert.ok(docXml.includes('w:val="Heading2"'), "Document must contain Heading2 style");
  assert.ok(docXml.includes('w:val="ListBullet"'), "Document must contain ListBullet");
  assert.ok(docXml.includes('w:val="ListNumber"'), "Document must contain ListNumber");
  assert.ok(docXml.includes("<w:tbl>"), "Document must contain a table");
  assert.ok(!docXml.includes('<w:br w:type="page"/>'), "Page break directives are ignored");
  assert.ok(docXml.includes("Aika ja paikka"), "Document must contain definition list term");
  assert.ok(docXml.includes("Etunimi Sukunimi, puheenjohtaja"), "Document must contain signature");

  const coreXml = strFromU8(unzipped["docProps/core.xml"]);
  assert.ok(coreXml.includes("<dc:title>Hallituksen kokous</dc:title>"));
  assert.ok(coreXml.includes("<dc:creator>Sihteeri Sukunimi</dc:creator>"));
  assert.ok(coreXml.includes("doctype: Muistio"), "core.xml preserves original frontmatter");
});

test("importFromDocx: imports docx back into Markdown body and restores frontmatter", () => {
  const originalMd = `---
doctype: Muistio
title: Yhdistyksen vuosikokous
date: 17.11.2026
author: Etunimi Sukunimi
features:
  - no-endmatter-newpage
---

# 1 Kokouksen laillisuus ja päätösvaltaisuus

Kokous todettiin **laillisesti koollekutsutuksi** ja *päätösvaltaiseksi*.

## 2 Asialista

- Kohta A
- Kohta B

1. Päätös ensimmäinen
2. Päätös toinen

| Asia | Tila |
| --- | --- |
| Talous | Hyväksytty |
| Toiminta | Käsitelty |

\\newpage

# 3 Seuraava kokous

Sovittiin seuraavasta tapaamisesta.`;

  const docxBytes = exportToDocx(originalMd);
  const importedMd = importFromDocx(docxBytes);

  assert.ok(importedMd.includes("doctype: Muistio"), "Restores doctype in frontmatter");
  assert.ok(importedMd.includes("title: Yhdistyksen vuosikokous"), "Restores title");
  assert.ok(importedMd.includes("# 1 Kokouksen laillisuus ja päätösvaltaisuus"), "Restores Heading 1");
  assert.ok(importedMd.includes("## 2 Asialista"), "Restores Heading 2");
  assert.ok(importedMd.includes("**laillisesti koollekutsutuksi**"), "Preserves bold formatting");
  assert.ok(importedMd.includes("*päätösvaltaiseksi*"), "Preserves italic formatting");
  assert.ok(importedMd.includes("- Kohta A"), "Preserves bullet list");
  assert.ok(importedMd.includes("- Kohta B"), "Preserves bullet list");
  assert.ok(importedMd.includes("1. Päätös ensimmäinen"), "Preserves ordered list");
  assert.ok(importedMd.includes("2. Päätös toinen"), "Preserves ordered list");
  assert.ok(importedMd.includes("| Asia | Tila |"), "Preserves table header");
  assert.ok(importedMd.includes("| Talous | Hyväksytty |"), "Preserves table data");
  assert.ok(!importedMd.includes("\\newpage"), "Page break directives do not survive export");
  assert.ok(importedMd.includes("# 3 Seuraava kokous"), "Preserves heading after page break");
});

test("importFromDocx: synthesizes clean SFS 2487 frontmatter for external docx files", () => {
  const md = `# Ulkoinen asiakirja

Tämä on O365 Wordissa luotu teksti.`;

  const docxBytes = exportToDocx(md, {
    title: "O365 Muistio",
    author: "Matti Meikäläinen",
    date: "17.11.2026",
  });

  const unzipped = unzipSync(docxBytes);
  const coreXml = strFromU8(unzipped["docProps/core.xml"]).replace(
    /<dc:description>[\s\S]*?<\/dc:description>/,
    "<dc:description></dc:description>",
  );

  unzipped["docProps/core.xml"] = new TextEncoder().encode(coreXml);
  const modifiedZip = zipSync(unzipped);

  const imported = importFromDocx(modifiedZip);
  assert.ok(imported.startsWith("---\n"), "Must start with frontmatter delimiter");
  assert.ok(imported.includes("doctype: Muistio"), "Synthesizes standard SFS 2487 doctype");
  assert.ok(imported.includes("title: O365 Muistio"), "Uses title from docx core metadata");
  assert.ok(imported.includes("author: Matti Meikäläinen"), "Uses author from docx core metadata");
  assert.ok(imported.includes("# Ulkoinen asiakirja"), "Includes body heading");
});

test("importFromDocx: throws clear error for invalid zip or missing document.xml", () => {
  const invalidBytes = new Uint8Array([1, 2, 3, 4, 5]);
  assert.throws(
    () => {
      importFromDocx(invalidBytes);
    },
    /Ei kelvollinen Word/i,
  );
});

test("exportToDocx & importFromDocx: handles definition lists and inline code round-trip", () => {
  const md = `---
doctype: Muistio
title: Määritykset
---

Kokouspaikka
: Etäyhteys Teams

Järjestelmä
: \`typst-ts-renderer\` versio 0.7.0
`;

  const docx = exportToDocx(md);
  const imported = importFromDocx(docx);
  assert.ok(imported.includes("Kokouspaikka"), "Contains definition term");
  assert.ok(imported.includes("Etäyhteys Teams"), "Contains definition text");
  assert.ok(imported.includes("`typst-ts-renderer`"), "Contains inline code");
});

test("exportToDocx: handles empty body without crashing", () => {
  const md = `---
doctype: Muistio
title: Tyhjä
---
`;
  const docx = exportToDocx(md);
  assert.ok(docx.length > 0);
  const imported = importFromDocx(docx);
  assert.ok(imported.includes("doctype: Muistio"));
});

test("exportToDocx & importFromDocx: preserves multiline definition lists, handsignature, and marginlabel", () => {
  const source = `---
doctype: Muistio
title: Monirivinen testi
date: 17.11.2026
author: Etunimi Sukunimi
features: [no-endmatter-newpage]
---

Aika ja paikka
:   17.11.2026 klo 18.00\\
    Kokoushuone A

Osallistujat
:   Etunimi Sukunimi\\
    Toinen Sukunimi\\
    Kolmas Sukunimi

::: marginlabel
Tärkeä huomio marginaalissa
:::

# Käsiteltävä asia

Sisältöä tähän.

::: handsignature
Etunimi Sukunimi, puheenjohtaja
Toinen Sukunimi, sihteeri
:::`;

  const docx = exportToDocx(source);
  const imported = importFromDocx(docx);

  assert.ok(imported.includes("Aika ja paikka"), "Must include term 'Aika ja paikka'");
  assert.ok(imported.includes("Kokoushuone A"), "Must include second line of definition");
  assert.ok(imported.includes("Osallistujat"), "Must include term 'Osallistujat'");
  assert.ok(imported.includes("Toinen Sukunimi"), "Must include second participant");
  assert.ok(imported.includes("::: marginlabel"), "Must preserve marginlabel block");
  assert.ok(imported.includes("Tärkeä huomio marginaalissa"), "Must include marginlabel text");
  assert.ok(imported.includes("::: handsignature"), "Must preserve handsignature block");
  assert.ok(imported.includes("Etunimi Sukunimi, puheenjohtaja"), "Must include first signature");
  assert.ok(imported.includes("Toinen Sukunimi, sihteeri"), "Must include second signature");
});

// ---- Regression tests for the evaluated docx export ----

function docxParts(md: string): Record<string, string> {
  const unzipped = unzipSync(exportToDocx(md));
  const out: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(unzipped)) out[name] = strFromU8(bytes);
  return out;
}

/** Paragraphs of document.xml as { style, numId, ilvl, text }. */
function paragraphs(docXml: string) {
  const doc = new jsdom.window.DOMParser().parseFromString(docXml, "application/xml");
  return Array.from(doc.getElementsByTagNameNS("*", "body")[0].children)
    .filter((el) => el.localName === "p")
    .map((p) => {
      const attr = (name: string) => p.getElementsByTagNameNS("*", name)[0]?.getAttribute("w:val") ?? null;
      const text = Array.from(p.getElementsByTagNameNS("*", "t"))
        .map((t) => t.textContent)
        .join("");
      return { style: attr("pStyle"), numId: attr("numId"), ilvl: attr("ilvl"), text };
    });
}

const RICH = `---
doctype: Pöytäkirja
title: Hallituksen kokous
date: 17.11.2026
features: [agenda]
attachments: [Talousraportti]
---

# Esityslista {-}

# Kokouksen avaus

Teksti[^1] ja [linkki](https://example.com) sekä ~~poisto~~ ja \`koodi\`.

## Alakohta {#ali}

3. Kolmas
4. Neljäs
   - sisä a
   - sisä b
5. Viides

Väliteksti.

1. Uusi lista
   1. Sisäkkäinen

# Talous

: Talousluvut

| Erä | Summa |
|:----|------:|
| Tulot | 100 |
| --- | --- |
| Yhteensä | 100 |

::: {.marginlabel label="Päätös"}
Hyväksyttiin.
:::

::: esignatures
- Matti Meikäläinen <matti@example.com>
:::

[^1]: Alaviite.
`;

test("exportToDocx: every package part is well-formed XML", () => {
  const parts = docxParts(RICH);
  for (const [name, xml] of Object.entries(parts)) {
    const doc = new jsdom.window.DOMParser().parseFromString(xml, "application/xml");
    assert.equal(doc.getElementsByTagName("parsererror").length, 0, `${name} must be well-formed`);
  }
});

test("exportToDocx: headings use Word numbering, {-} headings are numberless and attributes stripped", () => {
  const parts = docxParts(RICH);
  const ps = paragraphs(parts["word/document.xml"]);
  const headings = ps.filter((p) => p.style?.startsWith("Heading"));
  assert.deepEqual(
    headings.map((h) => [h.style, h.text, h.numId, h.ilvl]),
    [
      ["Heading1", "Esityslista", null, null],
      ["Heading1", "Kokouksen avaus", "3", "0"],
      ["Heading2", "Alakohta", "3", "1"],
      ["Heading1", "Talous", "3", "0"],
    ],
  );
  // features: [agenda] -> "1.", "1.1."
  assert.ok(parts["word/numbering.xml"].includes('<w:lvlText w:val="%1."/>'));
  assert.ok(parts["word/numbering.xml"].includes('<w:lvlText w:val="%1.%2."/>'));
  assert.ok(!parts["word/document.xml"].includes("{-}"));
  assert.ok(!parts["word/document.xml"].includes("{#ali}"));
});

test("exportToDocx: each ordered list restarts at 1 and nested lists keep their level and type", () => {
  const parts = docxParts(RICH);
  const ps = paragraphs(parts["word/document.xml"]).filter((p) => p.style === "ListNumber" || p.style === "ListBullet");
  assert.deepEqual(
    ps.map((p) => [p.style, p.text, p.ilvl]),
    [
      ["ListNumber", "Kolmas", "0"],
      ["ListNumber", "Neljäs", "0"],
      ["ListBullet", "sisä a", "1"],
      ["ListBullet", "sisä b", "1"],
      ["ListNumber", "Viides", "0"],
      ["ListNumber", "Uusi lista", "0"],
      ["ListNumber", "Sisäkkäinen", "1"],
    ],
  );
  const [first, , , , , second, nested] = ps;
  assert.notEqual(first.numId, second.numId, "Separate lists must not continue each other's numbering");
  assert.notEqual(second.numId, nested.numId);
  const numbering = parts["word/numbering.xml"];
  for (const p of [first, second, nested]) {
    assert.match(
      numbering,
      new RegExp(`<w:num w:numId="${p.numId}"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="${p.ilvl}"><w:startOverride w:val="1"/>`),
    );
  }
  assert.ok(numbering.includes('<w:lvlText w:val="–"/>'), "Bullets use the en dash like the PDF");
});

test("exportToDocx: evaluates fenced divs, captions, divider rows and footnotes", () => {
  const parts = docxParts(RICH);
  const docXml = parts["word/document.xml"];
  const ps = paragraphs(docXml);
  assert.ok(!docXml.includes(":::"), "Fenced div markers must not leak into the document");
  assert.ok(ps.some((p) => p.text === "Päätös: Hyväksyttiin."), "marginlabel div with label");
  assert.ok(ps.some((p) => p.style === "Esignee" && p.text === "Matti Meikäläinenmatti@example.com"));
  assert.ok(ps.some((p) => p.style === "Caption" && p.text === "Taulukko 1 Talousluvut"));
  assert.ok(!docXml.includes(": Talousluvut"));
  assert.ok(!docXml.includes("<w:t xml:space=\"preserve\">---</w:t>"), "Divider row is not a data row");
  assert.ok(docXml.includes("<w:tblGrid>"), "Tables carry the mandatory tblGrid");
  assert.ok(docXml.includes('<w:jc w:val="right"/>'), "Column alignment is kept");
  assert.ok(docXml.includes('<w:footnoteReference w:id="1"/>'));
  assert.ok(parts["word/footnotes.xml"].includes("Alaviite."));
  assert.ok(parts["[Content_Types].xml"].includes("/word/footnotes.xml"));
  assert.ok(parts["word/_rels/document.xml.rels"].includes('Target="https://example.com" TargetMode="External"'));
  assert.ok(docXml.includes("<w:strike/>"), "Strikethrough is kept");
  assert.ok(ps.some((p) => p.style === "Title" && p.text === "Hallituksen kokous"), "Title block");
  assert.ok(ps.some((p) => p.style === "SfsEndmatter" && p.text === "Liitteet: Talousraportti"), "End matter");
});

test("exportToDocx: run properties follow schema order and invalid XML characters are dropped", () => {
  const parts = docxParts("**`lihava koodi`** ja ohjaus\u000cmerkki");
  const docXml = parts["word/document.xml"];
  assert.ok(docXml.includes("<w:rPr><w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\" w:cs=\"Consolas\"/><w:b/>"));
  assert.ok(!docXml.includes("\u000c"));
  assert.ok(docXml.includes("ohjausmerkki"));
});

test("exportToDocx: core.xml dates are valid W3CDTF", () => {
  const core = docxParts(RICH)["docProps/core.xml"];
  assert.ok(core.includes(">2026-11-17T12:00:00Z</dcterms:created>"), core);
  const core2 = strFromU8(unzipSync(exportToDocx("# A", { date: "vapaa teksti" }))["docProps/core.xml"]);
  assert.match(core2, /<dcterms:created xsi:type="dcterms:W3CDTF">\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z</);
});

test("exportToDocx & importFromDocx: round-trips numberless headings, nested lists, links, footnotes and e-signatures", () => {
  const imported = importFromDocx(exportToDocx(RICH));
  assert.ok(imported.includes("# Esityslista {-}\n"), imported);
  assert.ok(imported.includes("# Kokouksen avaus\n"));
  assert.ok(imported.includes("[linkki](https://example.com)"));
  assert.ok(imported.includes("Teksti^[Alaviite.]"));
  assert.ok(imported.includes("1. Kolmas\n2. Neljäs\n    - sisä a\n    - sisä b\n3. Viides\n\nVäliteksti."));
  assert.ok(imported.includes("1. Uusi lista\n    1. Sisäkkäinen\n"));
  assert.ok(imported.includes(": Talousluvut\n"));
  assert.ok(imported.includes("::: esignatures\n- Matti Meikäläinen <matti@example.com>\n:::"));
  assert.ok(!imported.includes("Hallituksen kokous\n\n# Esityslista"), "Generated title block is not imported as body text");
  assert.ok(!imported.includes("Liitteet:"), "Generated end matter is not imported as body text");
});

test("exportToDocx: links and footnotes inside footnotes keep the package valid", () => {
  const parts = docxParts("Teksti.[^1]\n\n[^1]: Katso [sivu](https://example.com) ja [^2].\n\n[^2]: sisempi\n");
  assert.ok(!parts["word/footnotes.xml"].includes("rIdLink"), "No relationship ids inside footnotes");
  assert.ok(!parts["word/_rels/footnotes.xml.rels"], "No dangling footnote relationships");
  assert.ok(parts["word/footnotes.xml"].includes("sivu"), "Link text is kept");
  assert.ok(!parts["word/footnotes.xml"].includes("footnoteReference w:id=\"2\""), "No nested footnote part");
  for (const [name, xml] of Object.entries(parts)) {
    const doc = new jsdom.window.DOMParser().parseFromString(xml, "application/xml");
    assert.equal(doc.getElementsByTagName("parsererror").length, 0, `${name} must be well-formed`);
  }
});

test("exportToDocx, exportToHtml, exportToTxt: a self-referencing footnote terminates", () => {
  const src = "A[^a]\n\n[^a]: see [^a]\n";
  assert.doesNotThrow(() => exportToDocx(src));
  assert.doesNotThrow(() => exportToHtml(src));
  assert.doesNotThrow(() => exportToTxt(src));
  assert.ok(exportToTxt(src).includes("see"), "Footnote text is still rendered");
});

test("exportToDocx: inline \\newpage is dropped and the paragraph continues", () => {
  const parts = docxParts("foo \\newpage bar\n");
  assert.ok(!parts["word/document.xml"].includes('w:type="page"'), "No page break");
  assert.ok(/foo bar/.test(parts["word/document.xml"]), "One paragraph with the text on both sides");
});

test("exportToDocx: a footnote in a definition-list term is a real footnote", () => {
  const parts = docxParts("Otsikko[^1]\n: Kuvaus\n\n[^1]: Alaviite.\n");
  assert.ok(parts["word/document.xml"].includes('<w:footnoteReference w:id="1"/>'), "Term references the footnote");
  assert.ok(parts["word/footnotes.xml"].includes("Alaviite."), "Footnote text is written");
});
