UPDATE pr_commands
SET dispatched_at=COALESCE(claimed_at, updated_at, created_at)
WHERE command='fix' AND dispatched_at IS NULL AND fix_branch IS NOT NULL AND fix_commit IS NOT NULL;

UPDATE pr_commands
SET reply='Review command completed before delivery tracking was available.',
    reply_kind='text', delivery_started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status='completed' AND command IN ('review','ultrareview') AND acked_at IS NULL
  AND reply IS NULL AND reply_posted_at IS NULL AND reply_kind IS NULL;

UPDATE pr_commands
SET reply_kind='text', delivery_started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status IN ('completed','refused','failed') AND reply IS NOT NULL AND reply_posted_at IS NULL
  AND reply_kind IS NULL AND reply_attempted_at IS NULL AND delivery_started_at IS NULL;
