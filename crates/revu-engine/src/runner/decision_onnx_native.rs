//! Laya sequence layout and ONNX Runtime CPU adapter (no model downloads).

use std::collections::BTreeMap;
use std::path::PathBuf;

use ort::session::{Session, builder::GraphOptimizationLevel};
use ort::value::Tensor;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokenizers::Tokenizer;

use super::decision_onnx::{NativeOutput, NativeSession};
use super::laya_bundle::VerifiedBundle;
use super::laya_protocol::{DecisionQuestion, DecisionQuestions};

#[derive(Default, Deserialize)]
#[serde(default)]
struct Temperatures {
    temperature: Vec<Option<f64>>,
    temperature_by_options: BTreeMap<String, Option<f64>>,
}

impl Temperatures {
    fn get(&self, kind: &str, qtype: usize, options: usize) -> f64 {
        let bucket = match options {
            0..=2 => "2",
            3..=5 => "3-5",
            6..=10 => "6-10",
            _ => "11+",
        };
        self.temperature_by_options
            .get(&format!("{kind}:{bucket}"))
            .copied()
            .flatten()
            .or_else(|| self.temperature.get(qtype).copied().flatten())
            .unwrap_or(1.0)
            .clamp(0.5, 5.0)
    }
}

struct SpecialIds {
    cls: i64,
    sep: i64,
    mask: i64,
    pad: i64,
}

struct Codec {
    limits: (usize, usize),
    special: SpecialIds,
    temperatures: Temperatures,
}

struct Item<'a> {
    id: &'a str,
    qtype: usize,
    keys: Vec<&'a str>,
    ids: Vec<i64>,
    markers: Vec<i64>,
}

struct Batch<'a> {
    items: Vec<Item<'a>>,
    sequence_width: usize,
    option_width: usize,
    input_ids: Vec<i64>,
    attention_mask: Vec<i64>,
    marker_pos: Vec<i64>,
    marker_mask: Vec<bool>,
    qtype: Vec<i64>,
    tokens: usize,
}

impl Codec {
    fn infer(
        &self,
        state: &Map<String, Value>,
        questions: &DecisionQuestions,
        encode: impl Fn(&str) -> Result<Vec<i64>, String>,
        run: impl FnOnce(&Batch<'_>) -> Result<Vec<f32>, String>,
    ) -> Result<NativeOutput, String> {
        let state = encode(&scrub(&py_json(&Value::Object(state.clone()))))?;
        let items = questions
            .iter()
            .map(|(id, q)| self.sequence(id, q, &state, &encode))
            .collect::<Result<_, _>>()?;
        let batch = Batch::new(items, self.special.pad)?;
        let logits = run(&batch)?;
        let answers = batch.decode(&logits, &self.temperatures)?;
        Ok(NativeOutput {
            body: json!({"answers": answers}),
            input_tokens: Some(batch.tokens),
        })
    }

    fn sequence<'a>(
        &self,
        id: &'a str,
        question: &'a DecisionQuestion,
        state: &[i64],
        encode: &impl Fn(&str) -> Result<Vec<i64>, String>,
    ) -> Result<Item<'a>, String> {
        let (kind, qtype, keys, options): (_, _, Vec<_>, Vec<_>) = match question {
            DecisionQuestion::Noul { .. } => (
                "noul",
                2,
                Vec::new(),
                vec![
                    "false: no, the statement does not hold".to_owned(),
                    "true: yes, the statement holds".to_owned(),
                ],
            ),
            DecisionQuestion::Choice { criteria, .. } if !criteria.is_empty() => (
                "choice",
                0,
                criteria.keys().map(String::as_str).collect(),
                criteria
                    .iter()
                    .map(|(key, desc)| {
                        if desc.is_empty() {
                            key.clone()
                        } else {
                            format!("{key}: {desc}")
                        }
                    })
                    .collect(),
            ),
            _ => return Err("unsupported Laya question".into()),
        };
        let (max_len, head_max_len) = self.limits;
        let mut head = encode(&format!(
            "{kind} question: {}",
            scrub(question.instructions())
        ))?;
        let mut options = options
            .into_iter()
            .map(|option| {
                let tokens = encode(&format!(" {}", scrub(&option)))?;
                Ok(std::iter::once(self.special.mask)
                    .chain(tokens.into_iter().take(48))
                    .collect::<Vec<_>>())
            })
            .collect::<Result<Vec<_>, String>>()?;
        let total = |opts: &[Vec<i64>]| opts.iter().map(Vec::len).sum();
        if head_max_len.saturating_sub(total(&options)) < 16 {
            let each = (head_max_len.saturating_sub(16) / options.len()).max(4);
            for option in &mut options {
                option.truncate(each);
            }
        }
        head.truncate(head_max_len.saturating_sub(total(&options)).max(8));
        let mut ids = vec![self.special.cls];
        ids.extend(head);
        ids.push(self.special.sep);
        let mut markers = Vec::with_capacity(options.len());
        for option in options {
            if ids.len() >= max_len {
                return Err("Laya question options do not fit".into());
            }
            markers.push(ids.len() as i64);
            ids.extend(option);
        }
        ids.push(self.special.sep);
        ids.extend(state.iter().take(max_len.saturating_sub(ids.len() + 1)));
        ids.push(self.special.sep);
        ids.truncate(max_len);
        Ok(Item {
            id,
            qtype,
            keys,
            ids,
            markers,
        })
    }
}

