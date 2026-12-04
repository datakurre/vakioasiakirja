// Opt-in Finnish spell checking for the CodeMirror editors (the "Oikoluku"
// checkbox). The pure part — findMisspellings() and skipRanges() — tokenises
// Markdown text and leaves out the parts that are not prose; the CodeMirror
// part underlines misspelt words in the visible ranges only. The Voikko
// speller itself is loaded lazily by loadFinnish(), only when the option is on.

import { Decoration, EditorView, ViewPlugin, hoverTooltip, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, type Extension } from "@codemirror/state";

export interface Range { from: number; to: number }
export interface Misspelling extends Range { word: string }
export type SpellFn = (word: string) => boolean;
export interface Speller {
  spell: SpellFn;
  suggest: (word: string) => string[];
}

// A word: letters (and combining marks), optionally joined by a single
// apostrophe or hyphen to more letters ("EU-maa", "rock'n'roll"). A trailing
// hyphen ("pöytäkirja- ja muistiopohjat") is left out, so the stem is checked.
const WORD = /[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*/gu;
const DIGIT_OR_UNDERSCORE = /[\p{N}_]/u;

// Inline constructs skipped wherever they appear (single line each):
const INLINE_SKIPS: RegExp[] = [
  /(`+)[^`\n]*?\1/g, // inline code: `x`, ``x``
  /\b(?:https?|ftp):\/\/[^\s<>)\]]+/g, // bare URLs
  /\bwww\.[^\s<>)\]]+/g,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, // e-mail addresses
  /\]\([^)\n]*\)/g, // Markdown link/image destination: ](target "title")
  /<!--[\s\S]*?-->/g, // HTML comments (may span lines)
  /<\/?[A-Za-z][^>\n]*>/g, // HTML tags and <autolinks>
  /\{[-#.][^}\n]*\}/g, // attribute blocks: {-}, {#id}, {.class}
  /\\[\p{L}@]+/gu, // \command tokens (Typst/LaTeX)
  /\[\^[^\]\s]+\]/g, // footnote references and definitions: [^1]
];

/**
 * Ranges of `text` that are not prose and must not be spell checked:
 * front matter at the very start (--- … ---), fenced code blocks (``` / ~~~),
 * pandoc fenced-div lines (`::: name`), plus the INLINE_SKIPS above.
 * Deliberately regex-based and approximate; a false skip only means a word
 * goes unchecked. Returned ranges are unsorted and may overlap.
 */
export function skipRanges(text: string): Range[] {
  const out: Range[] = [];

  const fm = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (fm) out.push({ from: 0, to: fm[0].length });

  // Line-based pass for fenced code blocks and ::: lines.
  let fence: string | null = null;
  let fenceStart = 0;
  let pos = 0;
  for (const line of text.split("\n")) {
    const end = pos + line.length;
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null && m) {
      fence = m[1];
      fenceStart = pos;
    } else if (fence !== null && m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
      out.push({ from: fenceStart, to: end });
      fence = null;
    } else if (fence === null && /^ {0,3}:::/.test(line)) {
      out.push({ from: pos, to: end });
    }
    pos = end + 1;
  }
  if (fence !== null) out.push({ from: fenceStart, to: text.length }); // unclosed fence

  for (const re of INLINE_SKIPS) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(text)); ) out.push({ from: m.index, to: m.index + m[0].length });
  }
  return out;
}

/**
 * Misspelt words in `text`, as document offsets. `skip` defaults to
 * skipRanges(text); `window` limits checking to one range (e.g. the visible
 * part of the editor) while skip ranges are still computed from the whole text,
 * so a code fence that starts above the viewport is honoured.
 */
export function findMisspellings(
  text: string,
  spell: SpellFn,
  skip: Range[] = skipRanges(text),
  window: Range = { from: 0, to: text.length },
): Misspelling[] {
  const skips = skip.filter((r) => r.to > window.from && r.from < window.to).sort((a, b) => a.from - b.from);
  const out: Misspelling[] = [];
  let si = 0;
  WORD.lastIndex = window.from;
  for (let m; (m = WORD.exec(text)) && m.index < window.to; ) {
    const from = m.index;
    const to = from + m[0].length;
    while (si < skips.length && skips[si].to <= from) si++;
    // skips is sorted by start; any overlapping range starts before `to`.
    let skipped = false;
    for (let j = si; j < skips.length && skips[j].from < to; j++) {
      if (skips[j].to > from) { skipped = true; break; }
    }
    if (skipped) continue;
    // Part of an identifier or a number-letter mix ("2024a", "x_1"): skip.
    if (DIGIT_OR_UNDERSCORE.test(text[from - 1] ?? "") || DIGIT_OR_UNDERSCORE.test(text[to] ?? "")) continue;
    if (!spell(m[0])) out.push({ from, to, word: m[0] });
  }
  return out;
}

