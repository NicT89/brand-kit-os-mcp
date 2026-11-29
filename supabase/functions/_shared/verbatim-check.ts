/**
 * verbatimCheck: does a proposed quote appear word for word in its source?
 *
 * Pure (no imports), so the same file runs in the edge runtime (Deno) and in
 * vitest (src/features/brand-kit/company-profiles/verbatim-check.test.ts).
 *
 * The answer decides whether the SYSTEM may approve a customer quote without a
 * human (owner's rule, 2026-10-21: mechanically checkable means system
 * approved; anything ambiguous waits for review). So every rule below is tuned
 * to fail closed: a false "not verbatim" costs a person one click, a false
 * "verbatim" puts words in a customer's mouth.
 *
 * What normalisation is allowed (typography and markup only, never words):
 *   - whitespace runs collapse to one space; `<br>` and newlines become a hard
 *     paragraph break that no segment may cross
 *   - curly and straight quote marks/apostrophes compare equal
 *   - dash variants (hyphen, en, em, minus) compare equal
 *   - the ellipsis character equals three dots
 *   - the HTML entities scrapers leave behind (&amp; &quot; &#39; &nbsp; ...)
 *   - wrapping quote marks around the whole quote are ignored
 *
 * Case is NOT ignored, except the first letter of each segment (a quote that
 * starts mid-sentence is conventionally capitalised). "itil" and "ITIL", or a
 * product name recased by the model, are edits a human should see.
 *
 * Trimming rules:
 *   - without an ellipsis the quote must start at a sentence start and end at a
 *     sentence end. "Great for small teams" cut from "Great for small teams,
 *     but useless at scale" is a substring and is still rejected.
 *   - "..." (or "\u2026", "[...]") marks an omission. It may lead, trail or join up
 *     to three segments that appear in the source in the same order. Joined
 *     segments must each be at least 3 words.
 *   - omitted text (between segments, or the rest of the sentence cut by a
 *     leading/trailing ellipsis) must not contain a negation or contrast word
 *     (not, never, but, however, ...): dropping it can invert the meaning.
 *   - bracketed editorial insertions ("[the product]") are never verbatim.
 */

export const VERBATIM_CHECK_VERSION = 1;

export type VerbatimReason =
  | "exact"
  | "ellipsis_joined"
  | "empty"
  | "too_short"
  | "editorial_insertion"
  | "too_many_segments"
  | "segment_too_short"
  | "not_found"
  | "case_differs"
  | "segments_out_of_order"
  | "not_word_boundary"
  | "trimmed_mid_sentence"
  | "omission_changes_meaning"
  | "punctuation_differs";

export interface SpanSegment {
  /** Offsets into the ORIGINAL source string, end exclusive. */
  start: number;
  end: number;
  text: string;
}

export interface MatchedSpan {
  start: number;
  end: number;
  /** Source text from the first segment start to the last segment end. */
  text: string;
  segments: SpanSegment[];
  /** The quote rebuilt from the source's own words, for storage. */
  canonical_quote: string;
}

export interface VerbatimCheckResult {
  verbatim: boolean;
  reason: VerbatimReason;
  detail: string;
  matched_span: MatchedSpan | null;
}

const MAX_SEGMENTS = 3;
const MIN_SEGMENT_WORDS_WHEN_JOINED = 3;
const MIN_QUOTE_WORDS = 2;
const MIN_QUOTE_CHARS = 8;

/** Words whose omission can flip or qualify what is left. */
const MEANING_WORDS =
  /\b(not|no|never|nothing|none|nor|neither|without|hardly|barely|scarcely|but|however|although|though|except|unless|instead|yet|despite|only)\b|n't\b/i;

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&lt;": "<",
  "&gt;": ">",
};

const SINGLE_QUOTES = new Set(["\u2018", "\u2019", "\u201A", "\u201B", "\u2032", "`"]);
const DOUBLE_QUOTES = new Set(["\u201C", "\u201D", "\u201E", "\u201F", "\u2033", "\u00AB", "\u00BB"]);
const DASHES = new Set(["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212"]);
const ZERO_WIDTH = new Set(["\u200B", "\u200C", "\u200D", "\uFEFF"]);

interface Normalized {
  text: string;
  /** Original index where each normalized char starts. */
  startMap: number[];
  /** Original index just after each normalized char. */
  endMap: number[];
}

/**
 * Typography-only normalisation with an index map back to the original, so a
 * match can be reported in the caller's own offsets.
 */