impl<'a> Batch<'a> {
    fn new(items: Vec<Item<'a>>, pad: i64) -> Result<Self, String> {
        let n = items.len();
        let sequence_width = items
            .iter()
            .map(|item| item.ids.len())
            .max()
            .ok_or("no Laya questions")?;
        let option_width = items
            .iter()
            .map(|item| item.markers.len())
            .max()
            .unwrap_or(0)
            .max(2);
        let mut batch = Self {
            items,
            sequence_width,
            option_width,
            input_ids: vec![pad; n * sequence_width],
            attention_mask: vec![0; n * sequence_width],
            marker_pos: vec![0; n * option_width],
            marker_mask: vec![false; n * option_width],
            qtype: Vec::with_capacity(n),
            tokens: 0,
        };
        for (i, item) in batch.items.iter().enumerate() {
            let s = i * sequence_width..i * sequence_width + item.ids.len();
            batch.input_ids[s.clone()].copy_from_slice(&item.ids);
            batch.attention_mask[s].fill(1);
            let o = i * option_width..i * option_width + item.markers.len();
            batch.marker_pos[o.clone()].copy_from_slice(&item.markers);
            batch.marker_mask[o].fill(true);
            batch.qtype.push(item.qtype as i64);
            batch.tokens += item.ids.len();
        }
        Ok(batch)
    }

    fn decode(
        &self,
        logits: &[f32],
        temperatures: &Temperatures,
    ) -> Result<Map<String, Value>, String> {
        if logits.len() != self.items.len() * self.option_width {
            return Err("unexpected Laya logits shape".into());
        }
        self.items.iter().zip(logits.chunks_exact(self.option_width)).map(|(item, row)| {
            let n = item.markers.len();
            let kind = if item.qtype == 2 { "noul" } else { "choice" };
            let temperature = temperatures.get(kind, item.qtype, n);
            let values: Vec<_> = row[..n].iter().map(|&v| f64::from(v) / temperature).collect();
            if values.iter().any(|v| !v.is_finite()) { return Err("non-finite Laya logits".into()); }
            let max = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let exp: Vec<_> = values.into_iter().map(|x| (x - max).exp()).collect();
            let sum = exp.iter().sum::<f64>();
            let mut probs = exp.into_iter().map(|p| (p / sum * 1e4).round() / 1e4);
            let answer = if kind == "noul" {
                json!({"type": "noul", "noul": probs.nth(1).expect("two Noul options")})
            } else {
                json!({"type": "choice", "probabilities": item.keys.iter().copied().zip(probs).collect::<BTreeMap<_, _>>()})
            };
            Ok((item.id.to_owned(), answer))
        }).collect()
    }
}

fn scrub(s: &str) -> String {
    s.replace("[MASK]", " ")
}

