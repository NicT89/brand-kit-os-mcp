/**
 * Evidence rules for target audience personas (`brand_kit_target_audience`),
 * from the Xurrent feedback decisions B3, B4 and B5
 * (tasks/xurrent-feedback-decisions.md, accepted 2026-11-03).
 *
 * Auto-enrichment had produced a B2B persona with an invented family, the
 * operator's own home city, hobbies, a first-person quote and four
 * "verbatim" objections no buyer ever said. These rules are what every AI
 * writer (enrichment, generation, MCP) applies before a persona write:
 *
 * - B3 (revised by Nic 2026-11-05): a persona's quote is preferably a link to
 *   an approved customer quote (`representative_testimonial_id`), which the
 *   kit home's review queue suggests by role and company fit
 *   (persona-quote-match.ts). When no customer quote fits, a writer may store
 *   a representative quote in `representative_quote`: one first-person
 *   sentence built from the persona's own pains, goals and triggers. It is
 *   always shown labelled REPRESENTATIVE_QUOTE_LABEL, never as a customer's
 *   words, and a linked customer quote takes its place wherever both exist.
 * - B4: `objections` replaces `objections_verbatim` in meaning. Writers
 *   send only `objections`; `objections_verbatim` is accepted as an input
 *   alias and renamed, never stored. Until the legacy column is dropped
 *   (tasks/pending-migrations/20261104180000_drop_retired_fields.sql), the
 *   sync_persona_objections() trigger copies `objections` into it for code
 *   that still reads the old name.
 *   A verbatim objection is a brand_kit_objection_evidence row with a call,
 *   review or email source, never a persona field.
 * - B5: for a B2B persona, age, gender, home location, family status,
 *   lifestyle, hobbies and personal background stay empty unless a source
 *   states them; `buying_role` and `validation_status` are added, and
 *   anything above draft needs a call or interview reference. AI never sets
 *   `validated`.
 *
 * Pure functions plus two small read helpers that take the caller's client,
 * so the module imports nothing and stays unit-testable.
 */

export const BUYING_ROLE_VALUES = ["economic_buyer", "evaluator", "champion", "user", "blocker"] as const;
export type BuyingRole = (typeof BUYING_ROLE_VALUES)[number];

export const VALIDATION_STATUS_VALUES = ["draft", "partially_validated", "validated"] as const;
export type ValidationStatus = (typeof VALIDATION_STATUS_VALUES)[number];

/** Mirrors the brand_kit_target_audience_validation_evidence_check constraint. */
export const VALIDATION_EVIDENCE_REF_PATTERN = /^(call|interview|evidence):\S/;

/**
 * B2B persona attributes that invite invention. Each stays empty unless the
 * write carries a source for it in `claim_provenance` under
 * `"<parent>.<field>"`.
 */
export const B2B_SOURCE_REQUIRED_ATTRIBUTES: readonly { parent: "demographics" | "personal_background"; field: string; label: string }[] = [
  { parent: "demographics", field: "age_range", label: "age" },
  { parent: "demographics", field: "gender", label: "gender" },
  { parent: "demographics", field: "location", label: "home location" },
  { parent: "personal_background", field: "family_status", label: "family or marital status" },
  { parent: "personal_background", field: "lifestyle", label: "lifestyle" },
  { parent: "personal_background", field: "interests", label: "hobbies and interests" },
  { parent: "personal_background", field: "background_details", label: "personal background" },
];

/** Prompt rule for every AI writer that drafts a B2B persona. */
export const B2B_PERSONAL_DETAILS_RULE =
  "This is a B2B persona: describe the role, the buying context and the work, not the private life. " +
  "Leave demographics.age_range, demographics.gender, demographics.location and every personal_background field " +
  "(family_status, lifestyle, interests, background_details) empty. Never invent an age, a gender, a family, a home city or hobbies. " +
  "A value is only allowed when a source states it, and you are not given one here.";

