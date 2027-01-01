use super::StateError;
use rusqlite::Connection;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub(super) const FRESH: &str = include_str!("schema/fresh.sql");

pub(super) fn fresh_statements() -> impl Iterator<Item = &'static str> {
    FRESH
        .split_once('\n')
        .expect("schema header")
        .1
        .split(';')
        .map(str::trim)
        .filter(|statement| !statement.is_empty())
}

#[derive(Deserialize)]
struct Column {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    notnull: i64,
    dflt_value: Option<String>,
    pk: i64,
}

pub(super) fn verify(conn: &Connection, require_run_results: bool) -> Result<(), StateError> {
    // Detached previews also read v32 databases that have not been reopened for writing.
    let verify_run_results = require_run_results
        || conn
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_results'")?
            .exists([])?;
    static EXPECTED: OnceLock<BTreeMap<String, Vec<Column>>> = OnceLock::new();
    let expected = EXPECTED.get_or_init(|| {
        serde_json::from_str(include_str!("schema/columns.json"))
            .expect("checked-in schema manifest is valid")
    });
    let mut columns =
        conn.prepare("SELECT name, type, [notnull], dflt_value, pk FROM pragma_table_info(?)")?;
    for (table, required) in expected {
        if table == "run_results" && !verify_run_results {
            continue;
        }
        let present = columns
            .query_map([table], |row| {
                Ok(Column {
                    name: row.get(0)?,
                    kind: row.get(1)?,
                    notnull: row.get(2)?,
                    dflt_value: row.get(3)?,
                    pk: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for want in required {
            let Some(have) = present.iter().find(|column| column.name == want.name) else {
                if !require_run_results
                    && table == "prs"
                    && matches!(want.name.as_str(), "summary_run_id" | "summary_head_sha")
                {
                    continue; // Read-only previews cannot migrate older databases.
                }
                return Err(StateError::Schema(format!(
                    "missing {table} {} column",
                    want.name
                )));
            };
            // TypeScript's ALTER TABLE histories allow these two variations.
            let legacy_updated = table == "runs"
                && want.name == "updated_at"
                && have.notnull == 0
                && have.dflt_value.is_none();
            let legacy_pending =
                table == "prs" && want.name == "static_pending" && have.notnull == 1;
            if have.pk != want.pk
                || !have.kind.eq_ignore_ascii_case(&want.kind)
                || (!legacy_updated && !legacy_pending && have.notnull != want.notnull)
                || (!legacy_updated && have.dflt_value != want.dflt_value)
            {
                return Err(StateError::Schema(format!(
                    "invalid {table} {} column",
                    want.name
                )));
            }
        }
    }
    verify_special_objects(conn, verify_run_results)
}

fn canonical_sql(sql: &str) -> String {
    let mut out = String::new();
    let mut space = false;
    for ch in sql.trim().chars() {
        if ch.is_whitespace() {
            space = true;
            continue;
        }
        if space && !matches!(ch, '(' | ')' | ',') && !out.ends_with(['(', ')', ',']) {
            out.push(' ');
        }
        space = false;
        out.push(ch);
    }
    out
}

fn verify_special_objects(conn: &Connection, verify_run_results: bool) -> Result<(), StateError> {
    use rusqlite::OptionalExtension;
    let mut has_index =
        conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=? AND tbl_name=?")?;
    let mut lookup = conn.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")?;
    for statement in fresh_statements() {
        if let Some(index) = statement
            .strip_prefix("CREATE INDEX ")
            .or_else(|| statement.strip_prefix("CREATE UNIQUE INDEX "))
        {
            let (name, target) = index.split_once(" ON ").expect("index target");
            let (table, _) = target.split_once('(').expect("indexed table");
            let table = table.trim();
            if table == "run_results" && !verify_run_results {
                continue;
            }
            if !has_index.exists([name, table])? {
                return Err(StateError::Schema(format!("missing {name} index")));
            }
        } else if statement.starts_with("CREATE TABLE chunk_results (") {
            let sql: String = lookup
                .query_row(["chunk_results"], |r| r.get(0))
                .optional()?
                .ok_or_else(|| StateError::Schema("missing chunk_results table".into()))?;
            if canonical_sql(&sql) != canonical_sql(statement) {
                return Err(StateError::Schema("invalid chunk_results DDL".into()));
            }
        }
    }
    for (index, keys) in [
        (
            "benchmark_snapshots_lookup_idx",
            "repo/pr/head_sha/target_base_sha/scope/complete/captured_at/run_id",
        ),
        ("chunk_results_repo_created_idx", "repo/created_at"),
    ] {
        let actual: Option<String> = conn.query_row(
            "SELECT group_concat(name, '/') FROM (SELECT name FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno)",
            [index], |row| row.get(0),
        )?;
        if actual.as_deref() != Some(keys) {
            return Err(StateError::Schema(format!("invalid {index} index")));
        }
    }
    if !conn.prepare("SELECT 1 FROM pragma_index_list('chunk_results') WHERE name='chunk_results_repo_created_idx' AND [unique]=0 AND partial=0")?.exists([])? {
        return Err(StateError::Schema("invalid chunk_results repo/created index".into()));
    }
    let gate: String = lookup.query_row(["gate_decisions"], |r| r.get(0))?;
    if !gate.contains("'decision'") {
        return Err(StateError::Schema("invalid gate_decisions DDL".into()));
    }
    Ok(())
}