const misspeltMark = Decoration.mark({ class: "cm-misspelt" });

/** CodeMirror extension: underline misspelt words in the visible ranges. */
export function spellcheck(speller: Speller, delayMs = 300): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      timer: ReturnType<typeof setTimeout> | undefined;
      skip: Range[] | null = null;
      view: EditorView;

      constructor(view: EditorView) {
        this.view = view;
        this.compute();
      }

      update(u: ViewUpdate) {
        if (u.docChanged) {
          this.skip = null;
          this.decorations = this.decorations.map(u.changes);
        }
        if (u.docChanged || u.viewportChanged) {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            this.compute();
            this.view.dispatch({}); // let CodeMirror pick up the new decorations
          }, delayMs);
        }
      }

      compute() {
        const text = this.view.state.doc.toString();
        this.skip ??= skipRanges(text);
        const builder = new RangeSetBuilder<Decoration>();
        for (const window of this.view.visibleRanges) {
          for (const m of findMisspellings(text, speller.spell, this.skip, window)) {
            builder.add(m.from, m.to, misspeltMark);
          }
        }
        this.decorations = builder.finish();
      }

      destroy() {
        clearTimeout(this.timer);
      }
    },
    { decorations: (v) => v.decorations },
  );

  // Hovering a misspelt word lists Voikko's suggestions; clicking one replaces it.
  const suggestions = hoverTooltip((view, pos) => {
    const p = view.plugin(plugin);
    let hit = null as Range | null;
    p?.decorations.between(pos, pos, (from, to) => { hit = { from, to }; return false; });
    if (!hit) return null;
    const { from, to } = hit;
    const word = view.state.sliceDoc(from, to);
    const options = speller.suggest(word).slice(0, 5);
    return {
      pos: from,
      end: to,
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-spell-suggest";
        if (options.length === 0) dom.textContent = "Ei ehdotuksia";
        for (const s of options) {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = s;
          b.addEventListener("mousedown", (e) => {
            e.preventDefault();
            if (view.state.sliceDoc(from, to) === word) {
              view.dispatch({ changes: { from, to, insert: s } });
            }
          });
          dom.appendChild(b);
        }
        return { dom };
      },
    };
  });

  return [plugin, suggestions];
}

// --- Voikko (libvoikko compiled to WebAssembly) ---------------------------
//
// public/voikko/ holds what `nix build .#voikko` produces from upstream
// corevoikko (see flake.nix and public/voikko/NOTICE.txt): libvoikko.mjs, the
// Emscripten ES-module glue (upstream's js/build.sh with EXPORT_ES6 and FS
// exported), libvoikko.wasm, and the voikko-fi dictionary in libvoikko's
// format-5 layout. The glue's default export is a factory resolving to the
// Emscripten module; upstream's post-js (js/libvoikko_api.js) adds init().

/** The Voikko handle returned by Module.init() (js/libvoikko_api.js). */
interface VoikkoHandle {
  spell(word: string): boolean;
  suggest(word: string): string[];
  terminate(): void;
}
interface LibvoikkoModule {
  init(language: string, path?: string): VoikkoHandle;
  // Closure-compiled glue: only the documented FS API keeps its names
  // (mkdir and writeFile do; e.g. mkdirTree does not).
  FS: {
    mkdir(path: string): void;
    writeFile(path: string, data: Uint8Array): void;
  };
}
type LibvoikkoFactory = (options?: object) => Promise<LibvoikkoModule>;

/**
 * Dictionary files, relative to the voikko/ directory. libvoikko is configured
 * with --with-dictionary-path=/, so they are written to the same paths under
 * "/" in the Emscripten file system.
 */
export const VOIKKO_DICTIONARY_FILES = [
  "5/mor-standard/index.txt",
  "5/mor-standard/mor.vfst",
  "5/mor-standard/autocorr.vfst",
] as const;

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Initialise Voikko from `baseUrl` (an absolute URL of the voikko/ directory,
 * ending in "/"): import libvoikko.mjs (which loads libvoikko.wasm next to
 * itself), write the dictionary into its file system and init "fi".
 * `readFile` fetches a URL's bytes; tests pass a file-system reader.
 */
