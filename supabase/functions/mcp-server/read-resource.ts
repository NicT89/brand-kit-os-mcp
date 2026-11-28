import { verifyBrandKitAccess } from "./brand-access.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "./tool-errors.ts";
import { executeTool } from "./execute-tool.ts";
import { toolErrorToRpc } from "./tool-rpc.ts";
import { validateUuidParam } from "./validation.ts";
import { effectiveVocabularies, loadVocabularySnapshot } from "../_shared/persona-vocabulary.ts";
import {
  BRAND_CONTEXT_SECTIONS,
  BRAND_CONTEXT_TASK_TYPES,
  FALLBACK_SECTIONS,
  IMPLICIT_LOADS,
  platformEffects,
} from "../_shared/brand-context-task-types.ts";
import { MCP_V3_READ_SURFACE } from "./surface-v3.ts";

/** brandkit://{id}/{sub} to the 3.0 get_brand_kit section that serves it. */
export const V3_RESOURCE_SECTIONS: Record<string, string> = {
  core: 'core',
  personality: 'personality',
  expression: 'expression',
  products: 'products',
  audience: 'audience',
  governance: 'governance',
  personas: 'ai_personas',
  competitors: 'competitors',
  social_profiles: 'social_profiles',
  logo_assets: 'logo_assets',
};

/** The one section's payload as the resource body. Errors pass through untouched. */
export function unwrapSection(result: any, section: string) {
  try {
    const body = JSON.parse(result?.content?.[0]?.text ?? '');
    if (body?.sections && section in body.sections) {
      return { ...result, content: [{ type: 'text', text: JSON.stringify(body.sections[section], null, 2) }] };
    }
  } catch { /* not JSON: return as is */ }
  return result;
}

/**
 * Shared platform libraries, readable without a brand kit: the approved font
 * library and the persona vocabulary gate's allowed values. Agents read these
 * before writing typography or persona fields so they send values the write
 * handlers will accept.
 */
async function readLibraryResource(name: string, supabaseAdmin: any) {
  if (name === 'fonts') {
    const { data, error } = await supabaseAdmin
      .from('font_library')
      .select('family, normalized_family, category, source, is_open_source, is_verified')
      .eq('is_active', true)
      .order('family', { ascending: true });
    if (error) return { error: { code: -32603, message: error.message } };
    return {
      contents: [{
        uri: 'library://fonts',
        mimeType: 'application/json',
        text: JSON.stringify({
          fonts: data ?? [],
          note: "Write typography fields using the exact 'family' value. Unrecognized families are recorded for admin review and may be rejected.",
        }, null, 2),
      }],
    };
  }

  if (name === 'vocabulary') {
    const snapshot = await loadVocabularySnapshot(supabaseAdmin);
    const fields = effectiveVocabularies(snapshot).map((vocab) => ({
      field: vocab.field,
      parent: vocab.parent,
      label: vocab.label,
      mode: vocab.mode,
      multi: vocab.multi,
      options: vocab.options,
      guidance: vocab.guidance,
    }));
    return {
      contents: [{
        uri: 'library://vocabulary',
        mimeType: 'application/json',
        text: JSON.stringify({
          fields,
          note: "Closed fields reject values outside 'options'. Open fields accept new values, which are added to the shared library.",
        }, null, 2),
      }],
    };
  }

  if (name === 'task-types') {
    return {
      contents: [{
        uri: 'library://task-types',
        mimeType: 'application/json',
        text: JSON.stringify({
          task_types: BRAND_CONTEXT_TASK_TYPES.map((t) => ({
            ...t,
            platform_effects: platformEffects(t.sections),
          })),
          sections: BRAND_CONTEXT_SECTIONS,
          implicit_loads: IMPLICIT_LOADS,
          fallback_sections: FALLBACK_SECTIONS,
          note: "Pass one of these ids as task_type to get_brand_context_for_agent. Bundle task types return a pre-assembled `bundle` object; legacy ones return markdown `context` only.",
        }, null, 2),
      }],
    };
  }

  return { error: { code: -32602, message: `Unknown library resource: ${name}` } };
}

export async function readResource(uri: string, userId: string, supabaseAdmin: any) {
  console.log(`Reading resource: ${uri}`);

  const libraryMatch = uri.match(/^library:\/\/(.+)$/);
  if (libraryMatch) return readLibraryResource(libraryMatch[1], supabaseAdmin);

  const match = uri.match(/^brandkit:\/\/([^/]+)(\/(.+))?$/);
  if (!match) return { error: { code: -32602, message: `Invalid resource URI: ${uri}` } };

  const brandKitIdRaw = match[1];
  const idRes = validateUuidParam(brandKitIdRaw, 'brand_kit_id');
  if (!('ok' in idRes)) return toolErrorToRpc(idRes) ?? idRes;
  const brandKitId = idRes.value;
  const subResource = match[3];

  const hasAccess = await verifyBrandKitAccess(brandKitId, userId, supabaseAdmin);
  if (!hasAccess) {
    const denied = toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    return toolErrorToRpc(denied) ?? denied;
  }

  // 3.0: every brandkit:// read goes through get_brand_kit with one section,
  // and the resource body is that section's data, so the resource keeps the
  // shape it had (decision 2.1: keep the resource as is).
  if (MCP_V3_READ_SURFACE) {
    const section = subResource ? V3_RESOURCE_SECTIONS[subResource] : "all";
    if (!section) return { error: { code: -32602, message: `Unknown sub-resource: ${subResource}` } };
    const result = await executeTool('get_brand_kit', { brand_kit_id: brandKitId, sections: [section] }, userId, supabaseAdmin);
    return toolErrorToRpc(result) ?? unwrapSection(result, section);
  }

  const toolMapping: Record<string, string> = {
    'core': 'get_brand_kit_core',
    'personality': 'get_brand_kit_personality',
    'expression': 'get_brand_kit_expression',
    'products': 'get_brand_kit_products',
    'audience': 'get_brand_kit_audience',
    'governance': 'get_brand_kit_governance',
    'personas': 'get_brand_kit_personas',
    'competitors': 'get_brand_kit_competitors',
    'social_profiles': 'get_brand_kit_social_profiles',
    'logo_assets': 'get_brand_kit_logo_assets'
  };

  if (!subResource) {
    const result = await executeTool('get_brand_kit', { brand_kit_id: brandKitId }, userId, supabaseAdmin);
    return toolErrorToRpc(result) ?? result;
  }

  const toolName = toolMapping[subResource];
  if (!toolName) return { error: { code: -32602, message: `Unknown sub-resource: ${subResource}` } };

  const result = await executeTool(toolName, { brand_kit_id: brandKitId }, userId, supabaseAdmin);
  return toolErrorToRpc(result) ?? result;
}