export function normalizeWithMap(input: string): Normalized {
  const out: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];
  let pendingSpace: number | null = null; // original index of a pending space
  let pendingBreak: number | null = null;

  const pushChar = (ch: string, from: number, to: number) => {
    if (out.length > 0) {
      if (pendingBreak !== null) {
        out.push("\n");
        startMap.push(pendingBreak);
        endMap.push(pendingBreak + 1);
      } else if (pendingSpace !== null) {
        out.push(" ");
        startMap.push(pendingSpace);
        endMap.push(pendingSpace + 1);
      }
    }
    pendingBreak = null;
    pendingSpace = null;
    out.push(ch);
    startMap.push(from);
    endMap.push(to);
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "<") {
      const br = /^<br\s*\/?>|^<\/p>\s*<p[^>]*>/i.exec(input.slice(i, i + 40));
      if (br) {
        if (pendingBreak === null) pendingBreak = i;
        i += br[0].length;
        continue;
      }
    }
    if (ch === "&") {
      const ent = /^&[#a-z0-9]{2,6};/i.exec(input.slice(i, i + 8));
      const decoded = ent ? ENTITIES[ent[0].toLowerCase()] : undefined;
      if (ent && decoded !== undefined) {
        if (decoded === " ") {
          if (pendingSpace === null) pendingSpace = i;
        } else {
          pushChar(decoded, i, i + ent[0].length);
        }
        i += ent[0].length;
        continue;
      }
    }
    if (ch === "\r" || ch === "\n" || ch === "\u2028" || ch === "\u2029") {
      if (pendingBreak === null) pendingBreak = i;
      i += 1;
      continue;
    }
    if (ZERO_WIDTH.has(ch)) {
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (pendingSpace === null) pendingSpace = i;
      i += 1;
      continue;
    }
    if (ch === "\u2026") {
      pushChar(".", i, i + 1);
      out.push(".", ".");
      startMap.push(i, i);
      endMap.push(i + 1, i + 1);
      i += 1;
      continue;
    }
    let mapped = ch;
    if (SINGLE_QUOTES.has(ch)) mapped = "'";
    else if (DOUBLE_QUOTES.has(ch)) mapped = '"';
    else if (DASHES.has(ch)) mapped = "-";
    pushChar(mapped, i, i + 1);
    i += 1;
  }
  return { text: out.join(""), startMap, endMap };
}

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
const OPENERS = new Set(['"', "'", "(", "["]);
const CLOSERS = new Set(['"', "'", ")", "]"]);
const SENTENCE_END = new Set([".", "!", "?"]);
const countWords = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** True when `pos` (normalized offset) begins a sentence or paragraph. */
function atSentenceStart(src: string, pos: number): boolean {
  let j = pos - 1;
  let openedQuotation = false;
  while (j >= 0 && (src[j] === " " || OPENERS.has(src[j]))) {
    if (src[j] === '"') openedQuotation = true;
    j -= 1;
  }
  // A quoted utterance starts its own sentence: 'He said "This works."'.
  if (j < 0 || openedQuotation) return true;
  return src[j] === "\n" || SENTENCE_END.has(src[j]) || src[j] === ":";
}

/** True when `pos` (normalized offset, exclusive end) closes a sentence. */
function atSentenceEnd(src: string, pos: number): boolean {
  let j = pos;
  while (j < src.length && (src[j] === " " || CLOSERS.has(src[j]))) j += 1;
  if (j >= src.length) return true;
  return src[j] === "\n" || SENTENCE_END.has(src[j]);
}

function sentenceStartBefore(src: string, pos: number): number {
  let j = pos;
  while (j > 0 && !atSentenceStart(src, j)) j -= 1;
  return j;
}

function sentenceEndAfter(src: string, pos: number): number {
  let j = pos;
  while (j < src.length && !atSentenceEnd(src, j)) j += 1;
  return j;
}

/** Every start offset where `seg` occurs with only its first letter's case relaxed. */
function findOccurrences(src: string, lowerSrc: string, seg: string): { exact: number[]; caseOnly: boolean } {
  const exact: number[] = [];
  let caseOnly = false;
  const lowerSeg = seg.toLowerCase();
  const sameLength = lowerSrc.length === src.length && lowerSeg.length === seg.length;
  if (!sameLength) {
    for (let at = src.indexOf(seg); at !== -1; at = src.indexOf(seg, at + 1)) exact.push(at);
    return { exact, caseOnly };
  }
  for (let at = lowerSrc.indexOf(lowerSeg); at !== -1; at = lowerSrc.indexOf(lowerSeg, at + 1)) {
    if (src.slice(at + 1, at + seg.length) === seg.slice(1)) exact.push(at);
    else caseOnly = true;
  }
  return { exact, caseOnly };
}

interface ParsedQuote {
  segments: string[];
  leadingEllipsis: boolean;
  trailingEllipsis: boolean;
  /** Terminal punctuation the quote itself carried, if any. */
  terminal: string | null;
}

