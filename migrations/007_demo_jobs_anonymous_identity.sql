-- Older workers submit simulate-work with only duration and outcome. Qualify
-- exactly those ownerless rows so their existence does not block unrelated
-- erasures. Leave keys, tracing, unknown inputs and any owner stamp alone.
CREATE OR REPLACE FUNCTION demos_jobs_known_anonymous(job demos_jobs_tasks)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT job.name = 'simulate-work'
       AND job.identity_version IS NULL AND job.tenant_id IS NULL AND job.user_id IS NULL
       AND job.svti_idempotency_key IS NULL AND job.request_id IS NULL
       AND job.traceparent IS NULL AND job.tracestate IS NULL
       AND job.result IS NULL AND job.error IS NULL
       AND job.input = jsonb_build_object('durationMs', job.input->'durationMs', 'mode', job.input->'mode')
       AND jsonb_typeof(job.input->'durationMs') = 'number'
       AND (job.input->>'durationMs') ~ '^[0-9]{3,5}$'
       AND job.input->'durationMs' BETWEEN '200'::jsonb AND '15000'::jsonb
       AND job.input->>'mode' IN ('succeed', 'fail-once', 'fail-always');
$$;

UPDATE demos_jobs_tasks AS job SET identity_version = 1
 WHERE demos_jobs_known_anonymous(job);

-- A rolling deploy or rollback can still have an older worker writing this
-- exact shape after the migration. Keep the same rule for future inserts.
CREATE OR REPLACE FUNCTION demos_jobs_qualify_anonymous() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF demos_jobs_known_anonymous(NEW) THEN
        NEW.identity_version := 1;
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER demos_jobs_qualify_anonymous_insert
    BEFORE INSERT ON demos_jobs_tasks FOR EACH ROW
    WHEN (NEW.identity_version IS NULL)
    EXECUTE FUNCTION demos_jobs_qualify_anonymous();
