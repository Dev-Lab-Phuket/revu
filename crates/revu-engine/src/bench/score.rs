//! Bounded maximum matching, prioritizing fingerprint evidence.

use serde::Serialize;
use std::collections::HashSet;

use super::{
    BenchVerdict, Side, canonical,
    golden::{Golden, GoldenEntry, canonical_golden, parse_golden},
    snapshot::{Prediction, PredictionSnapshot, normalize_snapshot},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ScoreStatus {
    Ok,
    Unscorable,
}

impl ScoreStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Unscorable => "unscorable",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Metrics {
    #[serde(serialize_with = "ratio_wire")]
    pub recall: Option<f64>,
    #[serde(serialize_with = "ratio_wire")]
    pub precision: Option<f64>,
    #[serde(serialize_with = "ratio_wire")]
    pub coverage: Option<f64>,
}

fn ratio_wire<S: serde::Serializer>(v: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
    match v {
        Some(0.0) => serializer.serialize_u8(0),
        Some(1.0) => serializer.serialize_u8(1),
        Some(x) => serializer.serialize_f64(*x),
        None => serializer.serialize_none(),
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Counts {
    pub eligible_real: usize,
    pub tp: usize,
    pub fp: usize,
    #[serde(rename = "fn")]
    pub fn_: usize,
    pub unknown_matches: usize,
    pub unjudged: usize,
}

#[derive(Debug, Serialize)]
pub struct Exclusion<'a> {
    pub entry: &'a GoldenEntry,
    pub reason: &'static str,
}

#[derive(Debug, Serialize)]
pub struct Pair<'a> {
    pub prediction: Prediction,
    pub golden: &'a GoldenEntry,
    pub kind: &'static str,
}

#[derive(Debug)]
pub struct BenchScore<'a> {
    pub status: ScoreStatus,
    pub reasons: Vec<String>,
    pub metrics: Metrics,
    pub pairs: Vec<Pair<'a>>,
    pub ambiguous: bool,
    pub unmatched_golden: Vec<&'a GoldenEntry>,
    pub unmatched_predictions: Vec<Prediction>,
    pub exclusions: Vec<Exclusion<'a>>,
    pub counts: Counts,
}

pub fn score_golden<'a>(
    golden: &'a Golden,
    snapshot: &PredictionSnapshot,
    work_cap: usize,
) -> BenchScore<'a> {
    let snapshot = normalize_snapshot(snapshot.clone());
    let mut reasons = snapshot.completeness_reasons;
    if !snapshot.complete {
        reasons.push("prediction snapshot incomplete".into());
    }
    if snapshot.repo != golden.repo
        || snapshot.pr != Some(golden.pr)
        || snapshot.head_sha.as_deref() != Some(&golden.head_sha)
    {
        reasons.push("golden and snapshot heads are incompatible".into());
    }
    if snapshot.target_base_sha.as_deref() != Some(&golden.base_sha) {
        reasons.push("golden and snapshot bases are incompatible".into());
    }
    if let (Some(bytes), Some(_)) = (&snapshot.golden_bytes, &snapshot.golden_digest) {
        match parse_golden(bytes.as_bytes()) {
            Ok(captured) if canonical_golden(&captured) != canonical_golden(golden) => {
                reasons.push("snapshot golden differs".into())
            }
            Err(_) => reasons.push("captured golden is invalid".into()),
            _ => (),
        }
    }
    let mut eligible = Vec::new();
    let mut exclusions = Vec::new();
    for entry in &golden.entries {
        let reason = if entry.side != Some(Side::Right) {
            "not current RIGHT side"
        } else if entry.outdated {
            "outdated"
        } else if entry.file.is_none() || entry.line.is_none() {
            "unlocatable"
        } else {
            eligible.push(entry);
            continue;
        };
        exclusions.push(Exclusion { entry, reason });
    }
    let (indices, ambiguous) = match matching(&snapshot.predictions, &eligible, work_cap) {
        Ok((p, a)) => {
            if a {
                reasons.push("matching is ambiguous".into());
            }
            (p, a)
        }
        Err(WorkCap) => {
            reasons.push("matching work cap exceeded".into());
            (Vec::new(), false)
        }
    };
    let mut used_p = vec![false; snapshot.predictions.len()];
    let mut used_g = vec![false; eligible.len()];
    let mut counts = Counts {
        eligible_real: eligible
            .iter()
            .filter(|g| g.verdict == BenchVerdict::Real)
            .count(),
        ..Default::default()
    };
    let pairs = indices
        .into_iter()
        .map(|(p, g, kind)| {
            used_p[p] = true;
            used_g[g] = true;
            let golden = eligible[g];
            match golden.verdict {
                BenchVerdict::Real => counts.tp += 1,
                BenchVerdict::False => counts.fp += 1,
                BenchVerdict::Unknown => counts.unknown_matches += 1,
            }
            Pair {
                prediction: snapshot.predictions[p].clone(),
                golden,
                kind,
            }
        })
        .collect();
    let n = snapshot.predictions.len();
    let unmatched_predictions: Vec<_> = snapshot
        .predictions
        .into_iter()
        .zip(used_p)
        .filter_map(|(p, used)| (!used).then_some(p))
        .collect();
    let unmatched_golden = eligible
        .into_iter()
        .zip(used_g)
        .filter_map(|(g, used)| (!used).then_some(g))
        .collect();
    counts.fn_ = counts.eligible_real - counts.tp;
    counts.unjudged = counts.unknown_matches + unmatched_predictions.len();
    let (status, metrics) = if reasons.is_empty() {
        let ratio = |x: usize, y: usize| (y != 0).then(|| x as f64 / y as f64);
        (
            ScoreStatus::Ok,
            Metrics {
                recall: ratio(counts.tp, counts.eligible_real),
                precision: ratio(counts.tp, counts.tp + counts.fp),
                coverage: ratio(counts.tp + counts.fp, n),
            },
        )
    } else {
        (ScoreStatus::Unscorable, Metrics::default())
    };
    BenchScore {
        status,
        reasons,
        metrics,
        pairs,
        ambiguous,
        unmatched_golden,
        unmatched_predictions,
        exclusions,
        counts,
    }
}

