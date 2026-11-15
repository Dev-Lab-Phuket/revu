import type { Finding } from "../types.ts";
import {
  type SourceSnapshot,
  type SourceWindow,
  digest,
  equivalenceWindow,
  EQUIVALENCE_LIMITS as limits,
  readEquivalenceSource,
} from "./equivalence-source.ts";

export interface Contributor {
  identity: string;
  customAgentName?: string;
}
/** Validated host sidecar, bound to the canonical winner, never inferred from display names. */
export type EquivalenceEligibility = {
  source: "runner" | "memo";
  verdict: "real";
  successful?: boolean;
  kind?: "real";
  cacheValidated?: boolean;
  retained?: boolean;
  contributors?: readonly Contributor[];
  contributorsComplete?: boolean;
};
export type PairVerdict = "same" | "different" | "unsure";
export interface EquivalencePair {
  readonly id: string;
  readonly tuple: string;
  readonly leftKey: string;
  readonly rightKey: string;
  left: Finding;
  right: Finding;
  source: SourceWindow;
  payload: string;
}
export interface PreparedEquivalence {
  pairs: EquivalencePair[];
  omitted: number;
  eligibility: ReadonlyMap<string, EquivalenceEligibility>;
}
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing equivalence index");
  return value;
}
export const byteCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
export function findingProjection(f: Finding) {
  return [
    f.file,
    f.line,
    f.end_line ?? f.line,
    f.fingerprint ?? null,
    f.kind,
    f.rule_id ?? null,
    f.source,
    f.custom_agent_name?.trim() || null,
    f.title,
    f.body,
    f.suggestion ?? null,
    f.severity,
    f.confidence,
    f.verdict,
    f.verifier_reason ?? null,
  ];
}
export function canonicalFindingKey(f: Finding): string {
  return JSON.stringify(findingProjection(f));
}
export function compareCanonical(a: Finding, b: Finding): number {
  return (
    byteCompare(a.file, b.file) ||
    a.line - b.line ||
    (a.end_line ?? a.line) - (b.end_line ?? b.line) ||
    byteCompare(canonicalFindingKey(a), canonicalFindingKey(b))
  );
}
function eligible(f: Finding, evidence: EquivalenceEligibility | undefined): boolean {
  return (
    f.source !== "static" &&
    f.source !== "risk" &&
    f.verdict === "real" &&
    !!evidence &&
    evidence.verdict === "real" &&
    ((evidence.successful === true && evidence.kind === "real") ||
      (evidence.cacheValidated === true && evidence.retained === true))
  );
}
export async function prepareEquivalencePairs(input: {
  cwd: string;
  findings: readonly Finding[];
  eligibility: ReadonlyMap<string, EquivalenceEligibility>;
  ignore?: readonly string[];
}): Promise<PreparedEquivalence> {
  const eligibility = new Map([...input.eligibility].map(([key, value]) => [key, structuredClone(value)]));
  const detached = input.findings.map((f) => structuredClone(f));
  const keys = new Map(detached.map((f) => [f, canonicalFindingKey(f)]));
  const compare = (a: Finding, b: Finding) =>
    byteCompare(a.file, b.file) ||
    a.line - b.line ||
    (a.end_line ?? a.line) - (b.end_line ?? b.line) ||
    byteCompare(required(keys.get(a)), required(keys.get(b)));
  const findings = detached.sort(compare).filter((f) => eligible(f, eligibility.get(required(keys.get(f)))));
  const selected: [Finding, Finding][] = [];
  let omitted = 0;
  const buckets = new Map<string, Finding[]>();
  for (const f of findings) {
    const bucketKey = JSON.stringify([f.file, f.kind, f.rule_id ?? null]);
    const bucket = buckets.get(bucketKey) ?? [];
    bucket.push(f);
    buckets.set(bucketKey, bucket);
  }
  // Count the full sorted window without enumerating its quadratic pair set.
  const windows = new Map<Finding, { bucket: Finding[]; first: number; end: number }>();
  for (const bucket of buckets.values()) {
    let end = 0;
    const nextDifferent: number[] = [];
    for (let i = bucket.length - 1; i >= 0; i--)
      nextDifferent[i] =
        keys.get(required(bucket[i])) === keys.get(bucket[i + 1] as Finding)
          ? required(nextDifferent[i + 1])
          : i + 1;
    for (let i = 0; i < bucket.length; i++) {
      const a = required(bucket[i]);
      end = Math.max(end, i + 1);
      while (end < bucket.length && required(bucket[end]).line - a.line <= 12) end++;
      windows.set(a, { bucket, first: required(nextDifferent[i]), end });
    }
  }
  for (const a of findings) {
    const { bucket, first, end } = required(windows.get(a));
    const count = Math.max(0, end - first);
    const take = Math.min(count, limits.pairs - selected.length);
    for (let j = first; j < first + take; j++) selected.push([a, required(bucket[j])]);
    omitted += count - take;
  }
  const snapshots = new Map<string, SourceSnapshot | undefined>();
  const pairs: EquivalencePair[] = [];
  for (const [left, right] of selected) {
    if (!snapshots.has(left.file))
      snapshots.set(left.file, await readEquivalenceSource(input.cwd, left.file, input.ignore));
    const snapshot = snapshots.get(left.file);
    const source = snapshot && equivalenceWindow(snapshot, left, right);
    const projections = [findingProjection(left), findingProjection(right)];
    if (!source || projections.some((p) => Buffer.byteLength(JSON.stringify(p)) > limits.findingBytes)) {
      omitted++;
      continue;
    }
    const tuple = JSON.stringify([
      "finding-equivalence-v1",
      canonicalFindingKey(left),
      canonicalFindingKey(right),
      source,
      limits,
    ]);
    const id = digest(tuple);
    const payload = JSON.stringify({ pair_id: id, findings: projections, source });
    if (Buffer.byteLength(payload) > limits.pairBytes) {
      omitted++;
      continue;
    }
    pairs.push(
      Object.freeze({
        id,
        tuple,
        leftKey: canonicalFindingKey(left),
        rightKey: canonicalFindingKey(right),
        left: Object.freeze(structuredClone(left)),
        right: Object.freeze(structuredClone(right)),
        source: Object.freeze(source),
        payload,
      }),
    );
  }
  return { pairs, omitted, eligibility };
}

