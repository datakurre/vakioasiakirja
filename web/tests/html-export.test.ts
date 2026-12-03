import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import { exportToHtml } from "../src/html-export.ts";

const SOURCE = `---
doctype: Pöytäkirja
title: Hallituksen kokous <3/2026>
date: 17.11.2026
author: Sihteeri
features: [agenda]
distribution: [Hallitus]
---

# Esityslista {-}

# Kokouksen avaus

Puheenjohtaja totesi "läsnäolijat" & <script>alert(1)</script>[^1].

## Alakohta

3. Kolmas
4. Neljäs
   - sisä

Väliteksti.

1. Uusi

: Talous

| Erä | Summa |
|:----|------:|
| Tulot | 100 |
| --- | --- |
| Yhteensä | 100 |

![Logo](logo.png)

[vaarallinen](javascript:alert(1)) ja [turvallinen](https://example.com).

\\newpage

::: handsignature
Etunimi Sukunimi
:::

[^1]: Alaviite.
`;

function parse(html: string): Document {
  return new JSDOM(html).window.document;
}

test("exportToHtml: produces a complete standalone document", () => {
  const html = exportToHtml(SOURCE);
  assert.ok(html.startsWith("<!DOCTYPE html>\n<html lang=\"fi\">"));
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes("<style>"), "Inline styling");
  assert.ok(!/<link|<script src/.test(html), "No external resources");
  const doc = parse(html);
  assert.equal(doc.title, "Hallituksen kokous <3/2026>");
  assert.equal(doc.querySelector("h1.doc-title")?.textContent, "Hallituksen kokous <3/2026>");
  assert.equal(doc.querySelector('meta[name="author"]')?.getAttribute("content"), "Sihteeri");
});

test("exportToHtml: escapes text and drops unsafe link targets", () => {
  const html = exportToHtml(SOURCE);
  assert.ok(!html.includes("<script>alert(1)</script>"), "Raw HTML in the source is escaped");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  const doc = parse(html);
  assert.equal(doc.querySelectorAll("script").length, 0);
  const hrefs = Array.from(doc.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  assert.ok(!hrefs.some((h) => h?.startsWith("javascript:")), "javascript: link is not emitted");
  assert.ok(hrefs.includes("https://example.com"));
});

test("exportToHtml: evaluates heading numbering, lists and special blocks", () => {
  const doc = parse(exportToHtml(SOURCE));
  const headings = Array.from(doc.querySelectorAll("h2, h3")).map((h) => h.textContent);
  assert.deepEqual(headings, ["Esityslista", "1. Kokouksen avaus", "1.1. Alakohta"]);
  assert.ok(doc.querySelector("h2.unnumbered"), "Numberless heading is marked unnumbered");

  const lists = doc.querySelectorAll("article > ol");
  assert.equal(lists.length, 2);
  assert.deepEqual(
    Array.from(lists[0].querySelectorAll(":scope > li")).map((li) => li.getAttribute("value")),
    ["1", "2"],
    "Ordered list numbering restarts at 1 regardless of the source start number",
  );
  assert.equal(lists[1].querySelector("li")?.getAttribute("value"), "1");
  assert.equal(lists[0].querySelector("ul li")?.textContent, "sisä");

  assert.equal(doc.querySelector("figure.table figcaption")?.textContent, "Taulukko 1Talous");
  assert.equal(doc.querySelectorAll("tbody tr").length, 2, "Divider row becomes a rule, not a row");
  assert.ok(doc.querySelector("tbody tr.rule"));
  assert.equal(doc.querySelector("tbody td:nth-child(2)")?.getAttribute("style"), "text-align: right");
  assert.equal(doc.querySelector("figure img")?.getAttribute("src"), "logo.png");
  assert.equal(doc.querySelector("figure:not(.table) figcaption")?.textContent, "Kuva 1Logo");
  assert.ok(!doc.querySelector("hr.pagebreak"), "Page break directive is ignored");
  assert.equal(doc.querySelector("p.handsignature")?.textContent, "Etunimi Sukunimi");
  assert.equal(doc.querySelector(".endmatter dt")?.textContent, "Jakelu");
  assert.equal(doc.querySelector("sup.footnote-ref a")?.getAttribute("href"), "#fn-1");
  assert.match(doc.querySelector("#fn-1")?.textContent ?? "", /^Alaviite\./);
  assert.ok(!doc.body.textContent?.includes(":::"), "No fenced div markers leak");
  assert.ok(doc.body.textContent?.includes("”läsnäolijat”"), "Finnish quotes like the PDF");
});
