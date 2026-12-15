use super::{SCHEMA_VERSION, StateError, check_version, schema};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};

mod repairs;

// The TypeScript schema leaves application_id at zero. Use the file-header
// field for our one-time v32 data repair, without adding schema objects.
const REPAIRED_V32: i64 = 0x5256_5532; // RVU2

pub(super) fn migrate(conn: &mut Connection) -> Result<(), StateError> {
    // Verify against one read snapshot; routine opens never acquire the writer lock.
    let read = conn.transaction()?;
    if current_and_repaired(&read)? {
        schema::verify(&read)?;
        read.commit()?;
        return Ok(());
    }
    read.commit()?;
    // Only the legacy findings rebuild requires dropping a referenced table.
    // Check the condition again under the write lock inside legacy_tables.
    let rebuild = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('findings') WHERE name='comment_id' AND [notnull]=1)",
        [], |r| r.get::<_, bool>(0),
    )?;
    if !rebuild {
        return migrate_locked(conn);
    }
    conn.pragma_update(None, "foreign_keys", false)?;
    let result = migrate_locked(conn);
    let restore = conn.pragma_update(None, "foreign_keys", true);
    result.and_then(|()| {
        restore?;
        if !conn.pragma_query_value(None, "foreign_keys", |r| r.get::<_, bool>(0))? {
            return Err(StateError::Schema("failed to restore foreign keys".into()));
        }
        Ok(())
    })
}

fn current_and_repaired(conn: &Connection) -> Result<bool, StateError> {
    Ok(check_version(conn)? == SCHEMA_VERSION
        && conn.pragma_query_value(None, "application_id", |r| r.get::<_, i64>(0))? == REPAIRED_V32
        && !missing(conn, "prs", "last_attempted_sha")?)
}

fn migrate_locked(conn: &mut Connection) -> Result<(), StateError> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version = check_version(&tx)?;
    let has_tables: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table')",
        [],
        |r| r.get(0),
    )?;
    if version == 0 && !has_tables {
        tx.execute_batch(schema::FRESH)?;
    } else if version == SCHEMA_VERSION {
        let repaired = current_and_repaired(&tx)?;
        upgrade_attempted_sha(&tx)?;
        schema::verify(&tx)?;
        if !repaired {
            repairs::normalize(&tx)?;
        }
    } else {
        upgrade(&tx, version)?;
    }
    if version < SCHEMA_VERSION {
        schema::verify(&tx)?;
    }
    if tx.pragma_query_value(None, "application_id", |r| r.get::<_, i64>(0))? == 0 {
        tx.pragma_update(None, "application_id", REPAIRED_V32)?;
    }
    if version != SCHEMA_VERSION {
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    tx.commit()?;
    Ok(())
}

// Fresh schema is captured from the oracle. Use its statements for objects that
// a historical migration creates, never to replace an existing application table.
fn fresh_statements() -> impl Iterator<Item = &'static str> {
    schema::FRESH
        .split_once('\n')
        .expect("schema header")
        .1
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn table_ddl(table: &str) -> String {
    fresh_statements()
        .find(|s| s.starts_with(&format!("CREATE TABLE {table} (")))
        .unwrap_or_else(|| panic!("unknown schema table {table}"))
        .to_owned()
}

fn table_sql(conn: &Connection, table: &str) -> Result<Option<String>, rusqlite::Error> {
    conn.query_row(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
        [table],
        |r| r.get(0),
    )
    .optional()
}

fn missing(conn: &Connection, table: &str, column: &str) -> Result<bool, rusqlite::Error> {
    conn.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM pragma_table_info(?) WHERE name=?)",
        [table, column],
        |r| r.get(0),
    )
}

fn add(conn: &Connection, table: &str, specs: &[(&str, &str)]) -> Result<(), rusqlite::Error> {
    for (name, kind) in specs {
        if missing(conn, table, name)? {
            conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {name} {kind};"))?;
        }
    }
    Ok(())
}

