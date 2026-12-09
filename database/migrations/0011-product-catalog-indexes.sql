CREATE INDEX products_catalog_order ON public.products(event_id, shop_id, display_order, id);

CREATE INDEX payment_requests_pending_items ON public.payment_requests(event_id, shop_id, id)
  WHERE basis='ITEMS' AND status IN ('CREATED', 'AWAITING_APPROVAL');
