/**
 * The source a quote created over MCP is checked against
 * (the customer-evidence decision log in tasks/ [4.1]). The server reads it itself: an
 * http(s) URL through Firecrawl, or a file attached to the kit from storage.
 * Source text an assistant pastes in is never accepted, so the approval rests
 * on the server's own reading, not on a claim.
 *
 * Attached files are read in-house and never sent to a third party (decision
 * A2): text, markdown and json as stored, a PDF through our own parser
 * (_shared/pdf-text.ts). A call transcript is a text or markdown file whose
 * quotes are checked with the transcript speaker rule (the speaker holds the
 * turn the quote is in). Word files and scanned PDFs have no text layer we
 * can read, so they are refused with what to do instead.
 *
 * The network, PDF and billing steps sit behind a swappable seam so tests run
 * with no Firecrawl key, no PDF and no billing tables.
 */
import { scrapePageMarkdown } from "../../_shared/customer-evidence.ts";
import { checkAndDeductTokens } from "../../_shared/rate-limit.ts";
import type { SourcePage } from "../../_shared/customer-evidence-gate.ts";
import { attachedFileRef } from "../../_shared/customer-attached-files.ts";
import { type EvidenceSourceKind, recordEvidenceSource, type RecordedEvidence, type EvidenceDb } from "../../_shared/evidence-sources.ts";
import { type PdfText, readPdfBlob } from "../../_shared/pdf-text.ts";
import { refundTokens } from "../helpers.ts";
import type { ToolHandlerContext } from "./types.ts";

type Db = ToolHandlerContext["supabaseAdmin"];

/** Characters of source read. A case study PDF runs to ~15,000; this leaves room. */
export const QUOTE_SOURCE_MAX_CHARS = 60_000;
/** An hour-long call transcript runs to ~60,000 characters. */
export const TRANSCRIPT_MAX_CHARS = 250_000;
/** One Firecrawl scrape per URL check. */
export const QUOTE_URL_CHECK_CREDITS = 1;
/** Knowledge-file types whose stored bytes are the document's own text. */
export const TEXT_KNOWLEDGE_FILE_TYPES = ["markdown", "text", "json"] as const;
/** Knowledge-file types the server can read a quote from. */
export const READABLE_KNOWLEDGE_FILE_TYPES = [...TEXT_KNOWLEDGE_FILE_TYPES, "pdf"] as const;
/** What the evidence row records as the reader. */
export const QUOTE_SOURCE_CAPTURED_BY = "mcp-server:manage_customer_quote";

export interface QuoteSourceDeps {
  scrape(url: string, kind: "page" | "pdf"): Promise<string>;
  readPdf(blob: Blob, maxChars: number): Promise<PdfText>;
  charge(supabaseAdmin: Db, userId: string, brandKitId: string): Promise<{ allowed: boolean; message?: string }>;
  refund(supabaseAdmin: Db, userId: string, brandKitId: string): Promise<void>;
}

const LIVE: QuoteSourceDeps = {
  scrape: (url, kind) => scrapePageMarkdown(url, QUOTE_SOURCE_MAX_CHARS, true, kind),
  readPdf: (blob, maxChars) => readPdfBlob(blob, maxChars),
  charge: (db, userId, kitId) => checkAndDeductTokens(db, userId, QUOTE_URL_CHECK_CREDITS, "mcp-create-customer-quote", kitId),
  refund: (db, userId, kitId) => refundTokens(db, userId, QUOTE_URL_CHECK_CREDITS, "mcp-create-customer-quote-unreadable", kitId),
};

let deps: QuoteSourceDeps = LIVE;

/** Tests swap in a network-free reader and a no-op ledger; null restores the live ones. */
export function setQuoteSourceForTests(next: Partial<QuoteSourceDeps> | null): void {
  deps = next ? { ...LIVE, ...next } : LIVE;
}

export function quoteSourceDeps(): QuoteSourceDeps {
  return deps;
}

/** A PDF is read with Firecrawl's PDF parser and gets the PDF text repair before the check. */
export function sourceKindForUrl(url: URL): "page" | "pdf" {
  return /\.pdf$/i.test(url.pathname) ? "pdf" : "page";
}

/** An http(s) URL, or null. */
export function parseSourceUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

