import { ACCESS_DENIED_RECOVERY, MEMBER_MCP_WRITE_DENIED_RECOVERY, toolError } from "./tool-errors.ts";
import { hasExplicitSlotClear, isDestructiveSlotNormalization, mergeSlotShapeForWrite, normalizeSlotShapeForWrite, type SlotShapePrefix } from "./normalize-slot-shape.ts";

const RFC4122_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function looksLikePlaceholderUuid(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  if (/^PASTE_/i.test(t)) return true;
  if (/^YOUR[-_]?/i.test(t)) return true;
  if (/^<[^>]+>$/.test(t)) return true;
  if (/UUID|PLACEHOLDER|TBD|TODO|EXAMPLE|^kit[-_]?id$/i.test(t)) return true;
  if (/YOUR-BRAND|YOUR_BRAND|MY-KIT|PASTE[-_]?(UUID|ID)/i.test(t)) return true;
  return false;
}

/** Returns normalized UUID string, or a toolError result object (discriminate with `.isError === true`). */
export function validateUuidParam(raw: unknown, fieldName: string) {
  if (raw === undefined || raw === null) {
    return toolError(`${fieldName} is required`, {
      code: "validation_error",
      recovery:
        fieldName === "brand_kit_id"
          ? "Call list_brand_kits first and pass the id from the response."
          : `Pass a valid ${fieldName} from the appropriate list tool.`,
    });
  }
  const s = String(raw).trim();
  if (!s) {
    return toolError(`${fieldName} is required`, {
      code: "validation_error",
      recovery: "Provide a non-empty UUID string.",
    });
  }
  if (looksLikePlaceholderUuid(s)) {
    return toolError(`Invalid ${fieldName}: looks like a placeholder or template, not a real id.`, {
      code: "validation_error",
      recovery: `Use the real UUID from list_brand_kits or the relevant list tool — do not paste documentation examples.`,
    });
  }
  if (!RFC4122_UUID_REGEX.test(s)) {
    return toolError(`Invalid ${fieldName}: expected a UUID in 8-4-4-4-12 hexadecimal form (RFC 4122).`, {
      code: "validation_error",
      recovery: `Copy the id exactly from list_brand_kits (or the tool that returned this entity).`,
    });
  }
  return { ok: true as const, value: s.toLowerCase() };
}

export async function assertBrandKitMcpWriteAllowed(
  brandKitId: string,
  userId: string,
  supabaseAdmin: any,
) {
  const { data: owned } = await supabaseAdmin
    .from("brand_kits")
    .select("id")
    .eq("id", brandKitId)
    .eq("user_id", userId)
    .maybeSingle();
  if (owned) return null;

  const { data: member } = await supabaseAdmin
    .from("brand_kit_members")
    .select("role")
    .eq("brand_kit_id", brandKitId)
    .eq("user_id", userId)
    .maybeSingle();

  if (!member) {
    return toolError("Access denied to this brand kit", {
      code: "access_denied",
      recovery: ACCESS_DENIED_RECOVERY,
    });
  }
  if (member.role !== "admin") {
    return toolError(
      `Write access denied for this brand kit: your membership role is '${member.role}'. Only owner or admin members can edit via MCP.`,
      {
        code: "access_denied",
        recovery: MEMBER_MCP_WRITE_DENIED_RECOVERY,
        data: { membership_role: member.role },
      },
    );
  }
  return null;
}

/**
 * "Require explicit confirmation on MCP writes" gate.
 *
 * Precedence, highest first:
 *   1. `brand_kit_members.require_mcp_write_confirmation` for this member on
 *      this kit — set by the kit owner. Members cannot change it themselves.
 *   2. `profiles.require_mcp_write_confirmation` — the member's account default,
 *      and the only value that applies to a kit the caller owns.
 *
 * Returns null when the write may proceed, or a toolError when confirmation is
 * required and neither `dry_run: true` (preview) nor `confirm: true` was sent.
 */
export async function assertMcpWriteConfirmation(
  args: Record<string, unknown>,
  userId: string,
  supabaseAdmin: any,
) {
  if (args?.dry_run === true) return null;
  if (args?.confirm === true) return null;

  let required: boolean | null = null;
  let setBy: "brand_kit" | "account" = "account";

  const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;

  // A confirm_token from approve_write_batch stands in for confirm: true,
  // once per write, until it expires or its write budget is spent.
  if (typeof args?.confirm_token === "string" && brandKitId) {
    const { data: remaining } = await supabaseAdmin.rpc("consume_mcp_write_approval", {
      _token_hash: await hashConfirmToken(args.confirm_token),
      _user_id: userId,
      _brand_kit_id: brandKitId,
    });
    if (typeof remaining === "number" && remaining >= 0) return null;
    return toolError("confirm_token is expired, used up, or belongs to another brand kit.", {
      code: "confirmation_required",
      recovery: "Call approve_write_batch again after the user approves the remaining writes, or send confirm: true per write.",
    });
  }
  if (brandKitId) {
    const { data: member } = await supabaseAdmin
      .from("brand_kit_members")
      .select("require_mcp_write_confirmation")
      .eq("brand_kit_id", brandKitId)
      .eq("user_id", userId)
      .maybeSingle();
    if (member && member.require_mcp_write_confirmation !== null) {
      required = member.require_mcp_write_confirmation === true;
      setBy = "brand_kit";
    }
  }

  if (required === null) {
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("require_mcp_write_confirmation")
      .eq("id", userId)
      .maybeSingle();
    required = profile?.require_mcp_write_confirmation === true;
  }

  if (!required) return null;

  return toolError(
    setBy === "brand_kit"
      ? "This brand kit's owner requires MCP writes to be explicitly confirmed."
      : "Your account requires MCP writes to be explicitly confirmed.",
    {
      code: "confirmation_required",
      recovery:
        setBy === "brand_kit"
          ? "Re-call this tool with `confirm: true` (and without `dry_run`) after reviewing the dry_run preview. Only the brand kit's owner can change this requirement, under Share → member settings."
          : "Re-call this tool with `confirm: true` (and without `dry_run`) after reviewing the dry_run preview. You can change this under Settings → Preferences → Agent writes.",
      data: { set_by: setBy },
    },
  );
}


