import type { ToolHandler } from './types.ts';
import { toolError } from '../tool-errors.ts';
import { dryRunPreview } from '../helpers.ts';
import { requireBrandKitReadAccess, jsonContent } from './access-helpers.ts';
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from '../validation.ts';
import { assertBrandKitSectionScope } from '../scope-gate.ts';
import { validateBrandPartner } from '../../_shared/brand-partners.ts';
import { resolveAssociationRequest } from './mutate-handlers.ts';
const table='brand_kit_partners';
function partnerHandler(action:'read'|'create'|'update'|'delete'):ToolHandler {
 return async ctx=>{
  const kit=validateUuidParam(ctx.args.brand_kit_id,'brand_kit_id'); if(!('ok' in kit)) return kit;
  const denied=await requireBrandKitReadAccess(kit.value,ctx.userId,ctx.supabaseAdmin); if(denied) return denied;
  if(action==='read') {
   const result=await ctx.supabaseAdmin.from(table).select('*').eq('brand_kit_id',kit.value).is('archived_at',null).eq('exclude_from_agent_context',false).order('name');
   if(result.error) return toolError(result.error.message,{code:'db_error'});
   const links=await ctx.supabaseAdmin.from('brand_kit_object_associations').select('*').eq('brand_kit_id',kit.value).eq('source_type','partner');
   if(links.error) return toolError(links.error.message,{code:'db_error'});
   return jsonContent(result.data.map((row:{id:string})=>({...row,associations:links.data.filter((link:{source_id:string})=>link.source_id===row.id)})));
  }
  const scope=assertBrandKitSectionScope(ctx.scopes,'audience'); if(scope) return scope;
  const write=await assertBrandKitMcpWriteAllowed(kit.value,ctx.userId,ctx.supabaseAdmin); if(write) return write;
  const confirm=await assertMcpWriteConfirmation(ctx.args,ctx.userId,ctx.supabaseAdmin); if(confirm) return confirm;
  const id=action==='create'?null:validateUuidParam(ctx.args.partner_id,'partner_id'); if(id&&!('ok' in id)) return id;
  const partnerId=id&&'ok' in id?id.value:undefined;
  const before=partnerId?await ctx.supabaseAdmin.from(table).select('*').eq('id',partnerId).eq('brand_kit_id',kit.value).maybeSingle():null;
  if(partnerId&&!before?.data) return toolError('Partner not found in this kit',{code:'not_found'});
  let fields:Record<string,unknown>={};
  try { if(action!=='delete') fields=validateBrandPartner(ctx.args,action==='update'); } catch(e) {return toolError(e instanceof Error?e.message:'Invalid partner',{code:'validation_error'});}
  const resolved=ctx.args.associations===undefined?null:await resolveAssociationRequest(ctx.supabaseAdmin,kit.value,partnerId??'',ctx.args.associations,'partner');
  if(resolved&&'error' in resolved) return resolved.error;
  const diff=resolved&&'diff' in resolved?resolved.diff:null;
  if(diff?.to_add.some(r=>!['product','company_icp'].includes(r.target_type))) return toolError('Partners link to products or company ICPs',{code:'validation_error'});
  if(ctx.args.dry_run) return dryRunPreview(table,before?.data??null,action==='delete'?{will_delete:before?.data}:{...fields,associations:diff});
  const result=action==='create'?await ctx.supabaseAdmin.from(table).insert({...fields,brand_kit_id:kit.value}).select('*').single():action==='update'?await ctx.supabaseAdmin.from(table).update(fields).eq('id',partnerId).eq('brand_kit_id',kit.value).select('*').single():await ctx.supabaseAdmin.from(table).delete().eq('id',partnerId).eq('brand_kit_id',kit.value);
  if(result.error) return toolError(result.error.message,{code:'db_error'});
  const savedId=result.data?.id??partnerId;
  if(diff&&savedId) {
   if(diff.to_remove.length) {const r=await ctx.supabaseAdmin.from('brand_kit_object_associations').delete().in('id',diff.to_remove.map(r=>r.id));if(r.error)return toolError(r.error.message,{code:'db_error'});}
   if(diff.to_add.length) {const r=await ctx.supabaseAdmin.from('brand_kit_object_associations').insert(diff.to_add.map(ref=>({...ref,brand_kit_id:kit.value,source_type:'partner',source_id:savedId})));if(r.error)return toolError(r.error.message,{code:'db_error'});}
  }
  return jsonContent({success:true,partner:result.data??null,deleted_id:action==='delete'?partnerId:undefined});
 };
}
export const partnerHandlers:Record<string,ToolHandler>={get_brand_kit_partners:partnerHandler('read'),create_brand_kit_partner:partnerHandler('create'),update_brand_kit_partner:partnerHandler('update'),delete_brand_kit_partner:partnerHandler('delete')};
