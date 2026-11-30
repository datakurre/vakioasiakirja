import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";

export interface MarkdownFileEntry {
  name: string;
  content: string;
}

/**
 * Creates a zip archive Uint8Array from a list of markdown file entries,
 * ensuring unique filenames and proper .md extensions.
 */
export function createMarkdownZip(files: MarkdownFileEntry[]): Uint8Array {
  if (!files || files.length === 0) {
    throw new Error("Ei ladattavia asiakirjoja.");
  }

  const zipFiles: Record<string, Uint8Array> = {};
  const usedNames = new Set<string>();

  for (const file of files) {
    let name = (file.name || "").trim() || "asiakirja.md";
    if (!name.toLowerCase().endsWith(".md")) {
      name = `${name}.md`;
    }

    // Disambiguate duplicate filenames
    if (usedNames.has(name)) {
      const dotIdx = name.lastIndexOf(".");
      const base = dotIdx !== -1 ? name.slice(0, dotIdx) : name;
      const ext = dotIdx !== -1 ? name.slice(dotIdx) : ".md";
      let counter = 1;
      let candidate = `${base} (${counter})${ext}`;
      while (usedNames.has(candidate)) {
        counter++;
        candidate = `${base} (${counter})${ext}`;
      }
      name = candidate;
    }

    usedNames.add(name);
    zipFiles[name] = strToU8(file.content ?? "");
  }

  return zipSync(zipFiles);
}

/**
 * Triggers browser download of a zip Uint8Array.
 */
export function downloadZipBlob(bytes: Uint8Array, fileName = "asiakirjat.zip"): void {
  const blob = new Blob([bytes as BlobPart], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const safeName = fileName.trim() || "asiakirjat.zip";
  a.download = safeName.toLowerCase().endsWith(".zip") ? safeName : `${safeName}.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Creates and downloads a zip archive containing all provided markdown files.
 */
export function downloadAllMarkdownZip(files: MarkdownFileEntry[], zipFilename = "asiakirjat.zip"): void {
  const zipBytes = createMarkdownZip(files);
  downloadZipBlob(zipBytes, zipFilename);
}

/**
 * Extracts Markdown (.md, .markdown, .txt) entries from a zip archive.
 * Skips directories and macOS resource-fork metadata.
 */
export function extractMarkdownFromZip(zipBytes: Uint8Array): MarkdownFileEntry[] {
  if (!zipBytes || zipBytes.byteLength === 0) {
    throw new Error("Zip-tiedosto on tyhjä.");
  }

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(zipBytes);
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Zip-tiedoston lukeminen epäonnistui: ${msg}`);
  }

  const entries: MarkdownFileEntry[] = [];
  for (const [rawPath, bytes] of Object.entries(unzipped)) {
    if (rawPath.endsWith("/")) continue;
    const segments = rawPath.split("/");
    if (segments.some((seg) => seg === "__MACOSX")) continue;
    const baseName = segments[segments.length - 1] ?? rawPath;
    if (!baseName || baseName.startsWith("._")) continue;
    if (!/\.(md|markdown|txt)$/i.test(baseName)) continue;

    entries.push({
      name: baseName,
      content: strFromU8(bytes),
    });
  }

  return entries;
}

/**
 * Reads an array of uploaded File objects (.md, .markdown, .txt, or .zip)
 * and returns extracted MarkdownFileEntry items plus skipped file count.
 */
export async function importMarkdownOrZipFiles(
  files: File[],
): Promise<{ entries: MarkdownFileEntry[]; skipped: number }> {
  const entries: MarkdownFileEntry[] = [];
  let skipped = 0;

  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (
      lower.endsWith(".zip") ||
      file.type === "application/zip" ||
      file.type === "application/x-zip-compressed"
    ) {
      const buf = await file.arrayBuffer();
      const extracted = extractMarkdownFromZip(new Uint8Array(buf));
      entries.push(...extracted);
    } else if (
      /\.(md|markdown|txt)$/i.test(lower) ||
      file.type === "text/markdown" ||
      file.type === "text/plain"
    ) {
      const content = await file.text();
      entries.push({ name: file.name, content });
    } else {
      skipped++;
    }
  }

  return { entries, skipped };
}
