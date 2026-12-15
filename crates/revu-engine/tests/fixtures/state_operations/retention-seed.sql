INSERT INTO runs(id,repo,pr,mode,started_at,finished_at,updated_at,status) VALUES
 ('old','retention/repo',1,'pr','2026-01-01','2026-01-01','2026-01-01','completed'),
 ('protected','retention/repo',2,'pr','2026-01-01','2026-01-01','2026-01-01','completed'),
 ('recent','retention/repo',3,'pr','2026-03-31','2026-03-31','2026-03-31','completed');
INSERT INTO pr_review_leases VALUES ('retention/repo',2,'owner','2026-01-01','2026-01-01');
INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) VALUES ('old','0000',CAST(printf('%16777217s','x') AS TEXT),1), ('protected','keep','é',0), ('recent','keep','new',0);
WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<205)
 INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) SELECT 'old', printf('%04d', n), 'small', 0 FROM numbers;
WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<110)
 INSERT INTO chunk_results(chunk_key,repo,run_id,created_at,findings_json,usage_json,verified)
 SELECT printf('%064d', n), 'retention/repo','old','2026-01-01','[]','{}',1 FROM numbers;