fn py_json(value: &Value) -> String {
    match value {
        Value::Object(map) => format!(
            "{{{}}}",
            map.iter()
                .map(|(key, value)| format!("{}: {}", json!(key), py_json(value)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(py_json).collect::<Vec<_>>().join(", ")
        ),
        _ => value.to_string(),
    }
}

struct OrtSession {
    session: Session,
    tokenizer: Tokenizer,
    codec: Codec,
}

pub(super) fn load(
    bundle: &VerifiedBundle,
    threads: usize,
) -> Result<Box<dyn NativeSession>, String> {
    let tokenizer =
        Tokenizer::from_file(bundle.dir().join("tokenizer/tokenizer.json")).map_err(display)?;
    let id = |token: &str| {
        tokenizer
            .token_to_id(token)
            .map(i64::from)
            .ok_or_else(|| format!("special token {token} missing from tokenizer"))
    };
    let special = SpecialIds {
        cls: id("[CLS]")?,
        sep: id("[SEP]")?,
        mask: id("[MASK]")?,
        pad: id("[PAD]")?,
    };
    let manifest = bundle.manifest();
    let temperatures = serde_json::from_reader(
        std::fs::File::open(bundle.dir().join("laya_config.json")).map_err(display)?,
    )
    .map_err(display)?;
    let codec = Codec {
        limits: (manifest.max_len, manifest.head_max_len.unwrap_or(256)),
        special,
        temperatures,
    };
    let env = ort::init_from(runtime_library())
        .map_err(display)?
        .with_telemetry(false)
        .build()
        .map_err(display)?;
    let session = Session::builder(&env)
        .map_err(display)?
        .with_optimization_level(GraphOptimizationLevel::All)
        .map_err(display)?
        .with_intra_threads(threads)
        .map_err(display)?
        .with_inter_threads(1)
        .map_err(display)?
        .commit_from_file(bundle.dir().join("laya.onnx"))
        .map_err(display)?;
    Ok(Box::new(OrtSession {
        session,
        tokenizer,
        codec,
    }))
}

impl NativeSession for OrtSession {
    fn infer(
        &mut self,
        state: &Map<String, Value>,
        questions: &DecisionQuestions,
    ) -> Result<NativeOutput, String> {
        self.codec.infer(
            state,
            questions,
            |text| {
                let encoding = self.tokenizer.encode(text, false).map_err(display)?;
                Ok(encoding.get_ids().iter().copied().map(i64::from).collect())
            },
            |batch| run(&mut self.session, batch).map_err(display),
        )
    }
}

fn run(session: &mut Session, batch: &Batch<'_>) -> Result<Vec<f32>, Box<dyn std::error::Error>> {
    let n = batch.items.len();
    let sequence = [n, batch.sequence_width];
    let options = [n, batch.option_width];
    let out = session.run(ort::inputs![
        "input_ids" => Tensor::from_array((sequence, batch.input_ids.clone()))?,
        "attention_mask" => Tensor::from_array((sequence, batch.attention_mask.clone()))?,
        "marker_pos" => Tensor::from_array((options, batch.marker_pos.clone()))?,
        "marker_mask" => Tensor::from_array((options, batch.marker_mask.clone()))?,
        "qtype" => Tensor::from_array(([n], batch.qtype.clone()))?,
    ])?;
    let (shape, logits) = out
        .get("logits")
        .ok_or("missing Laya logits")?
        .try_extract_tensor::<f32>()?;
    let (_, act) = out
        .get("act_probs")
        .ok_or("missing Laya act_probs")?
        .try_extract_tensor::<f32>()?;
    if **shape != [n as i64, batch.option_width as i64] || act.len() < n {
        return Err("unexpected Laya output shapes".into());
    }
    Ok(logits.to_vec())
}

fn runtime_library() -> PathBuf {
    std::env::var_os("ORT_DYLIB_PATH")
        .filter(|value| !value.is_empty())
        .map_or_else(
            || {
                PathBuf::from(format!(
                    "{}onnxruntime{}",
                    std::env::consts::DLL_PREFIX,
                    std::env::consts::DLL_SUFFIX
                ))
            },
            PathBuf::from,
        )
}

pub(super) fn runtime_available() -> bool {
    ort::init_from(runtime_library()).is_ok()
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::laya_protocol::normalize_laya_answers;

    #[test]
    fn decisions_bundle_onnx_fake_tensors_roundtrip_boolean_and_choice() {
        let codec = Codec {
            limits: (1024, 64),
            special: SpecialIds {
                cls: 1,
                sep: 2,
                mask: 3,
                pad: 4,
            },
            temperatures: Temperatures {
                temperature: vec![Some(1.0), None, Some(4.0)],
                temperature_by_options: BTreeMap::from([("choice:3-5".into(), Some(2.0))]),
            },
        };
        let questions = DecisionQuestions::from_iter([
            (
                "choice".into(),
                DecisionQuestion::Choice {
                    instructions: "pick".into(),
                    criteria: BTreeMap::from([
                        ("a".into(), "alpha".into()),
                        ("b".into(), "beta".into()),
                        ("c".into(), "gamma".into()),
                    ]),
                },
            ),
            (
                "noul".into(),
                DecisionQuestion::Noul {
                    instructions: "answer [MASK]".into(),
                },
            ),
        ]);
        let state = Map::from_iter([("files".into(), json!([]))]);
        let output = codec
            .infer(
                &state,
                &questions,
                |s| {
                    assert!(!s.contains("[MASK]"));
                    if s.starts_with('{') {
                        assert_eq!(s, "{\"files\": []}");
                    }
                    Ok(s.split_whitespace().map(|_| 5).collect())
                },
                |batch| {
                    assert_eq!(batch.qtype, [0, 2]);
                    assert_eq!(batch.option_width, 3);
                    assert_eq!(batch.marker_mask, [true, true, true, true, true, false]);
                    for (i, row) in batch.input_ids.chunks(batch.sequence_width).enumerate() {
                        assert_eq!(row[0], 1);
                        for j in 0..batch.option_width {
                            let index = i * batch.option_width + j;
                            if batch.marker_mask[index] {
                                assert_eq!(row[batch.marker_pos[index] as usize], 3);
                            }
                        }
                    }
                    assert_eq!(
                        batch.attention_mask.iter().filter(|&&m| m == 1).count(),
                        batch.tokens
                    );
                    assert_eq!(batch.tokens, 41);
                    Ok(vec![5.0, 1.0, 0.0, 0.0, 2.0, f32::NEG_INFINITY])
                },
            )
            .unwrap();
        assert_eq!(output.input_tokens, Some(41));
        let typed = normalize_laya_answers(&output.body, &questions).unwrap();
        assert_eq!(
            serde_json::to_value(typed).unwrap(),
            json!({"choice":{"probs":{"a":0.8214,"b":0.1112,"c":0.0674}},"noul":{"p_true":0.6225}})
        );
    }
}
