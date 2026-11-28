/**
 * Captured sources: what an AI writer or a quote check actually read
 * (decisions B1 and B2 in tasks/xurrent-feedback-decisions.md).
 *
 * One row per source in brand_kit_evidence_sources (kind, URL or file ref,
 * captured_at, content hash, snapshot location), and a text snapshot in the
 * private `firecrawl-scrapes` bucket keyed by that hash. A quote, or a
 * provenance label's source_ref, points at the row plus a span:
 *
 *   evidence:<uuid>#c=120-260        characters of the snapshot text
 *   evidence:<uuid>#p=4&c=120-260    page of a PDF, then characters
 *   evidence:<uuid>#t=02:13&c=40-90  time in a call, then characters
 *
 * The format is the one-way door of B1, so it is built and parsed only here;
 * the migration's CHECK on brand_kit_testimonials.source_locator mirrors it.
 *
 * The snapshot is the text the checks read (customer-evidence-gate sourceText:
 * a page's own content, or a PDF's repaired text layer), so a `#c=` span from
 * checkQuote indexes into the stored snapshot directly.
 *
 * Pure apart from recordEvidenceSource, which takes the service client as an
 * argument: no Deno or npm imports, so vitest covers the format
 * (src/features/brand-kit/company-profiles/evidence-sources.test.ts).
 */

export const EVIDENCE_SOURCE_KINDS = ["web_page", "pdf", "document", "call", "email", "review", "manual"] as const;
export type EvidenceSourceKind = (typeof EVIDENCE_SOURCE_KINDS)[number];

export const EVIDENCE_SNAPSHOT_BUCKET = "firecrawl-scrapes";
export const EVIDENCE_REF_PREFIX = "evidence:";

export function isEvidenceSourceKind(v: unknown): v is EvidenceSourceKind {
  return typeof v === "string" && (EVIDENCE_SOURCE_KINDS as readonly string[]).includes(v);
}

/** sha256 of the snapshot text, lower-case hex. */
export async function contentHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Kit-scoped, so a kit's snapshots can be listed and purged with the kit. */
export function snapshotPath(brandKitId: string, hash: string): string {
  return `${brandKitId}/evidence/${hash}.txt`;
}

// ------------------------------------------------------------------ span

export interface SourceSpan {
  /** Characters of the snapshot text, end exclusive. */
  chars?: { start: number; end: number } | null;
  /** 1-based page of a PDF. */
  page?: number | null;
  /** Time into a call, mm:ss or h:mm:ss. */
  time?: string | null;
}

/** h:mm:ss, or mm:ss where minutes may run past 59 ("75:13" in a long call). */
const TIME_RE = /^(?:(\d{1,2}):([0-5]?\d)|(\d{1,2})):([0-5]\d)$/;

/**
 * A call time as the locator stores it: "2:13" -> "02:13", "75:13" stays
 * "75:13", "1:2:03" -> "1:02:03". Anything else (words, seconds over 59) is null.
 */
export function normalizeCallTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = TIME_RE.exec(raw.trim());
  if (!m) return null;
  const [, h, hm, mm, ss] = m;
  if (h !== undefined) return `${Number(h)}:${hm.padStart(2, "0")}:${ss}`;
  return `${mm.padStart(2, "0")}:${ss}`;
}

/** "#t=02:13&c=40-90", or null when the span says nothing. Order: page, time, characters. */
export function buildSourceLocator(span: SourceSpan | null | undefined): string | null {
  if (!span) return null;
  const parts: string[] = [];
  if (typeof span.page === "number" && Number.isInteger(span.page) && span.page > 0) parts.push(`p=${span.page}`);
  const time = normalizeCallTime(span.time ?? undefined);
  if (time) parts.push(`t=${time}`);
  const c = span.chars;
  if (c && Number.isInteger(c.start) && Number.isInteger(c.end) && c.start >= 0 && c.end > c.start) {
    parts.push(`c=${c.start}-${c.end}`);
  }
  return parts.length > 0 ? `#${parts.join("&")}` : null;
}

/** Mirrors brand_kit_testimonials_source_locator_check. */
export const SOURCE_LOCATOR_RE =
  /^#(c=[0-9]+-[0-9]+|p=[0-9]+|t=[0-9]{1,2}:[0-5][0-9](:[0-5][0-9])?)(&(c=[0-9]+-[0-9]+|p=[0-9]+|t=[0-9]{1,2}:[0-5][0-9](:[0-5][0-9])?))*$/;

export function parseSourceLocator(locator: string | null | undefined): SourceSpan | null {
  if (typeof locator !== "string" || !SOURCE_LOCATOR_RE.test(locator)) return null;
  const span: SourceSpan = {};
  for (const part of locator.slice(1).split("&")) {
    const [key, value] = [part.slice(0, 1), part.slice(2)];
    if (key === "c") {
      const [start, end] = value.split("-").map(Number);
      span.chars = { start, end };
    } else if (key === "p") span.page = Number(value);
    else if (key === "t") span.time = value;
  }
  return span;
}

/** evidence:<id> plus its span: the source_ref a provenance label stores. */
export function buildSourceRef(evidenceId: string, locator?: string | null): string {
  return `${EVIDENCE_REF_PREFIX}${evidenceId}${locator ?? ""}`;
}

