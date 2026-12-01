-- Checkpoints become a log. A `chat_checkpoints` row used to hold the whole
-- transcript and thread at that step; it now holds how they changed since the
-- row before ("keep the first N, then add these"), and a session is read by
-- folding its rows. The columns are unchanged; what they hold is not.
--
-- THIS DELETES EVERY EXISTING CHAT. Sessions written as snapshots are removed
-- rather than converted, along with the conversations they belong to: chat
-- history to date is test data, and that was the decision. Conversations that
-- are a workflow run's transcript are kept.
DELETE FROM `chat_checkpoints`;
--> statement-breakpoint
DELETE FROM `chat_sessions`;
--> statement-breakpoint
-- The entity row is the supertype: deleting it cascades to the conversation,
-- its messages, and the decisions and narratives that hang off either.
DELETE FROM `entities`
WHERE `id` IN (
  SELECT m.`id` FROM `messages` m
  JOIN `conversations` c ON c.`id` = m.`conversation_id`
  WHERE c.`channel` = 'agent_chat'
    AND c.`id` NOT IN (
      SELECT `transcript_conversation_id` FROM `workflow_runs`
      WHERE `transcript_conversation_id` IS NOT NULL
    )
);
--> statement-breakpoint
DELETE FROM `entities`
WHERE `id` IN (
  SELECT `id` FROM `conversations`
  WHERE `channel` = 'agent_chat'
    AND `id` NOT IN (
      SELECT `transcript_conversation_id` FROM `workflow_runs`
      WHERE `transcript_conversation_id` IS NOT NULL
    )
);