export function groupEquivalentFindings(
  findings: readonly (Finding & { fingerprint: string })[],
  prepared: PreparedEquivalence,
  judgments: ReadonlyMap<string, PairVerdict>,
  inlineEligible: (f: Finding) => boolean,
) {
  const keys = new Map<Finding, string>(findings.map((f) => [f, canonicalFindingKey(f)]));
  const current = new Map(findings.map((f) => [required(keys.get(f)), f]));
  const affirmative = new Map<string, Set<string>>();
  for (const p of prepared.pairs) {
    const left = current.get(p.leftKey);
    const right = current.get(p.rightKey);
    if (
      judgments.get(p.id) !== "same" ||
      !left ||
      !right ||
      !eligible(left, prepared.eligibility.get(p.leftKey)) ||
      !eligible(right, prepared.eligibility.get(p.rightKey)) ||
      canonicalFindingKey(p.left) !== p.leftKey ||
      canonicalFindingKey(p.right) !== p.rightKey ||
      p.tuple !== JSON.stringify(["finding-equivalence-v1", p.leftKey, p.rightKey, p.source, limits]) ||
      digest(p.tuple) !== p.id ||
      p.payload !==
        JSON.stringify({
          pair_id: p.id,
          findings: [findingProjection(p.left), findingProjection(p.right)],
          source: p.source,
        })
    )
      continue;
    for (const [a, b] of [
      [p.leftKey, p.rightKey],
      [p.rightKey, p.leftKey],
    ] as const) {
      const neighbors = affirmative.get(a) ?? new Set<string>();
      neighbors.add(b);
      affirmative.set(a, neighbors);
    }
  }
  const groups: (Finding & { fingerprint: string })[][] = [];
  const membership = new Map<string, number>();
  const compare = (a: Finding, b: Finding) =>
    byteCompare(a.file, b.file) ||
    a.line - b.line ||
    (a.end_line ?? a.line) - (b.end_line ?? b.line) ||
    byteCompare(required(keys.get(a)), required(keys.get(b)));
  for (const f of [...findings].sort(compare)) {
    const key = required(keys.get(f));
    const neighbors = affirmative.get(key);
    const reachable = [
      ...new Set(
        [...(neighbors ?? [])].flatMap((k) => {
          const index = membership.get(k);
          return index === undefined ? [] : [index];
        }),
      ),
    ].sort((a, b) => a - b);
    const index = reachable.find((i) =>
      required(groups[i]).every((m) => neighbors?.has(required(keys.get(m)))),
    );
    if (index !== undefined) {
      required(groups[index]).push(f);
      membership.set(key, index);
    } else {
      membership.set(key, groups.length);
      groups.push([f]);
    }
  }
  const severity = { critical: 0, high: 1, medium: 2, low: 3 };
  return groups.map((members) => {
    const winner = [...members].sort(
      (a, b) =>
        Number(inlineEligible(b)) - Number(inlineEligible(a)) ||
        severity[a.severity] - severity[b.severity] ||
        b.confidence - a.confidence ||
        compareCanonical(a, b),
    )[0];
    if (!winner) throw new Error("empty equivalence group");
    const known = members.flatMap((f) => prepared.eligibility.get(required(keys.get(f)))?.contributors ?? []);
    const complete = members.every((f) => {
      const provenance = prepared.eligibility.get(required(keys.get(f)));
      return (
        provenance?.contributorsComplete === true &&
        (provenance.contributors?.length ?? 0) > 0 &&
        provenance.contributors?.every((c) => c.identity.trim().length > 0)
      );
    });
    // An unchanged singleton already carries host-assigned review attribution,
    // independently of verifier eligibility. Only a semantic merge needs new
    // complete, unanimous contributor evidence before retaining that branding.
    const name =
      members.length === 1
        ? winner.custom_agent_name
        : complete && known.every((c) => c.customAgentName?.trim() === known[0]?.customAgentName?.trim())
          ? known[0]?.customAgentName?.trim()
          : undefined;
    const { custom_agent_name: _name, ...base } = winner;
    return {
      finding: { ...base, ...(name ? { custom_agent_name: name } : {}) },
      fingerprints: new Set(members.map((f) => f.fingerprint)),
      contributors: known,
      contributorsComplete: complete,
    };
  });
}
