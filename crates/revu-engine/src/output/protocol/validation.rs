use revu_core::{
    control::{has_ascii_control, has_control, has_unsafe_text_control},
    cost::{validate_cost_components, validate_stage_costs},
    provenance::{
        is_safe_endpoint_alias, is_safe_non_negative_integer, validate_reviewer_task_provenance,
    },
    types::is_cache_failure,
};
use serde_json::Value;

use super::{EventKind, ProtocolError, Result};
use crate::output::documentation::validate_documentation_output;

fn require(ok: bool, field: &'static str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(ProtocolError::Invalid(field))
    }
}

fn count(value: &Value) -> bool {
    is_safe_non_negative_integer(value)
}

fn integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.fract() == 0.0)
}

fn nonnegative(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
}

fn at_least_one(value: &Value) -> bool {
    integer(value) && value.as_f64().is_some_and(|n| n >= 1.0)
}

fn one_of(value: &Value, allowed: &[&str]) -> bool {
    value.as_str().is_some_and(|v| allowed.contains(&v))
}

fn optional(value: &Value, key: &str, check: impl FnOnce(&Value) -> bool) -> bool {
    value.get(key).is_none_or(check)
}

fn counts(value: &Value, keys: &[&str]) -> bool {
    keys.iter().all(|k| count(&value[*k]))
}

fn flags(value: &Value, keys: &[&str]) -> bool {
    keys.iter().all(|k| optional(value, k, Value::is_boolean))
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub(super) fn identifier(s: &str) -> bool {
    !s.is_empty() && utf16_len(s) <= 255 && !has_ascii_control(s)
}

fn safe_text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !has_unsafe_text_control(s))
}

fn ordered(a: &Value, b: &Value) -> bool {
    a.as_f64().zip(b.as_f64()).is_some_and(|(a, b)| a <= b)
}

fn pair(obj: &Value, a: &str, b: &str) -> bool {
    match (obj.get(a), obj.get(b)) {
        (None, None) => true,
        (Some(a), Some(b)) => count(a) && count(b) && ordered(a, b),
        _ => false,
    }
}

fn task_counts(value: &Value) -> bool {
    value.as_object().is_some_and(|v| v.len() == 4)
        && counts(value, &["planned", "completed", "successful", "failed"])
        && value["successful"].as_f64().unwrap() + value["failed"].as_f64().unwrap()
            <= value["completed"].as_f64().unwrap()
        && ordered(&value["completed"], &value["planned"])
}

fn usage(value: &Value) -> bool {
    counts(
        value,
        &[
            "input",
            "cache_read",
            "cache_write",
            "output",
            "reasoning",
            "turns",
        ],
    ) && optional(value, "first_turn_cache_read", count)
}

fn costs(value: &Value) -> Result<()> {
    require(
        validate_cost_components(value.get("cost_components")).is_ok(),
        "cost_components",
    )?;
    require(
        validate_stage_costs(value.get("stage_attempts")).is_ok(),
        "stage_attempts",
    )?;
    require(optional(value, "usage", usage), "usage")?;
    require(
        optional(value, "cost_usd", |v| v.is_null() || nonnegative(v))
            && flags(value, &["cost_complete"]),
        "cost",
    )
}

fn effort(value: &Value) -> Result<()> {
    require(
        optional(value, "effective_effort", |v| {
            one_of(v, &["low", "medium", "high"])
        }) && flags(
            value,
            &[
                "variant_ignored",
                "variant_downgraded",
                "timed_out",
                "finalized_after_cap",
            ],
        ),
        "effort",
    )?;
    require(
        validate_reviewer_task_provenance(value.get("provenance")).is_ok(),
        "provenance",
    )
}

fn static_checks(value: &Value) -> bool {
    value.as_array().is_some_and(|checks| {
        checks.len() <= 100
            && checks.iter().all(|check| {
                check.as_object().is_some_and(|v| {
                    v.keys()
                        .all(|k| matches!(k.as_str(), "tool" | "status" | "detail" | "findings_n"))
                }) && check["tool"]
                    .as_str()
                    .is_some_and(|s| (1..=100).contains(&utf16_len(s)))
                    && one_of(&check["status"], &["ok", "skipped", "pending", "failed"])
                    && optional(check, "detail", |v| {
                        v.as_str().is_some_and(|s| utf16_len(s) <= 500)
                    })
                    && count(&check["findings_n"])
            })
    }) && serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= 65_536)
}

