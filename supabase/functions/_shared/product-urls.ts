export interface ProductUrlInput { url: string; label?: string | null; is_primary: boolean }
export function normalizeProductUrls(raw: unknown): ProductUrlInput[] {
  if (!Array.isArray(raw)) throw new Error('product_urls must be an array');
  const rows = raw.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Each product URL must be an object');
    const row = value as Record<string,unknown>;
    if (typeof row.url !== 'string') throw new Error('Each URL must be a string');
    const url = new URL(row.url.trim());
    if (!['https:','http:'].includes(url.protocol)) throw new Error('Use HTTP or HTTPS URLs');
    if (row.is_primary !== undefined && typeof row.is_primary !== 'boolean') throw new Error('is_primary must be boolean');
    if (row.label !== undefined && row.label !== null && typeof row.label !== 'string') throw new Error('label must be text');
    return {url:row.url.trim(),label:typeof row.label==='string'?row.label.trim():null,is_primary:row.is_primary===true};
  });
  if (new Set(rows.map(r=>r.url)).size !== rows.length) throw new Error('Duplicate product URLs');
  if (rows.filter(r=>r.is_primary).length > 1) throw new Error('Only one primary URL is allowed');
  return rows;
}
export async function writeProductUrls(client: import('npm:@supabase/supabase-js@2.110.2').SupabaseClient, kitId:string,productId:string,rows:ProductUrlInput[],remove:string[]=[]):Promise<void> {
 if(remove.length){const r=await client.from('brand_kit_product_urls').delete().eq('brand_kit_id',kitId).eq('product_id',productId).in('url',remove);if(r.error)throw r.error;}
 if(rows.some(r=>r.is_primary)){const r=await client.from('brand_kit_product_urls').update({is_primary:false}).eq('brand_kit_id',kitId).eq('product_id',productId);if(r.error)throw r.error;}
 if(rows.length){const r=await client.from('brand_kit_product_urls').upsert(rows.map(row=>({...row,brand_kit_id:kitId,product_id:productId})),{onConflict:'product_id,url'});if(r.error)throw r.error;}
}
