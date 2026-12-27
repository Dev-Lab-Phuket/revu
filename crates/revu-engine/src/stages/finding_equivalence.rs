//! Canonical finding identity, bounded pair construction, and evidence-bound grouping.

mod execution;
pub use execution::*;

use std::{
    cmp::Ordering,
    collections::{BTreeSet, HashMap, HashSet},
    ffi::OsStr,
    path::Path,
};

use revu_core::{
    control::js_whitespace,
    output::js_number::json_stringify,
    types::{Finding, FindingSource, Severity, Verdict},
};
use serde_json::{Value, json};

use super::equivalence_source::{
    EQUIVALENCE_LIMITS as LIMITS, SourceWindow, equivalence_window, read_equivalence_source,
};
use crate::{input::chunk::sha256, tools::policy::ToolPolicy};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Contributor {
    pub identity: String,
    pub custom_agent_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EligibilityReceipt {
    Verified,
    ValidatedRetainedMemo,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EquivalenceEligibility {
    pub receipt: EligibilityReceipt,
    pub contributors: Vec<Contributor>,
    pub contributors_complete: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PairVerdict {
    Same,
    Different,
    Unsure,
}
use serde::Deserialize;

#[derive(Clone, Debug)]
pub struct EquivalencePair {
    pub id: String,
    pub tuple: String,
    pub left_key: String,
    pub right_key: String,
    pub left: Finding,
    pub right: Finding,
    pub source: SourceWindow,
    /// The right finding's own window when one window cannot hold both.
    pub related_source: Option<SourceWindow>,
    pub payload: String,
}

#[derive(Debug, Default)]
pub struct PreparedEquivalence {
    /// Nearby pairs, then related ones.
    pub pairs: Vec<EquivalencePair>,
    pub omitted: usize,
    /// Related pairs that were found but not compared. Reported, but not a gap.
    pub related_omitted: usize,
    pub eligibility: HashMap<String, EquivalenceEligibility>,
}

fn end(finding: &Finding) -> u64 {
    finding.end_line.unwrap_or(finding.line)
}

pub fn finding_projection(f: &Finding) -> Value {
    json!([
        f.file,
        f.line,
        end(f),
        f.fingerprint,
        f.kind,
        f.rule_id,
        f.source,
        f.custom_agent_name
            .as_deref()
            .map(|name| name.trim_matches(js_whitespace))
            .filter(|name| !name.is_empty()),
        f.title,
        f.body,
        f.suggestion,
        f.severity,
        f.confidence,
        f.verdict,
        f.verifier_reason
    ])
}

pub fn canonical_finding_key(finding: &Finding) -> String {
    json_stringify(&finding_projection(finding))
}

fn compare_position(a: &Finding, b: &Finding) -> Ordering {
    a.file
        .cmp(&b.file)
        .then(a.line.cmp(&b.line))
        .then(end(a).cmp(&end(b)))
}

pub fn compare_canonical(a: &Finding, b: &Finding) -> Ordering {
    compare_position(a, b).then_with(|| canonical_finding_key(a).cmp(&canonical_finding_key(b)))
}

/// Bind verified dispositions to their exact canonical finding, not just its ID.
pub fn fresh_equivalence_eligibility(
    verified: &super::verify::VerifyStageResult,
    provenance: &HashMap<String, Vec<Contributor>>,
    complete: &HashSet<String>,
) -> HashMap<String, EquivalenceEligibility> {
    use super::verify::{VerifyKind, VerifySource};
    verified
        .findings
        .iter()
        .filter_map(|finding| {
            let disposition = verified.dispositions.get(&finding.id)?;
            if !disposition.successful
                || disposition.kind != VerifyKind::Real
                || disposition.verdict != Some(Verdict::Real)
                || finding.verdict != Verdict::Real
                || disposition.reason != finding.verifier_reason
                || disposition.line.is_some_and(|line| line != finding.line)
            {
                return None;
            }
            let receipt = match disposition.source {
                VerifySource::Runner => EligibilityReceipt::Verified,
                VerifySource::Memo => EligibilityReceipt::ValidatedRetainedMemo,
                _ => return None,
            };
            Some((
                canonical_finding_key(finding),
                EquivalenceEligibility {
                    receipt,
                    contributors: provenance.get(&finding.id).cloned().unwrap_or_default(),
                    contributors_complete: complete.contains(&finding.id),
                },
            ))
        })
        .collect()
}

fn eligible(
    finding: &Finding,
    key: &str,
    evidence: &HashMap<String, EquivalenceEligibility>,
) -> bool {
    !matches!(finding.source, FindingSource::Static | FindingSource::Risk)
        && finding.verdict == Verdict::Real
        && evidence.contains_key(key)
}

pub fn prepare_equivalence_pairs(
    root: &Path,
    findings: &[Finding],
    eligibility: &HashMap<String, EquivalenceEligibility>,
    policy: &ToolPolicy,
) -> PreparedEquivalence {
    let mut indexed: Vec<_> = findings
        .iter()
        .filter_map(|finding| {
            let key = canonical_finding_key(finding);
            eligible(finding, &key, eligibility).then_some((finding, key))
        })
        .collect();
    indexed.sort_by(|(a, ak), (b, bk)| compare_position(a, b).then(ak.cmp(bk)));
    let mut buckets = HashMap::<_, Vec<usize>>::new();
    for (index, (finding, _)) in indexed.iter().enumerate() {
        buckets
            .entry((&finding.file, finding.kind, &finding.rule_id))
            .or_default()
            .push(index);
    }
    let mut windows = vec![(&[][..], 0, 0); indexed.len()];
    for bucket in buckets.values() {
        let mut next = bucket.len();
        for (i, &index) in bucket.iter().enumerate().rev() {
            if bucket
                .get(i + 1)
                .is_none_or(|other| indexed[index].1 != indexed[*other].1)
            {
                next = i + 1;
            }
            windows[index] = (bucket, next, 0);
        }
        let mut last = 0;
        for (i, &index) in bucket.iter().enumerate() {
            last = last.max(i + 1);
            while last < bucket.len()
                && indexed[bucket[last]].0.line - indexed[index].0.line <= NEARBY_LINES
            {
                last += 1;
            }
            windows[index].2 = last;
        }
    }
    let mut result = PreparedEquivalence {
        eligibility: eligibility.clone(),
        ..Default::default()
    };
    let mut selected = 0;
    let mut snapshots = HashMap::new();
    for (index, (left, left_key)) in indexed.iter().enumerate() {
        let (bucket, first, last) = windows[index];
        let count = last.saturating_sub(first);
        let take = count.min(LIMITS.pairs - selected);
        selected += take;
        result.omitted += count - take;
        for &other in &bucket[first..first + take] {
            let (right, right_key) = &indexed[other];
            let snapshot = snapshots
                .entry(left.file.clone())
                .or_insert_with(|| read_equivalence_source(root, &left.file, policy));
            let source = snapshot
                .as_ref()
                .and_then(|s| equivalence_window(s, left, right));
            if let Some(source) = source
                && let Some(pair) = make_pair(left, right, left_key, right_key, source, None)
            {
                result.pairs.push(pair);
            } else {
                result.omitted += 1;
            }
        }
    }
    drop(snapshots);
    // Related pairs are a best-effort extra: whatever happens to one, the two
    // findings stay separate, as before. They only use requests nearby pairs left.
    let nearby = result.pairs.len().next_multiple_of(LIMITS.batch_pairs);
    let mut spare = LIMITS.pairs - nearby;
    let related = related_pairs(&indexed);
    result.related_omitted = related.len();
    let mut windows = HashMap::new();
    let mut window = |index: usize| {
        let read = || {
            let finding = indexed[index].0;
            let snapshot = read_equivalence_source(root, &finding.file, policy)?;
            equivalence_window(&snapshot, finding, finding)
        };
        windows.entry(index).or_insert_with(read).clone()
    };
    for (left, right) in related {
        if spare == 0 {
            break;
        }
        if let Some(source) = window(left)
            && let Some(related) = window(right)
            && let (left, right) = (&indexed[left], &indexed[right])
            && let Some(pair) = make_pair(left.0, right.0, &left.1, &right.1, source, Some(related))
        {
            spare -= 1;
            result.related_omitted -= 1;
            result.pairs.push(pair);
        }
    }
    result
}

/// Lines within which two findings in one file are always compared.
const NEARBY_LINES: u64 = 12;

/// Every finding is compared with every other, so bound how many take part.
const RELATED_FINDINGS: usize = 200;

/// Files kept per finding when comparing what two findings cite.
const CITED_FILES: usize = 20;

/// Maintainability findings often describe one design choice from different
/// places. Pair those that cite mostly the same files, closest match first.
fn related_pairs(indexed: &[(&Finding, String)]) -> Vec<(usize, usize)> {
    let anchors: HashSet<_> = indexed.iter().map(|(f, _)| Path::new(&f.file)).collect();
    let names: HashSet<_> = anchors.iter().filter_map(|path| path.file_name()).collect();
    // Findings may shorten a path, so a trailing part of it names the same file,
    // unless both are full paths of files that have findings.
    let same_file = |a: &Path, b: &Path| {
        a == b
            || ((a.ends_with(b) || b.ends_with(a)) && !(anchors.contains(a) && anchors.contains(b)))
    };
    let cited: Vec<_> = indexed
        .iter()
        .enumerate()
        .filter(|(_, (finding, _))| finding.source == FindingSource::Maintainability)
        .take(RELATED_FINDINGS)
        .map(|(index, (finding, _))| (index, cited_files(finding, &names, same_file)))
        .collect();
    let mut pairs = Vec::new();
    for (position, (left, left_files)) in cited.iter().enumerate() {
        for (right, right_files) in &cited[position + 1..] {
            let (a, b) = (indexed[*left].0, indexed[*right].0);
            let nearby = a.file == b.file && a.line.abs_diff(b.line) <= NEARBY_LINES;
            // Each file can match only once, however short its citation is.
            let mut unmatched = right_files.clone();
            for a in left_files {
                if let Some(index) = unmatched.iter().position(|b| same_file(a, b)) {
                    unmatched.swap_remove(index);
                }
            }
            let shared = right_files.len() - unmatched.len();
            let all = left_files.len() + right_files.len() - shared;
            if !nearby && a.kind == b.kind && shared >= 2 && shared * 2 >= all {
                pairs.push((*left, *right, shared, all));
            }
        }
    }
    pairs.sort_by(|a, b| (b.2 * a.3).cmp(&(a.2 * b.3)).then(b.2.cmp(&a.2)));
    pairs.into_iter().map(|(a, b, ..)| (a, b)).collect()
}

/// Files a finding is anchored to or cites, once each. A name without a directory
/// or line only counts when another finding is in a file with that name.
fn cited_files<'a>(
    finding: &'a Finding,
    names: &HashSet<&OsStr>,
    same_file: impl Fn(&Path, &Path) -> bool,
) -> Vec<&'a Path> {
    let mut cited: Vec<_> = finding
        .body
        .split(|c: char| !(c.is_alphanumeric() || "_-./@[]:".contains(c)))
        .filter_map(|token| {
            let (path, rest) = token.split_once(':').unwrap_or((token, ""));
            let path = path.trim_end_matches('.');
            let numbered = rest.starts_with(|c: char| c.is_ascii_digit());
            let located = numbered || path.contains('/');
            let named = located && Path::new(path).extension().is_some();
            (named || names.contains(OsStr::new(path))).then_some(Path::new(path))
        })
        .chain([Path::new(&finding.file)])
        .collect();
    cited.sort_by_key(|path| std::cmp::Reverse(path.components().count()));
    let mut files: Vec<&Path> = Vec::new();
    for path in cited {
        if files.len() == CITED_FILES {
            break;
        }
        if !files.iter().any(|known| same_file(known, path)) {
            files.push(path);
        }
    }
    files
}

fn make_pair(
    left: &Finding,
    right: &Finding,
    left_key: &str,
    right_key: &str,
    source: SourceWindow,
    related_source: Option<SourceWindow>,
) -> Option<EquivalencePair> {
    if left_key.len() > LIMITS.finding_bytes || right_key.len() > LIMITS.finding_bytes {
        return None;
    }
    const VERSION: &str = "finding-equivalence-v1";
    let tuple = match &related_source {
        None => json_stringify(&(VERSION, left_key, right_key, &source, LIMITS)),
        Some(related) => json_stringify(&(VERSION, left_key, right_key, &source, related, LIMITS)),
    };
    let id = sha256(&tuple);
    let mut payload = json!({ "pair_id": id, "findings": [finding_projection(left), finding_projection(right)], "source": source });
    if let Some(related) = &related_source {
        payload["related_source"] = json!(related);
    }
    let payload = json_stringify(&payload);
    (payload.len() <= LIMITS.pair_bytes).then(|| EquivalencePair {
        id,
        tuple,
        left_key: left_key.into(),
        right_key: right_key.into(),
        left: left.clone(),
        right: right.clone(),
        source,
        related_source,
        payload,
    })
}

impl EquivalencePair {
    pub(crate) fn valid(&self) -> bool {
        self.left_key == canonical_finding_key(&self.left)
            && self.right_key == canonical_finding_key(&self.right)
            && make_pair(
                &self.left,
                &self.right,
                &self.left_key,
                &self.right_key,
                self.source.clone(),
                self.related_source.clone(),
            )
            .is_some_and(|expected| {
                self.id == expected.id
                    && self.tuple == expected.tuple
                    && self.payload == expected.payload
            })
    }
}

#[derive(Debug)]
pub struct EquivalentGroup {
    pub finding: Finding,
    pub fingerprints: BTreeSet<String>,
    pub contributors: Vec<Contributor>,
    pub contributors_complete: bool,
}

pub fn group_equivalent_findings(
    findings: &[Finding],
    prepared: &PreparedEquivalence,
    judgments: &HashMap<String, PairVerdict>,
    inline_eligible: impl Fn(&Finding) -> bool,
) -> Vec<EquivalentGroup> {
    let mut indexed: Vec<_> = findings
        .iter()
        .map(|f| (f, canonical_finding_key(f)))
        .collect();
    indexed.sort_by(|(a, ak), (b, bk)| compare_position(a, b).then(ak.cmp(bk)));
    let current: HashMap<_, _> = indexed.iter().map(|(f, k)| (k.as_str(), *f)).collect();
    let mut edges = HashMap::<&str, HashSet<&str>>::new();
    let mut related = HashSet::new();
    for pair in &prepared.pairs {
        let (a, b) = (pair.left_key.as_str(), pair.right_key.as_str());
        if judgments.get(&pair.id) == Some(&PairVerdict::Same)
            && pair.valid()
            && current
                .get(a)
                .is_some_and(|f| eligible(f, a, &prepared.eligibility))
            && current
                .get(b)
                .is_some_and(|f| eligible(f, b, &prepared.eligibility))
        {
            if pair.related_source.is_some() {
                related.extend([(a, b), (b, a)]);
                continue;
            }
            edges.entry(a).or_default().insert(b);
            edges.entry(b).or_default().insert(a);
        }
    }
    let mut groups: Vec<Vec<(&Finding, &str)>> = Vec::new();
    let mut membership = HashMap::new();
    for (finding, key) in &indexed {
        let key = key.as_str();
        let candidate = edges.get(key).and_then(|neighbors| {
            let reachable: BTreeSet<usize> = neighbors
                .iter()
                .filter_map(|k| membership.get(k).copied())
                .collect();
            reachable
                .into_iter()
                .find(|&i| groups[i].iter().all(|(_, k)| neighbors.contains(k)))
        });
        if let Some(i) = candidate {
            groups[i].push((finding, key));
            membership.insert(key, i);
        } else {
            membership.insert(key, groups.len());
            groups.push(vec![(finding, key)]);
        }
    }
    // Related matches only join whole groups, so they never split a nearby one.
    let mut joined: Vec<Vec<(&Finding, &str)>> = Vec::new();
    for group in groups {
        let same = |a: &str, b: &str| {
            related.contains(&(a, b)) || edges.get(a).is_some_and(|near| near.contains(b))
        };
        let agrees = |kept: &&mut Vec<(&Finding, &str)>| {
            !related.is_empty()
                && group
                    .iter()
                    .all(|(_, a)| kept.iter().all(|(_, b)| same(a, b)))
        };
        match joined.iter_mut().find(agrees) {
            Some(kept) => kept.extend(group),
            None => joined.push(group),
        }
    }
    let rank = |s| match s {
        Severity::Critical => 0,
        Severity::High => 1,
        Severity::Medium => 2,
        Severity::Low => 3,
    };
    joined
        .into_iter()
        .map(|members| {
            let (winner, _) = members
                .iter()
                .min_by(|(a, ak), (b, bk)| {
                    inline_eligible(b)
                        .cmp(&inline_eligible(a))
                        .then(rank(a.severity).cmp(&rank(b.severity)))
                        .then_with(|| b.confidence.total_cmp(&a.confidence))
                        .then_with(|| compare_position(a, b))
                        .then(ak.cmp(bk))
                })
                .expect("nonempty group");
            let mut finding = (*winner).clone();
            let mut seen = HashSet::new();
            let mut contributors = Vec::new();
            let mut complete = true;
            for &(_, key) in &members {
                if let Some(known) = prepared.eligibility.get(key) {
                    complete &= known.contributors_complete && !known.contributors.is_empty();
                    for contributor in &known.contributors {
                        complete &= !contributor.identity.trim_matches(js_whitespace).is_empty();
                        if seen.insert(contributor.clone()) {
                            contributors.push(contributor.clone());
                        }
                    }
                } else {
                    complete = false;
                }
            }
            if members.len() > 1 {
                let name = |c: &Contributor| {
                    c.custom_agent_name
                        .as_ref()
                        .map(|n| n.trim_matches(js_whitespace).to_owned())
                };
                finding.custom_agent_name = contributors.first().and_then(name).filter(|brand| {
                    complete
                        && !brand.is_empty()
                        && contributors.iter().all(|c| name(c).as_ref() == Some(brand))
                });
            }
            EquivalentGroup {
                finding,
                fingerprints: members
                    .iter()
                    .filter_map(|(f, _)| f.fingerprint.clone())
                    .collect(),
                contributors,
                contributors_complete: complete,
            }
        })
        .collect()
}