fn approval(value: &Value) -> bool {
    let mode = value["mode"].as_str();
    let reason = value["reason"].as_str();
    let blocking = &value["blocking"];
    count(blocking)
        && match value["decision"].as_str() {
            Some("would_approve") => {
                mode == Some("shadow")
                    && reason == Some("no_blocking_findings")
                    && blocking.as_f64() == Some(0.0)
            }
            Some("live_blocked") => mode == Some("live") && reason == Some("live_unsupported"),
            Some("not_eligible") => {
                mode == Some("shadow")
                    && match reason {
                        Some("blocking_findings") => blocking.as_f64().is_some_and(|n| n > 0.0),
                        Some("run_partial" | "run_refused" | "run_aborted" | "run_failed") => true,
                        _ => false,
                    }
            }
            _ => false,
        }
}

fn cache(value: &Value) -> bool {
    let valid_map = |v: &Value| {
        v.as_object().is_some_and(|o| {
            o.len() <= 64
                && o.iter()
                    .all(|(k, v)| (1..=200).contains(&utf16_len(k)) && count(v))
        })
    };
    value.is_null()
        || (one_of(
            &value["status"],
            &[
                "off",
                "active",
                "write_skipped",
                "written",
                "partial",
                "skipped",
            ],
        ) && optional(value, "failure", is_cache_failure)
            && value
                .get("reason")
                .is_some_and(|v| v.is_null() || v.is_string())
            && pair(value, "reused", "total")
            && value.get("reused").is_some()
            && optional(value, "written", count)
            && optional(value, "rejected", count)
            && optional(value, "miss_components", valid_map)
            && optional(value, "rejections", valid_map))
}

fn duplicate_check(d: &Value) -> bool {
    d["enabled"].is_boolean()
        && one_of(
            &d["status"],
            &[
                "disabled",
                "not-needed",
                "skipped",
                "complete",
                "incomplete",
            ],
        )
        && counts(
            d,
            &[
                "selected_pairs",
                "omitted_pairs",
                "requests",
                "same",
                "different",
                "unsure",
                "merged",
            ],
        )
        && optional(d, "candidate_pairs", count)
        && optional(d, "reasons", |v| {
            v.as_array().is_some_and(|r| {
                r.len() <= 4
                    && r.iter()
                        .all(|s| s.as_str().is_some_and(|s| utf16_len(s) <= 200))
            })
        })
        && d["selected_pairs"].as_f64().unwrap() <= 20.0
        && d["requests"].as_f64().unwrap() <= 4.0
}

fn completed_stats(s: &Value) -> Result<()> {
    require(s.is_object() && count(&s["findings_n"]), "stats")?;
    costs(s)?;
    require(
        optional(s, "cost_estimated_usd", |v| {
            s["cost_complete"] == false && v.as_f64().is_some_and(|n| n.is_finite() && n > 0.0)
        }),
        "cost_estimated_usd",
    )?;
    require(optional(s, "task_counts", task_counts), "task_counts")?;
    require(optional(s, "static_checks", static_checks), "static_checks")?;
    require(optional(s, "approval", approval), "approval")?;
    require(
        optional(s, "refusal", |v| {
            counts(v, &["planned", "max"])
                && optional(v, "reason", |v| one_of(v, &["cost", "size"]))
        }),
        "refusal",
    )?;
    require(optional(s, "cache", cache), "cache")?;
    require(
        pair(s, "tasks_reused", "tasks_total")
            && pair(s, "prefix_cache_hits", "prefix_cache_measured"),
        "cache counts",
    )?;
    require(
        optional(s, "invalid_verifier_locations", |v| {
            counts(v, &["line_beyond_eof", "end_line_beyond_eof"])
        }),
        "invalid_verifier_locations",
    )?;
    require(
        optional(s, "duplicate_check", duplicate_check),
        "duplicate_check",
    )?;
    require(
        ["unsure_downgraded", "timed_out", "finalized_after_cap"]
            .iter()
            .all(|k| optional(s, k, count)),
        "stats counts",
    )?;
    if let Some(instances) = s.get("instances") {
        for instance in instances
            .as_array()
            .ok_or(ProtocolError::Invalid("instances"))?
        {
            effort(instance)?;
            require(
                instance.is_object()
                    && optional(instance, "billing", |v| one_of(v, &["api", "subscription"]))
                    && optional(instance, "fallback_from", |v| {
                        v.as_str().is_some_and(is_safe_endpoint_alias)
                    }),
                "instance billing",
            )?;
        }
    }
    Ok(())
}