/**
 * Effective value of the "require explicit confirmation on MCP writes" setting
 * (member override, then account default; same precedence as
 * assertMcpWriteConfirmation). A read failure returns `onError`: false for a
 * preview annotation (informational), true for batch_call, which fails closed
 * so an unreadable setting never lets a batch write without confirm: true.
 */
export async function mcpWriteConfirmationRequired(
  args: Record<string, unknown>,
  userId: string,
  supabaseAdmin: any,
  onError = false,
): Promise<boolean> {
  try {
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;
    if (brandKitId) {
      const { data: member } = await supabaseAdmin
        .from("brand_kit_members")
        .select("require_mcp_write_confirmation")
        .eq("brand_kit_id", brandKitId)
        .eq("user_id", userId)
        .maybeSingle();
      if (member && member.require_mcp_write_confirmation !== null) {
        return member.require_mcp_write_confirmation === true;
      }
    }
    const { data: profile, error } = await supabaseAdmin
      .from("profiles")
      .select("require_mcp_write_confirmation")
      .eq("id", userId)
      .maybeSingle();
    if (error) return onError;
    return profile?.require_mcp_write_confirmation === true;
  } catch {
    return onError;
  }
}

/** SHA-256 hex of a confirm token; only the hash is stored. */
export async function hashConfirmToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Slot template keys, by prefix, quoted back to the caller on a rejected write. */
const SLOT_TEMPLATE_KEYS: Record<SlotShapePrefix, string> = {
  verbal_style:
    "name, use_when, sentence_structure, vocabulary_level, punctuation_style, grammar_preferences, formatting, digital_elements, content_patterns",
  visual_style:
    "name, use_when, aesthetic, imagery_guidelines, color_usage, photography, illustration, iconography, layout, graphic_elements, motion",
};

/**
 * Normalize a `verbal_style` / `visual_style` payload, refusing the write when
 * normalization would empty a shape the caller clearly meant to populate.
 *
 * Returns the normalized value to store, or a tool error to return verbatim.
 * See `isDestructiveSlotNormalization` for which payloads are destructive and
 * why. Both `upsert_brand_kit_expression` and
 * `preview_brand_kit_expression_update` go through here so the preview cannot
 * approve a payload the upsert would reject.
 */
export function normalizeStyleForWriteOrError(
  raw: unknown,
  prefix: SlotShapePrefix,
  stored?: unknown,
): { value: Record<string, unknown> } | ReturnType<typeof toolError> {
  // A non-object payload (a plain string, a number) used to fall through the
  // normalizer to `{}` and then merge as a deliberate clear — wiping every
  // stored slot while reporting success. Reject it outright instead.
  if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    return toolError(
      `${prefix} must be an object keyed by slot, not a ${Array.isArray(raw) ? "array" : typeof raw}. Writing it as received would have erased every stored slot.`,
      {
        code: "validation_error",
        recovery:
          `Send ${prefix} keyed by slot: { "slot_1": { … } } through { "slot_5": { … } }. ` +
          `Each slot is a full template with keys: ${SLOT_TEMPLATE_KEYS[prefix]}. ` +
          `To clear the field entirely send {}.`,
      },
    );
  }
  const value = normalizeSlotShapeForWrite(raw, prefix);
  // `hasExplicitSlotClear` must be checked first. `{ "slot_1": null }` is the
  // documented way to drop one slot, and it normalizes to `{}` — which the
  // destructive-shape guard cannot distinguish from an unrecognized payload,
  // so without this the documented clear is rejected before the merge runs.
  if (hasExplicitSlotClear(raw, prefix) || !isDestructiveSlotNormalization(raw, value)) {
    // Merge over the stored slots so a single-slot payload cannot erase its
    // siblings. Callers that omit `stored` get the old replace behaviour, so
    // passing it is what makes the write non-destructive.
    return { value: mergeSlotShapeForWrite(stored, raw, prefix) };
  }
  return toolError(
    `${prefix} was sent in a shape this tool does not recognize, so writing it would have erased every stored slot.`,
    {
      code: "validation_error",
      recovery:
        `Send ${prefix} keyed by slot: { "slot_1": { … } } through { "slot_5": { … } }. ` +
        `Each slot is a full template with keys: ${SLOT_TEMPLATE_KEYS[prefix]}. ` +
        `Slots you include are written and slots you omit are kept, so you do not need to resend ` +
        `the whole object. To drop one stored slot send "slot_N": null; to clear the field ` +
        `entirely send {}.`,
    },
  );
}