// "...", ". . ." or "[...]". A sentence's own period before " ..." stays with the sentence.
const ELLIPSIS = /\s*(?:\[\s*\.\s*\.\s*\.\s*\]|\.\.\.|\. \. \.)\s*/g;
const HAS_ELLIPSIS = /\[\s*\.\s*\.\s*\.\s*\]|\.\.\.|\. \. \./;
const EDGE_PUNCT_LEAD = /^[\s,;:]+/;
const EDGE_PUNCT_TRAIL = /[\s,;:.!?]+$/;

function parseQuote(normQuote: string, splitEllipsis: boolean): ParsedQuote {
  const pieces = splitEllipsis ? normQuote.split(ELLIPSIS) : [normQuote];
  const leadingEllipsis = splitEllipsis && pieces.length > 1 && pieces[0].trim() === "";
  const trailingEllipsis = splitEllipsis && pieces.length > 1 && pieces[pieces.length - 1].trim() === "";
  const raw = pieces.map((p) => p.trim()).filter((p) => p.length > 0);
  const lastRaw = raw[raw.length - 1] ?? "";
  const terminalMatch = trailingEllipsis ? null : /[.!?]$/.exec(lastRaw);
  const segments = raw
    .map((p) => p.replace(EDGE_PUNCT_LEAD, "").replace(EDGE_PUNCT_TRAIL, ""))
    .filter((p) => p.length > 0);
  return { segments, leadingEllipsis, trailingEllipsis, terminal: terminalMatch ? terminalMatch[0] : null };
}

function fail(reason: VerbatimReason, detail: string): VerbatimCheckResult {
  return { verbatim: false, reason, detail, matched_span: null };
}

