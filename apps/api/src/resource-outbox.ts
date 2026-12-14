// The changed CTE returns event_id, resource_id and version from the write itself.
function enqueueChanges(type: 'inventory' | 'cart') {
  return `
    INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
    SELECT gen_random_uuid(), event_id, '${type.toUpperCase()}', resource_id, version, 'resource.changed',
           jsonb_build_object('resource_type','${type}','resource_id',resource_id,'version',version::text)
      FROM changed
    RETURNING aggregate_id`;
}

export const enqueueInventoryChanges = enqueueChanges('inventory');
export const enqueueCartChanges = enqueueChanges('cart');
