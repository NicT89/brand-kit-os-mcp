import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, SCOPE_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, normalizeStyleForWriteOrError, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { callAIGateway, formatPersonality } from "../ai-gateway.ts";
import { dryRunPreview, filterFields, refundTokens, withTimeout } from "../helpers.ts";
import { toJsonArray, normalizeGovernanceForRead, wrapWritingConstraintsForWrite, normalizeNegativeDirectoryForWrite, wrapTerminologyForWrite } from "../json-helpers.ts";
import { findInvalidGovernancePlatforms, GOVERNANCE_PLATFORMS } from "../governance-platforms.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { captureRowSnapshot, recordAuditFields } from "../audit.ts";
import { shapeSectionWrite, writeReport, writeSection, type SectionTable, type ShapedWrite } from "../../_shared/section-writes.ts";

export const upsertHandlers: Record<string, ToolHandler> = {
  upsert_brand_kit_core: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, requestId, log } = ctx;
          const scopeDeniedCore = assertBrandKitSectionScope(scopes, "core");
          if (scopeDeniedCore) return scopeDeniedCore;
          const { brand_kit_id, mission, vision, brand_story, brand_promises, taglines, storytelling_elements, industry_classification, dry_run } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          await log("info", "Starting upsert_brand_kit_core", { brand_kit_id, dry_run: !!dry_run });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
          if (mcpWriteGate) return mcpWriteGate;
          const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
          if (confirmGate) return confirmGate;

          const updateData: Record<string, any> = {};
          if (mission !== undefined) updateData.mission = mission;
          if (vision !== undefined) updateData.vision = vision;
          if (brand_story !== undefined) updateData.brand_story = brand_story;
          if (brand_promises !== undefined) updateData.brand_promises = brand_promises;
          if (taglines !== undefined) updateData.taglines = taglines;
          if (storytelling_elements !== undefined) updateData.storytelling_elements = storytelling_elements;
          if (industry_classification !== undefined) updateData.industry_classification = industry_classification;

          if (Object.keys(updateData).length === 0) {
            return toolError("At least one field must be provided to update.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. mission, vision, tone_of_voice) describing the change you want to make." });
          }

          // audit:exempt: audited in commitSectionWrite (recordAuditFields on dry run and on commit)
          return await commitSectionWrite(ctx, "brand_kit_core", brand_kit_id as string, updateData, (row) => row);
  },

  upsert_brand_kit_expression: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, requestId, log } = ctx;
          const scopeDeniedExpression = assertBrandKitSectionScope(scopes, "expression");
          if (scopeDeniedExpression) return scopeDeniedExpression;
          const { brand_kit_id, brand_voice, tone_of_voice, tone_dimensions, voice_archetypes, verbal_style, visual_style, preferred_terminology, dry_run } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          await log("info", "Starting upsert_brand_kit_expression", { brand_kit_id, dry_run: !!dry_run });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
          if (mcpWriteGate) return mcpWriteGate;
          const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
          if (confirmGate) return confirmGate;

          const expressionData: Record<string, any> = {};
          if (tone_of_voice !== undefined) expressionData.tone_of_voice = tone_of_voice;
          if (tone_dimensions !== undefined) expressionData.tone_dimensions = tone_dimensions;
          if (voice_archetypes !== undefined) {
            // Canonical stored shape is a single record:
            //   { primary: {...}, secondary: {...}, antiArchetypes: [...] }
            // That is what the app's editor writes and what every export reads.
            // The MCP handler used to demand an array and the read path replaced
            // any object with [] — so a caller sending the documented shape got
            // success and then read back nothing. Both shapes are accepted here;
            // an array is converted (role: "primary"/"secondary", the rest go to
            // antiArchetypes) and the record shape is stored as-is.
            const asRecord = (v: unknown): Record<string, unknown> | null =>
              v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
            // Plain-string entries ("Jester") used to be filtered out by
            // asRecord, so antiArchetypes sent as names persisted as []. Keep
            // them as { name } records so the write round-trips.
            const asEntry = (v: unknown): Record<string, unknown> | null =>
              typeof v === "string" && v.trim() ? { name: v.trim() } : asRecord(v);

            let incoming: Record<string, unknown>;
            if (Array.isArray(voice_archetypes)) {
              const entries = (voice_archetypes as unknown[]).map(asEntry).filter((e): e is Record<string, unknown> => !!e);
              const byRole = (role: string) => entries.find((e) => e.role === role) ?? null;
              const primary = byRole("primary") ?? entries[0] ?? null;
              const secondary = byRole("secondary") ?? entries.find((e) => e !== primary) ?? null;
              const anti = entries.filter((e) => e !== primary && e !== secondary);
              incoming = { primary, secondary, antiArchetypes: anti };
            } else if (asRecord(voice_archetypes)) {
              incoming = { ...(asRecord(voice_archetypes) as Record<string, unknown>) };
            } else if (voice_archetypes === null) {
              incoming = { primary: null, secondary: null, antiArchetypes: [] };
            } else {
              return toolError(
                "voice_archetypes must be an object of the shape { primary, secondary, antiArchetypes[] } (an array of archetype entries is also accepted and converted).",
                {
                  code: "validation_error",
                  tool: "upsert_brand_kit_expression",
                  field: "voice_archetypes",
                  suggestedFix: "Call list_library_archetypes for valid archetype_id values, then send { primary: { archetype_id }, secondary: { archetype_id }, antiArchetypes: [] }. To clear the field, send { primary: null, secondary: null, antiArchetypes: [] }.",
                  data: { received_type: typeof voice_archetypes },
                },
              );
            }

            const antiSource = incoming.antiArchetypes ?? incoming.anti_archetypes;
            const antiList = Array.isArray(antiSource)
              ? (antiSource as unknown[]).map(asEntry).filter((e): e is Record<string, unknown> => !!e)
              : [];
            const slots: Record<string, unknown>[] = [
              asRecord(incoming.primary),
              asRecord(incoming.secondary),
              ...antiList,
            ].filter((e): e is Record<string, unknown> => !!e);

            const ids = slots
              .map((a) => (a as { archetype_id?: string })?.archetype_id)
              .filter((id): id is string => typeof id === "string" && id.length > 0);

            let libraryById = new Map<string, any>();
            if (ids.length > 0) {
              const { data: libRows, error: libErr } = await supabaseAdmin
                .from("library_archetypes")
                .select("id, name, description, key_traits, is_library, user_id, usage_count")
                .in("id", ids);
              if (libErr) {
                return toolError(`Database error: ${libErr.message}`, {
                  code: "db_error",
                  tool: "upsert_brand_kit_expression",
                  field: "voice_archetypes",
                  retryable: true,
                });
              }
              libraryById = new Map((libRows || []).map((r: any) => [r.id, r]));
              const visibleIds = new Set(
                (libRows || [])
                  .filter((r: any) => r.is_library === true || r.user_id === userId)
                  .map((r: any) => r.id as string),
              );
              const missing = ids.filter((id) => !visibleIds.has(id));
              if (missing.length > 0) {
                return toolError(
                  `Unknown or inaccessible archetype_id(s): ${missing.join(", ")}`,
                  {
                    code: "invalid_reference",
                    tool: "upsert_brand_kit_expression",
                    field: "voice_archetypes[].archetype_id",
                    suggestedFix: "Call list_library_archetypes to get valid ids.",
                    data: { invalid_ids: missing },
                  },
                );
              }
            }

            const hydrateEntry = (entry: Record<string, unknown> | null) => {
              if (!entry) return null;
              const id = typeof entry.archetype_id === "string" ? entry.archetype_id : null;
              const lib = id ? libraryById.get(id) : null;
              if (!id || !lib) return entry;
              return {
                ...entry,
                archetype_id: id,
                name: entry.name ?? lib.name,
                description: entry.description ?? lib.description,
                characteristics: entry.characteristics ?? lib.key_traits ?? [],
                archetype_id_resolved: true,
              };
            };

            // Only the slots the caller sent are written; the rest are kept
            // (merged against the stored value at write time, below). An
            // array or null input names every slot, so it still sets all three.
            const archetypePatch: Record<string, unknown> = {};
            if ("primary" in incoming) archetypePatch.primary = hydrateEntry(asRecord(incoming.primary));
            if ("secondary" in incoming) archetypePatch.secondary = hydrateEntry(asRecord(incoming.secondary));
            if ("antiArchetypes" in incoming || "anti_archetypes" in incoming) {
              archetypePatch.antiArchetypes = antiList.map((a) => hydrateEntry(a));
            }
            expressionData.voice_archetypes = archetypePatch;

            // Fire-and-forget usage counter bumps (don't block the write).
            if (!dry_run) {
              for (const [id, lib] of libraryById) {
                const next = (typeof lib.usage_count === "number" ? lib.usage_count : 0) + 1;
                supabaseAdmin
                  .from("library_archetypes")
                  .update({ usage_count: next })
                  .eq("id", id)
                  .then(() => undefined, () => undefined);
              }
            }
          }

          if (tone_dimensions !== undefined) {
            if (!tone_dimensions || typeof tone_dimensions !== 'object' || Array.isArray(tone_dimensions)) {
              return toolError('tone_dimensions must be an object of numeric 0–100 values.', { code: 'validation_error' });
            }
            const incomingDims = tone_dimensions as Record<string, unknown>;
            const keys = ['formality', 'energy', 'warmth', 'confidence', 'complexity', 'humor'];
            if (Object.entries(incomingDims).some(([key, value]) => !keys.includes(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100)) {
              return toolError('Use formality, energy, warmth, confidence, complexity or humor with numeric values from 0 to 100.', { code: 'validation_error' });
            }
            // Merged over the stored dimensions at write time (OBJECT_FIELDS).
            expressionData.tone_dimensions = incomingDims;
          }
          if (preferred_terminology !== undefined) {
            expressionData.preferred_terminology = legacyListShape(preferred_terminology, wrapTerminologyForWrite);
          }

          const hasBrandVoice = brand_voice !== undefined;
          const hasExpressionData = Object.keys(expressionData).length > 0 || verbal_style !== undefined || visual_style !== undefined;

          if (!hasBrandVoice && !hasExpressionData) {
            return toolError("At least one field must be provided to update.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. mission, vision, tone_of_voice) describing the change you want to make." });
          }

          const { data: beforeBk } = await supabaseAdmin.from('brand_kits').select('brand_voice').eq('id', brand_kit_id).maybeSingle();

          // Everything that depends on the stored row is computed here, against
          // the row as it is at write time, so a concurrent write is re-applied
          // rather than overwritten.
          const styleError: { value: unknown } = { value: null };
          const shapeExpression = (row: Record<string, unknown> | null, shaped: ShapedWrite): ShapedWrite | { error: unknown } => {
            // An unrecognized style shape normalizes to {} and would overwrite
            // every stored slot, so it is rejected rather than written. A
            // recognized shape is merged slot-wise over what is stored.
            for (const [key, value] of [["verbal_style", verbal_style], ["visual_style", visual_style]] as const) {
              if (value === undefined) continue;
              const res = normalizeStyleForWriteOrError(value, key, row?.[key]);
              if (!("value" in res)) {
                styleError.value = res;
                return { error: res };
              }
              if (JSON.stringify(res.value) !== JSON.stringify(row?.[key] ?? null)) shaped.updateData[key] = res.value;
            }
            if (expressionData.voice_archetypes !== undefined) {
              const stored = (row?.voice_archetypes && typeof row.voice_archetypes === "object" && !Array.isArray(row.voice_archetypes))
                ? { ...(row.voice_archetypes as Record<string, unknown>) }
                : {};
              // One spelling only: fold the legacy anti_archetypes key in.
              if (stored.anti_archetypes !== undefined) {
                if (stored.antiArchetypes === undefined) stored.antiArchetypes = stored.anti_archetypes;
                delete stored.anti_archetypes;
              }
              const patch = expressionData.voice_archetypes as Record<string, unknown>;
              const next: Record<string, unknown> = { ...stored };
              for (const [slot, value] of Object.entries(patch)) {
                const prev = stored[slot];
                const sameArchetype = value && prev && typeof value === "object" && typeof prev === "object" && !Array.isArray(value) &&
                  ((value as Record<string, unknown>).archetype_id === undefined ||
                    (value as Record<string, unknown>).archetype_id === (prev as Record<string, unknown>).archetype_id);
                // Editing fields of the same archetype merges into it; choosing a
                // different archetype (or clearing the slot) replaces it.
                next[slot] = sameArchetype ? { ...(prev as Record<string, unknown>), ...(value as Record<string, unknown>) } : value;
              }
              shaped.fields.voice_archetypes = {
                mode: "merge",
                kept_keys: Object.keys(stored).filter((k) => !(k in patch)),
                cleared_keys: [],
              };
              if (JSON.stringify(next) !== JSON.stringify(row?.voice_archetypes ?? null)) shaped.updateData.voice_archetypes = next;
              else delete shaped.updateData.voice_archetypes;
            }
            return shaped;
          };

          const { voice_archetypes: _va, ...shapedFields } = expressionData;
          // audit:exempt: audited in commitSectionWrite (recordAuditFields on dry run and on commit)
          const sectionResult = hasExpressionData
            ? await commitSectionWrite(ctx, "brand_kit_expression", brand_kit_id as string, shapedFields, (row) => row, shapeExpression)
            : null;
          if (styleError.value) return styleError.value as ReturnType<typeof toolError>;
          if (sectionResult && (sectionResult as { isError?: boolean }).isError) return sectionResult;

          if (hasBrandVoice && !dry_run) {
            const { error: bvError } = await supabaseAdmin.from('brand_kits').update({ brand_voice }).eq('id', brand_kit_id);
            if (bvError) return toolError(`Database error: ${bvError.message}`, { code: "db_error", retryable: true });
          }
          const body = sectionResult
            ? JSON.parse((sectionResult as { content: Array<{ text: string }> }).content[0].text)
            : { success: true, written: !dry_run, dry_run: !!dry_run || undefined };
          if (hasBrandVoice) {
            body.brand_voice = dry_run
              ? { from: beforeBk?.brand_voice ?? null, to: brand_voice }
              : brand_voice;
          }
          await log("info", "upsert_brand_kit_expression done");
          return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };

  },

  upsert_brand_kit_personality: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, requestId, log } = ctx;
          const scopeDeniedPersonality = assertBrandKitSectionScope(scopes, "personality");
          if (scopeDeniedPersonality) return scopeDeniedPersonality;
          const { brand_kit_id, personality_traits, brand_values, brand_principles, brand_moods, dry_run } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          await log("info", "Starting upsert_brand_kit_personality", { brand_kit_id, dry_run: !!dry_run });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
          if (mcpWriteGate) return mcpWriteGate;
          const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
          if (confirmGate) return confirmGate;

          const updateData: Record<string, any> = {};
          if (personality_traits !== undefined) updateData.personality_traits = personality_traits;
          if (brand_values !== undefined) updateData.brand_values = brand_values;
          if (brand_principles !== undefined) updateData.brand_principles = brand_principles;
          if (brand_moods !== undefined) updateData.brand_moods = brand_moods;

          if (Object.keys(updateData).length === 0) {
            return toolError("At least one field must be provided to update.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. mission, vision, tone_of_voice) describing the change you want to make." });
          }

          // audit:exempt: audited in commitSectionWrite (recordAuditFields on dry run and on commit)
          return await commitSectionWrite(ctx, "brand_kit_personality", brand_kit_id as string, updateData, (row) => formatPersonality(row));
  },

  upsert_brand_kit_governance: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, requestId, log } = ctx;
          const scopeDeniedGovernance = assertBrandKitSectionScope(scopes, "governance");
          if (scopeDeniedGovernance) return scopeDeniedGovernance;
          const { brand_kit_id, behavioral_constraints, negative_directory, writing_constraints, usage_guidelines, disclosure_statements, compliance_selections, disclosure_policy, compliance_notes, drift_prevention_prompts, dry_run } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          await log("info", "Starting upsert_brand_kit_governance", { brand_kit_id, dry_run: !!dry_run });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
          if (mcpWriteGate) return mcpWriteGate;
          const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
          if (confirmGate) return confirmGate;

          const updateData: Record<string, any> = {};
          if (behavioral_constraints !== undefined) updateData.behavioral_constraints = behavioral_constraints;
          if (negative_directory !== undefined) updateData.negative_directory = legacyListShape(negative_directory, normalizeNegativeDirectoryForWrite);
          if (writing_constraints !== undefined) {
            const wrapped = wrapWritingConstraintsForWrite(writing_constraints);
            const invalidPlatforms = findInvalidGovernancePlatforms(wrapped);
            if (invalidPlatforms) {
              return toolError(
                `Unknown platform value(s) in writing_constraints: ${invalidPlatforms.join(", ")}.`,
                {
                  code: "validation_error",
                  recovery: `Use one of the values from list_governance_platforms: ${GOVERNANCE_PLATFORMS.map((p) => p.value).join(", ")}.`,
                  data: { invalid_platforms: invalidPlatforms, allowed_platforms: GOVERNANCE_PLATFORMS.map((p) => p.value) },
                },
              );
            }
            updateData.writing_constraints = wrapped;
          }
          if (usage_guidelines !== undefined) updateData.usage_guidelines = usage_guidelines;
          if (disclosure_statements !== undefined) updateData.disclosure_statements = disclosure_statements;
          if (compliance_selections !== undefined) updateData.compliance_selections = compliance_selections;
          if (disclosure_policy !== undefined) updateData.disclosure_policy = disclosure_policy;
          if (compliance_notes !== undefined) updateData.compliance_notes = compliance_notes;
          if (drift_prevention_prompts !== undefined) updateData.drift_prevention_prompts = drift_prevention_prompts;


          if (Object.keys(updateData).length === 0) {
            return toolError("At least one field must be provided to update.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. mission, vision, tone_of_voice) describing the change you want to make." });
          }

          // Audit snapshots store raw DB values (writing_constraints in its
          // wrapped form) so the diff is meaningful. Callers get the
          // normalized form via normalizeGovernanceForRead.
          return await commitSectionWrite(ctx, "brand_kit_governance", brand_kit_id as string, updateData, (row) => normalizeGovernanceForRead(row));
  },

  /**
   * Shortcut for toggling `writing_constraints.platformSpecificEnabled` and
   * optionally appending platform-scoped rules in a single call. Deep-merges
   * into the existing wrapper, preserving `constraints[]` and `preferences`.
   */
  set_platform_specific_rules: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, requestId, log } = ctx;
    const scopeDenied = assertBrandKitSectionScope(scopes, "governance");
    if (scopeDenied) return scopeDenied;

    const { brand_kit_id, enabled, rules, dry_run } = args;
    if (!brand_kit_id) {
      return toolError("brand_kit_id is required", {
        code: "missing_field",
        tool: "set_platform_specific_rules",
        field: "brand_kit_id",
      });
    }
    if (typeof enabled !== "boolean") {
      return toolError("`enabled` must be a boolean.", {
        code: "validation_error",
        tool: "set_platform_specific_rules",
        field: "enabled",
      });
    }
    await log("info", "Starting set_platform_specific_rules", { brand_kit_id, enabled, dry_run: !!dry_run });

    const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", tool: "set_platform_specific_rules", recovery: ACCESS_DENIED_RECOVERY });
    const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
    if (mcpWriteGate) return mcpWriteGate;
    const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
    if (confirmGate) return confirmGate;

    const beforeRow = await captureRowSnapshot(supabaseAdmin, 'brand_kit_governance', 'brand_kit_id', brand_kit_id as string);
    const beforeWc = ((beforeRow && typeof beforeRow === 'object') ? (beforeRow as Record<string, unknown>).writing_constraints : null) as Record<string, unknown> | null;
    const baseWrapper: Record<string, unknown> = beforeWc && typeof beforeWc === 'object' && !Array.isArray(beforeWc)
      ? { ...beforeWc }
      : Array.isArray(beforeWc) ? { constraints: beforeWc } : {};
    const existingConstraints = Array.isArray(baseWrapper.constraints) ? (baseWrapper.constraints as unknown[]) : [];

    const newRules = Array.isArray(rules) ? rules : [];
    if (newRules.length > 0) {
      const invalid = findInvalidGovernancePlatforms({ constraints: newRules });
      if (invalid) {
        return toolError(
          `Unknown platform value(s) in rules: ${invalid.join(", ")}.`,
          {
            code: "validation_error",
            tool: "set_platform_specific_rules",
            field: "rules[].platform",
            suggestedFix: `Use values from list_governance_platforms: ${GOVERNANCE_PLATFORMS.map((p) => p.value).join(", ")}.`,
            data: { invalid_platforms: invalid, allowed_platforms: GOVERNANCE_PLATFORMS.map((p) => p.value) },
          },
        );
      }
    }

    const mergedWrapper = {
      ...baseWrapper,
      platformSpecificEnabled: enabled,
      constraints: [...existingConstraints, ...newRules],
    };

    if (dry_run) {
      await recordAuditFields(supabaseAdmin, requestId, {
        operation: 'upsert',
        resource_type: 'brand_kit_governance',
        resource_id: null,
        before_state: beforeRow,
        after_state: { ...(beforeRow && typeof beforeRow === 'object' ? beforeRow : {}), writing_constraints: mergedWrapper },
        was_dry_run: true,
      });
      return dryRunPreview('brand_kit_governance.writing_constraints', beforeWc, mergedWrapper);
    }

    const { error } = await supabaseAdmin
      .from('brand_kit_governance')
      .upsert({ brand_kit_id, writing_constraints: mergedWrapper }, { onConflict: 'brand_kit_id' });
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", tool: "set_platform_specific_rules", retryable: true });

    const { data: updated } = await supabaseAdmin.from('brand_kit_governance').select('*').eq('brand_kit_id', brand_kit_id).maybeSingle();
    await recordAuditFields(supabaseAdmin, requestId, {
      operation: 'upsert',
      resource_type: 'brand_kit_governance',
      resource_id: null,
      before_state: beforeRow,
      after_state: updated,
      was_dry_run: false,
    });
    await log("info", "set_platform_specific_rules done");
    return { content: [{ type: "text", text: JSON.stringify({ success: true, data: normalizeGovernanceForRead(updated) }, null, 2) }] };
  },
};

