use super::*;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct MissProposal(Value);

impl MissProposal {
    pub fn as_json(&self) -> &Value {
        &self.0
    }
    pub fn digest(&self) -> &str {
        self.0["digest"].as_str().expect("validated digest")
    }
    pub fn confirm(&self, confirmation: &str) -> Result<()> {
        confirm(self.digest(), confirmation)
    }

    pub fn record(&self, learning_id: Option<&str>, applied_at: &str) -> Result<String> {
        let value = serde_json::json!({"version": 1, "proposal": self, "learning_id": learning_id, "applied_at": applied_at});
        let serialized = format!("{}\n", revu_core::output::js_number::json_stringify(&value));
        check_size(serialized.len(), "miss record")?;
        Ok(serialized)
    }

    pub fn reservation(&self, reserved_at: &str) -> Result<String> {
        let value = serde_json::json!({"version": 1, "status": "pending", "proposal": self, "reserved_at": reserved_at});
        let serialized = pretty(&value)?;
        check_size(serialized.len(), "miss reservation")?;
        Ok(serialized)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum MissArchiveEntry {
    Record {
        proposal: MissProposal,
        learning_id: Option<String>,
        applied_at: String,
    },
    Pending {
        proposal: MissProposal,
        reserved_at: String,
    },
}

/// Validate committed or reserved archive contents before any recovery action.
pub fn parse_miss_archive_entry(value: Value) -> Result<MissArchiveEntry> {
    let pending = value.get("status").is_some();
    if pending {
        check_size(pretty(&value)?.len(), "miss reservation")?;
    } else {
        check_size(
            revu_core::output::js_number::json_stringify(&value).len() + 1,
            "miss record",
        )?;
    }
    let mut fields = if pending {
        object(
            value,
            &["version", "status", "proposal", "reserved_at"],
            &[],
        )?
    } else {
        object(
            value,
            &["version", "proposal", "learning_id", "applied_at"],
            &[],
        )?
    };
    validate(&fields, "version", |v| v.as_f64() == Some(1.0))?;
    let proposal = fields.shift_remove("proposal").expect("required proposal");
    if pending {
        validate(&fields, "status", |v| one_of(v, &["pending"]))?;
        let reserved_at = utc_timestamp(&fields, "reserved_at")?;
        Ok(MissArchiveEntry::Pending {
            proposal: parse_miss_proposal(proposal)?,
            reserved_at,
        })
    } else {
        let applied_at = utc_timestamp(&fields, "applied_at")?;
        validate(&fields, "learning_id", |value| {
            value.is_null()
                || value
                    .as_str()
                    .and_then(|text| text.strip_prefix("L-"))
                    .is_some_and(|id| id.len() == 4 && id.bytes().all(|b| b.is_ascii_digit()))
        })?;
        let learning_id = fields["learning_id"].as_str().map(str::to_owned);
        let proposal = parse_miss_proposal_with_reservation(proposal, false)?;
        if learning_id.is_some() != proposal.as_json().get("candidate").is_some() {
            return Err(ProposalError::RecordLearning);
        }
        Ok(MissArchiveEntry::Record {
            proposal,
            learning_id,
            applied_at,
        })
    }
}

fn utc_timestamp(fields: &Map<String, Value>, key: &'static str) -> Result<String> {
    validate(fields, key, |v| {
        v.as_str()
            .is_some_and(|s| s.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(s).is_ok())
    })?;
    Ok(fields[key]
        .as_str()
        .expect("validated timestamp")
        .to_owned())
}

pub fn miss_digest(content: &Value) -> String {
    digest(b"revu-missed-finding-v1\0", content)
}

pub fn read_miss_proposal(path: &Path) -> Result<MissProposal> {
    parse_miss_proposal(read_proposal_json(path)?)
}

pub fn parse_miss_proposal(value: Value) -> Result<MissProposal> {
    parse_miss_proposal_with_reservation(value, true)
}

/// Validate and sign freshly collected evidence, not a saved proposal.
pub fn build_miss_proposal(mut content: Value) -> Result<MissProposal> {
    let fields = content
        .as_object_mut()
        .ok_or(ProposalError::Invalid("object"))?;
    if fields
        .insert("digest".into(), Value::String("0".repeat(64)))
        .is_some()
    {
        return Err(ProposalError::Invalid("digest"));
    }
    let mut fields = miss_fields(content)?;
    sign(&mut fields, miss_digest);
    parse_miss_proposal(Value::Object(fields))
}

pub fn parse_miss_proposal_with_reservation(
    value: Value,
    reservation: bool,
) -> Result<MissProposal> {
    check_size(pretty(&value)?.len(), "proposal")?;
    let mut fields = miss_fields(value)?;
    check_digest(&mut fields, miss_digest)?;
    finish(fields, reservation)
}

fn miss_fields(value: Value) -> Result<Map<String, Value>> {
    let mut fields = ordered_object(
        value,
        &[
            "version",
            "status",
            "type",
            "repo",
            "repoKey",
            "runId",
            "run",
            "external",
            "location",
            "snapshot",
            "reason",
            "evidence",
            "operator_hypothesis",
            "distinct_from",
            "diagnosis",
            "candidate",
            "digest",
        ],
        &["operator_hypothesis", "candidate"],
    )?;
    common(&mut fields)?;
    validate(&fields, "type", |v| one_of(v, &["missed-finding"]))?;
    convert(&mut fields, "run", saved_run)?;
    convert(&mut fields, "external", external)?;
    convert(&mut fields, "location", location)?;
    convert(&mut fields, "snapshot", snapshot)?;
    if fields.contains_key("operator_hypothesis") {
        validate(&fields, "operator_hypothesis", |v| {
            one_of(v, &["context", "reviewer", "verifier", "filter", "unknown"])
        })?;
    }
    convert(&mut fields, "distinct_from", |v| {
        let Value::Array(items) = v else {
            return Err(ProposalError::Invalid("distinct_from"));
        };
        if items.len() > 1000 {
            return Err(ProposalError::Invalid("distinct_from"));
        }
        Ok(Value::Array(
            items.into_iter().map(distinct).collect::<Result<_>>()?,
        ))
    })?;
    convert(&mut fields, "diagnosis", diagnosis)?;
    if fields.contains_key("candidate") {
        convert(&mut fields, "candidate", |v| candidate(v, "rule"))?;
    }
    Ok(fields)
}

fn finish(fields: Map<String, Value>, reservation: bool) -> Result<MissProposal> {
    let has_candidate = fields.contains_key("candidate");
    let loc = &fields["location"];
    let file = exact_learning_pattern(loc["file"].as_str().expect("validated file"))?;
    if loc["end_line"]
        .as_f64()
        .is_some_and(|end| end < loc["line"].as_f64().expect("validated line"))
    {
        return Err(ProposalError::LineRange);
    }
    if has_candidate && fields["candidate"]["pattern"] != file {
        return Err(ProposalError::CandidatePath);
    }
    let parsed = MissProposal(Value::Object(fields));
    const STAMP: &str = "2000-01-01T00:00:00.000Z";
    parsed.record(has_candidate.then_some("L-9999"), STAMP)?;
    if reservation {
        parsed.reservation(STAMP)?;
    }
    Ok(parsed)
}

fn pretty(value: &Value) -> Result<String> {
    struct JsPretty(serde_json::ser::PrettyFormatter<'static>);
    impl serde_json::ser::Formatter for JsPretty {
        fn write_f64<W: io::Write + ?Sized>(&mut self, out: &mut W, value: f64) -> io::Result<()> {
            out.write_all(ryu_js::Buffer::new().format(value).as_bytes())
        }
        fn begin_array_value<W: io::Write + ?Sized>(
            &mut self,
            out: &mut W,
            first: bool,
        ) -> io::Result<()> {
            self.0.begin_array_value(out, first)
        }
        fn begin_object_key<W: io::Write + ?Sized>(
            &mut self,
            out: &mut W,
            first: bool,
        ) -> io::Result<()> {
            self.0.begin_object_key(out, first)
        }
        fn begin_object_value<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.begin_object_value(out)
        }
        fn begin_array<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.begin_array(out)
        }
        fn end_array<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.end_array(out)
        }
        fn begin_object<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.begin_object(out)
        }
        fn end_object<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.end_object(out)
        }
        fn end_array_value<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.end_array_value(out)
        }
        fn end_object_value<W: io::Write + ?Sized>(&mut self, out: &mut W) -> io::Result<()> {
            self.0.end_object_value(out)
        }
    }
    let mut out = Vec::new();
    value.serialize(&mut serde_json::Serializer::with_formatter(
        &mut out,
        JsPretty(serde_json::ser::PrettyFormatter::new()),
    ))?;
    out.push(b'\n');
    Ok(String::from_utf8(out).expect("serialized JSON is UTF-8"))
}

