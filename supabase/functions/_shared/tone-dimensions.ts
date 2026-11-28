/**
 * Voice dimension definitions — backend mirror.
 *
 * ⚠️ Mirrored on the front end at `src/features/brand-kit/expression/tone-dimensions.ts`.
 * The Vite alias only resolves `@` → `./src`, so Deno edge functions cannot
 * import from there. This matches the existing convention used by
 * `governance-platforms` and `persona-vocabulary`. Change one, change both.
 */

export interface ToneDimensions {
  formality: number;
  energy: number;
  warmth: number;
  confidence: number;
  complexity: number;
  humor?: number;
}

export interface DimensionConfig {
  key: keyof ToneDimensions;
  label: string;
  minLabel: string;
  maxLabel: string;
  description: string;
}

export const DIMENSION_CONFIG: DimensionConfig[] = [
  {
    key: "energy",
    label: "Energy",
    minLabel: "Calm & Measured",
    maxLabel: "Dynamic & Energetic",
    description: "The vitality and pace of communication",
  },
  {
    key: "formality",
    label: "Formality",
    minLabel: "Casual & Relaxed",
    maxLabel: "Professional & Formal",
    description: "Level of professionalism in language",
  },
  {
    key: "warmth",
    label: "Warmth",
    minLabel: "Neutral & Objective",
    maxLabel: "Warm & Personal",
    description: "Emotional connection and friendliness",
  },
  {
    key: "confidence",
    label: "Confidence",
    minLabel: "Humble & Tentative",
    maxLabel: "Bold & Assertive",
    description: "Assertiveness and authority in voice",
  },
  {
    key: "complexity",
    label: "Complexity",
    minLabel: "Simple & Direct",
    maxLabel: "Nuanced & Detailed",
    description: "Depth and sophistication of content",
  },
  {
    key: "humor",
    label: "Humor",
    minLabel: "Serious & Restrained",
    maxLabel: "Playful & Humorous",
    description: "Use of wit and playfulness in communication",
  },
];

/** Stored dimensions win; legacy attributes only fill absent numeric values. */
export function resolveToneDimensions(dimensions: unknown, toneOfVoice?: unknown): Partial<ToneDimensions> {
  const source = dimensions && typeof dimensions === "object" && !Array.isArray(dimensions)
    ? dimensions as Record<string, unknown> : {};
  const tone = toneOfVoice && typeof toneOfVoice === "object" && !Array.isArray(toneOfVoice)
    ? toneOfVoice as Record<string, unknown> : {};
  const attributes = Array.isArray(tone.attributes) ? tone.attributes : [];
  const result: Partial<ToneDimensions> = {};
  for (const config of DIMENSION_CONFIG) {
    const raw = source[config.key];
    const value = typeof raw === "number" ? raw
      : raw && typeof raw === "object" && "value" in raw && typeof raw.value === "number" ? raw.value : NaN;
    if (Number.isFinite(value) && value >= 0 && value <= 100) {
      result[config.key] = value;
      continue;
    }
    for (const entry of attributes) {
      if (!entry || typeof entry !== "object") continue;
      const attribute = entry as Record<string, unknown>;
      if (typeof attribute.attribute !== "string" || attribute.attribute.trim().toLowerCase() !== config.key) continue;
      const low = typeof attribute.min_label === "string" ? attribute.min_label.toLowerCase() : "";
      const high = typeof attribute.max_label === "string" ? attribute.max_label.toLowerCase() : "";
      const expectedLow = config.minLabel.toLowerCase().split(" & ")[0];
      if (!low.includes(expectedLow) || !config.maxLabel.toLowerCase().split(" & ").some((label) => high.includes(label))) continue;
      if (typeof attribute.value === "number" && Number.isFinite(attribute.value) && attribute.value >= 0 && attribute.value <= 100) {
        result[config.key] = attribute.value;
        break;
      }
    }
  }
  return result;
}

export const VOICE_TONE_SEMANTICS = {
  voice: "brand_voice is the enduring verbal identity, grounded in personality traits, boundaries and archetypes.",
  tone: "tone_of_voice.description describes contextual adjustments. tone_dimensions is the authoritative 0–100 tone scale; legacy attributes are fallback only and never competing instructions.",
};

/** Resolve a read/export copy without changing stored data or legacy write compatibility. */
export function resolveExpressionTone<T extends Record<string, unknown>>(expression: T): T & { voice_tone_semantics: typeof VOICE_TONE_SEMANTICS } {
  const tone = expression.tone_of_voice;
  const legacy = tone && typeof tone === "object" && !Array.isArray(tone) ? tone as Record<string, unknown> : {};
  const dimensions = resolveToneDimensions(expression.tone_dimensions, tone);
  const attributes = DIMENSION_CONFIG.flatMap((config) => {
    const value = dimensions[config.key];
    return typeof value === "number" ? [{ attribute: config.label, min_label: config.minLabel, max_label: config.maxLabel, value }] : [];
  });
  return { ...expression, tone_dimensions: dimensions, tone_of_voice: { ...legacy, attributes }, voice_tone_semantics: VOICE_TONE_SEMANTICS };
}

/** Qualitative reading of a 0-100 value, matching the slider caption in the UI. */
export function getValueLabel(value: number): string {
  if (value <= 20) return "Very Low";
  if (value <= 40) return "Low";
  if (value <= 60) return "Moderate";
  if (value <= 80) return "High";
  return "Very High";
}

export interface DescribedDimension {
  value: number;
  label: string;
  low_label: string;
  high_label: string;
  reads_as: string;
  description: string;
}

/**
 * Expand raw dimension values into their full semantics.
 *
 * A bare `{ energy: 40 }` is close to meaningless to a language model — 40 out
 * of what, measured toward which pole? Pairing the number with its scale
 * endpoints and qualitative reading turns a value the model ignores into an
 * instruction it can act on.
 */
export function describeToneDimensions(
  dimensions: Partial<ToneDimensions> | Record<string, unknown> | null | undefined,
): Record<string, DescribedDimension> {
  const out: Record<string, DescribedDimension> = {};
  if (!dimensions || typeof dimensions !== "object") return out;
  const source = dimensions as Record<string, unknown>;
  for (const config of DIMENSION_CONFIG) {
    const raw = source[config.key];
    const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isFinite(value)) continue;
    out[config.key] = {
      value,
      label: config.label,
      low_label: config.minLabel,
      high_label: config.maxLabel,
      reads_as: getValueLabel(value),
      description: config.description,
    };
  }
  return out;
}
