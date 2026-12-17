use std::{fs, path::Path, process::Output, sync::LazyLock};

use anyhow::{Context, Result, ensure};
use regex::Regex;
use revu_core::config::parse_config;
use revu_engine::{
    input::{
        pack::prompt_digest,
        selection::{SelectionOptions, effective_review_ignore},
    },
    runner::{contracts::Runner, direct::create_runner},
    stages::gate::{gate_prompt_hash, gate_task_id},
    state::{StateDb, db::stages::GateVerdictMemoKey},
    tools::policy::{ToolPolicy, Worktree},
};
use serde_json::{Value, json};

use super::{Case, events, is_v4_uuid};

pub(super) struct Normalizer<'a> {
    pub home: &'a Path,
    pub repo: &'a Path,
    pub run_id: &'a str,
}

impl Normalizer<'_> {
    fn paths(&self, text: &str) -> String {
        text.replace(self.repo.to_str().unwrap(), "<repo>")
            .replace(self.home.to_str().unwrap(), "<home>")
    }

    pub(super) fn text(&self, text: &str) -> String {
        static DURATION: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"("(?:elapsedMs|totalMs|durationMs|duration_ms|elapsed_ms|remaining_est_ms)":)-?\d+"#).unwrap()
        });
        static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"("(?:ts|generated_at)":")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"#)
                .unwrap()
        });
        static REPORT_NAME: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(\.md)").unwrap());
        let text = self
            .paths(text)
            .replace(
                &format!(" · run {}", &self.run_id[..8]),
                " · run <short-run-id>",
            )
            .replace(self.run_id, "<run-id>");
        let text = DURATION.replace_all(&text, "${1}0");
        let text = TIMESTAMP.replace_all(&text, "${1}<timestamp>");
        REPORT_NAME
            .replace_all(&text, "<timestamp>${1}")
            .into_owned()
    }

    pub(super) fn compare(
        &self,
        actual: &[Value],
        output: &Output,
        case: &Case,
        review_prompt: Option<&str>,
    ) -> Result<()> {
        ensure!(
            output.status.code() == Some(case.status),
            "{}: exit status {} (expected {})\n{}\n{}",
            case.name,
            output.status,
            case.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        ensure!(is_v4_uuid(self.run_id), "invalid run ID");
        let repo_key = actual[0]["repo"].as_str().context("missing repository")?;
        let mut stream = actual.to_vec();
        for event in &mut stream {
            assert_eq!(event["run_id"], self.run_id);
            if event["type"] == "finding.added" {
                normalize_uuid(&mut event["finding"]["id"]);
            }
            if event["type"] == "task.completed" && event["classification"] == "gate" {
                self.normalize_gate(event, repo_key)?;
            }
            if let Some(attempts) = event
                .pointer_mut("/provenance/attempts")
                .and_then(Value::as_array_mut)
            {
                for attempt in attempts {
                    normalize_uuid(&mut attempt["session_id"]);
                    let prompt = review_prompt.context("missing reviewer request")?;
                    assert_eq!(attempt["application_prompt"], prompt_digest_fields(prompt));
                    attempt["application_prompt"] = prompt_digest_fields(&self.paths(prompt));
                }
            }
        }
        let stream = stream
            .iter()
            .map(|event| serde_json::from_str(&self.text(&event.to_string())).map_err(Into::into))
            .collect::<Result<Vec<Value>>>()?;
        let expected = events(&case.stdout)?;
        let mut differences = Vec::new();
        for (index, (actual, expected)) in stream.iter().zip(&expected).enumerate() {
            diff(
                &format!("event[{index}] {}/{}", expected["type"], expected["stage"]),
                actual,
                expected,
                &mut differences,
            );
        }
        if stream.len() != expected.len() {
            differences.push(format!(
                "event count: Rust {}, TypeScript {}",
                stream.len(),
                expected.len()
            ));
        }
        let stderr = self.text(std::str::from_utf8(&output.stderr)?);
        if stderr != case.stderr {
            differences.push(format!(
                "stderr\nRust: {stderr:?}\nTypeScript: {:?}",
                case.stderr
            ));
        }
        let reports = self.repo.join(".revu/reports");
        let paths = if reports.exists() {
            fs::read_dir(reports)?.collect::<std::io::Result<Vec<_>>>()?
        } else {
            vec![]
        };
        if paths.len() != usize::from(!case.report.is_empty()) {
            differences.push(format!("unexpected report count: {}", paths.len()));
        }
        if let [path] = paths.as_slice() {
            let report = self.text(&fs::read_to_string(path.path())?);
            if report != case.report {
                differences.push(format!(
                    "report\nRust:\n{report}\nTypeScript:\n{}",
                    case.report
                ));
            }
        }
        for (file, expected) in [
            ("review-request", &case.review),
            ("sticky-request", &case.sticky),
        ] {
            let path = self.home.join(file);
            let actual = if path.exists() {
                self.text(&fs::read_to_string(path)?)
            } else {
                String::new()
            };
            if &actual != expected {
                differences.push(format!("{file}\nRust:\n{actual}\nTypeScript:\n{expected}"));
            }
        }
        ensure!(
            differences.is_empty(),
            "{}:\n{}",
            case.name,
            differences.join("\n")
        );
        Ok(())
    }

    fn normalize_gate(&self, event: &mut Value, repo: &str) -> Result<()> {
        let model = event["model"].as_str().context("missing gate model")?;
        let db = StateDb::open(self.home.join("state.db"))?;
        let mut query = db.connection().prepare(
            "SELECT path, blob_id, diff_hash, prompt_hash FROM gate_verdicts ORDER BY path",
        )?;
        let keys = query
            .query_map([], |row| {
                Ok(GateVerdictMemoKey {
                    repo: repo.into(),
                    model: model.into(),
                    path: row.get(0)?,
                    blob_id: row.get(1)?,
                    diff_hash: row.get(2)?,
                    prompt_hash: row.get(3)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let [key] = keys.as_slice() else {
            anyhow::bail!("expected a single gate batch with one file")
        };
        assert_eq!(
            event["task_id"],
            gate_task_id(repo, model, Some(&key.prompt_hash), 0, &keys)
        );
        let config_path = self.home.join(if repo == "owner/repo" {
            "team/stages.toml"
        } else {
            "team/fixture.toml"
        });
        let text = fs::read_to_string(config_path)?;
        let config = parse_config(&text, Some(self.home), self.repo)?;
        let signature = |config: &revu_core::config::Config| -> Result<String> {
            let ignore = if repo == "owner/repo" {
                ToolPolicy::from_config(config)
            } else {
                ToolPolicy::new(&effective_review_ignore(&SelectionOptions::default()), None)
            };
            let mut runner = create_runner(
                config,
                Worktree::bind(self.repo)?,
                ignore,
                None,
                Box::new(|_| None),
            )?;
            runner.freeze_routes(&[model])?;
            runner
                .signature(model, "gate")
                .context("fixture gate signature unavailable")
        };
        let prompt = include_str!("../../../../prompts/gate.md");
        assert_eq!(
            key.prompt_hash,
            gate_prompt_hash(prompt, &signature(&config)?)
        );
        let endpoint = config["engine"]["direct"]["endpoints"]["fixture"]["base_url"]
            .as_str()
            .context("fixture endpoint")?;
        let stable = parse_config(
            &text.replace(endpoint, "http://127.0.0.1:1/v1"),
            Some(self.home),
            self.repo,
        )?;
        let stable_hash = gate_prompt_hash(prompt, &signature(&stable)?);
        event["task_id"] = json!(gate_task_id(repo, model, Some(&stable_hash), 0, &keys));
        Ok(())
    }
}

fn normalize_uuid(value: &mut Value) {
    assert!(
        value.as_str().is_some_and(is_v4_uuid),
        "invalid UUID: {value}"
    );
    *value = json!("<uuid>");
}

fn prompt_digest_fields(prompt: &str) -> Value {
    json!({"bytes": prompt.len(), "sha256": prompt_digest([prompt])})
}

fn equivalent_number(actual: &Value, expected: &Value) -> bool {
    // JSON has one numeric type: serde distinguishes 0 from 0.0, while the
    // TypeScript emitter serializes either as 0. Do not round large integers.
    let (Some(actual), Some(expected)) = (actual.as_number(), expected.as_number()) else {
        return false;
    };
    let (integer, decimal) = match (actual.is_f64(), expected.is_f64()) {
        (false, true) => (actual, expected),
        (true, false) => (expected, actual),
        _ => return false,
    };
    integer.as_i64().is_some_and(|n| n.unsigned_abs() < 1 << 53)
        && integer.as_f64() == decimal.as_f64()
}

fn diff(path: &str, actual: &Value, expected: &Value, differences: &mut Vec<String>) {
    if actual == expected || equivalent_number(actual, expected) {
        return;
    }
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => {
            for (key, value) in actual {
                if let Some(other) = expected.get(key) {
                    diff(&format!("{path}.{key}"), value, other, differences);
                } else {
                    differences.push(format!("{path}.{key}: unexpected {value}"));
                }
            }
            for (key, value) in expected
                .iter()
                .filter(|(key, _)| !actual.contains_key(*key))
            {
                differences.push(format!("{path}.{key}: missing {value}"));
            }
        }
        (Value::Array(actual), Value::Array(expected)) if actual.len() == expected.len() => {
            for (index, (actual, expected)) in actual.iter().zip(expected).enumerate() {
                diff(&format!("{path}[{index}]"), actual, expected, differences);
            }
        }
        _ => differences.push(format!("{path}: Rust {actual}; TypeScript {expected}")),
    }
}
