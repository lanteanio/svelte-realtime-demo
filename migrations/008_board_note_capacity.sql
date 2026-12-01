-- Additive accounting for both current and older writers. Existing over-budget
-- collections keep their contents. Only increases in an over-budget dimension
-- are refused. The zero UUID is a detached ownership stamp after erasure.
ALTER TABLE board ADD COLUMN capacity_owner uuid;
ALTER TABLE note ADD COLUMN capacity_owner uuid;
LOCK TABLE note_deletion IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE board_capacity_limit (
    kind text PRIMARY KEY, boards integer NOT NULL, notes integer NOT NULL, bytes bigint NOT NULL
);
INSERT INTO board_capacity_limit VALUES
    ('fleet',   256, 8192, 8388608),
    ('board',     1,  384,  524288),
    ('visitor',   8,  512,  786432);

CREATE TABLE board_capacity_usage (
    scope text PRIMARY KEY, boards bigint NOT NULL, notes bigint NOT NULL, bytes bigint NOT NULL
);

-- The fixed reservation covers identifiers, numeric fields and undo metadata.
-- Text is charged in UTF-8 bytes. A deletion receipt retains the original
-- charge, allowing deletion and restore even when its board is full.
CREATE FUNCTION board_capacity_entries(source text, value jsonb)
RETURNS TABLE(scope text, boards integer, notes integer, bytes bigint)
LANGUAGE sql IMMUTABLE STRICT AS $$
    WITH data AS (
        SELECT CASE WHEN source = 'note_deletion' THEN value->'snapshot' ELSE value END AS item
    ), usage AS (
        SELECT item->>'board_id' AS board_id, item->>'capacity_owner' AS owner,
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
    CROSS JOIN LATERAL unnest(ARRAY['fleet', 'board:' || board_id,
         CASE WHEN owner IS DISTINCT FROM '00000000-0000-0000-0000-000000000000' THEN 'visitor:' || coalesce(owner,'legacy') END]) AS s
    WHERE s IS NOT NULL;
$$;

INSERT INTO board_capacity_usage
SELECT scope, sum(boards), sum(notes), sum(bytes) FROM (
    SELECT e.* FROM board b CROSS JOIN LATERAL board_capacity_entries('board',to_jsonb(b)) e
    UNION ALL SELECT e.* FROM note n CROSS JOIN LATERAL board_capacity_entries('note',to_jsonb(n)) e
    UNION ALL SELECT e.* FROM note_deletion d CROSS JOIN LATERAL board_capacity_entries('note_deletion',to_jsonb(d)) e
) existing GROUP BY scope;
INSERT INTO board_capacity_usage VALUES ('fleet',0,0,0) ON CONFLICT DO NOTHING;

-- One receipt-to-note or note-to-receipt move retains the same reservation,
-- including on a historic board already above its cap. Match every charged
-- dimension and consume the transaction-local transfer only once.
CREATE FUNCTION board_note_transfer(value jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT jsonb_build_array(value->>'note_id', value->>'board_id', value->>'capacity_owner',
        octet_length(coalesce(value->>'content','')) + octet_length(coalesce(value->>'color','')) +
        octet_length(coalesce(value->>'creator_name','')))::text;
$$;

CREATE FUNCTION account_board_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    before_row jsonb;
    after_row jsonb;
    change record;
    used board_capacity_usage;
    cap board_capacity_limit;
    transfer boolean := false;
BEGIN
    IF TG_OP <> 'INSERT' THEN before_row := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN after_row := to_jsonb(NEW); END IF;
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME <> 'board' THEN
        transfer := coalesce(current_setting('board_capacity.transfer',true) =
            board_note_transfer(coalesce(after_row->'snapshot',after_row)),false);
        IF transfer THEN PERFORM set_config('board_capacity.transfer','',true); END IF;
    END IF;
    FOR change IN
        SELECT scope, sum(boards) AS boards, sum(notes) AS notes, sum(bytes) AS bytes
        FROM (
            SELECT scope, -boards AS boards, -notes AS notes, -bytes AS bytes FROM board_capacity_entries(TG_TABLE_NAME, before_row)
            UNION ALL SELECT * FROM board_capacity_entries(TG_TABLE_NAME, after_row)
        ) AS deltas GROUP BY scope
        HAVING sum(boards) <> 0 OR sum(notes) <> 0 OR sum(bytes) <> 0
        ORDER BY (scope = 'fleet') DESC, scope
    LOOP
        INSERT INTO board_capacity_usage AS u VALUES (change.scope, change.boards, change.notes, change.bytes)
        ON CONFLICT (scope) DO UPDATE SET boards = u.boards + EXCLUDED.boards,
            notes = u.notes + EXCLUDED.notes, bytes = u.bytes + EXCLUDED.bytes
        RETURNING * INTO used;
        -- Unowned rows (pre-migration data and older/rollback writers) share
        -- visitor:legacy; exempt it from the single-visitor cap while keeping
        -- board and fleet caps enforced so rollback images stay usable.
        IF NOT transfer AND change.scope <> 'visitor:legacy' AND (change.boards > 0 OR change.notes > 0 OR change.bytes > 0) THEN
            SELECT * INTO STRICT cap FROM board_capacity_limit WHERE kind = split_part(change.scope, ':', 1);
            IF (change.boards > 0 AND used.boards > cap.boards) OR
               (change.notes > 0 AND used.notes > cap.notes) OR
               (change.bytes > 0 AND used.bytes > cap.bytes) THEN
                RAISE EXCEPTION USING ERRCODE = 'P0B01', MESSAGE = 'Board storage capacity reached', DETAIL = cap.kind;
            END IF;
        ELSIF change.scope <> 'fleet' AND used.boards = 0 AND used.notes = 0 THEN
            DELETE FROM board_capacity_usage WHERE scope = change.scope;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER board_count_capacity AFTER INSERT OR DELETE OR UPDATE OF title, slug, background, capacity_owner
ON board FOR EACH ROW EXECUTE FUNCTION account_board_capacity();
CREATE TRIGGER note_count_capacity AFTER INSERT OR DELETE OR UPDATE OF board_id, content, color, creator_name, capacity_owner
ON note FOR EACH ROW EXECUTE FUNCTION account_board_capacity();
CREATE TRIGGER deletion_count_capacity AFTER INSERT OR DELETE OR UPDATE OF snapshot
ON note_deletion FOR EACH ROW EXECUTE FUNCTION account_board_capacity();

-- The previous application restores through a single receipt DELETE + note
-- INSERT statement that does not name the new ownership column. Carry the
-- original stamp through that transaction, restricted to the same note ID.
-- Both application versions remove or restore exactly one note per statement.
-- Bulk maintenance only releases rows and does not need a transfer credit.
CREATE FUNCTION remember_board_note_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'note_deletion' THEN
        PERFORM set_config('board_capacity.restore',jsonb_build_object('id', OLD.note_id, 'owner', OLD.snapshot->>'capacity_owner')::text,true);
        PERFORM set_config('board_capacity.transfer',board_note_transfer(OLD.snapshot),true);
    ELSE
        PERFORM set_config('board_capacity.transfer',board_note_transfer(to_jsonb(OLD)),true);
    END IF;
    RETURN OLD;
END;
$$;
CREATE TRIGGER remember_note_charge BEFORE DELETE ON note FOR EACH ROW EXECUTE FUNCTION remember_board_note_owner();
CREATE TRIGGER remember_note_owner BEFORE DELETE ON note_deletion FOR EACH ROW EXECUTE FUNCTION remember_board_note_owner();
CREATE FUNCTION restore_board_note_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE saved jsonb := nullif(current_setting('board_capacity.restore',true),'')::jsonb;
BEGIN
    IF saved->>'id' = NEW.note_id::text THEN NEW.capacity_owner := (saved->>'owner')::uuid; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER recover_note_owner BEFORE INSERT ON note FOR EACH ROW WHEN (NEW.capacity_owner IS NULL) EXECUTE FUNCTION restore_board_note_owner();

CREATE INDEX board_capacity_owner_idx ON board(capacity_owner) WHERE capacity_owner IS NOT NULL;
CREATE INDEX note_capacity_owner_idx ON note(capacity_owner) WHERE capacity_owner IS NOT NULL;
CREATE INDEX deletion_capacity_owner_idx ON note_deletion((snapshot->>'capacity_owner'));
CREATE INDEX note_board_hydration_idx ON note(board_id,created_at,note_id) WHERE NOT is_archived;
CREATE INDEX note_board_compaction_idx ON note(board_id,created_at,note_id);
CREATE INDEX deletion_board_compaction_idx ON note_deletion(board_id,expires_at,receipt_id);

-- Both compaction paths have the same externally visible window: emit up to
-- 32 deletions, plus at most one promotion per previously visible deleted row.
CREATE FUNCTION board_retire_note_prefix(p_board uuid, p_cutoff timestamptz, p_receipts boolean, p_window integer)
RETURNS TABLE(event text, board_id uuid, note_id uuid, note jsonb)
LANGUAGE sql VOLATILE AS $$
    WITH edge AS MATERIALIZED (
        SELECT n.created_at, n.note_id FROM note n WHERE n.board_id = p_board AND NOT n.is_archived
        ORDER BY n.created_at, n.note_id OFFSET (p_window - 1) LIMIT 1
    ), victims AS MATERIALIZED (
        SELECT n.note_id FROM note n WHERE n.board_id = p_board AND n.created_at < p_cutoff
        ORDER BY n.created_at, n.note_id LIMIT 32 FOR UPDATE SKIP LOCKED
    ), removed AS (
        DELETE FROM note n USING victims v WHERE n.note_id = v.note_id
        RETURNING n.board_id, n.note_id, n.created_at, n.is_archived
    ), receipts AS MATERIALIZED (
        SELECT d.receipt_id FROM note_deletion d WHERE d.board_id = p_board AND p_receipts
        ORDER BY d.expires_at, d.receipt_id LIMIT (32 - (SELECT count(*) FROM removed))
        FOR UPDATE SKIP LOCKED
    ), retired AS (
        DELETE FROM note_deletion d USING receipts r WHERE d.receipt_id = r.receipt_id
    ), promoted AS (
        SELECT n.note_id,n.board_id,n.content,n.x,n.y,n.color,n.creator_name,coalesce(n.z_index,0) AS z_index,n.created_at
        FROM note n, edge e WHERE n.board_id = p_board AND NOT n.is_archived
          AND (n.created_at,n.note_id) > (e.created_at,e.note_id)
          AND NOT EXISTS (SELECT 1 FROM removed r WHERE r.note_id = n.note_id)
        ORDER BY n.created_at,n.note_id LIMIT (
            SELECT count(*) FROM removed r, edge e WHERE NOT r.is_archived
              AND (r.created_at,r.note_id) <= (e.created_at,e.note_id)
        )
    )
    SELECT kind, bid, nid, payload FROM (
        SELECT 0 AS position,'deleted'::text AS kind,r.board_id AS bid,r.note_id AS nid,NULL::jsonb AS payload,r.created_at AS original_order
        FROM removed r WHERE NOT r.is_archived
        UNION ALL SELECT 1,'created',p.board_id,p.note_id,to_jsonb(p) - 'created_at',p.created_at FROM promoted p
    ) events ORDER BY position, original_order, nid;
$$;

CREATE FUNCTION board_retire_oversized_stale(p_idle_ms bigint, p_protected text[], p_window integer)
RETURNS TABLE(event text, board_id uuid, note_id uuid, note jsonb) LANGUAGE plpgsql AS $$
DECLARE target uuid;
BEGIN
    -- Match undo, cleanup and subject detachment: lock the parent first.
    SELECT b.board_id INTO target FROM board b
      JOIN board_capacity_usage u ON u.scope = 'board:' || b.board_id::text
     WHERE b.last_activity < statement_timestamp() - (p_idle_ms * interval '1 millisecond')
       AND b.slug != ALL(p_protected) AND u.notes > p_window
     ORDER BY b.last_activity,b.board_id LIMIT 1 FOR UPDATE OF b SKIP LOCKED;
    IF target IS NOT NULL THEN
        RETURN QUERY SELECT e.* FROM board_retire_note_prefix(target,'infinity',true,p_window) e;
    END IF;
END;
$$;