/** Source slice made presentable: markup to spaces, entities decoded, whitespace collapsed. */
function displayText(original: string): string {
  return original
    .replace(/<br\s*\/?>|<\/p>\s*<p[^>]*>/gi, " ")
    .replace(/&[#a-z0-9]{2,6};/gi, (e) => ENTITIES[e.toLowerCase()] ?? e)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Try one parse of the quote against the source. Returns a verdict, or the most
 * specific failure found while searching.
 */
function matchParsed(source: string, norm: Normalized, parsed: ParsedQuote): VerbatimCheckResult {
  const src = norm.text;
  const lowerSrc = src.toLowerCase();
  const { segments } = parsed;
  const joined = segments.length > 1 || parsed.leadingEllipsis || parsed.trailingEllipsis;

  const occurrences = segments.map((seg) => findOccurrences(src, lowerSrc, seg));
  const missing = occurrences.findIndex((o) => o.exact.length === 0);
  if (missing !== -1) {
    if (occurrences[missing].caseOnly) {
      return fail("case_differs", `"${segments[missing]}" appears in the source only with different capitalisation.`);
    }
    return fail("not_found", segments.length > 1
      ? `Segment ${missing + 1} ("${segments[missing]}") does not appear in the source.`
      : "The quote does not appear in the source.");
  }

  let firstFailure: VerbatimCheckResult | null = null;
  let anyOrdered = false;
  const note = (r: VerbatimCheckResult) => {
    if (!firstFailure) firstFailure = r;
  };

  const evaluate = (starts: number[]): VerbatimCheckResult | null => {
    const ends = starts.map((s, k) => s + segments[k].length);
    for (let k = 0; k < segments.length; k++) {
      if (isWordChar(src[starts[k] - 1]) || isWordChar(src[ends[k]])) {
        return fail("not_word_boundary", `Segment ${k + 1} starts or ends in the middle of a word.`);
      }
    }
    const first = starts[0];
    const last = ends[ends.length - 1];
    if (!parsed.leadingEllipsis && !atSentenceStart(src, first)) {
      return fail("trimmed_mid_sentence", "The quote starts mid-sentence without an ellipsis.");
    }
    if (!parsed.trailingEllipsis && !atSentenceEnd(src, last)) {
      return fail("trimmed_mid_sentence", "The quote stops mid-sentence without an ellipsis.");
    }
    if (parsed.terminal) {
      let j = last;
      while (j < src.length && CLOSERS.has(src[j])) j += 1;
      if (j < src.length && src[j] !== "\n" && src[j] !== parsed.terminal) {
        return fail("punctuation_differs", `The quote ends with "${parsed.terminal}" but the source has "${src[j]}".`);
      }
    }
    const gaps: string[] = [];
    if (parsed.leadingEllipsis) gaps.push(src.slice(sentenceStartBefore(src, first), first));
    for (let k = 1; k < segments.length; k++) gaps.push(src.slice(ends[k - 1], starts[k]));
    if (parsed.trailingEllipsis) gaps.push(src.slice(last, sentenceEndAfter(src, last)));
    const risky = gaps.find((g) => MEANING_WORDS.test(g));
    if (risky !== undefined) {
      const word = MEANING_WORDS.exec(risky)?.[0] ?? "";
      return fail("omission_changes_meaning", `The omitted text contains "${word.trim()}", so leaving it out may change the meaning.`);
    }
    const segs: SpanSegment[] = starts.map((s, k) => {
      const oStart = norm.startMap[s];
      const oEnd = norm.endMap[ends[k] - 1];
      return { start: oStart, end: oEnd, text: source.slice(oStart, oEnd) };
    });
    const spanStart = segs[0].start;
    const spanEnd = segs[segs.length - 1].end;
    const canonical =
      (parsed.leadingEllipsis ? "... " : "") +
      segs.map((s) => displayText(s.text)).join(" ... ") +
      (parsed.trailingEllipsis ? " ..." : parsed.terminal ?? "");
    return {
      verbatim: true,
      reason: joined ? "ellipsis_joined" : "exact",
      detail: joined
        ? `${segments.length} segment${segments.length === 1 ? "" : "s"} found in order; omissions are marked with an ellipsis.`
        : "The quote appears word for word in the source.",
      matched_span: {
        start: spanStart,
        end: spanEnd,
        text: source.slice(spanStart, spanEnd),
        segments: segs,
        canonical_quote: canonical,
      },
    };
  };

  // Depth-first over occurrence choices, segments in source order.
  const choose = (k: number, minStart: number, acc: number[]): VerbatimCheckResult | null => {
    if (k === segments.length) {
      anyOrdered = true;
      const r = evaluate(acc);
      if (r && r.verbatim) return r;
      if (r) note(r);
      return null;
    }
    for (const at of occurrences[k].exact) {
      if (at < minStart) continue;
      const found = choose(k + 1, at + segments[k].length, [...acc, at]);
      if (found) return found;
    }
    return null;
  };

  const hit = choose(0, 0, []);
  if (hit) return hit;
  if (!anyOrdered) {
    return fail("segments_out_of_order", "Every segment appears in the source, but not in the quoted order.");
  }
  return firstFailure ?? fail("not_found", "The quote does not appear in the source.");
}

export function verbatimCheck(quote: string, sourceText: string): VerbatimCheckResult {
  const source = typeof sourceText === "string" ? sourceText : "";
  let normQuote = normalizeWithMap(typeof quote === "string" ? quote : "").text.replace(/\n/g, " ");
  // Wrapping quote marks are presentation, not content.
  normQuote = normQuote.replace(/^["']+\s*/, "").replace(/\s*["']+$/, "").trim();
  if (!normQuote) return fail("empty", "The quote is empty.");
  if (!source.trim()) return fail("not_found", "The source text is empty.");

  const withoutBracketEllipsis = normQuote.replace(/\[\s*\.\s*\.\s*\.\s*\]/g, "...");
  if (/[[\]]/.test(withoutBracketEllipsis)) {
    return fail("editorial_insertion", "The quote contains a bracketed insertion, which is an edit, not the source's words.");
  }
  const letters = normQuote.replace(/[^\p{L}\p{N}]/gu, "");
  if (letters.length < MIN_QUOTE_CHARS || countWords(normQuote.replace(ELLIPSIS, " ")) < MIN_QUOTE_WORDS) {
    return fail("too_short", "The quote is too short to be meaningful on its own.");
  }

  const norm = normalizeWithMap(source);

  // A literal "..." can be part of the source itself, so try the whole quote first.
  const literal = parseQuote(normQuote, false);
  const literalResult = literal.segments.length === 1 ? matchParsed(source, norm, literal) : null;
  if (literalResult?.verbatim) return literalResult;

  if (!HAS_ELLIPSIS.test(normQuote)) {
    return literalResult ?? fail("not_found", "The quote does not appear in the source.");
  }

  const parsed = parseQuote(normQuote, true);
  if (parsed.segments.length === 0) return fail("empty", "The quote is only an ellipsis.");
  if (parsed.segments.length > MAX_SEGMENTS) {
    return fail("too_many_segments", `The quote joins ${parsed.segments.length} segments; at most ${MAX_SEGMENTS} are allowed.`);
  }
  if (parsed.segments.length > 1) {
    const short = parsed.segments.findIndex((s) => countWords(s) < MIN_SEGMENT_WORDS_WHEN_JOINED);
    if (short !== -1) {
      return fail("segment_too_short", `Segment ${short + 1} ("${parsed.segments[short]}") is under ${MIN_SEGMENT_WORDS_WHEN_JOINED} words; short joined fragments can build a sentence the author never wrote.`);
    }
  }
  return matchParsed(source, norm, parsed);
}
