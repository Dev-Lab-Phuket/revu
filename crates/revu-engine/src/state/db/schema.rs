use super::StateError;
use rusqlite::Connection;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub(super) const FRESH: &str = include_str!("schema/fresh.sql");

#[derive(Deserialize)]
struct Column {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    notnull: i64,
    dflt_value: Option<String>,
    pk: i64,
}

pub(super) fn verify(conn: &Connection) -> Result<(), StateError> {
    static EXPECTED: OnceLock<BTreeMap<String, Vec<Column>>> = OnceLock::new();
    let expected = EXPECTED.get_or_init(|| {
        serde_json::from_str(include_str!("schema/columns.json"))
            .expect("checked-in schema manifest is valid")
    });
    let mut columns =
        conn.prepare("SELECT name, type, [notnull], dflt_value, pk FROM pragma_table_info(?)")?;
    for (table, required) in expected {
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
    verify_special_objects(conn)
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

fn verify_special_objects(conn: &Connection) -> Result<(), StateError> {
    use rusqlite::OptionalExtension;
    let mut lookup = conn.prepare("SELECT sql FROM sqlite_schema WHERE type=? AND name=?")?;
    for statement in FRESH.split(';').map(str::trim) {
        let (kind, prefix, rest) = if let Some(rest) = statement.strip_prefix("CREATE INDEX ") {
            ("index", "CREATE INDEX ", rest)
        } else if let Some(rest) = statement.strip_prefix("CREATE UNIQUE INDEX ") {
            ("index", "CREATE UNIQUE INDEX ", rest)
        } else if let Some(rest) = statement.strip_prefix("CREATE TABLE chunk_results") {
            ("table", "CREATE TABLE ", rest)
        } else {
            continue;
        };
        let (name, expected) = if kind == "table" {
            ("chunk_results", format!("{prefix}chunk_results{rest}"))
        } else {
            (
                rest.split_whitespace().next().expect("index name"),
                statement.to_owned(),
            )
        };
        let sql = lookup
            .query_row([kind, name], |r| r.get::<_, String>(0))
            .optional()?;
        match sql {
            None => return Err(StateError::Schema(format!("missing {name} {kind}"))),
            Some(sql) if canonical_sql(&sql) == canonical_sql(&expected) => (),
            Some(_) => return Err(StateError::Schema(format!("invalid {name} {kind} DDL"))),
        }
    }
    let gate: String = lookup.query_row(["table", "gate_decisions"], |r| r.get(0))?;
    if !gate.contains("'decision'") {
        return Err(StateError::Schema("invalid gate_decisions DDL".into()));
    }
    Ok(())
}
