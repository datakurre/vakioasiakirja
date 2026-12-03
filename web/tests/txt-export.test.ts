import test from "node:test";
import assert from "node:assert/strict";

import { exportToTxt } from "../src/txt-export.ts";

const FRONT = `---
doctype: Muistio
title: Testiasiakirja
date: 17.11.2026
---
`;

test("exportToTxt: renders title block, numbered and numberless headings", () => {
  const txt = exportToTxt(`${FRONT}
# Esityslista {-}

# Kokouksen avaus

## Alakohta {#ali}

### Tarkennus

# Päätökset
`);
  assert.ok(txt.startsWith("Muistio\n17.11.2026\n\nTestiasiakirja\n"), txt);
  assert.match(txt, /^Esityslista\n=+$/m, "Numberless heading has no number");
  assert.ok(!txt.includes("{-}"), "Attribute block is not printed");
  assert.ok(!txt.includes("{#ali}"), "Id attribute is not printed");
  assert.match(txt, /^1 Kokouksen avaus$/m);
  assert.match(txt, /^1\.1 Alakohta$/m);
  assert.match(txt, /^1\.1\.1 Tarkennus$/m);
  assert.match(txt, /^2 Päätökset$/m, "Numberless heading does not step the counter");
});

test("exportToTxt: agenda feature adds trailing period to heading numbers", () => {
  const txt = exportToTxt(`---
doctype: Kokouskutsu
title: Kokous
features: [agenda, no-endmatter-newpage]
---

# Avaus

## Ala
`);
  assert.match(txt, /^1\. Avaus$/m);
  assert.match(txt, /^1\.1\. Ala$/m);
});

test("exportToTxt: ordered lists restart at 1 and nest like the PDF", () => {
  const txt = exportToTxt(`${FRONT}
3. Kolmas
4. Neljäs
   - sisä a
   - sisä b
5. Viides

Väliteksti.

1. Uusi
   1. Sisäkkäinen
`);
  assert.ok(
    txt.includes("1. Kolmas\n2. Neljäs\n   – sisä a\n   – sisä b\n3. Viides"),
    "Source start number is ignored and nested bullets use the en dash: " + txt,
  );
  assert.ok(txt.includes("1. Uusi\n   1. Sisäkkäinen"), "Second list restarts at 1");
});

test("exportToTxt: evaluates divs, definition lists, tables, page breaks and footnotes", () => {
  const txt = exportToTxt(`---
doctype: Pöytäkirja
title: Kokous
attachments:
  - Liite A
contact:
  name: Yhdistys ry
  lines: [info@example.com]
---

Aika ja paikka
:   17.11.2026 klo 18.00--19.30\\
    Kokoushuone A

Teksti[^1] "lainaus".

# Talous {-}

: Talous

| Erä | Summa |
|:----|------:|
| Tulot | 100 |
| --- | --- |
| Yhteensä | 100 |

\\newpage

::: {.marginlabel label="Päätös"}
Hyväksyttiin.
:::

::: esignatures
- Matti Meikäläinen <matti@example.com>
:::

::: handsignature
Etunimi Sukunimi, puheenjohtaja
:::

[^1]: Alaviite.
`);
  assert.ok(txt.includes("Aika ja paikka: 17.11.2026 klo 18.00–19.30\n                Kokoushuone A"), txt);
  assert.ok(txt.includes("Teksti[1] ”lainaus”."), "Footnote mark and Finnish quotes");
  assert.ok(txt.includes("Taulukko 1  Talous"), "Table caption is numbered");
  assert.ok(txt.includes("Tulot       100"), "Right-aligned column");
  assert.ok(!/\| ---/.test(txt) && !txt.includes(": Talous"), "Divider row and caption syntax are evaluated");
  assert.ok(!txt.includes("* * *"), "Page break directive is ignored");
  assert.ok(txt.includes("Päätös: Hyväksyttiin."), "Marginlabel div");
  assert.ok(txt.includes("Tämä asiakirja on sähköisesti allekirjoitettu.\n\nMatti Meikäläinen\nmatti@example.com"));
  assert.ok(txt.includes("________________________________\nEtunimi Sukunimi, puheenjohtaja"));
  assert.ok(!txt.includes(":::"), "No fenced div markers leak");
  assert.ok(txt.includes("Liitteet: Liite A"), "End matter");
  assert.ok(txt.includes("Yhdistys ry\ninfo@example.com"), "Contact area");
  assert.ok(txt.trimEnd().endsWith("----\n[1] Alaviite."), "Footnotes at the end");
});

test("exportToTxt: works without front matter", () => {
  const txt = exportToTxt("# Otsikko\n\nKappale.\n");
  assert.equal(txt, "1 Otsikko\n=========\n\nKappale.\n");
});
