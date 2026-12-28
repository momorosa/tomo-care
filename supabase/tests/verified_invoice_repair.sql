-- Run the full file together on an isolated TomoCare test database after the migration.
-- All IDs are generated here. No existing profile is used. Everything rolls back.
begin;
do $check$
declare
    pet uuid := gen_random_uuid();
    doc uuid := gen_random_uuid();
    old_id uuid := gen_random_uuid();
    claim_id uuid := gen_random_uuid();
    doc_version timestamptz;
    prior_version timestamptz;
    result jsonb;
    rejected boolean := false;
    items jsonb := '[
        {"label":"Clinic visit","amount":25,"category":"visit","service_date":"2026-05-15","currency":"USD"},
        {"label":"Injection Librela","amount":-5,"category":"medication","service_date":"2026-05-15","currency":"USD"},
        {"label":"Injection Librela","amount":10,"category":"medication","service_date":"2026-05-15","currency":"USD"}
    ]';
begin
    insert into public.pets(id,name) values (pet,'Test patient');
    insert into public.documents(id,pet_id,status,doc_type,doc_date,raw_text,text_extracted,triage_result)
    values(doc,pet,'verified','receipt','2026-05-15','Synthetic transaction test',
        '{"doc_date":"2026-05-15","events":[],"cost_items":[],"totals":{"paid":null,"currency":"USD"},
          "notes":"Automatic extraction did not finish."}', '{"test_review":"original"}')
    returning updated_at into doc_version;
    insert into public.events(id,pet_id,event_type,status,event_date,details_json)
    values(old_id,pet,'reminder','planned','2026-05-06',
        '{"subtype":"Librela","anchor_event_date":"2026-03-25","due_date":"2026-05-13"}')
    returning updated_at into prior_version;
    insert into public.events(id,pet_id,doc_id,event_type,status,event_date,details_json)
    values(claim_id,pet,doc,'reminder','planned','2026-06-14','{"subtype":"Insurance claim"}');

    begin
        perform public.repair_verified_librela_invoice(doc,pet,doc_version,old_id,prior_version,
            '2026-05-15',items,30,'2026-05-16','cost_items[1]','librela_evidence_v1');
    exception when sqlstate 'P0001' then
        if sqlerrm <> 'invalid_receipt_evidence' then raise; end if;
        rejected := true;
    end;
    if not rejected or exists(select 1 from public.cost_items where doc_id = doc)
    then raise exception 'credit was not blocked'; end if;

    result := public.repair_verified_librela_invoice(doc,pet,doc_version,old_id,prior_version,
        '2026-05-15',items,30,'2026-05-16','cost_items[2]','librela_evidence_v1');
    if (result->>'next_due_date') is distinct from '2026-07-03' or
       (result->>'next_reminder_date') is distinct from '2026-06-26' or
       (select count(*) from public.events where pet_id=pet and event_type='injection' and status='verified') <> 1 or
       (select count(*) from public.events where pet_id=pet and event_type='reminder' and status='planned'
           and details_json->>'subtype'='Librela') <> 1 or
       not exists(select 1 from public.events where id=claim_id and status='planned'
           and details_json='{"subtype":"Insurance claim"}'::jsonb) or
       not exists(select 1 from public.events where id=old_id and status='completed') or
       not exists(select 1 from public.documents where id=doc and status='verified'
           and triage_result='{"test_review":"original"}'::jsonb
           and text_extracted->'cost_items'=items
           and text_extracted#>>'{invoice_repair,reminder_id}'=result->>'next_reminder_id')
    then raise exception 'unexpected record after transaction'; end if;

    rejected := false;
    begin
        perform public.repair_verified_librela_invoice(doc,pet,doc_version,old_id,prior_version,
            '2026-05-15',items,30,'2026-05-16','cost_items[2]','librela_evidence_v1');
    exception when sqlstate 'P0001' then
        if sqlerrm <> 'invoice_changed' then raise; end if;
        rejected := true;
    end;
    if not rejected or (select count(*) from public.cost_items where doc_id=doc) <> 3 or
       (select sum(amount) from public.cost_items where doc_id=doc) <> 30
    then raise exception 'duplicate or missing costs'; end if;
end;
$check$;
select 'Invoice repair checks passed' as result;
rollback;