fn coverage(value: &Value) -> Result<()> {
    require(optional(value, "reviewed_files", count), "reviewed_files")?;
    require(flags(value, &["nothing_reviewed"]), "nothing_reviewed")
}

fn documentation(value: &Value) -> Result<()> {
    require(
        validate_documentation_output(value).is_ok(),
        "documentation",
    )
}

fn plan(value: &Value) -> bool {
    counts(value, &["chunks", "review_runs"])
        && value["reviewers"]
            .as_array()
            .is_some_and(|v| v.iter().all(Value::is_string))
        && value["samples"]
            .as_object()
            .is_some_and(|v| v.values().all(count))
}

fn mode(value: &Value) -> bool {
    one_of(
        value,
        &["pr", "branch", "staged", "commit", "changes", "scan"],
    )
}

fn object_with_keys(value: &Value, allowed: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| allowed.contains(&key.as_str())))
}

fn finding(value: &Value) -> bool {
    const STRINGS: &[&str] = &["id", "file", "title", "body"];
    // TypeScript also emits these two optional fields; the checked-in schema
    // predates them (see the captured final JSON fixture).
    const OPTIONAL_STRINGS: &[&str] = &[
        "rule_id",
        "suggestion",
        "suggestion_base",
        "fingerprint",
        "custom_agent_name",
        "verifier_reason",
    ];
    let Some(fields) = value.as_object() else {
        return false;
    };
    STRINGS.iter().all(|k| value[*k].is_string())
        && OPTIONAL_STRINGS
            .iter()
            .all(|k| optional(value, k, Value::is_string))
        && one_of(
            &value["source"],
            &[
                "static",
                "risk",
                "correctness",
                "guidelines",
                "security",
                "maintainability",
            ],
        )
        && one_of(
            &value["kind"],
            &["bug", "rule-violation", "test-gap", "security", "lint"],
        )
        && one_of(&value["severity"], &["critical", "high", "medium", "low"])
        && one_of(&value["verdict"], &["real", "false", "unsure", "n/a"])
        && value["confidence"].is_number()
        && integer(&value["line"])
        && optional(value, "end_line", integer)
        && optional(value, "seen_in", |seen| {
            object_with_keys(seen, &["count", "total"])
                && integer(&seen["count"])
                && integer(&seen["total"])
        })
        && fields.keys().all(|key| {
            let key = key.as_str();
            STRINGS.contains(&key)
                || OPTIONAL_STRINGS.contains(&key)
                || matches!(
                    key,
                    "source"
                        | "kind"
                        | "severity"
                        | "verdict"
                        | "confidence"
                        | "line"
                        | "end_line"
                        | "seen_in"
                )
        })
}

fn final_run(run: &Value) -> bool {
    object_with_keys(run, &["id", "mode", "repo", "pr", "base_sha", "head_sha"])
        && run["id"].is_string()
        && mode(&run["mode"])
        && run["repo"].is_string()
        && optional(run, "pr", integer)
        && ["base_sha", "head_sha"]
            .iter()
            .all(|k| optional(run, k, Value::is_string))
}

pub(super) fn final_result(value: &Value) -> Result<()> {
    completed_stats(&value["stats"])?;
    coverage(value)?;
    require(
        optional(value, "status", |v| one_of(v, &["completed", "partial"])),
        "status",
    )?;
    require(
        object_with_keys(
            value,
            &[
                "run",
                "profile",
                "plan",
                "findings",
                "skipped",
                "stats",
                "exit_code",
                "reviewed_files",
                "nothing_reviewed",
                "status",
                "documentation",
            ],
        ) && final_run(&value["run"])
            && object_with_keys(&value["profile"], &["name", "reason"])
            && value["profile"]["name"].is_string()
            && value["profile"]["reason"].is_string()
            && plan(&value["plan"])
            && object_with_keys(
                &value["plan"],
                &["chunks", "reviewers", "samples", "review_runs"],
            )
            && value["findings"]
                .as_array()
                .is_some_and(|v| v.iter().all(finding))
            && value["skipped"]
                .as_object()
                .is_some_and(|v| v.values().all(integer))
            && integer(&value["exit_code"]),
        "final result",
    )?;
    if let Some(doc) = value.get("documentation") {
        documentation(doc)?;
    }
    Ok(())
}

