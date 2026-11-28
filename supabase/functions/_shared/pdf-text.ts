/**
 * Reads the text layer of a PDF inside the edge function, so a file a person
 * attached to a kit never leaves our own infrastructure (decision A2, Nic
 * 2026-11-03: "Don't send attached PDF to Firecrawl. Firecrawl is for
 * extraction, not for sending files to.").
 *
 * unpdf is a pure-JavaScript build of Mozilla's pdf.js for serverless
 * runtimes: no native code, no worker thread, no network. Pinned to an exact
 * version at least two weeks old (1.9.1, published 2026-10-19).
 *
 * The text comes out with a hard line break at every wrapped line, like any
 * PDF text layer. Callers mark the page kind "pdf" so the evidence gate runs
 * repairPdfText over it before any verbatim check (customer-evidence-gate.ts
 * sourceText). A scanned PDF with no text layer returns empty text; callers
 * treat that as unreadable, never as "no quotes".
 *
 * Imported lazily, as import-source-documents/extract.ts already does with
 * unpdf: mcp-server loads this module on every cold start, and pdf.js is
 * parsed only when a PDF is actually read.
 */

export const PDF_TEXT_READER = "unpdf@1.9.1";
/** Pages read; a case study runs to 15. Past this the document is not a case study. */
export const PDF_MAX_PAGES = 60;

export interface PdfText {
  /** Every page's text, pages separated by a blank line. */
  text: string;
  /** Per-page text, for the `#p=` page of a quote. */
  pages: string[];
  total_pages: number;
}

/** A vertical gap wider than this many line heights starts a new paragraph. */
const PARAGRAPH_GAP_LINES = 1.8;

interface TextItem {
  str?: string;
  transform?: number[];
  height?: number;
  hasEOL?: boolean;
}

/**
 * One page's text, with a blank line wherever the layout leaves a paragraph
 * gap. unpdf's own extractText puts a single newline after every line, so a
 * pull quote and the attribution line under it read as one sentence, and a
 * quote with no closing punctuation fails the sentence-end rule. Seen on a
 * customer case-study PDF in the 2026-11 fixture run.
 */
export function pageText(items: TextItem[]): string {
  let out = "";
  let lineY: number | null = null;
  let lineH = 0;
  let atLineStart = true;
  for (const it of items) {
    if (typeof it.str !== "string") continue;
    const y = it.transform?.[5] ?? 0;
    const h = it.height || Math.abs(it.transform?.[3] ?? 0) || 0;
    const visible = it.str.trim() !== "";
    if (atLineStart && visible && lineY !== null && Math.abs(lineY - y) > Math.max(lineH, h) * PARAGRAPH_GAP_LINES) {
      out += "\n";
    }
    out += it.str;
    if (visible) {
      atLineStart = false;
      lineY = y;
      lineH = h || lineH;
    }
    if (it.hasEOL) {
      out += "\n";
      atLineStart = true;
    }
  }
  return out;
}

export async function readPdfText(bytes: Uint8Array, maxChars = 120_000): Promise<PdfText> {
  const { getDocumentProxy } = await import("npm:unpdf@1.9.1");
  const pdf = await getDocumentProxy(bytes);
  const total = pdf.numPages;
  const pages: string[] = [];
  for (let n = 1; n <= Math.min(total, PDF_MAX_PAGES); n += 1) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    pages.push(pageText(content.items as TextItem[]));
  }
  const out: string[] = [];
  let used = 0;
  for (const page of pages) {
    if (used >= maxChars) break;
    const kept = page.slice(0, maxChars - used);
    out.push(kept);
    used += kept.length + 2;
  }
  return { text: out.join("\n\n"), pages: out, total_pages: total };
}

/** Reads a storage object's bytes as a PDF. A download error or a non-PDF reads as empty. */
export async function readPdfBlob(blob: Blob, maxChars?: number): Promise<PdfText> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // "%PDF-" within the first kilobyte, as readers accept.
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  if (!head.includes("%PDF-")) return { text: "", pages: [], total_pages: 0 };
  return readPdfText(bytes, maxChars);
}
