use super::{StateError, add, missing, table_ddl, table_sql};
use rusqlite::Connection;
use serde_json::Value;

pub(super) fn repair_gate_verdicts(c: &Connection) -> Result<(), StateError> {
    if table_sql(c, "gate_verdicts")?.is_some() && missing(c, "gate_verdicts", "diff_hash")? {
        c.execute_batch("ALTER TABLE gate_verdicts RENAME TO gate_verdicts_legacy")?;
        c.execute_batch(table_ddl("gate_verdicts"))?;
        c.execute_batch("INSERT INTO gate_verdicts SELECT repo,path,blob_id,model,prompt_hash,'',treatment,reason,decided_at FROM gate_verdicts_legacy; DROP TABLE gate_verdicts_legacy")?;
    }
    Ok(())
}

pub(super) fn legacy_tables(c: &Connection) -> Result<(), StateError> {
    let zero = "INTEGER NOT NULL DEFAULT 0";
    add(
        c,
        "pr_commands",
        &[
            ("question", "TEXT"),
            (
                "question_error",
                "TEXT CHECK(question_error IN ('empty','too-long'))",
            ),
            ("claim_token", "TEXT"),
            ("claimed_at", "TEXT"),
            ("reply", "TEXT"),
            ("reply_posted_at", "TEXT"),
            ("fix_branch", "TEXT"),
            ("fix_commit", "TEXT"),
            ("cost_usd", "REAL"),
            ("cost_at", "TEXT"),
            ("dispatched_at", "TEXT"),
            ("spend_blocked_by", "TEXT"),
            ("reply_kind", "TEXT CHECK(reply_kind IN ('text','review'))"),
            ("reply_attempted_at", "TEXT"),
            ("reply_comment_id", "TEXT"),
            ("delivery_attempts", zero),
            ("delivery_started_at", "TEXT"),
            ("delivery_owner", "TEXT"),
            ("delivery_claimed_at", "TEXT"),
            ("next_delivery_at", "TEXT"),
            ("delivery_error", "TEXT"),
            ("stuck_at", "TEXT"),
            (
                "retirement_reason",
                "TEXT CHECK(retirement_reason = 'unconfigured')",
            ),
            (
                "execution_lane",
                "TEXT CHECK(execution_lane IN ('poll','webhook'))",
            ),
            ("webhook_delivery_id", "TEXT"),
            ("webhook_claim_generation", "INTEGER"),
        ],
    )?;
    add(
        c,
        "pr_command_reactions",
        &[("deleted_reaction_id", "TEXT")],
    )?;
    add(c, "command_effects", &[("attempted_at", "TEXT")])?;
    add(
        c,
        "tui_actions",
        &[
            ("cleanup_pending", zero),
            ("cleanup_conflict", zero),
            ("claim_token", "TEXT"),
            ("claimed_at", "TEXT"),
            ("retention_version", "INTEGER NOT NULL DEFAULT 1"),
        ],
    )?;
    add(
        c,
        "verdicts",
        &[
            ("candidate_digest", "TEXT"),
            ("group_id", "TEXT"),
            ("documentation_policy_digest", "TEXT"),
            ("inventory_prompt_digest", "TEXT"),
            ("verifier_prompt_digest", "TEXT"),
            ("final_receipt_digest", "TEXT"),
        ],
    )?;
    add(c, "benchmark_snapshots", &[("target_base_sha", "TEXT")])?;
    c.execute_batch("DROP INDEX IF EXISTS benchmark_snapshots_lookup_idx")?;
    add(c, "chunk_results", &[("key_components_json", "TEXT")])?;
    add(
        c,
        "decisions",
        &[
            ("input_tokens", "INTEGER"),
            ("truncated", "INTEGER CHECK(truncated IN (0, 1))"),
        ],
    )?;
    add(
        c,
        "reviewer_instances",
        &[("variant", "TEXT"), ("provenance_json", "TEXT")],
    )?;
    add(
        c,
        "webhook_deliveries",
        &[
            ("retry_phase", "TEXT"),
            ("acknowledged_at", "TEXT"),
            ("acknowledged_head", "TEXT"),
            ("dispatched_at", "TEXT"),
            ("command_claim_token", "TEXT"),
            ("spend_blocked_by", "TEXT"),
            ("retirement_reason", "TEXT"),
            ("claim_generation", zero),
            (
                "claim_lane",
                "TEXT CHECK(claim_lane IN ('ack','execution'))",
            ),
            ("spend_blocked_committed", zero),
        ],
    )?;
    repair_gate_verdicts(c)?;
    if !table_sql(c, "gate_decisions")?.is_some_and(|ddl| ddl.contains("'decision'")) {
        let indexes = c.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name='gate_decisions' AND sql IS NOT NULL")?
            .query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        c.execute_batch("ALTER TABLE gate_decisions RENAME TO gate_decisions_legacy")?;
        c.execute_batch(table_ddl("gate_decisions"))?;
        c.execute_batch("INSERT INTO gate_decisions SELECT run_id,path,blob_id,treatment,reason,source FROM gate_decisions_legacy; DROP TABLE gate_decisions_legacy")?;
        for index in indexes {
            c.execute_batch(&index)?;
        }
    }
    let rebuild: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('findings') WHERE name='comment_id' AND [notnull]=1)", [], |r| r.get(0))?;
    if rebuild {
        let columns = "fingerprint,repo,pr,file,line,rule_id,severity,comment_id,thread_id,last_seen_comment_id,posted_at,outcome,outcome_at,learning_id,last_seen_at,current_line,current_path,current_sha,fix_notified,fix_pending_effect,outcome_revision,outcome_action_id";
        c.execute_batch(&table_ddl("findings").replacen("findings (", "findings_new (", 1))?;
        c.execute_batch(&format!("INSERT INTO findings_new({columns}) SELECT {columns} FROM findings; DROP TABLE findings; ALTER TABLE findings_new RENAME TO findings"))?;
        if c.prepare("PRAGMA foreign_key_check")?.exists([])? {
            return Err(StateError::Schema(
                "findings rebuild foreign key check failed".into(),
            ));
        }
    }
    Ok(())
}