fn upgrade(c: &Connection, version: i64) -> Result<(), StateError> {
    if version == 0 {
        for table in ["prs", "findings", "runs"] {
            if table_sql(c, table)?.is_none() {
                c.execute_batch(&table_ddl(table))?;
            }
        }
    }
    if version < 2 {
        add(c, "findings", &[("last_seen_at", "TEXT")])?;
    }
    if version < 4 {
        add(
            c,
            "prs",
            &[
                ("static_pending", "INTEGER NOT NULL DEFAULT 0"),
                ("summary_markdown", "TEXT"),
            ],
        )?;
    }
    if version < 5 {
        add(c, "prs", &[("last_polled_sha", "TEXT")])?;
    }
    if version < 6 {
        add(
            c,
            "runs",
            &[
                ("profile", "TEXT NOT NULL DEFAULT 'standard'"),
                ("chunks", "INTEGER NOT NULL DEFAULT 1"),
                ("samples", "INTEGER NOT NULL DEFAULT 1"),
                ("instance_stats_json", "TEXT NOT NULL DEFAULT '[]'"),
            ],
        )?;
    }
    if version < 8 {
        add(c, "runs", &[("skipped_json", "TEXT NOT NULL DEFAULT '{}'")])?;
    }
    if version < 9 {
        let new_status = missing(c, "runs", "status")?;
        add(
            c,
            "runs",
            &[
                ("planned", "INTEGER NOT NULL DEFAULT 0"),
                ("completed", "INTEGER NOT NULL DEFAULT 0"),
                ("updated_at", "TEXT"),
                ("pid", "INTEGER"),
                ("status", "TEXT NOT NULL DEFAULT 'running'"),
            ],
        )?;
        if new_status {
            c.execute_batch("UPDATE runs SET status=CASE WHEN finished_at IS NULL THEN 'running' ELSE 'completed' END")?;
        }
        c.execute_batch("UPDATE runs SET updated_at=COALESCE(updated_at,finished_at,started_at) WHERE updated_at IS NULL")?;
    }
    if version < 10 {
        add(
            c,
            "runs",
            &[("model_stats_json", "TEXT NOT NULL DEFAULT '{}'")],
        )?;
    }
    if version < 11 {
        add(
            c,
            "runs",
            &[("verifier_reused", "INTEGER NOT NULL DEFAULT 0")],
        )?;
    }
    if version < 12 {
        add(
            c,
            "runs",
            &[("cached_input_tokens", "INTEGER NOT NULL DEFAULT 0")],
        )?;
    }
    if version < 14 && missing(c, "findings", "current_line")? {
        add(
            c,
            "findings",
            &[
                ("current_line", "INTEGER"),
                ("current_path", "TEXT"),
                ("current_sha", "TEXT"),
                ("fix_notified", "INTEGER NOT NULL DEFAULT 0"),
                ("fix_pending_effect", "TEXT"),
            ],
        )?;
    }
    if version < 15 {
        add(c, "runs", &[("fix_checks", "INTEGER NOT NULL DEFAULT 0")])?;
    }
    upgrade_columns(c)?;
    for stmt in fresh_statements().filter(|s| s.starts_with("CREATE TABLE ")) {
        let table = stmt.split_whitespace().nth(2).expect("schema table name");
        if table_sql(c, table)?.is_none() && (table != "verdicts" || version < 11) {
            c.execute_batch(stmt)?;
        }
    }
    repairs::legacy_tables(c)?;
    // The legacy TUI repair must remove stale prepared rows from the open
    // target set before the unique index is installed.
    repairs::normalize_tui(c)?;
    for stmt in fresh_statements()
        .filter(|s| s.starts_with("CREATE INDEX ") || s.starts_with("CREATE UNIQUE INDEX "))
    {
        c.execute_batch(&stmt.replacen("INDEX ", "INDEX IF NOT EXISTS ", 1))?;
    }
    repairs::normalize_commands(c)?;
    Ok(())
}

fn upgrade_columns(c: &Connection) -> Result<(), StateError> {
    let zero = "INTEGER NOT NULL DEFAULT 0";
    add(
        c,
        "runs",
        &[
            ("dropped_low", zero),
            ("inline_overflow", zero),
            ("chunks_reused", zero),
            ("cache_status", "TEXT"),
            ("tasks_reused", zero),
            ("tasks_total", zero),
            ("successful", zero),
            ("failed", zero),
            ("timed_out", "INTEGER"),
            ("finalized_after_cap", "INTEGER"),
            ("prefix_cache_hits", "INTEGER"),
            ("prefix_cache_measured", "INTEGER"),
            ("tokens_input", zero),
            ("tokens_cache_read", zero),
            ("tokens_cache_write", zero),
            ("tokens_output", zero),
            ("tokens_reasoning", zero),
            ("cost_usd", "REAL"),
            ("cost_complete", zero),
            ("stage_attempts_json", "TEXT"),
            ("cost_components_json", "TEXT"),
            ("bench_recall", "REAL"),
            ("bench_precision", "REAL"),
            ("bench_coverage", "REAL"),
            ("bench_golden_digest", "TEXT"),
            ("bench_status", "TEXT"),
        ],
    )?;
    add(
        c,
        "findings",
        &[
            ("outcome_revision", zero),
            ("outcome_action_id", "TEXT"),
            ("current_blob", "TEXT"),
            ("outcome_source", "TEXT"),
        ],
    )?;
    upgrade_attempted_sha(c)?;
    add(
        c,
        "prs",
        &[
            ("last_polled_nothing_reviewed_sha", "TEXT"),
            ("last_reviewed_profile", "TEXT"),
            ("last_reviewed_tree", "TEXT"),
            ("last_reviewed_base_sha", "TEXT"),
            ("reviewed_blobs_json", "TEXT"),
            ("ignored_at", "TEXT"),
            ("commands_since", "TEXT"),
            ("commands_since_id", "TEXT"),
            ("commands_after_id", "TEXT"),
        ],
    )?;
    Ok(())
}

fn upgrade_attempted_sha(c: &Connection) -> Result<(), StateError> {
    if table_sql(c, "prs")?.is_some() && missing(c, "prs", "last_attempted_sha")? {
        c.execute_batch("ALTER TABLE prs ADD COLUMN last_attempted_sha TEXT")?;
        if table_sql(c, "run_events")?.is_some() {
            repairs::attempted_sha(c)?;
        }
    }
    Ok(())
}