/**
 * Older non-array shapes (e.g. negative_directory as { forbidden_words },
 * preferred_terminology as { prefer, avoid }) are converted to a list of
 * cards. Arrays and { add, update, archive, restore } pass through untouched,
 * so card ids and archive flags are never stripped on the way in.
 */
function legacyListShape(value: unknown, convert: (v: unknown) => unknown): unknown {
  if (Array.isArray(value) || value === null || value === undefined) return value;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length > 0 && keys.every((k) => ["add", "update", "archive", "restore"].includes(k))) return value;
  }
  return convert(value);
}

/**
 * Shared tail of the section upserts: shape the write against the current
 * row, preview or write it under the optimistic guard, record the audit
 * fields, and report per field what happened.
 */
async function commitSectionWrite(
  // deno-lint-ignore no-explicit-any
  ctx: any,
  table: SectionTable,
  brandKitId: string,
  incoming: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  present: (row: any) => unknown,
  extraShape?: (row: Record<string, unknown> | null, shaped: ShapedWrite) => ShapedWrite | { error: unknown },
) {
  const { args, supabaseAdmin, requestId, log } = ctx;
  const now = new Date().toISOString();
  const outcome = await writeSection(supabaseAdmin, table, brandKitId, (row) => {
    const shaped = shapeSectionWrite(table, row, incoming, { now, actor: ctx.userId ?? null });
    return extraShape ? extraShape(row, shaped) : shaped;
  }, { dryRun: !!args.dry_run });
  if ("error" in outcome) {
    const e = outcome.error as { message?: string; code?: string; retryable?: boolean } | ToolErrorResult;
    if (e && typeof e === "object" && "content" in e) return e as ToolErrorResult;
    const code = (e as { code?: string }).code === "stale_version" ? "stale_version" : "db_error";
    return toolError(code === "stale_version" ? String((e as { message?: string }).message) : `Database error: ${(e as { message?: string }).message}`, { code, retryable: true });
  }
  const { before, row, shaped, written } = outcome;
  const report = writeReport(shaped);

  if (args.dry_run) {
    await recordAuditFields(supabaseAdmin, requestId, {
      operation: "upsert",
      resource_type: table,
      resource_id: null,
      before_state: before,
      after_state: { ...(before ?? {}), ...shaped.updateData },
      was_dry_run: true,
    });
    const preview = JSON.parse((dryRunPreview(table, before, shaped.updateData) as { content: Array<{ text: string }> }).content[0].text);
    return { content: [{ type: "text", text: JSON.stringify({ ...preview, ...report }, null, 2) }] };
  }

  if (!written) {
    if (Object.keys(shaped.refused).length || shaped.rejected.length) {
      // Nothing landed and something was refused: that is an error, so a
      // multi-section update_brand_kit rolls back instead of reporting success.
      return toolError("Nothing was written: every field sent was refused or rejected. See data.refused and data.rejected.", {
        code: "validation_error",
        recovery: "Send list changes as { add, update, archive, restore } with card ids from a read; never send a shorter list to remove cards.",
        data: report,
      });
    }
    return { content: [{ type: "text", text: JSON.stringify({ success: true, written: false, message: "Nothing was written: the values sent match what is stored.", ...report, data: present(row) }, null, 2) }] };
  }

  await recordAuditFields(supabaseAdmin, requestId, {
    operation: "upsert",
    resource_type: table,
    resource_id: null,
    before_state: before,
    after_state: row,
    was_dry_run: false,
  });
  await log("info", `${table} write done`);
  return { content: [{ type: "text", text: JSON.stringify({ success: true, written: true, ...report, data: present(row) }, null, 2) }] };
}

type ToolErrorResult = ReturnType<typeof toolError>;