fn ask(value: &Value) -> Result<()> {
    require(
        one_of(
            &value["status"],
            &["completed", "refused", "aborted", "failed"],
        ) && optional(value, "pr", at_least_one)
            && count(&value["dropped_citations"]),
        "ask status or counts",
    )?;
    require(
        safe_text(&value["answer"]) && value["answer"].as_str().unwrap().chars().count() <= 4_000,
        "ask answer",
    )?;
    require(
        usage(&value["usage"])
            && nonnegative(&value["cost_usd"])
            && ["uncited", "answer_truncated", "cost_complete"]
                .iter()
                .all(|k| value[*k].is_boolean())
            && flags(value, &["usage_detail_complete"])
            && matches!(value["exit_code"].as_i64(), Some(0 | 1 | 2 | 130)),
        "ask accounting",
    )?;
    require(
        ["repo", "model", "base_sha", "head_sha", "message"]
            .iter()
            .all(|k| optional(value, k, safe_text))
            && value["limitations"]
                .as_array()
                .is_some_and(|v| v.iter().all(safe_text)),
        "ask text",
    )?;
    require(
        value["citations"].as_array().is_some_and(|v| {
            v.iter().all(|c| {
                c["path"]
                    .as_str()
                    .is_some_and(|p| !p.is_empty() && !has_control(p))
                    && at_least_one(&c["line"])
                    && optional(c, "end_line", |end| {
                        integer(end) && ordered(&c["line"], end)
                    })
                    && optional(c, "quote", safe_text)
            })
        }),
        "ask citations",
    )
}