fn location(value: Value) -> Result<Value> {
    let mut fields = object(value, &["file", "line"], &["end_line"])?;
    literal_field(&fields, "file", 200)?;
    number(&mut fields, "line", 1, false)?;
    if fields.contains_key("end_line") {
        number(&mut fields, "end_line", 1, false)?;
    }
    Ok(Value::Object(fields))
}

fn saved_run(value: Value) -> Result<Value> {
    let mut fields = object(value, &["mode", "pr", "head_sha", "status"], &[])?;
    validate(&fields, "mode", |v| one_of(v, &["pr", "branch", "commit"]))?;
    number(&mut fields, "pr", 1, true)?;
    validate(&fields, "head_sha", |v| hex(v, 40))?;
    literal_field(&fields, "status", 40)?;
    Ok(Value::Object(fields))
}

fn external(value: Value) -> Result<Value> {
    let mut fields = object(value, &["source", "ref", "title"], &[])?;
    validate(&fields, "source", |v| {
        one_of(v, &["coderabbit", "human", "other"])
    })?;
    text(&mut fields, "ref", 2000, false)?;
    text(&mut fields, "title", 500, false)?;
    Ok(Value::Object(fields))
}

fn snapshot(value: Value) -> Result<Value> {
    let fields = object(value, &["blob_oid", "excerpt"], &[])?;
    validate(&fields, "blob_oid", |v| hex(v, 40))?;
    validate(&fields, "excerpt", |v| {
        v.as_str()
            .is_some_and(|s| s.encode_utf16().count() <= 12000)
    })?;
    Ok(Value::Object(fields))
}

