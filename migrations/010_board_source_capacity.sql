-- Existing and rolling-deploy writers can omit the network stamp. Their
-- rows still count toward the other storage limits.
ALTER TABLE board ADD COLUMN capacity_source uuid;
ALTER TABLE note ADD COLUMN capacity_source uuid;
LOCK TABLE note_deletion IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO board_capacity_limit VALUES ('source', 32, 1024, 1048576);

CREATE OR REPLACE FUNCTION board_capacity_entries(source text, value jsonb)
RETURNS TABLE(scope text, boards integer, notes integer, bytes bigint)
LANGUAGE sql IMMUTABLE STRICT AS $$
    WITH data AS (
        SELECT CASE WHEN source = 'note_deletion' THEN value->'snapshot' ELSE value END AS item
    ), usage AS (
        SELECT item->>'board_id' AS board_id, item->>'capacity_owner' AS owner,
               item->>'capacity_source' AS source_id,
               CASE WHEN source = 'board' THEN 1 ELSE 0 END AS board_count,
               CASE WHEN source = 'board' THEN 0 ELSE 1 END AS note_count,
               CASE WHEN source = 'board' THEN
                   256 + octet_length(coalesce(item->>'title','')) + octet_length(coalesce(item->>'slug','')) + octet_length(coalesce(item->>'background',''))
               ELSE
                   512 + octet_length(coalesce(item->>'content','')) + octet_length(coalesce(item->>'color','')) + octet_length(coalesce(item->>'creator_name',''))
               END::bigint AS byte_count
          FROM data
    )
    SELECT s, board_count, note_count, byte_count FROM usage
    CROSS JOIN LATERAL unnest(ARRAY['fleet', 'board:' || board_id, 'source:' || source_id,
         CASE WHEN owner IS DISTINCT FROM '00000000-0000-0000-0000-000000000000' THEN 'visitor:' || coalesce(owner,'legacy') END]) AS s
    WHERE s IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION board_note_transfer(value jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT jsonb_build_array(value->>'note_id', value->>'board_id', value->>'capacity_owner', value->>'capacity_source',
        octet_length(coalesce(value->>'content','')) + octet_length(coalesce(value->>'color','')) +
        octet_length(coalesce(value->>'creator_name','')))::text;
$$;

CREATE OR REPLACE FUNCTION remember_board_note_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'note_deletion' THEN
        PERFORM set_config('board_capacity.restore',jsonb_build_object('id', OLD.note_id,
            'owner', OLD.snapshot->>'capacity_owner', 'source', OLD.snapshot->>'capacity_source')::text,true);
        PERFORM set_config('board_capacity.transfer',board_note_transfer(OLD.snapshot),true);
    ELSE
        PERFORM set_config('board_capacity.transfer',board_note_transfer(to_jsonb(OLD)),true);
    END IF;
    RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION restore_board_note_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE saved jsonb := nullif(current_setting('board_capacity.restore',true),'')::jsonb;
BEGIN
    IF saved->>'id' = NEW.note_id::text THEN
        NEW.capacity_owner := coalesce(NEW.capacity_owner, (saved->>'owner')::uuid);
        NEW.capacity_source := coalesce(NEW.capacity_source, (saved->>'source')::uuid);
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER recover_note_owner BEFORE INSERT ON note
FOR EACH ROW WHEN (NEW.capacity_owner IS NULL OR NEW.capacity_source IS NULL)
EXECUTE FUNCTION restore_board_note_owner();

CREATE OR REPLACE TRIGGER board_count_capacity AFTER INSERT OR DELETE OR UPDATE OF title, slug, background, capacity_owner, capacity_source
ON board FOR EACH ROW EXECUTE FUNCTION account_board_capacity();
CREATE OR REPLACE TRIGGER note_count_capacity AFTER INSERT OR DELETE OR UPDATE OF board_id, content, color, creator_name, capacity_owner, capacity_source
ON note FOR EACH ROW EXECUTE FUNCTION account_board_capacity();
