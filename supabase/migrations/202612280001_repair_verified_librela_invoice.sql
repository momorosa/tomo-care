-- Adds one server-only operation. Installation does not touch any care rows.
begin;
create or replace function public.repair_verified_librela_invoice(
    p_doc_id uuid, p_pet_id uuid, p_doc_version timestamptz,
    p_prior_id uuid, p_prior_version timestamptz, p_date date,
    p_items jsonb, p_paid numeric, p_today date, p_evidence_path text, p_classifier text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $repair$
declare
    d public.documents%rowtype;
    prior public.events%rowtype;
    result jsonb;
    injection_count integer;
    injection_path text;
    total numeric;
    valid boolean;
    saved_at timestamptz := clock_timestamp();
begin
    -- Serialize against other writes to this document. Never re-open verification.
    select * into d from public.documents
     where id = p_doc_id and pet_id = p_pet_id and status = 'verified'
       and doc_type in ('invoice','receipt') and doc_date = p_date and updated_at = p_doc_version
       and text_extracted->>'doc_date' = p_date::text
       and text_extracted->>'notes' like 'Automatic extraction did not finish.%'
       and text_extracted->'cost_items' = '[]'::jsonb
       and text_extracted->'events' = '[]'::jsonb
       and text_extracted#>>'{totals,currency}' = 'USD'
       and text_extracted#>>'{totals,paid}' is null
       and not (text_extracted ? 'invoice_repair')
       and length(raw_text) > 0 for update;
    if not found or p_today is null or p_date > p_today or
       exists (select 1 from public.cost_items where doc_id = p_doc_id) or
       exists (select 1 from public.events where doc_id = p_doc_id and event_type <> 'reminder')
    then raise exception 'invoice_changed'; end if;

    -- Do not allow an older invoice to supersede later care, even on the same day.
    select * into prior from public.events
     where id = p_prior_id and updated_at = p_prior_version and pet_id = p_pet_id
       and event_type = 'reminder' and status = 'planned' and details_json->>'subtype' = 'Librela'
       and doc_id is distinct from p_doc_id and event_date <= p_date
       and (details_json->>'due_date')::date <= p_date
       and coalesce((details_json->>'anchor_event_date')::date < p_date, true)
     for update;
    if not found or exists (
        select 1 from public.events e where e.pet_id = p_pet_id and (
            (e.event_type = 'injection' and e.status = 'verified' and e.event_date >= p_date
             and e.details_json::text ilike '%librela%') or
            (e.event_type = 'reminder' and e.details_json->>'subtype' = 'Librela'
             and ((e.status = 'planned' and e.id <> p_prior_id)
               or e.doc_id = p_doc_id or e.details_json->>'source_document_id' = p_doc_id::text))
        )
    ) then raise exception 'librela_cycle_changed'; end if;

    -- The backend rebuilds p_items from the locked version of the receipt.
    -- Only the positive administration charge can serve as injection evidence.
    if jsonb_typeof(p_items) is distinct from 'array' or p_paid is null or p_paid <= 0
    then raise exception 'invalid_receipt'; end if;
    select sum((item->>'amount')::numeric),
           bool_and(coalesce(
               jsonb_typeof(item->'amount') = 'number' and
               round((item->>'amount')::numeric, 2) = (item->>'amount')::numeric and
               item->>'currency' = 'USD' and item->>'service_date' = p_date::text and
               length(btrim(item->>'label')) between 1 and 200 and
               item->>'category' in ('medication','visit','procedure','other'),false)),
           count(*) filter (where lower(item->>'label') = 'injection librela' and (item->>'amount')::numeric > 0),
           min('cost_items[' || (n - 1)::text || ']') filter
               (where lower(item->>'label') = 'injection librela' and (item->>'amount')::numeric > 0)
      into total, valid, injection_count, injection_path
      from jsonb_array_elements(p_items) with ordinality as lines(item,n);
    if valid is not true or total is distinct from p_paid or jsonb_array_length(p_items) > 100
       or injection_count <> 1 or injection_path is distinct from p_evidence_path
       or p_classifier is distinct from 'librela_evidence_v1'
    then raise exception 'invalid_receipt_evidence'; end if;

    insert into public.cost_items
        (pet_id, doc_id, service_date, category, item_name, amount, currency,
         tax_amount, status, verified_at, verified_by)
    select p_pet_id, p_doc_id, p_date, item->>'category', item->>'label',
           (item->>'amount')::numeric, 'USD', 0, 'verified', saved_at, 'rosa'
      from jsonb_array_elements(p_items) as lines(item);

    result := public.reconcile_verified_librela_cycle(
        p_doc_id, p_date, 'rosa', 'rosa', 'verified_invoice_cost_item',
        injection_path, p_classifier, p_today);
    if (result->>'injection_event_created')::boolean is not true
       or (result->>'next_reminder_created')::boolean is not true
       or (result->>'completed_prior_reminder_count')::int is distinct from 1
       or (result->>'next_reminder_date')::date is distinct from p_date + 42
       or (result->>'next_due_date')::date is distinct from p_date + 49
       or not exists (select 1 from public.events where id = prior.id and status = 'completed'
                         and details_json->>'completion_event_id' = result->>'injection_event_id')
    then raise exception 'unexpected_reconciliation'; end if;

    -- The original review, source PDF, raw text and all other fields stay intact.
    -- Keep the previous values of both changed fields alongside the correction.
    update public.documents set text_extracted = d.text_extracted || jsonb_build_object(
        'cost_items', p_items,
        'totals', (d.text_extracted->'totals') || jsonb_build_object('paid', p_paid),
        'invoice_repair', jsonb_build_object(
            'version', 1, 'confirmed_at', saved_at, 'confirmed_by', 'rosa',
            'previous_version', d.updated_at, 'previous_cost_items', d.text_extracted->'cost_items',
            'previous_totals', d.text_extracted->'totals', 'evidence_path', injection_path,
            'prior_reminder_id', prior.id, 'injection_id', result->'injection_event_id',
            'reminder_id', result->'next_reminder_id'))
    where id = d.id;
    if not found then raise exception 'document_update_failed'; end if;
    return result;
end;
$repair$;
revoke all on function public.repair_verified_librela_invoice(
    uuid,uuid,timestamptz,uuid,timestamptz,date,jsonb,numeric,date,text,text
) from public, anon, authenticated;
grant execute on function public.repair_verified_librela_invoice(
    uuid,uuid,timestamptz,uuid,timestamptz,date,jsonb,numeric,date,text,text
) to service_role;
notify pgrst, 'reload schema';
commit;