/// Stable CLI score output, including early refusals with no selected run.
#[derive(Debug, Serialize)]
pub struct BenchResult<'a> {
    pub status: ScoreStatus,
    pub reason: Option<String>,
    pub metrics: Metrics,
    pub run_id: Option<String>,
    pub run_digest: Option<String>,
    pub golden_digest: Option<String>,
    pub head_sha: Option<String>,
    pub pairs: Vec<Pair<'a>>,
    pub ambiguous: bool,
    pub unmatched_golden: Vec<&'a GoldenEntry>,
    pub unmatched_predictions: Vec<Prediction>,
    pub exclusions: Vec<Exclusion<'a>>,
    pub unjudged: Option<usize>,
    pub counts: Option<Counts>,
}

impl<'a> BenchResult<'a> {
    pub fn unavailable(reason: String, golden_digest: Option<String>) -> Self {
        Self {
            status: ScoreStatus::Unscorable,
            reason: Some(reason),
            metrics: Metrics::default(),
            run_id: None,
            run_digest: None,
            golden_digest,
            head_sha: None,
            pairs: vec![],
            ambiguous: false,
            unmatched_golden: vec![],
            unmatched_predictions: vec![],
            exclusions: vec![],
            unjudged: None,
            counts: None,
        }
    }

    pub fn scored(
        score: BenchScore<'a>,
        run_id: String,
        run_digest: String,
        golden_digest: String,
        head_sha: String,
    ) -> Self {
        let BenchScore {
            status,
            reasons,
            metrics,
            pairs,
            ambiguous,
            unmatched_golden,
            unmatched_predictions,
            exclusions,
            counts,
        } = score;
        Self {
            status,
            reason: (!reasons.is_empty()).then(|| reasons.join("; ")),
            metrics,
            run_id: Some(run_id),
            run_digest: Some(run_digest),
            golden_digest: Some(golden_digest),
            head_sha: Some(head_sha),
            pairs,
            ambiguous,
            unmatched_golden,
            unmatched_predictions,
            exclusions,
            unjudged: Some(counts.unjudged),
            counts: Some(counts),
        }
    }
}

#[derive(Debug)]
struct WorkCap;

struct Budget(usize);
impl Budget {
    fn tick(&mut self) -> Result<(), WorkCap> {
        self.0 = self.0.checked_sub(1).ok_or(WorkCap)?;
        Ok(())
    }
}