fn number(
    fields: &mut Map<String, Value>,
    key: &'static str,
    min: u64,
    nullable: bool,
) -> Result<()> {
    convert(fields, key, |v| {
        if nullable && v.is_null() {
            return Ok(v);
        }
        if !integer(&v, min) {
            return Err(ProposalError::Invalid(key));
        }
        Ok(Value::from(v.as_f64().expect("validated number") as u64))
    })
}

fn nullable(value: Value, convert: impl FnOnce(Value) -> Result<Value>) -> Result<Value> {
    if value.is_null() {
        Ok(value)
    } else {
        convert(value)
    }
}

fn distinct(value: Value) -> Result<Value> {
    let mut fields = object(value, &["id", "fingerprint", "emitted", "posted"], &[])?;
    literal_field(&fields, "id", 200)?;
    validate(&fields, "fingerprint", |v| {
        v.is_null() || v.as_str().is_some_and(|s| literal(s, 200))
    })?;
    convert(&mut fields, "emitted", |v| nullable(v, location))?;
    convert(&mut fields, "posted", |v| nullable(v, posted))?;
    Ok(Value::Object(fields))
}

fn posted(value: Value) -> Result<Value> {
    let mut fields = object(
        value,
        &["file", "line", "current_path", "current_line", "outcome"],
        &[],
    )?;
    literal_field(&fields, "file", 200)?;
    number(&mut fields, "line", 1, false)?;
    validate(&fields, "current_path", |v| {
        v.is_null() || v.as_str().is_some_and(|s| literal(s, 200))
    })?;
    number(&mut fields, "current_line", 1, true)?;
    validate(&fields, "outcome", |v| {
        v.is_null()
            || one_of(
                v,
                &[
                    "open",
                    "accepted",
                    "fixed",
                    "rejected",
                    "instruction",
                    "question",
                ],
            )
    })?;
    Ok(Value::Object(fields))
}

fn diagnosis(value: Value) -> Result<Value> {
    let mut fields = object(
        value,
        &[
            "indicator",
            "in_recorded_scope",
            "cost_complete",
            "matching_task_failures",
            "timed_out",
            "capped",
            "skipped",
            "retained_candidates",
            "output_mentions_path",
            "limitations",
        ],
        &[],
    )?;
    validate(&fields, "indicator", |v| {
        one_of(
            v,
            &[
                "out-of-scope",
                "incomplete-run",
                "task-failure",
                "mentioned-in-output-not-final",
                "no-recorded-candidate",
                "unknown",
            ],
        )
    })?;
    validate(&fields, "in_recorded_scope", |v| {
        one_of(v, &["yes", "no", "unknown"])
    })?;
    validate(&fields, "cost_complete", Value::is_boolean)?;
    for key in [
        "matching_task_failures",
        "timed_out",
        "capped",
        "skipped",
        "retained_candidates",
    ] {
        number(&mut fields, key, 0, true)?;
    }
    validate(&fields, "output_mentions_path", |v| {
        v.is_null() || v.is_boolean()
    })?;
    text(&mut fields, "limitations", 2000, false)?;
    Ok(Value::Object(fields))
}
