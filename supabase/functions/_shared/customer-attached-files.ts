/**
 * Case studies a person attached to the kit, read by customer detection like
 * any other source (the customer-evidence decision log in tasks/ [5.6], build item (a)).
 *
 * A gated case study sits behind a form that detection never submits. The
 * customer is saved "needs evidence" with the story page in enrichment_error;
 * the person downloads the file and uploads it in Knowledge Files with the
 * customer's name in its title. The next run pairs that file with the
 * customer's story page and hands it to the story call and the evidence gate
 * as a document of that page.
 *
 * Pure (no Deno or network imports): the edge function does the reads, vitest
 * covers the rules (src/features/brand-kit/company-profiles/
 * customer-attached-files.test.ts). The frontend mirrors the gated message and
 * the reference prefix in src/features/brand-kit/company-profiles/evidenceNotice.ts.
 */

import { nameInText } from "./company-names.ts";

/** Stable source reference for an attached file: never a signed URL, which expires. */
export const ATTACHED_FILE_REF_PREFIX = "knowledge-file:";

export const attachedFileRef = (fileId: string) => `${ATTACHED_FILE_REF_PREFIX}${fileId}`;

/** The enrichment_error written for a gated customer. Parsed back by gatedUrlFromError. */
export function gatedErrorMessage(url: string): string {
  return `gated: the case study behind ${url} sits behind a form; attach the file to add it`;
}

export function gatedUrlFromError(error: string | null | undefined): string | null {
  const m = /^gated: the case study behind (\S+) sits behind a form/.exec(error ?? "");
  return m?.[1] ?? null;
}

/** File types detection can read as text. JSON uploads are data, not case studies. */
export type AttachedFileType = "pdf" | "markdown";

export interface AttachedFile {
  id: string;
  title: string | null;
  original_file_name: string | null;
  file_type: string;
  storage_path: string | null;
}

export interface KnownCustomer {
  name: string | null;
  proof_source_url: string | null;
  enrichment_status: string | null;
  enrichment_error: string | null;
}

export interface AttachedTarget {
  file_id: string;
  file_type: AttachedFileType;
  storage_path: string;
  /** The file's title in Knowledge Files, kept on its evidence row. */
  title: string | null;
  /** The reference saved as the quote's source_url. */
  ref: string;
  customer: string;
  /** The customer's story page, as stored; bound to this run's page by bindAttachedToPages. */
  story_url: string;
}

/**
 * Does the file name this customer? Any form of its name (full, without the
 * legal form, or a leading run of its words such as "Pima") must appear as
 * whole words in the title or the file name. A file paired with the wrong
 * customer would credit another company's quotes to this one, so a file that
 * fits two customers is skipped.
 */
export function fileNamesCustomer(file: Pick<AttachedFile, "title" | "original_file_name">, customerName: string): boolean {
  if (customerName.trim().length < 3) return false;
  // Full or shortened name ("Pima case study.pdf" for "Pima Community College");
  // a file that fits two customers is still skipped by planAttachedReads.
  return [file.title, file.original_file_name].some((t) => typeof t === "string" && nameInText(customerName, t));
}

const urlKey = (u: string) =>
  u.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/^https?:\/\/(www\.)?/i, "").toLowerCase();

/**
 * Which attached files to read this run, and for which customer. A customer
 * waiting for evidence comes first; each story page takes at most `perPage`
 * files and the run at most `perRun` (the PDF caps in customer-evidence.ts). A
 * file that names two customers is skipped: it cannot be credited to either.
 */
export function planAttachedReads(
  files: AttachedFile[],
  customers: KnownCustomer[],
  caps: { perPage: number; perRun: number },
): AttachedTarget[] {
  const readable = files.filter(
    (f): f is AttachedFile & { storage_path: string; file_type: AttachedFileType } =>
      (f.file_type === "pdf" || f.file_type === "markdown") && typeof f.storage_path === "string" && f.storage_path.length > 0,
  );
  const named = customers
    .map((c) => ({
      name: (c.name ?? "").trim(),
      story_url: gatedUrlFromError(c.enrichment_error) ?? c.proof_source_url?.trim() ?? "",
      waiting: c.enrichment_status === "needs_evidence",
    }))
    .filter((c) => c.name.length > 0 && /^https?:\/\//i.test(c.story_url));
  const ordered = [...named.filter((c) => c.waiting), ...named.filter((c) => !c.waiting)];

  const out: AttachedTarget[] = [];
  const perPage = new Map<string, number>();
  const used = new Set<string>();
  for (const c of ordered) {
    for (const f of readable) {
      if (out.length >= caps.perRun) return out;
      if (used.has(f.id) || !fileNamesCustomer(f, c.name)) continue;
      if (named.filter((o) => fileNamesCustomer(f, o.name)).length > 1) continue;
      const key = urlKey(c.story_url);
      if ((perPage.get(key) ?? 0) >= caps.perPage) break;
      perPage.set(key, (perPage.get(key) ?? 0) + 1);
      used.add(f.id);
      out.push({
        file_id: f.id,
        file_type: f.file_type,
        storage_path: f.storage_path,
        title: f.title,
        ref: attachedFileRef(f.id),
        customer: c.name,
        story_url: c.story_url,
      });
    }
  }
  return out;
}

/**
 * Pair each planned file with the story page this run actually read. The gate
 * and the story call link a document to its page by exact URL, so parent_url
 * takes the page's own spelling. A file whose page was not read this run is
 * returned in `unbound` and not read: with no page, it has no customer.
 */
export function bindAttachedToPages<T extends AttachedTarget>(
  targets: T[],
  pages: { url: string; kind?: string }[],
): { bound: (T & { parent_url: string })[]; unbound: T[] } {
  const bound: (T & { parent_url: string })[] = [];
  const unbound: T[] = [];
  for (const t of targets) {
    const page = pages.find((p) => p.kind !== "pdf" && urlKey(p.url) === urlKey(t.story_url));
    if (page) bound.push({ ...t, parent_url: page.url });
    else unbound.push(t);
  }
  return { bound, unbound };
}
