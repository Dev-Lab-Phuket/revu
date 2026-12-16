use std::collections::HashMap;

use serde_json::{Value, json};

use crate::{
    input::{
        recorded_input::{RecordedRunInput, parse_recorded_run_input, recorded_run_input_digest},
        rerun::rerun_manifest_v3_digest,
    },
    state::{StateDb, retention::RetentionError},
};

use super::LIMIT;

type Input = Result<Option<RecordedRunInput>, &'static str>;

pub(super) fn project(
    state: &StateDb,
    id: &str,
    repo: &str,
    events: &[(i64, Value)],
) -> Vec<Value> {
    let mut inputs = HashMap::new();
    let mut chunks: Vec<Value> = events
        .iter()
        .filter(|(_, event)| event["type"] == "run.started")
        .flat_map(|(_, event)| event["rerun"]["chunks"].as_array().into_iter().flatten())
        .take(LIMIT)
        .map(|reference| {
            chunk(reference, &mut inputs, |digest| {
                input(state, id, repo, digest)
            })
        })
        .collect();
    if chunks.is_empty() {
        chunks.push(json!({"unavailable": "input-not-recorded"}));
    }
    chunks
}

fn chunk<'a>(
    reference: &'a Value,
    inputs: &mut HashMap<&'a str, Input>,
    load: impl FnOnce(&str) -> Input,
) -> Value {
    if let Some(reason) = reference["unavailable"].as_str() {
        return json!({"unavailable": reason});
    }
    if reference["version"] == 2 {
        let chunk = &reference["chunk"];
        if let Some((id, files)) = chunk["id"].as_str().zip(chunk["files"].as_array())
            && files.iter().all(Value::is_string)
        {
            return json!({"chunk_id": id, "files": &files[..files.len().min(LIMIT)]});
        }
    }
    if reference["version"] != 3 {
        return json!({"unavailable": "input-corrupt"});
    }
    let Some(chunk_id) = reference["chunk_id"].as_str() else {
        return json!({"unavailable": "input-corrupt"});
    };
    let unavailable = |reason: &str| json!({"chunk_id": chunk_id, "unavailable": reason});
    let Some(input_ref) = reference["input_ref"].as_str().filter(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    }) else {
        return unavailable("input-corrupt");
    };
    if reference["digest"].as_str() != Some(&rerun_manifest_v3_digest(input_ref, chunk_id)) {
        return unavailable("input-corrupt");
    }
    match inputs.entry(input_ref).or_insert_with(|| load(input_ref)) {
        Err(reason) => unavailable(reason),
        Ok(input) => match input.as_ref().and_then(|input| {
            input
                .chunks
                .iter()
                .find(|record| record.chunk.id == chunk_id)
        }) {
            None => unavailable("input-not-recorded"),
            Some(record) => {
                let files = &record.chunk.files;
                let mut result =
                    json!({"chunk_id": chunk_id, "files": &files[..files.len().min(LIMIT)]});
                if files.len() > LIMIT {
                    result["unavailable"] = json!("file-membership-capped");
                }
                result
            }
        },
    }
}

fn input(state: &StateDb, id: &str, repo: &str, digest: &str) -> Input {
    let payload = match state.get_run_input_payload(id, repo, digest) {
        Ok(Some(payload)) => payload,
        Ok(None) => return Ok(None),
        Err(RetentionError::Expired(_)) => return Err("artifacts-expired"),
        Err(_) => return Err("input-corrupt"),
    };
    let input = parse_recorded_run_input(payload.as_bytes()).map_err(|_| "input-corrupt")?;
    if input.repo != repo.to_lowercase()
        || recorded_run_input_digest(&input).as_deref() != Ok(digest)
    {
        return Err("input-corrupt");
    }
    Ok(Some(input))
}
