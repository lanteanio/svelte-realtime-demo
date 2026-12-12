-- Apply the new share to stamped notes, including archived rows and undo
-- receipts. Hold off writers until the trigger function and backfill agree.
LOCK TABLE board, note, note_deletion IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO board_capacity_limit VALUES ('example', 0, 96, 131072);

CREATE OR REPLACE FUNCTION board_capacity_entries(source text, value jsonb)
RETURNS TABLE(scope text, boards integer, notes integer, bytes bigint)
LANGUAGE sql STABLE STRICT AS $$
    WITH data AS (
        SELECT CASE WHEN source = 'note_deletion' THEN value->'snapshot' ELSE value END AS item
    ), usage AS (
        SELECT item->>'board_id' AS board_id, item->>'capacity_owner' AS owner,
               item->>'capacity_source' AS source_id,
               'example:' || (item->>'board_id') || ':' || (item->>'capacity_source') AS example_scope,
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
         CASE WHEN owner IS DISTINCT FROM '00000000-0000-0000-0000-000000000000' THEN 'visitor:' || coalesce(owner,'legacy') END,
         -- Slugs are immutable. During an ON DELETE CASCADE the parent has
         -- disappeared, so release the reservation if it already exists.
         CASE WHEN note_count = 1 AND source_id IS NOT NULL AND coalesce(
             (SELECT b.slug = 'stress-me-out' FROM board b WHERE b.board_id = usage.board_id::uuid),
             EXISTS (SELECT 1 FROM board_capacity_usage u WHERE u.scope = usage.example_scope)
         ) THEN example_scope END]) AS s
    WHERE s IS NOT NULL;
$$;

INSERT INTO board_capacity_usage
SELECT scope, sum(boards), sum(notes), sum(bytes) FROM (
    SELECT e.* FROM note n CROSS JOIN LATERAL board_capacity_entries('note',to_jsonb(n)) e
    UNION ALL SELECT e.* FROM note_deletion d CROSS JOIN LATERAL board_capacity_entries('note_deletion',to_jsonb(d)) e
) existing WHERE scope LIKE 'example:%' GROUP BY scope;
