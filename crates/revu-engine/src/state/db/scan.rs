//! Repository-scoped scan state on the existing v32 schema.

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use revu_core::{
    control::has_ascii_control,
    state::{normalize_identity_path, normalize_repo},
};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use sha2::{Digest, Sha256};

use super::{
    StateDb,
    transactions::{TransactionError, provider_id, stamp},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScanLocation {
    pub path: String,
    pub blob: String,
    pub line: u64,
    pub end_line: Option<u64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScanFinding {
    pub fingerprint: String,
    pub original: ScanLocation,
    pub current: ScanLocation,
    pub rule_id: Option<String>,
    pub source: String,
    pub kind: String,
    pub severity: String,
    pub title: String,
    pub body: String,
    pub suggestion: Option<String>,
    pub confidence: f64,
    pub verdict: String,
    pub owner: Option<String>,
    pub owner_source: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScanIssueLink {
    pub number: Option<i64>,
    pub url: Option<String>,
    pub state: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScanFindingStatus {
    Open,
    Fixed,
}

impl ScanFindingStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Fixed => "fixed",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScanFindingRow {
    pub id: String,
    pub repo: String,
    pub first_run_id: String,
    pub last_run_id: String,
    pub first_seen_head: String,
    pub last_seen_head: String,
    pub finding: ScanFinding,
    pub status: ScanFindingStatus,
    pub issue: ScanIssueLink,
    pub created_at: String,
    pub updated_at: String,
    pub fixed_at: Option<String>,
}

pub struct ScanWritePlan<'a> {
    pub repo: &'a str,
    pub owner: &'a str,
    pub head: &'a str,
    pub run_id: &'a str,
    pub now: &'a str,
    pub fixed: &'a [String],
    pub upserts: &'a [ScanFinding],
}

#[derive(Debug, PartialEq, Eq)]
pub struct ScanWriteResult {
    pub fixed: usize,
    pub upserted: usize,
}

type Result<T> = std::result::Result<T, TransactionError>;

impl StateDb {
    pub fn acquire_scan_lease(
        &self,
        repo: &str,
        owner: &str,
        head: &str,
        now: &str,
        ttl_ms: i64,
    ) -> Result<bool> {
        if !(1..=604_800_000).contains(&ttl_ms) {
            return Err(invalid("invalid scan lease TTL"));
        }
        let now = stamp(Some(now))?;
        let stale = DateTime::parse_from_rfc3339(&now)
            .ok()
            .and_then(|t| t.checked_sub_signed(Duration::milliseconds(ttl_ms)))
            .ok_or_else(|| invalid("invalid scan lease timestamp"))?
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        Ok(self.conn.execute(
            "INSERT INTO scan_leases(repo, owner, head_sha, claimed_at, renewed_at) VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(repo) DO UPDATE SET owner = excluded.owner, head_sha = excluded.head_sha,
             claimed_at = CASE WHEN scan_leases.owner = excluded.owner THEN scan_leases.claimed_at ELSE excluded.claimed_at END,
             renewed_at = excluded.renewed_at WHERE scan_leases.owner = excluded.owner OR scan_leases.renewed_at <= ?5",
            params![repo_key(repo)?, provider_id(owner, "scan lease owner")?, hex_id(head)?, now, stale],
        )? == 1)
    }

    pub fn has_scan_lease(&self, repo: &str, owner: &str, head: &str) -> Result<bool> {
        has_lease(
            &self.conn,
            &repo_key(repo)?,
            provider_id(owner, "scan lease owner")?,
            &hex_id(head)?,
        )
    }

    pub fn renew_scan_lease(&self, repo: &str, owner: &str, head: &str, now: &str) -> Result<bool> {
        Ok(self.conn.execute(
            "UPDATE scan_leases SET renewed_at = ?1 WHERE repo = ?2 AND owner = ?3 AND head_sha = ?4",
            params![stamp(Some(now))?, repo_key(repo)?, provider_id(owner, "scan lease owner")?, hex_id(head)?],
        )? == 1)
    }

    pub fn release_scan_lease(&self, repo: &str, owner: &str, head: &str) -> Result<bool> {
        Ok(self.conn.execute(
            "DELETE FROM scan_leases WHERE repo = ?1 AND owner = ?2 AND head_sha = ?3",
            params![
                repo_key(repo)?,
                provider_id(owner, "scan lease owner")?,
                hex_id(head)?
            ],
        )? == 1)
    }

    pub fn get_scan_finding(
        &self,
        repo: &str,
        fingerprint: &str,
    ) -> Result<Option<ScanFindingRow>> {
        Ok(self
            .conn
            .query_row(
                "SELECT * FROM scan_findings WHERE repo = ?1 AND fingerprint = ?2",
                params![repo_key(repo)?, hex_id(fingerprint)?],
                read_row,
            )
            .optional()?)
    }

    pub fn list_scan_findings(
        &self,
        repo: &str,
        status: Option<ScanFindingStatus>,
    ) -> Result<Vec<ScanFindingRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT * FROM scan_findings WHERE repo = ?1 AND (?2 IS NULL OR status = ?2)
             ORDER BY current_path, current_line, fingerprint",
        )?;
        Ok(stmt
            .query_map(
                params![repo_key(repo)?, status.map(ScanFindingStatus::as_str)],
                read_row,
            )?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Materialize only the bounded, current-scope issue candidates.
    pub(crate) fn list_active_scan_issues(
        &self,
        repo: &str,
        files: &str,
        limit: u32,
    ) -> Result<Vec<ScanFindingRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT * FROM scan_findings WHERE repo = ?1 AND status = 'open'
             AND current_path IN (SELECT value FROM json_each(?2))
             ORDER BY fingerprint LIMIT ?3",
        )?;
        Ok(stmt
            .query_map(params![repo_key(repo)?, files, limit], read_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn list_fixed_scan_findings_with_open_issues(
        &self,
        repo: &str,
        limit: u32,
    ) -> Result<Vec<ScanFindingRow>> {
        if !(1..=100).contains(&limit) {
            return Err(invalid("invalid scan fixed issue limit"));
        }
        let mut stmt = self.conn.prepare(
            "SELECT * FROM scan_findings WHERE repo = ?1 AND status = 'fixed' AND issue_number IS NOT NULL
             AND issue_state = 'open' ORDER BY fingerprint LIMIT ?2",
        )?;
        Ok(stmt
            .query_map(params![repo_key(repo)?, limit], read_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn update_scan_finding_issue(
        &self,
        repo: &str,
        fingerprint: &str,
        link: &ScanIssueLink,
        now: &str,
    ) -> Result<bool> {
        self.set_scan_finding_issue(repo, fingerprint, link, now, None)
    }

    pub(crate) fn link_leased_scan_issue(
        &self,
        repo: &str,
        fingerprint: &str,
        link: &ScanIssueLink,
        now: &str,
        owner: &str,
        head: &str,
    ) -> Result<bool> {
        self.set_scan_finding_issue(repo, fingerprint, link, now, Some((owner, head)))
    }

    fn set_scan_finding_issue(
        &self,
        repo: &str,
        fingerprint: &str,
        link: &ScanIssueLink,
        now: &str,
        lease: Option<(&str, &str)>,
    ) -> Result<bool> {
        if link
            .number
            .is_some_and(|n| !(1..=9_007_199_254_740_991).contains(&n))
        {
            return Err(invalid("invalid issue number"));
        }
        if let Some(value) = &link.url {
            bounded_text(value, 2048, "issue URL")?;
            let parsed = url::Url::parse(value).map_err(|_| invalid("invalid issue URL"))?;
            if !matches!(parsed.scheme(), "http" | "https")
                || !parsed.has_host()
                || !parsed.username().is_empty()
                || parsed.password().is_some()
            {
                return Err(invalid("invalid issue URL"));
            }
        }
        if let Some(state) = &link.state {
            bounded_text(state, 64, "issue state")?;
        }
        let (owner, head) = match lease {
            Some((owner, head)) => (
                Some(provider_id(owner, "scan lease owner")?),
                Some(hex_id(head)?),
            ),
            None => (None, None),
        };
        Ok(self.conn.execute(
            "UPDATE scan_findings SET issue_number = ?1, issue_url = ?2, issue_state = ?3, updated_at = ?4
             WHERE repo = ?5 AND fingerprint = ?6 AND (?7 IS NULL OR EXISTS (
                SELECT 1 FROM scan_leases WHERE repo = ?5 AND owner = ?7 AND head_sha = ?8
             ))",
            params![link.number, link.url, link.state, stamp(Some(now))?, repo_key(repo)?, hex_id(fingerprint)?, owner, head],
        )? == 1)
    }

    pub fn apply_scan_write_plan(&self, plan: &ScanWritePlan<'_>) -> Result<ScanWriteResult> {
        let repo = repo_key(plan.repo)?;
        let head = hex_id(plan.head)?;
        let now = stamp(Some(plan.now))?;
        let owner = provider_id(plan.owner, "scan lease owner")?;
        let run = provider_id(plan.run_id, "run id")?;
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        if !has_lease(&tx, &repo, owner, &head)? {
            return Err(invalid("scan lease lost; scan state not persisted"));
        }
        let mut fixed = 0;
        for fingerprint in plan.fixed {
            let fingerprint = hex_id(fingerprint)?;
            let old: Option<String> = tx
                .query_row(
                    "SELECT status FROM scan_findings WHERE repo = ?1 AND fingerprint = ?2",
                    params![repo, fingerprint],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(old) = old {
                fixed += usize::from(old != "fixed");
                tx.execute(
                    "UPDATE scan_findings SET last_run_id = ?1, last_seen_head = ?2, status = 'fixed',
                     fixed_at = COALESCE(fixed_at, ?3), updated_at = ?3 WHERE repo = ?4 AND fingerprint = ?5",
                    params![run, head, now, repo, fingerprint],
                )?;
            }
        }
        for finding in plan.upserts {
            upsert(&tx, &repo, run, &head, &now, finding)?;
        }
        tx.commit()?;
        Ok(ScanWriteResult {
            fixed,
            upserted: plan.upserts.len(),
        })
    }
}

fn has_lease(conn: &Connection, repo: &str, owner: &str, head: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM scan_leases WHERE repo = ?1 AND owner = ?2 AND head_sha = ?3",
            params![repo, owner, head],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

fn upsert(
    conn: &Connection,
    repo: &str,
    run: &str,
    head: &str,
    now: &str,
    finding: &ScanFinding,
) -> Result<()> {
    validate_finding(finding)?;
    let fingerprint = hex_id(&finding.fingerprint)?;
    let id = format!("{:x}", Sha256::digest(format!("{repo}\0{fingerprint}")));
    let original = &finding.original;
    let current = &finding.current;
    conn.execute(
        "INSERT INTO scan_findings(id, repo, fingerprint, first_run_id, last_run_id, first_seen_head,
          last_seen_head, original_path, original_blob, original_line, original_end_line, current_path,
          current_blob, current_line, current_end_line, rule_id, source, kind, severity, title, body,
          suggestion, confidence, verdict, owner, owner_source, status, created_at, updated_at, fixed_at)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
          ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, 'open', ?25, ?25, NULL)
         ON CONFLICT(repo, fingerprint) DO UPDATE SET last_run_id = excluded.last_run_id, last_seen_head = excluded.last_seen_head,
          current_path = excluded.current_path, current_blob = excluded.current_blob, current_line = excluded.current_line,
          current_end_line = excluded.current_end_line, rule_id = excluded.rule_id, source = excluded.source,
          kind = excluded.kind, severity = excluded.severity, title = excluded.title, body = excluded.body,
          suggestion = excluded.suggestion, confidence = excluded.confidence, verdict = excluded.verdict,
          owner = excluded.owner, owner_source = excluded.owner_source, status = 'open', updated_at = excluded.updated_at, fixed_at = NULL",
        params![id, repo, fingerprint, run, head,
            normalize_path(&original.path)?, hex_id(&original.blob)?, original.line, original.end_line,
            normalize_path(&current.path)?, hex_id(&current.blob)?, current.line, current.end_line,
            finding.rule_id, finding.source, finding.kind, finding.severity, finding.title, finding.body,
            finding.suggestion, finding.confidence, finding.verdict, finding.owner, finding.owner_source, now],
    )?;
    Ok(())
}

fn read_row(row: &Row<'_>) -> rusqlite::Result<ScanFindingRow> {
    let status = match row.get_ref("status")?.as_str()? {
        "open" => ScanFindingStatus::Open,
        "fixed" => ScanFindingStatus::Fixed,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(ScanFindingRow {
        id: row.get("id")?,
        repo: row.get("repo")?,
        first_run_id: row.get("first_run_id")?,
        last_run_id: row.get("last_run_id")?,
        first_seen_head: row.get("first_seen_head")?,
        last_seen_head: row.get("last_seen_head")?,
        finding: ScanFinding {
            fingerprint: row.get("fingerprint")?,
            original: ScanLocation {
                path: row.get("original_path")?,
                blob: row.get("original_blob")?,
                line: row.get("original_line")?,
                end_line: row.get("original_end_line")?,
            },
            current: ScanLocation {
                path: row.get("current_path")?,
                blob: row.get("current_blob")?,
                line: row.get("current_line")?,
                end_line: row.get("current_end_line")?,
            },
            rule_id: row.get("rule_id")?,
            source: row.get("source")?,
            kind: row.get("kind")?,
            severity: row.get("severity")?,
            title: row.get("title")?,
            body: row.get("body")?,
            suggestion: row.get("suggestion")?,
            confidence: row.get("confidence")?,
            verdict: row.get("verdict")?,
            owner: row.get("owner")?,
            owner_source: row.get("owner_source")?,
        },
        status,
        issue: ScanIssueLink {
            number: row.get("issue_number")?,
            url: row.get("issue_url")?,
            state: row.get("issue_state")?,
        },
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        fixed_at: row.get("fixed_at")?,
    })
}

fn validate_finding(finding: &ScanFinding) -> Result<()> {
    for location in [&finding.original, &finding.current] {
        const MAX_LINE: u64 = 9_007_199_254_740_991;
        if !(1..=MAX_LINE).contains(&location.line)
            || location
                .end_line
                .is_some_and(|n| !(location.line..=MAX_LINE).contains(&n))
        {
            return Err(invalid("invalid finding line range"));
        }
    }
    bounded_text(&finding.title, 1024, "finding title")?;
    if let Some(rule) = &finding.rule_id {
        bounded_text(rule, 1024, "rule id")?;
    }
    if let Some(owner) = &finding.owner {
        bounded_text(owner, 255, "scan owner")?;
    }
    if (finding.owner_source == "none") != finding.owner.is_none()
        || !matches!(
            finding.owner_source.as_str(),
            "codeowners" | "blame" | "fallback" | "none"
        )
    {
        return Err(invalid("invalid scan owner"));
    }
    if !matches!(
        finding.severity.as_str(),
        "critical" | "high" | "medium" | "low"
    ) || !matches!(
        finding.kind.as_str(),
        "bug" | "rule-violation" | "test-gap" | "security" | "lint"
    ) || !matches!(
        finding.source.as_str(),
        "static" | "risk" | "correctness" | "guidelines" | "security" | "maintainability"
    ) || !matches!(
        finding.verdict.as_str(),
        "real" | "false" | "unsure" | "n/a"
    ) || !(0.0..=1.0).contains(&finding.confidence)
    {
        return Err(invalid("invalid scan finding details"));
    }
    for text in std::iter::once(&finding.body).chain(finding.suggestion.iter()) {
        if text.is_empty()
            || text.encode_utf16().count() > 100_000
            || text
                .bytes()
                .any(|byte| matches!(byte, 0..=8 | 11..=12 | 14..=31 | 127))
        {
            return Err(invalid("invalid finding body"));
        }
    }
    Ok(())
}

fn normalize_path(value: &str) -> Result<String> {
    normalize_identity_path(value).map_err(|error| invalid(error.to_string()))
}

fn repo_key(value: &str) -> Result<String> {
    normalize_repo(value).map_err(|error| invalid(error.to_string()))
}

fn hex_id(value: &str) -> Result<String> {
    if !matches!(value.len(), 40 | 64) || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid("invalid scan object ID or fingerprint"));
    }
    Ok(value.to_ascii_lowercase())
}

fn bounded_text(value: &str, limit: usize, name: &str) -> Result<()> {
    if value.is_empty() || value.encode_utf16().count() > limit || has_ascii_control(value) {
        return Err(invalid(format!("invalid {name}")));
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> TransactionError {
    TransactionError::Invalid(message.into())
}
