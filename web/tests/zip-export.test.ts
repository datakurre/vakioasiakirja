import test from "node:test";
import assert from "node:assert/strict";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import {
  createMarkdownZip,
  downloadZipBlob,
  downloadAllMarkdownZip,
  extractMarkdownFromZip,
  importMarkdownOrZipFiles,
} from "../src/zip-export.ts";

test("zip-export: createMarkdownZip packages multiple markdown files", () => {
  const files = [
    { name: "pöytäkirja.md", content: "# Pöytäkirja 1/2026\n\nKokous avattiin." },
    { name: "liite.md", content: "# Liite A\n\nTalousarvio." },
  ];

  const zipBytes = createMarkdownZip(files);
  assert.ok(zipBytes instanceof Uint8Array);
  assert.ok(zipBytes.byteLength > 0);

  const unzipped = unzipSync(zipBytes);
  const keys = Object.keys(unzipped);
  assert.equal(keys.length, 2);
  assert.ok(keys.includes("pöytäkirja.md"));
  assert.ok(keys.includes("liite.md"));

  assert.equal(strFromU8(unzipped["pöytäkirja.md"]), files[0].content);
  assert.equal(strFromU8(unzipped["liite.md"]), files[1].content);
});

test("zip-export: createMarkdownZip appends .md extension if missing", () => {
  const files = [
    { name: "raportti", content: "Tekstiä" },
    { name: "muistio.MD", content: "Isoilla kirjaimilla" },
  ];

  const zipBytes = createMarkdownZip(files);
  const unzipped = unzipSync(zipBytes);
  const keys = Object.keys(unzipped);

  assert.ok(keys.includes("raportti.md"));
  assert.ok(keys.includes("muistio.MD"));
});

test("zip-export: createMarkdownZip disambiguates duplicate filenames", () => {
  const files = [
    { name: "asiakirja.md", content: "Ensimmäinen" },
    { name: "asiakirja.md", content: "Toinen" },
    { name: "asiakirja.md", content: "Kolmas" },
  ];

  const zipBytes = createMarkdownZip(files);
  const unzipped = unzipSync(zipBytes);
  const keys = Object.keys(unzipped);

  assert.equal(keys.length, 3);
  assert.ok(keys.includes("asiakirja.md"));
  assert.ok(keys.includes("asiakirja (1).md"));
  assert.ok(keys.includes("asiakirja (2).md"));

  assert.equal(strFromU8(unzipped["asiakirja.md"]), "Ensimmäinen");
  assert.equal(strFromU8(unzipped["asiakirja (1).md"]), "Toinen");
  assert.equal(strFromU8(unzipped["asiakirja (2).md"]), "Kolmas");
});

test("zip-export: createMarkdownZip rejects empty files list", () => {
  assert.throws(
    () => {
      createMarkdownZip([]);
    },
    {
      message: /Ei ladattavia asiakirjoja/,
    }
  );
});

test("zip-export: downloadZipBlob triggers blob creation and download anchor click", () => {
  let clicked = false;
  let clickedDownload = "";
  const originalBlob = (globalThis as any).Blob;
  const originalUrl = (globalThis as any).URL;
  const originalDoc = (globalThis as any).document;

  (globalThis as any).Blob = class MockBlob {
    parts: any[];
    opts: any;
    constructor(parts: any[], opts: any) {
      this.parts = parts;
      this.opts = opts;
    }
  };
  (globalThis as any).URL = {
    createObjectURL: () => "blob:mock-zip",
    revokeObjectURL: () => {},
  };
  (globalThis as any).document = {
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      href: "",
      download: "",
      click() {
        clicked = true;
        clickedDownload = this.download;
      },
    }),
  };

  try {
    const bytes = new Uint8Array([80, 75, 3, 4]);
    downloadZipBlob(bytes, "dokumentit");
    assert.equal(clicked, true);
    assert.equal(clickedDownload, "dokumentit.zip");
  } finally {
    (globalThis as any).Blob = originalBlob;
    (globalThis as any).URL = originalUrl;
    (globalThis as any).document = originalDoc;
  }
});

test("zip-export: downloadAllMarkdownZip integrates creation and download", () => {
  let clicked = false;
  let clickedDownload = "";
  const originalBlob = (globalThis as any).Blob;
  const originalUrl = (globalThis as any).URL;
  const originalDoc = (globalThis as any).document;

  (globalThis as any).Blob = class MockBlob {
    parts: any[];
    opts: any;
    constructor(parts: any[], opts: any) {
      this.parts = parts;
      this.opts = opts;
    }
  };
  (globalThis as any).URL = {
    createObjectURL: () => "blob:mock-all-zip",
    revokeObjectURL: () => {},
  };
  (globalThis as any).document = {
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      href: "",
      download: "",
      click() {
        clicked = true;
        clickedDownload = this.download;
      },
    }),
  };

  try {
    downloadAllMarkdownZip([{ name: "testi.md", content: "# Testi" }]);
    assert.equal(clicked, true);
    assert.equal(clickedDownload, "asiakirjat.zip");
  } finally {
    (globalThis as any).Blob = originalBlob;
    (globalThis as any).URL = originalUrl;
    (globalThis as any).document = originalDoc;
  }
});

test("zip-export: extractMarkdownFromZip extracts markdown files and ignores directories/macOS metadata", () => {
  const archive = zipSync({
    "docs/": new Uint8Array(0),
    "docs/pöytäkirja.md": strToU8("# Pöytäkirja\nSisältö"),
    "muistio.txt": strToU8("# Muistio"),
    "kuva.png": new Uint8Array([137, 80, 78, 71]),
    "__MACOSX/docs/._pöytäkirja.md": new Uint8Array([0, 5, 22]),
    "._hidden.md": new Uint8Array([1, 2]),
  });

  const entries = extractMarkdownFromZip(archive);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, "pöytäkirja.md");
  assert.equal(entries[0].content, "# Pöytäkirja\nSisältö");
  assert.equal(entries[1].name, "muistio.txt");
  assert.equal(entries[1].content, "# Muistio");
});

test("zip-export: extractMarkdownFromZip rejects empty or corrupted zip", () => {
  assert.throws(() => extractMarkdownFromZip(new Uint8Array(0)), /tyhjä/);
  assert.throws(
    () => extractMarkdownFromZip(new Uint8Array([1, 2, 3, 4])),
    /lukeminen epäonnistui/,
  );
});

test("zip-export: importMarkdownOrZipFiles handles mixed md, zip, and unsupported files", async () => {
  const zipBytes = createMarkdownZip([
    { name: "zipistä.md", content: "# Zipistä" },
  ]);

  const mockMdFile = {
    name: "suora.md",
    type: "text/markdown",
    text: async () => "# Suora",
  } as unknown as File;

  const mockZipFile = {
    name: "paketti.zip",
    type: "application/zip",
    arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
  } as unknown as File;

  const mockPdfFile = {
    name: "ignored.pdf",
    type: "application/pdf",
  } as unknown as File;

  const { entries, skipped } = await importMarkdownOrZipFiles([
    mockMdFile,
    mockZipFile,
    mockPdfFile,
  ]);

  assert.equal(skipped, 1);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, "suora.md");
  assert.equal(entries[0].content, "# Suora");
  assert.equal(entries[1].name, "zipistä.md");
  assert.equal(entries[1].content, "# Zipistä");
});