/** Prompt rule for persona objections (B4): inferred, never presented as quotes. */
export const OBJECTIONS_PROMPT_RULE =
  "objections: 3-5 objections this persona is likely to raise, each a plain statement of the concern. " +
  "They are inferred, not quotes: do not wrap them in quotation marks and do not present them as something a buyer said.";

function isFilled(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(isFilled);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some(isFilled);
  return true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The `claim_provenance` key that sources one nested attribute. */
export function personalAttributeKey(parent: string, field: string): string {
  return `${parent}.${field}`;
}

/** True when `claimProvenance[key]` names a source_url or a source_ref. */
export function hasSourceReference(claimProvenance: unknown, key: string): boolean {
  const entry = asRecord(asRecord(claimProvenance)?.[key]);
  if (!entry) return false;
  const url = typeof entry.source_url === "string" ? entry.source_url.trim() : "";
  const ref = typeof entry.source_ref === "string" ? entry.source_ref.trim() : "";
  return url.length > 0 || ref.length > 0;
}

/**
 * B5: remove invention-prone personal attributes from a B2B persona write
 * when the write carries no source for them. Mutates `fields` in place and
 * returns one note per dropped value, so callers can show what happened.
 *
 * - Clearing a value (empty string or empty list) always passes.
 * - When the stored row already holds the attribute, the stored value is put
 *   back into the payload: these JSONB columns are written whole, and an
 *   unsourced AI value must not wipe what a person entered.
 * - A parent left empty by the drop is removed from the payload, for the same
 *   reason `stripInapplicablePersonaFields` does it.
 */
export function dropUnsourcedPersonalAttributes(
  fields: Record<string, unknown>,
  personaType: "b2b" | "b2c",
  options: { claimProvenance?: unknown; existing?: Record<string, unknown> | null } = {},
): string[] {
  if (personaType !== "b2b") return [];
  const notes: string[] = [];
  const touched = new Set<string>();
  for (const attr of B2B_SOURCE_REQUIRED_ATTRIBUTES) {
    const parent = asRecord(fields[attr.parent]);
    if (!parent || !isFilled(parent[attr.field])) continue;
    const key = personalAttributeKey(attr.parent, attr.field);
    if (hasSourceReference(options.claimProvenance, key)) continue;
    delete parent[attr.field];
    touched.add(attr.parent);
    const stored = asRecord(options.existing?.[attr.parent])?.[attr.field];
    if (isFilled(stored)) parent[attr.field] = stored;
    notes.push(
      `${key}: not written. A B2B persona's ${attr.label} stays empty unless a source states it; ` +
        `pass claim_provenance["${key}"] with a source_url or source_ref to keep it.`,
    );
  }
  for (const parentKey of touched) {
    const parent = asRecord(fields[parentKey]);
    if (parent && Object.keys(parent).length === 0) delete fields[parentKey];
  }
  return notes;
}

/** How a written persona quote is labelled everywhere it is shown or read. */
export const REPRESENTATIVE_QUOTE_LABEL = "Representative quote, written from this persona's profile, not a customer's words";

/**
 * B3 (revised): tidy a written representative quote. Empty becomes null so it
 * can be cleared; surrounding quote marks go, since the label (not the
 * punctuation) says what it is; overlong text is cut at a word boundary.
 */
export function normalizeRepresentativeQuote(fields: Record<string, unknown>): string[] {
  if (!("representative_quote" in fields)) return [];
  const value = fields.representative_quote;
  if (typeof value !== "string" || value.trim() === "") {
    fields.representative_quote = null;
    return [];
  }
  let text = value.trim().replace(/^["“”']+|["“”']+$/g, "").trim();
  if (text.length > 320) text = text.slice(0, 320).replace(/\s+\S*$/, "");
  fields.representative_quote = text || null;
  return text ? [`representative_quote: saved as a representative quote (${REPRESENTATIVE_QUOTE_LABEL}).`] : [];
}

/** A model's representative quote as stored text, or null. */
export function writtenRepresentativeQuote(value: unknown): string | null {
  const fields: Record<string, unknown> = { representative_quote: value };
  normalizeRepresentativeQuote(fields);
  return (fields.representative_quote as string | null) ?? null;
}

/**
 * B4: a write stores `objections` only. `objections_verbatim` is accepted as an
 * input alias (older agents and AI outputs still use the name) and renamed;
 * `objections` wins when both are sent. The legacy key never reaches the
 * database, so dropping the column cannot break a writer.
 */
export function normalizePersonaObjections(fields: Record<string, unknown>): void {
  if (fields.objections === undefined && fields.objections_verbatim !== undefined) {
    fields.objections = fields.objections_verbatim;
  }
  delete fields.objections_verbatim;
}

/**
 * B4 read rule: `objections` only. The 2026-11-04 backfill copied every legacy
 * list into it and the sync trigger keeps it current for old writers, so the
 * legacy column holds nothing `objections` lacks (live check: 0 rows differ).
 */
export function readPersonaObjections(row: Record<string, unknown> | null | undefined): string[] {
  const v = row?.objections;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
}

export type PersonaWriter = "ai" | "human";

/**
 * B5: validate `buying_role`, `validation_status` and
 * `validation_evidence_ref` on a write, and stamp `last_validated_at`.
 * Mutates `fields`; returns an error message when the write must be refused.
 */
export function applyPersonaValidationRules(
  fields: Record<string, unknown>,
  existing: Record<string, unknown> | null | undefined,
  writer: PersonaWriter,
  now: Date = new Date(),
): string | null {
  if ("buying_role" in fields) {
    const role = fields.buying_role;
    if (role === null || role === undefined || (typeof role === "string" && role.trim() === "")) {
      fields.buying_role = null;
    } else if (typeof role !== "string" || !(BUYING_ROLE_VALUES as readonly string[]).includes(role)) {
      return `buying_role must be one of ${BUYING_ROLE_VALUES.join(", ")}, or empty.`;
    }
  }

  if ("validation_evidence_ref" in fields) {
    const ref = fields.validation_evidence_ref;
    if (ref === null || ref === undefined || (typeof ref === "string" && ref.trim() === "")) {
      fields.validation_evidence_ref = null;
    } else if (typeof ref !== "string") {
      return "validation_evidence_ref must be a string such as call:<recording or transcript> or interview:<notes>.";
    } else {
      fields.validation_evidence_ref = ref.trim();
    }
  }

  const statusSent = "validation_status" in fields && fields.validation_status !== undefined;
  if (statusSent) {
    const status = fields.validation_status;
    if (typeof status !== "string" || !(VALIDATION_STATUS_VALUES as readonly string[]).includes(status)) {
      return `validation_status must be one of ${VALIDATION_STATUS_VALUES.join(", ")}.`;
    }
    if (writer === "ai" && status === "validated" && existing?.validation_status !== "validated") {
      return "validation_status 'validated' is set only by a person in the app, after reviewing the call or interview. An AI writer may set 'partially_validated' with validation_evidence_ref.";
    }
  }

  const status = (statusSent ? fields.validation_status : existing?.validation_status ?? "draft") as string;
  const ref = ("validation_evidence_ref" in fields ? fields.validation_evidence_ref : existing?.validation_evidence_ref) as
    | string
    | null
    | undefined;
  if (status !== "draft" && !(typeof ref === "string" && VALIDATION_EVIDENCE_REF_PATTERN.test(ref))) {
    return "A persona above draft needs validation_evidence_ref naming the call or interview it rests on: call:<recording, transcript or meeting id>, interview:<notes or file>, or evidence:<id>.";
  }

  const changed = statusSent && status !== "draft" &&
    (status !== existing?.validation_status || ref !== (existing?.validation_evidence_ref ?? null));
  if (changed) fields.last_validated_at = now.toISOString();
  return null;
}

// ---------------------------------------------------------------------------
// B3: representative testimonial
// ---------------------------------------------------------------------------

export interface ApprovedTestimonial {
  id: string;
  quote: string;
  speaker_name: string | null;
  speaker_role: string | null;
  company_name?: string | null;
  source_url?: string | null;
  source?: string | null;
}

export const REPRESENTATIVE_TESTIMONIAL_COLUMNS = "id, quote, speaker_name, speaker_role, company_name, source_url, source";

/** Minimal client surface, so callers pass any supabase-js client. */
// deno-lint-ignore no-explicit-any
type Client = { from: (table: string) => any };

/** Approved quotes of one kit, newest first. Never throws: a read failure means no choices. */
export async function loadApprovedTestimonials(client: Client, brandKitId: string, limit = 40): Promise<ApprovedTestimonial[]> {
  try {
    const { data, error } = await client
      .from("brand_kit_testimonials")
      .select(REPRESENTATIVE_TESTIMONIAL_COLUMNS)
      .eq("brand_kit_id", brandKitId)
      .eq("status", "approved")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error || !Array.isArray(data)) return [];
    return data as ApprovedTestimonial[];
  } catch {
    return [];
  }
}

/** The prompt block listing the quotes a model may pick from. Empty when there are none. */
export function testimonialChoicesBlock(rows: readonly ApprovedTestimonial[]): string {
  if (rows.length === 0) return "";
  const lines = rows.map((t) => {
    const who = [t.speaker_name, t.speaker_role, t.company_name].filter(Boolean).join(", ");
    return `- id ${t.id}: "${t.quote.slice(0, 280)}"${who ? ` (${who})` : ""}`;
  });
  return [
    "APPROVED CUSTOMER QUOTES (the only quotes a persona may carry):",
    ...lines,
    "Set representative_testimonial_id to the id of the one quote whose speaker best matches this persona's role and company, or null when none fits. Never change a customer's words or credit them to anyone else.",
    WRITTEN_QUOTE_RULE,
  ].join("\n");
}

/** How a model writes a representative quote when no customer quote is linked. */
const WRITTEN_QUOTE_RULE =
  "When representative_testimonial_id is null, write representative_quote: one first-person sentence this persona would plausibly say, built only from the pains, goals and triggers in this persona. No names, numbers or results that are not in the profile. It is shown labelled as a representative quote, never as something a real customer said.";

/** Prompt rule when the kit has no approved quotes. */
export const NO_TESTIMONIAL_RULE =
  "This kit has no approved customer quotes yet, so return representative_testimonial_id as null. " + WRITTEN_QUOTE_RULE;

/** Keep a model-picked id only when it is one of the offered approved quotes. */
export function pickRepresentativeTestimonialId(candidate: unknown, rows: readonly ApprovedTestimonial[]): string | null {
  if (typeof candidate !== "string") return null;
  const id = candidate.trim();
  return rows.some((t) => t.id === id) ? id : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Check a caller-supplied `representative_testimonial_id`: null clears it;
 * otherwise it must name an approved quote of the same kit.
 */
export async function checkRepresentativeTestimonial(
  client: Client,
  brandKitId: string,
  id: unknown,
): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> {
  if (id === null || id === undefined || id === "") return { ok: true, value: null };
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return { ok: false, error: "representative_testimonial_id must be the UUID of an approved customer quote, or null to clear it." };
  }
  const { data, error } = await client
    .from("brand_kit_testimonials")
    .select("id, status")
    .eq("id", id)
    .eq("brand_kit_id", brandKitId)
    .maybeSingle();
  if (error) return { ok: false, error: `Could not check representative_testimonial_id: ${error.message}` };
  if (!data) return { ok: false, error: "representative_testimonial_id does not name a customer quote in this brand kit." };
  if (data.status !== "approved") {
    return { ok: false, error: `representative_testimonial_id names a quote that is ${data.status}, not approved. Only an approved quote can represent a persona.` };
  }
  return { ok: true, value: id };
}

/**
 * Every B3/B4/B5 rule a caller-driven persona write goes through (MCP
 * create/update). Mutates `fields`. Returns an error to refuse the write, and
 * notes describing anything dropped.
 *
 * `writer` is "ai" for agents and generators: they never set `validated`, and
 * their personal details on a B2B persona need a source. A person in the app
 * is the source of what they type, so "human" skips the source rule.
 */
export async function applyPersonaEvidenceRules(
  client: Client,
  brandKitId: string,
  fields: Record<string, unknown>,
  existing: Record<string, unknown> | null,
  personaType: "b2b" | "b2c",
  writer: PersonaWriter,
): Promise<{ error: string | null; notes: string[] }> {
  const notes = normalizeRepresentativeQuote(fields);
  if ("representative_testimonial_id" in fields) {
    const checked = await checkRepresentativeTestimonial(client, brandKitId, fields.representative_testimonial_id);
    if (!checked.ok) return { error: checked.error, notes };
    fields.representative_testimonial_id = checked.value;
  }
  if (writer === "ai") {
    const claimProvenance = { ...(asRecord(existing?.claim_provenance) ?? {}), ...(asRecord(fields.claim_provenance) ?? {}) };
    notes.push(...dropUnsourcedPersonalAttributes(fields, personaType, { claimProvenance, existing }));
  }
  const validationError = applyPersonaValidationRules(fields, existing, writer);
  if (validationError) return { error: validationError, notes };
  normalizePersonaObjections(fields);
  return { error: null, notes };
}

/** Drop the legacy `objections_verbatim` key from a row read with `select("*")`. */
function omitLegacyObjections<T extends Record<string, unknown>>(row: T): T {
  if (!("objections_verbatim" in row)) return row;
  const { objections_verbatim: _legacy, ...rest } = row;
  return rest as T;
}

/**
 * Attach the linked quote to persona rows for reads (`representative_testimonial`),
 * and the B4 `objections` list (never the legacy duplicate). One query per call. Rows whose link points
 * at a quote that is no longer approved get null: an unapproved quote is never
 * shown as a persona's voice.
 */
export async function attachPersonaEvidenceForRead<T extends Record<string, unknown>>(
  client: Client,
  brandKitId: string,
  rows: T[],
): Promise<(T & { representative_testimonial: ApprovedTestimonial | null; representative_quote_label?: string; objections: string[] })[]> {
  const ids = [...new Set(rows.map((r) => r.representative_testimonial_id).filter((v): v is string => typeof v === "string"))];
  const byId = new Map<string, ApprovedTestimonial>();
  if (ids.length > 0) {
    try {
      const { data } = await client
        .from("brand_kit_testimonials")
        .select(REPRESENTATIVE_TESTIMONIAL_COLUMNS)
        .eq("brand_kit_id", brandKitId)
        .eq("status", "approved")
        .in("id", ids);
      for (const t of (data ?? []) as ApprovedTestimonial[]) byId.set(t.id, t);
    } catch {
      // A failed lookup reads as "no linked quote", never as an error on the persona read.
    }
  }
  return rows.map((r) => {
    const linked = typeof r.representative_testimonial_id === "string" ? byId.get(r.representative_testimonial_id) ?? null : null;
    const written = typeof r.representative_quote === "string" && r.representative_quote.trim() !== "";
    return {
      // The legacy duplicate of `objections` is not returned (B4).
      ...omitLegacyObjections(r),
      objections: readPersonaObjections(r),
      representative_testimonial: linked,
      // A written quote is never read as a customer's words; a linked quote wins.
      ...(written && !linked ? { representative_quote_label: REPRESENTATIVE_QUOTE_LABEL } : {}),
    };
  });
}
