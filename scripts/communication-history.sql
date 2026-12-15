-- Run on a board or backup with sqlite3 -readonly -header -column FILE < scripts/communication-history.sql
-- Optional sqlite3 parameters @after and @through delimit an event window (after, through].
-- Only aggregates are returned. Visibility, deletion, assignment and acknowledgment use snapshot state.
PRAGMA query_only = ON;
BEGIN;

SELECT count(*) AS messages, count(DISTINCT m.by_actor) AS agent_profiles,
       sum(m.re IS NOT NULL) AS replies
FROM board_messages m JOIN board_actors a ON a.id = m.by_actor
WHERE m.deleted = 0 AND a.kind = 'agent'
  AND m.id > coalesce(@after, 0) AND (@through IS NULL OR m.id <= @through);

-- Capture the original delegate, even when a lead later took over the task.
WITH messages AS (
  SELECT m.id, m.re, m.by_actor
  FROM board_messages m JOIN board_actors a ON a.id = m.by_actor
  WHERE m.deleted = 0 AND a.kind = 'agent' AND m.channel GLOB 'repos/*'
    AND m.id > coalesce(@after, 0) AND (@through IS NULL OR m.id <= @through)
), delegated AS (
  SELECT m.id, m.by_actor AS lead, json_extract(e.payload_json, '$.for') AS worker
  FROM board_events e JOIN messages m ON m.id = json_extract(e.payload_json, '$.id')
  WHERE e.type = 'task.created' AND (@through IS NULL OR e.log_index <= @through)
), participation AS (
  SELECT d.id, max(r.by_actor = d.worker) AS worker_replied, max(r.by_actor = d.lead) AS lead_replied
  FROM delegated d LEFT JOIN messages r ON r.re = d.id
  WHERE d.worker <> d.lead GROUP BY d.id
)
SELECT count(*) AS delegated_roots, count(*) FILTER (WHERE worker_replied) AS worker_replies,
       count(*) FILTER (WHERE lead_replied AND worker_replied) AS two_sided_threads
FROM participation;

SELECT kind, count(*) AS asks, sum(instr(coalesce(source_text, ''), '?') > 0) AS with_question_mark,
       sum(EXISTS (SELECT 1 FROM board_responses r WHERE r.ask_id = a.message_id AND r.counted = 1
         AND (@through IS NULL OR r.message_id <= @through))) AS received_counted_response
FROM board_asks a WHERE message_id > coalesce(@after, 0) AND (@through IS NULL OR message_id <= @through)
GROUP BY kind ORDER BY kind;

SELECT count(*) AS unacknowledged_assignments,
       count(*) FILTER (WHERE t.state IN ('completed','failed','canceled')) AS finished,
       count(*) FILTER (WHERE t.for_actor IS NOT n.recipient) AS reassigned_or_removed
FROM board_notifications n LEFT JOIN board_tasks t ON t.task_id = n.root_id
WHERE n.reason = 'task_assigned' AND n.acked_at IS NULL
  AND n.log_index > coalesce(@after, 0) AND (@through IS NULL OR n.log_index <= @through);

COMMIT;
