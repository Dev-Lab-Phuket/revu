-- Rank the history once, then test eligibility. A newer completed run
-- must still mask an older attempted run.
WITH ranked AS (
    SELECT repo, pr, id, status, cost_usd, tokens_input, tokens_output,
        tokens_cache_read, tokens_cache_write,
        row_number() OVER (PARTITION BY repo, pr ORDER BY started_at DESC, id DESC) AS rank
    FROM runs WHERE mode='pr' AND pr IS NOT NULL
)
SELECT r.repo, r.pr, r.id FROM ranked r JOIN prs p ON p.repo=r.repo AND p.number=r.pr
WHERE r.rank=1 AND (r.status='partial' OR
    (r.status IN ('failed','aborted','running') AND (r.cost_usd>0 OR r.tokens_input>0
     OR r.tokens_output>0 OR r.tokens_cache_read>0 OR r.tokens_cache_write>0)));
