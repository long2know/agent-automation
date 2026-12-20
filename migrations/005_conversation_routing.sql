ALTER TABLE conversations
  ADD COLUMN model jsonb,
  ADD COLUMN reasoning text;

UPDATE conversations c SET model=last_turn.step->'model',reasoning=last_turn.step->>'reasoning'
FROM (
  SELECT DISTINCT ON (owner_id,conversation_id) owner_id,conversation_id,spec->'steps'->0 AS step
  FROM executions WHERE source='chat' AND conversation_id IS NOT NULL
  ORDER BY owner_id,conversation_id,created_at DESC,id DESC
) last_turn
WHERE last_turn.owner_id=c.owner_id AND last_turn.conversation_id=c.id;

ALTER TABLE messages
  ADD COLUMN step_key text NOT NULL DEFAULT 'chat',
  DROP CONSTRAINT messages_conversation_id_execution_id_role_key,
  ADD UNIQUE(conversation_id,execution_id,step_key,role);
