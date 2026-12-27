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
    pub pairs: Vec<EquivalencePair>,
    pub omitted: usize,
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
                .entry(left.file.as_str())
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
    result
}

type Member<'a> = (&'a Finding, &'a str);
type SameEdges<'a> = HashMap<&'a str, HashSet<&'a str>>;

fn prepare_related_pairs(
    root: &Path,
    groups: &[Vec<Member<'_>>],
    eligibility: &HashMap<String, EquivalenceEligibility>,
    posted: &BTreeSet<String>,
    policy: &ToolPolicy,
    capacity: usize,
) -> (Vec<EquivalencePair>, usize) {
    let mut indexed: Vec<_> = groups
        .iter()
        .filter(|group| {
            group.iter().all(|(f, _)| {
                f.source == FindingSource::Maintainability
                    && !f.fingerprint.as_ref().is_some_and(|fp| posted.contains(fp))
            })
        })
        .flatten()
        .copied()
        .filter(|(f, key)| eligible(f, key, eligibility))
        .collect();
    indexed.sort_by(|(a, ak), (b, bk)| compare_position(a, b).then(ak.cmp(bk)));
    let related = related_pairs(&indexed);
    let found = related.len();
    let mut snapshots = HashMap::new();
    let mut windows = HashMap::new();
    let mut window = |index: usize| {
        let read = || {
            let finding = indexed[index].0;
            let snapshot = snapshots
                .entry(finding.file.as_str())
                .or_insert_with(|| read_equivalence_source(root, &finding.file, policy));
            equivalence_window(snapshot.as_ref()?, finding, finding)
        };
        windows.entry(index).or_insert_with(read).clone()
    };
    let pairs = related
        .into_iter()
        .filter_map(|(left, right)| {
            let (a, ak) = indexed[left];
            let (b, bk) = indexed[right];
            make_pair(a, b, ak, bk, window(left)?, Some(window(right)?))
        })
        .take(capacity)
        .collect();
    (pairs, found)
}

/// Lines within which two findings in one file are always compared.
const NEARBY_LINES: u64 = 12;

/// Every finding is compared with every other, so bound how many take part.
const RELATED_FINDINGS: usize = 200;

/// Files kept per finding when comparing what two findings cite.
const CITED_FILES: usize = 20;

/// Maintainability findings often describe one design choice from different
/// places. Pair those that cite mostly the same files, closest match first.
fn related_pairs(indexed: &[Member<'_>]) -> Vec<(usize, usize)> {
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
            let token = token.trim_end_matches(['.', ':']);
            let token = unbracket_citation(token);
            let (path, rest) = token.split_once(':').unwrap_or((token, ""));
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

fn unbracket_citation(token: &str) -> &str {
    let Some(inner) = token.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return token;
    };
    let mut depth = 0;
    for byte in inner.bytes() {
        match byte {
            b'[' => depth += 1,
            b']' if depth == 0 => return token,
            b']' => depth -= 1,
            _ => (),
        }
    }
    if depth == 0 { inner } else { token }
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
    let indexed = index_findings(findings);
    let edges = nearby_edges(&indexed, prepared, judgments);
    render_groups(
        nearby_groups(&indexed, &edges).groups,
        &prepared.eligibility,
        inline_eligible,
    )
}

fn nearby_edges<'a>(
    indexed: &[(&Finding, String)],
    prepared: &'a PreparedEquivalence,
    judgments: &HashMap<String, PairVerdict>,
) -> SameEdges<'a> {
    let current: HashSet<_> = indexed.iter().map(|(_, key)| key.as_str()).collect();
    same_edges(&prepared.pairs, judgments, &prepared.eligibility, |key| {
        current.contains(key)
    })
}

fn index_findings(findings: &[Finding]) -> Vec<(&Finding, String)> {
    let mut indexed: Vec<_> = findings
        .iter()
        .map(|f| (f, canonical_finding_key(f)))
        .collect();
    indexed.sort_by(|(a, ak), (b, bk)| compare_position(a, b).then(ak.cmp(bk)));
    indexed
}

fn same_edges<'a>(
    pairs: &'a [EquivalencePair],
    judgments: &HashMap<String, PairVerdict>,
    eligibility: &HashMap<String, EquivalenceEligibility>,
    mut is_current: impl FnMut(&str) -> bool,
) -> SameEdges<'a> {
    let mut edges = SameEdges::new();
    for pair in pairs {
        let (a, b) = (pair.left_key.as_str(), pair.right_key.as_str());
        if judgments.get(&pair.id) == Some(&PairVerdict::Same)
            && pair.valid()
            && is_current(a)
            && is_current(b)
            && eligible(&pair.left, a, eligibility)
            && eligible(&pair.right, b, eligibility)
        {
            edges.entry(a).or_default().insert(b);
            edges.entry(b).or_default().insert(a);
        }
    }
    edges
}

struct NearbyPartition<'a> {
    groups: Vec<Vec<Member<'a>>>,
    membership: HashMap<&'a str, usize>,
}

fn nearby_groups<'a>(
    indexed: &'a [(&'a Finding, String)],
    edges: &SameEdges<'_>,
) -> NearbyPartition<'a> {
    let mut groups: Vec<Vec<Member<'_>>> = Vec::new();
    let mut membership = HashMap::new();
    for (finding, key) in indexed {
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
    NearbyPartition { groups, membership }
}

// Start from related edges, so untouched groups need no work before rendering.
fn join_related<'a>(
    mut partition: NearbyPartition<'a>,
    nearby: &SameEdges<'_>,
    related: &SameEdges<'_>,
) -> Vec<Vec<Member<'a>>> {
    let NearbyPartition { groups, membership } = &mut partition;
    let active: BTreeSet<_> = related.keys().map(|key| membership[key]).collect();
    for index in active {
        let mut hits = std::collections::BTreeMap::<usize, (usize, bool)>::new();
        for &(_, key) in &groups[index] {
            let far = related.get(key);
            let close = nearby.get(key);
            for other in close.into_iter().flatten().chain(
                far.into_iter()
                    .flatten()
                    .filter(|k| !close.is_some_and(|near| near.contains(*k))),
            ) {
                let prior = membership[other];
                if prior < index {
                    let (count, has_related) = hits.entry(prior).or_default();
                    *count += 1;
                    *has_related |= far.is_some_and(|far| far.contains(other));
                }
            }
        }
        if let Some(prior) = hits.into_iter().find_map(|(prior, (count, has_related))| {
            (has_related && count == groups[index].len() * groups[prior].len()).then_some(prior)
        }) {
            let members = std::mem::take(&mut groups[index]);
            membership.extend(members.iter().map(|&(_, key)| (key, prior)));
            groups[prior].extend(members);
        }
    }
    partition.groups
}

fn render_groups(
    groups: Vec<Vec<Member<'_>>>,
    eligibility: &HashMap<String, EquivalenceEligibility>,
    inline_eligible: impl Fn(&Finding) -> bool,
) -> Vec<EquivalentGroup> {
    let rank = |s| match s {
        Severity::Critical => 0,
        Severity::High => 1,
        Severity::Medium => 2,
        Severity::Low => 3,
    };
    groups
        .into_iter()
        .filter(|members| !members.is_empty())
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
                if let Some(known) = eligibility.get(key) {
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