export interface FileSource {
  id: string;
  doc_id: string | null;
  title: string | null;
  file_type: string;
  /** Stable reference saved as the quote's source_url: knowledge-file:<id>. */
  ref: string;
}

export type FileSourceResult =
  | { ok: true; page: SourcePage; file: FileSource; pdf_pages?: string[] }
  | { ok: false; reason: "not_found" | "hidden" | "not_text" | "unreadable"; message: string; file_type?: string };

/**
 * Reads a knowledge file attached to this kit. A transcript (asTranscript)
 * must be a text file: a call is checked turn by turn, and a PDF has no turns.
 */
export async function readKnowledgeFileSource(
  supabaseAdmin: Db,
  brandKitId: string,
  fileId: string,
  opts: { asTranscript?: boolean } = {},
): Promise<FileSourceResult> {
  const { data: row } = await supabaseAdmin
    .from("user_knowledge_file_uploads")
    .select("id, brand_kit_id, title, doc_id, file_type, storage_path, archived_at, exclude_from_agent_context")
    .eq("id", fileId)
    .eq("brand_kit_id", brandKitId)
    .maybeSingle();
  if (!row) return { ok: false, reason: "not_found", message: "knowledge_file_id is not a file attached to this brand kit." };
  if (row.archived_at || row.exclude_from_agent_context === true) {
    return { ok: false, reason: "hidden", message: "That knowledge file is archived or hidden from assistants, so it cannot be used as a source." };
  }
  const fileType = String(row.file_type ?? "");
  const allowed: readonly string[] = opts.asTranscript ? TEXT_KNOWLEDGE_FILE_TYPES : READABLE_KNOWLEDGE_FILE_TYPES;
  if (!allowed.includes(fileType) || !row.storage_path) {
    return {
      ok: false,
      reason: "not_text",
      file_type: fileType,
      message: opts.asTranscript
        ? `A call transcript must be a text or markdown knowledge file; this one is ${fileType || "binary"}. Attach the transcript as text (one line per turn, "Name: words") and cite that file.`
        : `The server cannot read text from a ${fileType || "binary"} knowledge file. Cite the document's public URL as source_url, or attach it as a PDF or markdown file and cite that file.`,
    };
  }
  const file: FileSource = { id: row.id, doc_id: row.doc_id ?? null, title: row.title ?? null, file_type: fileType, ref: attachedFileRef(row.id) };
  const { data: blob, error } = await supabaseAdmin.storage.from("user-knowledge-files").download(row.storage_path);
  if (error || !blob) return { ok: false, reason: "unreadable", message: "The knowledge file could not be read from storage." };

  if (fileType === "pdf") {
    const pdf = await deps.readPdf(blob, QUOTE_SOURCE_MAX_CHARS).catch(() => null);
    if (!pdf || !pdf.text.trim()) {
      return {
        ok: false,
        reason: "unreadable",
        file_type: fileType,
        message: "The PDF has no text layer the server can read (a scanned or image-only file). Attach a markdown copy of its text and cite that file.",
      };
    }
    return { ok: true, page: { url: file.ref, markdown: pdf.text, kind: "pdf" }, file, pdf_pages: pdf.pages };
  }
  const text = await blob.text();
  if (!text.trim()) return { ok: false, reason: "unreadable", message: "The knowledge file is empty." };
  const max = opts.asTranscript ? TRANSCRIPT_MAX_CHARS : QUOTE_SOURCE_MAX_CHARS;
  return {
    ok: true,
    page: { url: file.ref, markdown: text.slice(0, max), kind: opts.asTranscript ? "transcript" : "page" },
    file,
  };
}

/** Stores what the check read (decisions B1, B2). Never throws; null when it could not. */
export function recordQuoteEvidence(
  supabaseAdmin: Db,
  input: {
    brandKitId: string;
    kind: EvidenceSourceKind;
    url?: string | null;
    fileRef?: string | null;
    externalRef?: string | null;
    title?: string | null;
    text?: string | null;
  },
): Promise<RecordedEvidence | null> {
  return recordEvidenceSource(supabaseAdmin as unknown as EvidenceDb, { ...input, capturedBy: QUOTE_SOURCE_CAPTURED_BY });
}
