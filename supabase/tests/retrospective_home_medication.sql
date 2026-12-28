-- Run together after applying the migration. Only temporary copies receive writes.
begin;
create temporary table events (like public.events including all) on commit drop;
create temporary table care_actions (like public.care_actions including all) on commit drop;
do $copy$
begin
    execute replace(pg_get_functiondef(
        'public.execute_mark_home_medication_given(uuid,text,date)'::regprocedure
    ), 'public.', 'pg_temp.');
end;
$copy$;

do $test$
declare
    item text;
    cadence int;
    given_day date := date '2026-11-30';
    prior_day date;
    target_day date;
    offset_days int;
    expected text;
    pet uuid;
    source_id uuid;
    action_id uuid;
    source_version timestamptz;
    details jsonb;
    saved jsonb;
    replay jsonb;
begin
    foreach item in array array['Simparica Trio','Adequan'] loop
        cadence := case when item = 'Adequan' then 56 else 30 end;
        prior_day := given_day - cadence + 1;
        target_day := given_day + case when cadence = 56 then 56 else 28 end;
        foreach offset_days in array array[-2,-1,0,1,60] loop
            expected := case when offset_days > 0 then 'overdue'
                             when offset_days >= -1 then 'due_now' else 'upcoming' end;
            pet := gen_random_uuid();
            source_id := gen_random_uuid();
            action_id := gen_random_uuid();
            details := jsonb_build_object(
                'care_item', item, 'reminder_type', 'home_medication',
                'care_category', case when cadence = 56 then 'at_home_injection' else 'at_home_medication' end,
                'cadence_days', cadence, 'requires_appointment', false,
                'preferred_admin_day','Monday','reminder_days_before',1,
                'last_administered_date',prior_day, 'target_admin_date',given_day,
                'due_date',prior_day + cadence,'external_refs',jsonb_build_object('test',true)
            );
            insert into pg_temp.events(id,pet_id,event_type,event_date,status,details_json)
            values(source_id,pet,'reminder',given_day-1,'planned',details)
            returning updated_at into source_version;
            insert into pg_temp.care_actions(id,pet_id,source_event_id,action_type,status,
                request_source,requested_by,approved_by,approved_at,idempotency_key,payload_json)
            values(action_id,pet,source_id,'mark_home_medication_given','approved','dashboard',
                'test','test',now(),format('mark_home_medication_given:%s:%s:%s',pet,source_id,given_day),
                details || jsonb_build_object(
                    'schema_version',1,'source_reminder_id',source_id,'source_reminder_updated_at',source_version,
                    'previous_administered_date',prior_day,'administered_date',given_day,
                    'next_due_date',given_day+cadence,'next_target_admin_date',target_day,
                    'next_reminder_date',target_day-1
                ));

            begin
                perform pg_temp.execute_mark_home_medication_given(action_id,'test',given_day-1);
                raise exception 'future entry accepted';
            exception when sqlstate 'P0001' then
                if sqlerrm not like 'action_no_longer_eligible:%' then raise; end if;
            end;
            begin
                insert into pg_temp.events(pet_id,event_type,event_date,status,details_json)
                values(pet,'medication_administration',given_day,'verified',jsonb_build_object('care_item',lower(item)));
                perform pg_temp.execute_mark_home_medication_given(action_id,'test',target_day+offset_days);
                raise exception 'duplicate entry accepted';
            exception when sqlstate 'P0001' then
                if sqlerrm not like 'source_evidence_changed:%' then raise; end if;
            end;

            saved := pg_temp.execute_mark_home_medication_given(action_id,'test',target_day+offset_days);
            replay := pg_temp.execute_mark_home_medication_given(action_id,'test',target_day+offset_days+1);
            if saved->>'disposition' is distinct from 'executed'
               or replay->>'disposition' is distinct from 'existing'
               or replay->'result' is distinct from saved->'result'
               or (select count(*) from pg_temp.events where pet_id=pet) <> 3
               or not exists (select 1 from pg_temp.events where id=source_id and status='completed')
               or not exists (select 1 from pg_temp.events where pet_id=pet and status='verified'
                   and event_type='medication_administration' and event_date=given_day)
               or not exists (select 1 from pg_temp.events where pet_id=pet and status='planned'
                   and event_type='reminder' and event_date=target_day-1
                   and details_json->>'timing_state'=expected
                   and details_json->>'last_administered_date'=given_day::text
                   and details_json->>'target_admin_date'=target_day::text
                   and details_json->>'due_date'=(given_day+cadence)::text
                   and not (details_json ? 'external_refs'))
            then raise exception 'unexpected result for % on offset %',item,offset_days; end if;
        end loop;
    end loop;
end;
$test$;
select 'Passed 10 schedule and retry cases across both medications' as result;
rollback;
