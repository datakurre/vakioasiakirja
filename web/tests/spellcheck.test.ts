import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  findMisspellings, skipRanges, cachedSpell, createVoikkoSpeller, VOIKKO_DICTIONARY_FILES,
  withAllowList, getSpellAllowWords,
} from "../src/spellcheck.ts";

// Fake speller: only words in this set are "correct".
const KNOWN = new Set(["Tämä", "on", "hyvä", "teksti", "ja", "EU-maa", "kokouksessa", "Linkki", "Katso", "loppu"]);
const spell = (w: string) => KNOWN.has(w);
const words = (text: string) => findMisspellings(text, spell).map((m) => m.word);

test("findMisspellings: tokenises Unicode letters and returns exact offsets", () => {
  const text = "Tämä on köirä ja ÄÖå teksti.";
  const res = findMisspellings(text, spell);
  assert.deepEqual(res.map((m) => m.word), ["köirä", "ÄÖå"]);
  for (const m of res) assert.equal(text.slice(m.from, m.to), m.word);
  assert.equal(res[0].from, 8);
});

test("findMisspellings: hyphens and apostrophes join words, trailing hyphen does not", () => {
  assert.deepEqual(words("EU-maa on hyvä"), []);
  assert.deepEqual(words("rock'n'roll on"), ["rock'n'roll"]);
  assert.deepEqual(words("koira- ja kissa"), ["koira", "kissa"]);
});

test("findMisspellings: skips words glued to digits or underscores", () => {
  assert.deepEqual(words("2024a x_y on"), []);
});

test("skip: fenced and inline code", () => {
  const text = "Tämä on\n```js\nconst virhe = 1\n```\nteksti `koodivirhe` ja\n~~~\nvirhe\n~~~\nloppu";
  assert.deepEqual(words(text), []);
  assert.deepEqual(words("```\nvirhe\n"), [], "unclosed fence runs to the end");
});

test("skip: URLs, e-mail, link targets and HTML", () => {
  const text =
    "Katso https://example.com/polku?sana=virhe ja www.virhe.fi ja nimi@virhe.fi " +
    "[Linkki](https://virhe.fi/sivu \"virheotsikko\") <span class=\"virhe\">on</span> <!-- virhe -->";
  assert.deepEqual(words(text), []);
  // The link text itself is still checked.
  assert.deepEqual(words("[Lnkki](https://x.fi)"), ["Lnkki"]);
});

test("skip: front matter only at the start of the document", () => {
  assert.deepEqual(words("---\ntitle: Virhe\nlogo: kuva.svg\n---\nTämä on teksti"), []);
  assert.deepEqual(words("Tämä\n---\nvirhe\n---\n"), ["virhe"]);
});

test("skip: Typst/project syntax", () => {
  const text = [
    "::: allekirjoitukset",
    "Tämä on teksti[^1] ja \\pagebreak \\newpage",
    "# Otsikko {-}",
    "## Liite {#liite-yksi .unnumbered}",
    "[^1]: Tämä on teksti",
    ":::",
  ].join("\n");
  assert.deepEqual(words(text), ["Otsikko", "Liite"]);
});

test("findMisspellings: window limits checking but skips come from the whole text", () => {
  const text = "```\nvirhe yksi\nvirhe kaksi\n```\nvirhe";
  const lastLine = text.lastIndexOf("virhe");
  // Window covers only the middle of the fence: nothing reported.
  assert.deepEqual(findMisspellings(text, spell, skipRanges(text), { from: 15, to: 26 }), []);
  const res = findMisspellings(text, spell, skipRanges(text), { from: lastLine, to: text.length });
  assert.deepEqual(res, [{ from: lastLine, to: text.length, word: "virhe" }]);
});

test("cachedSpell: calls the underlying speller once per word", () => {
  let calls = 0;
  const s = cachedSpell((w) => { calls++; return w === "on"; });
  assert.equal(s("on"), true);
  assert.equal(s("on"), true);
  assert.equal(s("ei"), false);
  assert.equal(calls, 2);
});

// Integration: the real Voikko speller (libvoikko wasm + voikko-fi dictionary
// self-built by `nix build .#voikko`, copied to public/voikko/), loaded through
// the same createVoikkoSpeller() the browser uses. Skipped when the files are
// absent.
const VOIKKO_DIR = new URL("../public/voikko/", import.meta.url);

test("withAllowList: listed words pass in any case, hyphen parts are checked", () => {
  const base = { spell, suggest: () => [] as string[] };
  const s = withAllowList(base, ["LEGO", " Ilmo "]);
  assert.ok(s.spell("LEGO"));
  assert.ok(s.spell("lego"));
  assert.ok(s.spell("Lego"));
  assert.ok(s.spell("ilmo"), "Entries are trimmed");
  assert.ok(s.spell("LEGO-teksti"), "Listed part plus a known part");
  assert.ok(!s.spell("Koirra"), "Unlisted typo fails");
  assert.ok(!s.spell("Koirra-teksti"), "Unlisted part in a hyphenated token fails");
  assert.deepEqual(s.suggest("x"), []);
  assert.equal(withAllowList(base, []), base, "Empty list returns the speller unchanged");
});

test("getSpellAllowWords: reads the organisation config and ignores bad entries", () => {
  const g = globalThis as { __ORGANIZATION_CONFIG__?: unknown };
  g.__ORGANIZATION_CONFIG__ = { spellcheck: { allowWords: ["LEGO", 3, "  ", "PDF"] } };
  try {
    assert.deepEqual(getSpellAllowWords(), ["LEGO", "PDF"]);
  } finally {
    delete g.__ORGANIZATION_CONFIG__;
  }
  assert.deepEqual(getSpellAllowWords(), [], "No organisation config means no allowed words");
});

test("Voikko integration: inflections and compounds pass, typos fail", async (t) => {
  const needed = ["libvoikko.mjs", "libvoikko.wasm", ...VOIKKO_DICTIONARY_FILES];
  const missing = needed.filter((f) => !existsSync(new URL(f, VOIKKO_DIR)));
  if (missing.length > 0) {
    t.skip(`Voikko files missing from web/public/voikko/ (${missing.join(", ")}); build them with \`make voikko\` (vakioasiakirja flake: nix build .#voikko)`);
    return;
  }
  const voikko = await createVoikkoSpeller(VOIKKO_DIR.href, async (url) => new Uint8Array(await readFile(new URL(url))));
  try {
    assert.equal(voikko.spell("kokouksessa"), true);
    assert.equal(voikko.spell("pöytäkirjapohja"), true);
    assert.equal(voikko.spell("koirra"), false);
    assert.equal(voikko.spell("EU-maa"), true);
    assert.equal(voikko.spell("LEGO-palikka"), false, "libvoikko checks mixed case exactly");
    assert.equal(withAllowList(voikko, ["LEGO"]).spell("LEGO-palikka"), true, "The allow-list accepts it");
    assert.ok(voikko.suggest("koirra").includes("koira"), "suggest(\"koirra\") includes \"koira\"");
    const text = "Kokouksessa käytettiin pöytäkirjapohjaa EU-maassa, mutta koirra puuttui.";
    assert.deepEqual(findMisspellings(text, voikko.spell).map((m) => m.word), ["koirra"]);
  } finally {
    voikko.terminate();
  }
});
