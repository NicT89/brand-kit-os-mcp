/**
 * The generation record: how an AI-generated visual asset was made.
 *
 * An agent that generates an image or video and uploads it with
 * manage_visual_asset (action finalize) sends `generation`; it is stored on
 * the asset as user_visual_assets.source_metadata.generation and shown on the
 * asset in the app (Generation tab). The point is reuse: anyone looking at the
 * asset later sees the exact prompt, its structure, the model, and which brand
 * kit data and reference assets shaped it.
 *
 * Only prompt, model and provider are required, so a simple image upload stays
 * easy. Everything is plain data: nothing here is executed or rendered as HTML.
 * No Supabase imports, so the rules are unit-tested on their own.
 */

export interface GenerationRecord {
  prompt: string;
  model: string;
  provider: string;
  prompt_structure?: unknown;
  brand_kit_inputs?: string[];
  reference_assets?: string[];
  parameters?: Record<string, unknown>;
  negative_prompt?: string;
  job_id?: string;
  generated_by?: string;
}

export const GENERATION_FIELDS = [
  "prompt",
  "model",
  "provider",
  "prompt_structure",
  "brand_kit_inputs",
  "reference_assets",
  "parameters",
  "negative_prompt",
  "job_id",
  "generated_by",
] as const;

export const GENERATION_LIMITS = {
  prompt: 20_000,
  negative_prompt: 5_000,
  short: 200,
  brand_kit_inputs: 100,
  reference_assets: 50,
  totalBytes: 64 * 1024,
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type GenerationResult =
  | { ok: true; value: GenerationRecord }
  | { ok: false; field: string; error: string };

const fail = (field: string, error: string): GenerationResult => ({ ok: false, field: `generation.${field}`, error });

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function requiredText(input: Record<string, unknown>, key: string, max: number): string | GenerationResult {
  const v = input[key];
  if (typeof v !== "string" || !v.trim()) return fail(key, `generation.${key} is required: a non-empty string.`);
  if (v.length > max) return fail(key, `generation.${key} is longer than ${max} characters.`);
  return v.trim();
}

function optionalText(input: Record<string, unknown>, key: string, max: number): string | undefined | GenerationResult {
  const v = input[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return fail(key, `generation.${key} must be a string.`);
  if (v.length > max) return fail(key, `generation.${key} is longer than ${max} characters.`);
  return v.trim() || undefined;
}

/**
 * A client that cached the tool list from before `generation` existed does not
 * know its type and sends the object as a JSON string. Read that string as the
 * object it encodes; anything else stays as sent and fails the object check.
 */
function parseIfJsonObject(input: unknown): unknown {
  if (typeof input !== "string" || !input.trim().startsWith("{")) return input;
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

/** Validates and normalizes a caller's generation record. Unknown keys are refused, so a typo is not silently dropped. */
export function normalizeGenerationRecord(raw: unknown): GenerationResult {
  const input = parseIfJsonObject(raw);
  if (!isPlainObject(input)) {
    return { ok: false, field: "generation", error: "generation must be an object with at least prompt, model and provider." };
  }
  const unknown = Object.keys(input).filter((k) => !(GENERATION_FIELDS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    return fail(unknown[0], `generation does not take ${unknown.join(", ")}. Allowed: ${GENERATION_FIELDS.join(", ")}.`);
  }

  const out: Partial<GenerationRecord> = {};
  for (const [key, max] of [["prompt", GENERATION_LIMITS.prompt], ["model", GENERATION_LIMITS.short], ["provider", GENERATION_LIMITS.short]] as const) {
    const v = requiredText(input, key, max);
    if (typeof v !== "string") return v;
    out[key] = v;
  }
  for (const [key, max] of [["negative_prompt", GENERATION_LIMITS.negative_prompt], ["job_id", GENERATION_LIMITS.short], ["generated_by", GENERATION_LIMITS.short]] as const) {
    const v = optionalText(input, key, max);
    if (v !== undefined && typeof v !== "string") return v;
    if (v !== undefined) out[key] = v;
  }

  if (input.prompt_structure !== undefined && input.prompt_structure !== null) {
    const ps = input.prompt_structure;
    if (!isPlainObject(ps) && !Array.isArray(ps)) {
      return fail("prompt_structure", "generation.prompt_structure must be an object or an array (for example a list of shots).");
    }
    out.prompt_structure = ps;
  }
  if (input.parameters !== undefined && input.parameters !== null) {
    if (!isPlainObject(input.parameters)) return fail("parameters", "generation.parameters must be an object, e.g. { duration: 12, aspect_ratio: \"16:9\" }.");
    out.parameters = input.parameters;
  }
  if (input.brand_kit_inputs !== undefined && input.brand_kit_inputs !== null) {
    const v = input.brand_kit_inputs;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim() || x.length > GENERATION_LIMITS.short)) {
      return fail("brand_kit_inputs", `generation.brand_kit_inputs must be a list of brand kit field names (each up to ${GENERATION_LIMITS.short} characters), e.g. ["core.mission", "visuals.primary_color"].`);
    }
    if (v.length > GENERATION_LIMITS.brand_kit_inputs) return fail("brand_kit_inputs", `generation.brand_kit_inputs takes at most ${GENERATION_LIMITS.brand_kit_inputs} entries.`);
    out.brand_kit_inputs = [...new Set((v as string[]).map((x) => x.trim()))];
  }
  if (input.reference_assets !== undefined && input.reference_assets !== null) {
    const v = input.reference_assets;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !UUID_RE.test(x))) {
      return fail("reference_assets", "generation.reference_assets must be a list of visual asset ids (UUIDs) from this kit.");
    }
    if (v.length > GENERATION_LIMITS.reference_assets) return fail("reference_assets", `generation.reference_assets takes at most ${GENERATION_LIMITS.reference_assets} ids.`);
    out.reference_assets = [...new Set(v as string[])];
  }

  const bytes = new TextEncoder().encode(JSON.stringify(out)).length;
  if (bytes > GENERATION_LIMITS.totalBytes) {
    return { ok: false, field: "generation", error: `generation is ${bytes} bytes; the limit is ${GENERATION_LIMITS.totalBytes}. Shorten prompt_structure or parameters.` };
  }
  return { ok: true, value: out as GenerationRecord };
}

/** The record stored on an asset, or null. Tolerant of rows written before this existed. */
export function generationOf(sourceMetadata: unknown): GenerationRecord | null {
  if (!isPlainObject(sourceMetadata)) return null;
  const g = sourceMetadata.generation;
  if (!isPlainObject(g) || typeof g.model !== "string" || typeof g.prompt !== "string") return null;
  return g as unknown as GenerationRecord;
}
