CREATE TABLE demos_jobs_receipt_admissions (
    scope text PRIMARY KEY,
    permit_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    permit_expires_at timestamptz NOT NULL DEFAULT '-infinity',
    source_digest text NOT NULL,
    visitor_digest text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX demos_jobs_receipt_admissions_expiry
    ON demos_jobs_receipt_admissions (expires_at);

-- A marked task and its receipt are inserted by the same runner statement.
-- Refusing the task insert also rolls back the receipt.
CREATE FUNCTION demos_jobs_guard_receipt_admission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock('demos_jobs_receipt_admissions'::regclass::oid::bigint);
    UPDATE demos_jobs_receipt_admissions
       SET expires_at = clock_timestamp() + interval '10 minutes', permit_expires_at = '-infinity'
     WHERE permit_id = substring(NEW.request_id FROM 18)::uuid
       AND scope::jsonb = jsonb_build_array(NEW.tenant_id, NEW.name, NEW.svti_idempotency_key)
       AND permit_expires_at > clock_timestamp();
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Job submission permission expired'
            USING CONSTRAINT = 'demos_jobs_receipt_permit';
    END IF;
    NEW.request_id := NULL;
    RETURN NEW;
END;
$$;

CREATE TRIGGER demos_jobs_receipt_admission_insert
    BEFORE INSERT ON demos_jobs_tasks FOR EACH ROW
    WHEN (NEW.request_id LIKE 'demo-job-receipt:%')
    EXECUTE FUNCTION demos_jobs_guard_receipt_admission();