fn failure(f: &Value) -> bool {
    let Some(obj) = f.as_object() else {
        return false;
    };
    let keys = [
        "stage",
        "task_id",
        "model",
        "fatal_code",
        "transport_code",
        "http_status",
        "protocol_origin",
        "protocol_event",
        "reason_code",
        "validation_code",
        "validation_phase",
    ];
    let gate = f["stage"] == "gate";
    obj.keys().all(|k| keys.contains(&k.as_str()))
        && one_of(&f["stage"], &["gate", "review", "documentation", "verify"])
        && f["task_id"]
            .as_str()
            .and_then(|s| {
                if gate {
                    s.strip_prefix("gate:")
                } else {
                    Some(s)
                }
            })
            .is_some_and(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        && safe_text(&f["model"])
        && f["model"]
            .as_str()
            .is_some_and(|s| (1..=255).contains(&utf16_len(s)))
        && optional(f, "fatal_code", |v| {
            one_of(v, &["auth", "exhausted", "quota_uncertain", "policy"])
        })
        && optional(f, "reason_code", |v| {
            one_of(
                v,
                &[
                    "invalid_response",
                    "invalid_assessment",
                    "runner_error",
                    "timeout",
                    "aborted",
                    "incomplete_usage",
                ],
            )
        })
        && (f.get("validation_code").is_none() && f.get("validation_phase").is_none()
            || (f["stage"] == "documentation"
                && f["reason_code"] == "invalid_response"
                && one_of(
                    &f["validation_code"],
                    &[
                        "invalid_json",
                        "invalid_shape_or_count",
                        "invalid_candidate_ids",
                        "invalid_candidate_schema",
                        "unexpected_claims",
                        "invalid_claim_schema",
                        "duplicate_claim",
                    ],
                )
                && one_of(&f["validation_phase"], &["initial", "repair"])))
        && optional(f, "transport_code", |v| {
            one_of(
                v,
                &[
                    "auth",
                    "rate_limit",
                    "provider_transient",
                    "exhausted",
                    "quota_uncertain",
                    "network",
                    "redirect",
                    "size",
                    "protocol",
                    "policy",
                    "abort",
                    "http",
                ],
            )
        })
        && optional(f, "protocol_origin", |v| {
            f["transport_code"] == "protocol"
                && one_of(
                    v,
                    &[
                        "worker-start",
                        "worker-ipc",
                        "worker-bootstrap",
                        "sdk-import",
                        "request-conversion",
                        "response-envelope",
                        "sse-framing",
                        "sse-schema",
                        "sse-event-shape",
                        "sse-event-type",
                        "sse-post-terminal",
                        "sse-terminal-envelope",
                        "sse-response-shape",
                        "sse-delta",
                        "sse-item-shape",
                        "sse-part-shape",
                        "sse-call",
                        "sse-provider-error",
                        "usage-validation",
                        "sdk-event",
                        "sdk-message",
                        "native-response",
                        "lifecycle-request",
                    ],
                )
        })
        && optional(f, "protocol_event", |v| {
            f["protocol_origin"] == "sse-event-type"
                && one_of(
                    v,
                    &[
                        "response.custom_tool_call_input.delta",
                        "response.custom_tool_call_input.done",
                        "responsesapi.websocket_timing",
                        "response.*.delta",
                        "response.*",
                        "codex.*",
                        "other",
                        "missing",
                    ],
                )
        })
        && optional(f, "http_status", |v| {
            v.as_i64().is_some_and(|n| (100..=599).contains(&n))
                && f.get("transport_code").is_some()
        })
}

pub(super) fn event(kind: EventKind, v: &Value) -> Result<()> {
    use EventKind::*;
    require(
        v["ts"].is_string() && v["run_id"].as_str().is_some_and(identifier),
        "event envelope",
    )?;
    let numeric = [
        "duration_ms",
        "chunk",
        "sample",
        "findings_n",
        "completed",
        "total",
        "tokens_est",
        "cached_input_tokens",
        "remaining_est_ms",
        "attempt",
        "elapsed_ms",
        "turns",
    ];
    require(
        numeric.iter().all(|k| optional(v, k, count))
            && optional(v, "max_turns", |v| count(v) && at_least_one(v))
            && optional(v, "counts", |v| {
                v.as_object().is_some_and(|c| c.values().all(count))
            })
            && optional(v, "variant", |v| one_of(v, &["low", "medium", "high"]))
            && optional(v, "cache_run_id", |v| v.as_str().is_some_and(identifier)),
        "event fields",
    )?;
    match kind {
        RunStarted => require(
            mode(&v["mode"])
                && v["repo"].is_string()
                && v["profile"].is_string()
                && v["reason"].is_string()
                && plan(&v["plan"])
                && optional(v, "scope", |v| one_of(v, &["full", "incremental"]))
                && optional(v, "scope_reason", Value::is_string),
            "run.started",
        ),
        StageStarted | StageCompleted => require(v["stage"].is_string(), "stage"),
        TaskStarted | TaskFailed | TaskSkipped | TaskReused | TaskCompleted => {
            require(
                v["reviewer"].is_string() && counts(v, &["chunk", "sample"]),
                "task identity",
            )?;
            require(
                optional(v, "task_id", |v| v.as_str().is_some_and(identifier)),
                "task_id",
            )?;
            require(
                v.get("completed")
                    .zip(v.get("total"))
                    .is_none_or(|(a, b)| ordered(a, b)),
                "task progress",
            )?;
            if kind == TaskCompleted {
                require(
                    counts(
                        v,
                        &[
                            "duration_ms",
                            "findings_n",
                            "completed",
                            "total",
                            "remaining_est_ms",
                        ],
                    ) && flags(v, &["reused", "failed", "usage_detail_complete"]),
                    "task.completed",
                )?;
                require(
                    optional(v, "failure", |f| {
                        failure(f)
                            && v["failed"] == true
                            && v["task_id"] == f["task_id"]
                            && v["model"] == f["model"]
                            && (f["stage"] != "gate" || v["classification"] == "gate")
                            && (f["stage"] != "verify" || v["reviewer"] == "verifier")
                    }),
                    "inconsistent task failure",
                )?;
                effort(v)?;
                costs(v)?;
            }
            Ok(())
        }
        FindingAdded => require(finding(&v["finding"]), "finding"),
        Retry => require(
            v["reviewer"].is_string() && count(&v["attempt"]) && v["reason"].is_string(),
            "retry",
        ),
        Heartbeat => require(
            optional(v, "task_id", |v| v.as_str().is_some_and(identifier)),
            "heartbeat task_id",
        ),
        DocumentationUpdated => documentation(&v["documentation"]),
        RunSkipped => require(v["reason"].is_string(), "run.skipped"),
        RunCompleted => {
            completed_stats(&v["stats"])?;
            coverage(v)?;
            require(
                integer(&v["exit_code"])
                    && optional(v, "status", |v| one_of(v, &["completed", "partial"])),
                "run.completed",
            )
        }
        RunFailed => {
            completed_stats(&v["stats"])?;
            require(
                v["error"].is_string()
                    && optional(v, "status", |v| one_of(v, &["failed", "aborted"]))
                    && (v["status"] != "aborted" || v["stats"].get("task_counts").is_some())
                    && optional(v, "failure", failure),
                "run.failed",
            )
        }
        AskCompleted => ask(v),
    }
}