pub(super) fn attempted_sha(c: &Connection) -> Result<(), StateError> {
    let mut runs = c.prepare(include_str!("attempted-runs.sql"))?;
    let mut events =
        c.prepare("SELECT event_json FROM run_events WHERE run_id=? ORDER BY sequence")?;
    let mut rows = runs.query([])?;
    while let Some(run) = rows.next()? {
        let repo: String = run.get(0)?;
        let pr: i64 = run.get(1)?;
        let id: String = run.get(2)?;
        for event in events.query_map([id], |r| r.get::<_, String>(0))? {
            let Ok(value) = serde_json::from_str::<Value>(&event?) else {
                continue;
            };
            if value["type"] != "run.started" {
                continue;
            }
            if let Some(sha) = value["head_sha"]
                .as_str()
                .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                c.execute(
                    "UPDATE prs SET last_attempted_sha=? WHERE repo=? AND number=?",
                    rusqlite::params![sha.to_ascii_lowercase(), repo, pr],
                )?;
            }
            break;
        }
    }
    Ok(())
}

pub(super) fn normalize_tui(c: &Connection) -> Result<(), StateError> {
    c.execute_batch(
        "UPDATE tui_actions SET phase='aborted', claim_token=NULL, claimed_at=NULL
                     WHERE phase='prepared' AND cleanup_pending=1",
    )?;
    Ok(())
}

pub(super) fn normalize_commands(c: &Connection) -> Result<(), StateError> {
    c.execute_batch(include_str!("normalize.sql"))?;
    for table in ["pr_commands", "webhook_deliveries"] {
        let mut stmt = c.prepare(&format!("SELECT rowid, created_at FROM {table} WHERE created_at NOT GLOB '????-??-??T??:??:??.???Z'"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        for (row, date) in rows {
            let iso = normalize_date(&date)
                .ok_or_else(|| StateError::Schema("invalid command cursor".into()))?;
            c.execute(
                &format!("UPDATE {table} SET created_at=? WHERE rowid=?"),
                rusqlite::params![iso, row],
            )?;
        }
    }
    let mut select = c.prepare("SELECT repo, pr, comment_id, status, dispatched_at IS NOT NULL, EXISTS(SELECT 1 FROM pr_commands w WHERE w.repo=c.repo AND w.pr=c.pr AND w.comment_id=c.spend_blocked_by AND w.dispatched_at IS NOT NULL) FROM pr_commands c WHERE retirement_reason IS NULL AND stuck_at IS NOT NULL AND claim_token IS NULL AND (delivery_error='Repository unconfigured; restore policy and explicitly retry delivery. No new posts are authorized.' OR EXISTS(SELECT 1 FROM webhook_deliveries w WHERE w.repo=c.repo AND w.pr=c.pr AND w.comment_id=c.comment_id AND w.retirement_reason='unconfigured'))")?;
    let mut rows = select.query([])?;
    let mut withdrawn = Vec::new();
    while let Some(row) = rows.next()? {
        withdrawn.push((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, bool>(4)?,
            row.get::<_, bool>(5)?,
        ));
    }
    for (repo, pr, id, status, dispatched, blocked) in withdrawn {
        let next = if matches!(status.as_str(), "pending" | "claimed") {
            if blocked { "refused" } else { "failed" }
        } else {
            &status
        };
        c.execute("UPDATE pr_commands SET status=?, retirement_reason='unconfigured' WHERE repo=? AND pr=? AND comment_id=? AND status=? AND claim_token IS NULL AND retirement_reason IS NULL", rusqlite::params![next, repo, pr, id, status])?;
        if !dispatched {
            c.execute("UPDATE pr_commands SET spend_blocked_by=NULL WHERE repo=? AND pr=? AND spend_blocked_by=?", rusqlite::params![repo, pr, id])?;
            c.execute("UPDATE webhook_deliveries SET spend_blocked_by=NULL WHERE repo=? AND pr=? AND spend_blocked_by=? AND spend_blocked_committed=0", rusqlite::params![repo, pr, id])?;
        }
    }
    Ok(())
}

fn normalize_date(date: &str) -> Option<String> {
    use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
    let time = DateTime::parse_from_rfc3339(date)
        .map(|time| time.to_utc())
        .ok()
        .or_else(|| {
            NaiveDateTime::parse_from_str(date, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(|t| t.and_utc())
        })
        .or_else(|| {
            NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|t| t.and_utc())
        })?;
    Some(DateTime::<Utc>::to_rfc3339_opts(
        &time,
        SecondsFormat::Millis,
        true,
    ))
}
