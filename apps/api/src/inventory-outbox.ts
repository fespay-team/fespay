// The changed CTE returns the inventory rows actually inserted or updated.
// Stock resources are addressed by product_id in the public API.
export const enqueueInventoryChanges = `
  INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
  SELECT gen_random_uuid(), event_id, 'INVENTORY', product_id, version, 'resource.changed',
         jsonb_build_object('resource_type','inventory','resource_id',product_id,'version',version::text)
    FROM changed
  RETURNING aggregate_id`;