export function parseSourceRef(ref: string | null | undefined): { evidence_id: string; span: SourceSpan | null } | null {
  const m = /^evidence:([0-9a-f-]{36})(#.*)?$/i.exec(ref ?? "");
  if (!m) return null;
  return { evidence_id: m[1], span: m[2] ? parseSourceLocator(m[2]) : null };
}

// ------------------------------------------------------------------ kind

/**
 * The kind a source is when the caller does not say: a review id makes it a
 * review; a Knowledge Files reference a document; a URL ending .pdf a PDF; any
 * other http(s) URL a web page; a recorder reference (plaud:...) a call.
 */
export function inferSourceKind(s: {
  url?: string | null;
  fileRef?: string | null;
  externalRef?: string | null;
  reviewId?: string | null;
}): EvidenceSourceKind | null {
  if (s.reviewId) return "review";
  if (s.fileRef || /^knowledge[-_]file:/i.test(s.url ?? "")) return "document";
  const url = s.url?.trim() ?? "";
  if (/^https?:\/\//i.test(url)) return /\.pdf($|[?#])/i.test(url.replace(/^https?:\/\/[^/]+/i, "")) ? "pdf" : "web_page";
  if (s.externalRef) return "call";
  return null;
}

/**
 * The provenance basis a quote of this kind rests on (the [3.1] vocabulary in
 * tasks/provenance-audit-decisions.md). A web page and a review are both words
 * copied from a published page, so both are page_verbatim, as testimonials
 * `scrape` maps today.
 */
export function basisForKind(kind: EvidenceSourceKind): "page_verbatim" | "document" | "call" | "email" | "operator_stated" {
  switch (kind) {
    case "pdf":
    case "document":
      return "document";
    case "call":
      return "call";
    case "email":
      return "email";
    case "manual":
      return "operator_stated";
    default:
      return "page_verbatim";
  }
}

/**
 * The 1-based page of a PDF a quote starts on, from the per-page text. A
 * quote that runs across a page break starts on the page holding its first
 * words. Null when no page holds them (the span then still locates it).
 */
export function pageOfQuote(pages: string[] | undefined, quote: string): number | null {
  if (!pages || pages.length === 0) return null;
  const flat = (t: string) => t.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const head = flat(quote).split(" ").slice(0, 8).join(" ");
  if (head.length < 8) return null;
  const i = pages.findIndex((p) => flat(p).includes(head));
  return i >= 0 ? i + 1 : null;
}

// ------------------------------------------------------------------ write

/** PostgREST builders are chained loosely here; callers pass a real client. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseQuery = any;

/** The slice of a service-role Supabase client this module uses. */
export interface EvidenceDb {
  from(table: string): LooseQuery;
  storage: {
    from(bucket: string): {
      upload(path: string, body: Blob | string, opts?: Record<string, unknown>): Promise<{ error: unknown }>;
    };
  };
}

export interface EvidenceSourceInput {
  brandKitId: string;
  kind: EvidenceSourceKind;
  url?: string | null;
  fileRef?: string | null;
  externalRef?: string | null;
  title?: string | null;
  /** The text that was read. Omit only when none is stored (a call known by its recorder id). */
  text?: string | null;
  /** Edge function or tool name. */
  capturedBy: string;
}

export interface RecordedEvidence {
  id: string;
  content_hash: string | null;
  snapshot_path: string | null;
  /** True when this kit already held the same text. */
  reused: boolean;
}

const COLUMNS = "id, content_hash, snapshot_path";

/**
 * Store the source and its snapshot, or find the row this kit already has for
 * the same text. Never throws: evidence capture must not fail the write it
 * documents, so any failure returns null and the caller saves without a link.
 * A snapshot that will not upload still leaves a row with its hash, so the
 * source is known even if its text is not kept.
 */
export async function recordEvidenceSource(db: EvidenceDb, input: EvidenceSourceInput): Promise<RecordedEvidence | null> {
  try {
    if (!input.url && !input.fileRef && !input.externalRef) return null;
    const text = typeof input.text === "string" && input.text.trim().length > 0 ? input.text : null;
    const hash = text ? await contentHash(text) : null;
    const table = "brand_kit_evidence_sources";

    const existing = async (): Promise<RecordedEvidence | null> => {
      let q = db.from(table).select(COLUMNS).eq("brand_kit_id", input.brandKitId);
      q = hash
        ? q.eq("content_hash", hash)
        : q.is("content_hash", null).eq("kind", input.kind).eq("external_ref", input.externalRef ?? null);
      const { data } = await q.limit(1).maybeSingle();
      return data?.id ? { id: data.id, content_hash: data.content_hash ?? null, snapshot_path: data.snapshot_path ?? null, reused: true } : null;
    };
    if (hash || input.externalRef) {
      const found = await existing();
      if (found) return found;
    }

    let path: string | null = null;
    if (text && hash) {
      try {
        const target = snapshotPath(input.brandKitId, hash);
        const { error } = await db.storage.from(EVIDENCE_SNAPSHOT_BUCKET).upload(
          target,
          new Blob([text], { type: "text/plain;charset=utf-8" }),
          // Content-addressed: an existing object holds the same bytes.
          { contentType: "text/plain;charset=utf-8", upsert: true },
        );
        if (!error) path = target;
      } catch {
        path = null;
      }
    }

    const { data, error } = await db.from(table).insert({
      brand_kit_id: input.brandKitId,
      kind: input.kind,
      url: input.url ?? null,
      file_ref: input.fileRef ?? null,
      external_ref: input.externalRef ?? null,
      title: input.title ? input.title.slice(0, 300) : null,
      content_hash: hash,
      snapshot_path: path,
      captured_by: input.capturedBy,
    }).select(COLUMNS).single();
    if (error) {
      // A concurrent run stored the same text first.
      if ((error as { code?: string }).code === "23505") return await existing();
      return null;
    }
    return data?.id ? { id: data.id, content_hash: hash, snapshot_path: path, reused: false } : null;
  } catch {
    return null;
  }
}