type Edges = Vec<Vec<usize>>;
type Matches = Vec<(usize, usize)>;
type TaggedMatch = (usize, usize, &'static str);

fn matching(
    ps: &[Prediction],
    gs: &[&GoldenEntry],
    cap: usize,
) -> Result<(Vec<TaggedMatch>, bool), WorkCap> {
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
        .expect("compiled root collation");
    let mut p: Vec<_> = ps
        .iter()
        .enumerate()
        .map(|(i, p)| (i, canonical(p)))
        .collect();
    p.sort_by(|a, b| collator.compare(&a.1, &b.1));
    let p: Vec<_> = p.into_iter().map(|(i, _)| i).collect();
    let mut g: Vec<_> = (0..gs.len()).collect();
    g.sort_by(|a, b| collator.compare(&gs[*a].thread_id, &gs[*b].thread_id));
    let mut budget = Budget(cap);
    let exact_edges = edges(&p, &g, &mut budget, |i, j, _| {
        Ok(ps[i].fingerprint.is_some() && ps[i].fingerprint == gs[j].fingerprint)
    })?;
    let exact = maximum(&exact_edges, g.len(), &mut budget, None)?;
    let (mut used_p, mut used_g) = (HashSet::new(), HashSet::new());
    let mut pairs: Vec<_> = exact
        .iter()
        .map(|&(i, j)| {
            used_p.insert(i);
            used_g.insert(j);
            (p[i], g[j], "fingerprint")
        })
        .collect();
    let remaining_p: Vec<_> = p
        .into_iter()
        .enumerate()
        .filter_map(|(i, p)| (!used_p.contains(&i)).then_some(p))
        .collect();
    let g_len = g.len();
    let remaining_g: Vec<_> = g
        .into_iter()
        .enumerate()
        .filter_map(|(i, g)| (!used_g.contains(&i)).then_some(g))
        .collect();
    let mut loc_edges = edges(&remaining_p, &remaining_g, &mut budget, |i, j, b| {
        compatible(&ps[i], gs[j], b)
    })?;
    let mut singleton = HashSet::new();
    for row in &mut loc_edges {
        if let [j] = row.as_slice()
            && gs[remaining_g[*j]]
                .alternate_locations
                .as_ref()
                .is_some_and(|v| !v.is_empty())
            && !singleton.insert(*j)
        {
            row.clear();
        }
    }
    let location = maximum(&loc_edges, remaining_g.len(), &mut budget, None)?;
    pairs.extend(
        location
            .iter()
            .map(|&(i, j)| (remaining_p[i], remaining_g[j], "location")),
    );
    let ambiguous = ambiguous(&exact_edges, g_len, &exact, &mut budget)?
        || ambiguous(&loc_edges, remaining_g.len(), &location, &mut budget)?;
    Ok((pairs, ambiguous))
}

fn edges(
    ps: &[usize],
    gs: &[usize],
    budget: &mut Budget,
    mut test: impl FnMut(usize, usize, &mut Budget) -> Result<bool, WorkCap>,
) -> Result<Edges, WorkCap> {
    ps.iter()
        .map(|&p| {
            let mut row = Vec::new();
            for (j, &g) in gs.iter().enumerate() {
                budget.tick()?;
                if test(p, g, budget)? {
                    row.push(j);
                }
            }
            Ok(row)
        })
        .collect()
}

fn compatible(p: &Prediction, g: &GoldenEntry, budget: &mut Budget) -> Result<bool, WorkCap> {
    let Some(line) = p.line.filter(|_| p.side == g.side) else {
        return Ok(false);
    };
    let check = |f: Option<&str>, start: Option<u64>, end: Option<u64>| {
        p.file.as_deref() == f
            && start.is_none_or(|s| {
                line >= s.saturating_sub(3) && line <= end.unwrap_or(s).saturating_add(3)
            })
    };
    if check(g.file.as_deref(), g.line, g.end_line) {
        return Ok(true);
    }
    for a in g.alternate_locations.iter().flatten() {
        budget.tick()?;
        if check(Some(&a.file), a.line, a.end_line) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ambiguous(
    edges: &Edges,
    n: usize,
    current: &Matches,
    budget: &mut Budget,
) -> Result<bool, WorkCap> {
    for &pair in current {
        if maximum(edges, n, budget, Some(pair))?.len() == current.len() {
            return Ok(true);
        }
    }
    Ok(false)
}

// Same DFS and charged edge visits as the reference, using an explicit stack.
fn maximum(
    edges: &Edges,
    n: usize,
    budget: &mut Budget,
    omit: Option<(usize, usize)>,
) -> Result<Matches, WorkCap> {
    let mut assigned: Vec<Option<usize>> = vec![None; n];
    let mut seen = vec![0; n];
    let mut order = Vec::new();
    let mut stack = Vec::new();
    for p0 in 0..edges.len() {
        if edges[p0].is_empty() {
            continue;
        }
        stack.clear();
        stack.push((p0, 0, None));
        while let Some((p, i, _)) = stack.last_mut() {
            let Some(&g) = edges[*p].get(*i) else {
                stack.pop();
                continue;
            };
            *i += 1;
            budget.tick()?;
            if omit == Some((*p, g)) || seen[g] == p0 + 1 {
                continue;
            }
            seen[g] = p0 + 1;
            if let Some(prior) = assigned[g] {
                stack.push((prior, 0, Some(g)));
            } else {
                order.push(g);
                let mut free = g;
                while let Some((p, _, incoming)) = stack.pop() {
                    assigned[free] = Some(p);
                    if let Some(incoming) = incoming {
                        free = incoming;
                    }
                }
            }
        }
    }
    let mut matches: Matches = order
        .into_iter()
        .map(|g| (assigned[g].expect("assigned edge"), g))
        .collect();
    matches.sort_by_key(|&(p, _)| p);
    Ok(matches)
}