export async function createVoikkoSpeller(
  baseUrl: string,
  readFile: (url: string) => Promise<Uint8Array> = fetchBytes,
): Promise<Speller & { terminate(): void }> {
  const [glue, ...dict] = await Promise.all([
    import(/* @vite-ignore */ new URL("libvoikko.mjs", baseUrl).href) as Promise<{ default: LibvoikkoFactory }>,
    ...VOIKKO_DICTIONARY_FILES.map((f) => readFile(new URL(f, baseUrl).href)),
  ]);
  const mod = await glue.default();
  const dirs = new Set<string>();
  VOIKKO_DICTIONARY_FILES.forEach((f, i) => {
    const parts = f.split("/");
    for (let n = 1; n < parts.length; n++) {
      const dir = `/${parts.slice(0, n).join("/")}`;
      if (!dirs.has(dir)) mod.FS.mkdir(dir);
      dirs.add(dir);
    }
    mod.FS.writeFile(`/${f}`, dict[i]);
  });
  let voikko: VoikkoHandle;
  try {
    voikko = mod.init("fi", "/");
  } catch (e) {
    // The API throws plain strings.
    throw new Error(`Voikko: ${e instanceof Error ? e.message : String(e)}`);
  }
  return {
    spell: cachedSpell((w) => voikko.spell(w)),
    suggest: (w) => voikko.suggest(w),
    terminate: () => voikko.terminate(),
  };
}

/**
 * Words the association accepts without checking (brand names, acronyms),
 * read from spellcheck.allowWords of the build-time organisation config
 * (__ORGANIZATION_CONFIG__, injected by vite.config.ts from the association
 * config). Non-string and blank entries are ignored.
 */
export function getSpellAllowWords(): string[] {
  const words: unknown =
    typeof __ORGANIZATION_CONFIG__ !== "undefined" ? __ORGANIZATION_CONFIG__.spellcheck?.allowWords : undefined;
  return Array.isArray(words) ? words.filter((w): w is string => typeof w === "string" && w.trim() !== "") : [];
}

/**
 * Wrap a speller with an allow-list. A listed word passes whatever its case
 * ("LEGO", "lego"). A hyphenated token also passes when every part is listed
 * or accepted by the speller, so "LEGO-palikka" passes with "LEGO" listed.
 * Suggestions and termination are left to the wrapped speller.
 */
export function withAllowList<S extends Speller>(speller: S, words: Iterable<string>): S {
  const allowed = new Set([...words].map((w) => w.trim().toLowerCase()).filter((w) => w !== ""));
  if (allowed.size === 0) return speller;
  const acceptPart = (part: string) => allowed.has(part.toLowerCase()) || speller.spell(part);
  return {
    ...speller,
    spell: (word: string) => {
      if (allowed.has(word.toLowerCase()) || speller.spell(word)) return true;
      return word.includes("-") && word.split("-").every(acceptPart);
    },
  };
}

let finnish: Promise<Speller> | undefined;

/**
 * Load the Finnish speller: Voikko with the self-hosted wasm and dictionary
 * under `${BASE_URL}voikko/`. The engine is memoised; the allow-list is read
 * on each call, so a config set after the first toggle still applies. Resolved
 * against the document, so a relative base ("./") works too. On failure it
 * rejects with a clear error, which the editors toast before unchecking the
 * box, and a later call retries.
 */
export function loadFinnish(): Promise<Speller> {
  finnish ??= (async (): Promise<Speller> => {
    const base = new URL(`${import.meta.env.BASE_URL}voikko/`, document.baseURI).href;
    return createVoikkoSpeller(base);
  })().catch((e) => {
    finnish = undefined; // allow a retry
    throw e instanceof Error ? e : new Error(String(e));
  });
  return finnish.then((speller) => withAllowList(speller, getSpellAllowWords()));
}

/** Wrap a raw spell function with a cache; Voikko calls cross into wasm. */
export function cachedSpell(spell: SpellFn, limit = 50_000): SpellFn {
  const cache = new Map<string, boolean>();
  return (word) => {
    let ok = cache.get(word);
    if (ok === undefined) {
      if (cache.size >= limit) cache.clear();
      ok = spell(word);
      cache.set(word, ok);
    }
    return ok;
  };
}
