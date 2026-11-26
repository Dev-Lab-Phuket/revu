import { expect, test } from "bun:test";
import { parse } from "yaml";
import { parseGolden, serializeGolden } from "../src/bench/index.ts";
import { inputPackPromptDigest, promptDigest } from "../src/input/pack.ts";
import { appendRoleInstructions, reviewPromptDigest } from "../src/stages/review.ts";

const fixture = new URL("./fixtures/bench/", import.meta.url);
const head = "3333333333333333333333333333333333333333";

test("retry and import guidance preserves bounded seven-lens output", async () => {
  const role = await Bun.file(new URL("../prompts/correctness.md", import.meta.url)).text();
  const reviewer = await Bun.file(new URL("../agents/reviewer/prompt.md", import.meta.url)).text();
  for (const text of [
    "first attempt that fails",
    "retry or re-entry on the same instance",
    "cached promises/Futures",
    "once guards",
    "permanently cached",
    "concurrent waiters",
    "successful work stays cached",
    "intentional terminal failure",
  ]) {
    expect(role).toContain(text);
  }
  expect(role.split("<!-- lenses -->")[1]?.split("<!-- /lenses -->")[0]?.trim().split("\n")).toHaveLength(7);
  for (const text of [
    "dependency setup or test helpers",
    "newly introduced direct imports",
    "owning package manifest",
    "including dev/test dependencies",
    "transitive lockfile entry alone",
    "without a repository-wide dependency audit or installs",
    "Stay within the tool-read budget.",
    "Never edit files.",
  ]) {
    expect(reviewer).toContain(text);
  }
  expect(role + reviewer).not.toMatch(/parcel_worker|sample_codec|fixture-run-24/);
});

test("alternate entry paths and fallback copy guidance stays case-agnostic", async () => {
  const role = await Bun.file(new URL("../prompts/correctness.md", import.meta.url)).text();
  for (const text of [
    "compare relevant alternate entry paths",
    "disconnected/connected, initial load/navigation, success/failure",
    "equivalent required initialization and state setup before shared consumers run",
    "what each path actually assigns or loads",
    "concrete reachable missing-state failure",
    "changed user-visible empty/fallback copy",
    "nullable interpolation through the complete rendered sentence",
    "all/no-selection values and missing period/window inputs",
    "duplicated wording or an empty period",
    "Tests asserting the current output are evidence of behavior, not proof it is correct",
    "not style preferences or a translation-completeness audit",
  ]) {
    expect(role).toContain(text);
  }
  expect(role.split("<!-- lenses -->")[1]?.split("<!-- /lenses -->")[0]?.trim().split("\n")).toHaveLength(7);
  expect(role).not.toMatch(/parcel_worker|sample_codec|summary-note:retry-cache|fixture-run-24/);
});

test("loaded correctness guidance covers persistence, concurrency and incomplete evidence", async () => {
  const role = await Bun.file(new URL("../prompts/correctness.md", import.meta.url)).text();
  const prompt = await appendRoleInstructions("input pack", "correctness");
  expect(prompt).toBe(`input pack

## Role instructions: correctness
${role.trim()}`);
  for (const text of [
    "derive expected state from the authoritative producer, then compare it with stored state",
    "Check paired fields and artifact inventories in both directions",
    "every produced artifact must be represented",
    "every stored reference must have its backing artifact",
    "Distinguish a completed replay from a new attempt and trace both after dependencies change",
    "a successful durable replay need not perform a new write",
    "Compare write-side capacity limits with reader bounds",
    "state captured before waiting on a lock or I/O",
    "check whether that state must be refreshed before side effects",
    "do not treat an unrelated lock as synchronizing every writer",
    "trace each transformation through selection, ordering, truncation and rendering",
    "the target the bound is meant to protect survives in the final consumer-visible result",
    "For evidence-backed counts or negative results",
    "reconcile negative/zero counts against the authoritative inventory",
    "the identity relation used to match its members, not just a derived count",
    "truncated, capped, unavailable, malformed and unknown-identity inputs",
    "missing or malformed coverage must remain unknown or partial rather than become an empty successful result",
  ]) {
    expect(role).toContain(text);
    expect(prompt).toContain(text);
  }
  expect(prompt.split("<!-- lenses -->")).toHaveLength(2);
  expect(prompt.split("<!-- /lenses -->")).toHaveLength(2);
  expect(prompt.split("<!-- lenses -->")[1]?.split("<!-- /lenses -->")[0]?.trim().split("\n")).toEqual([
    "contracts: checked, none|finding ids",
    "lifecycle: checked, none|finding ids",
    "error flow: checked, none|finding ids",
    "placeholders/drift: checked, none|finding ids",
    "persistence: checked, none|finding ids",
    "concurrency/ordering: checked, none|finding ids",
    "inputs and boundaries: checked, none|finding ids",
  ]);
});

test("review cache digest binds the shipped correctness guidance", async () => {
  const readPrompt = (name: string) => Bun.file(new URL(`../prompts/${name}.md`, import.meta.url)).text();
  const [role, guidelines, security, repair] = await Promise.all(
    ["correctness", "guidelines", "security", "review-repair"].map(readPrompt),
  );
  const digest = (correctness: string) =>
    promptDigest(
      "revu-review-renderer-v2",
      inputPackPromptDigest(),
      correctness,
      guidelines ?? "",
      security ?? "",
      repair ?? "",
    );
  expect(reviewPromptDigest()).toBe(digest(role ?? ""));
  expect(reviewPromptDigest()).not.toBe(
    digest((role ?? "").replace("compare relevant alternate entry paths", "check the main path")),
  );
  expect(reviewPromptDigest()).not.toBe(
    digest(
      (role ?? "").replace("nullable interpolation through the complete rendered sentence", "interpolation"),
    ),
  );
  expect(reviewPromptDigest()).not.toBe(
    digest((role ?? "").replace("Distinguish a completed replay from a new attempt", "check durable writes")),
  );
});

test("synthetic inline record binds source, review identity and corrective patch", async () => {
  const evidence = await Bun.file(new URL("synthetic-lifecycle-evidence.json", fixture)).json();
  const golden = parseGolden(await Bun.file(new URL("synthetic-direct-import.json", fixture)).json());
  expect(parseGolden(JSON.parse(serializeGolden(golden)))).toEqual(golden);
  expect(evidence.origin).toContain("Newly authored synthetic");
  expect(golden.head_sha).toBe(head);
  expect(golden.base_sha).toBe(evidence.base_sha);
  expect(golden.entries).toHaveLength(1);
  const entry = golden.entries[0];
  if (!entry || entry.file === null || entry.comment_id === null) throw new Error("Expected inline identity");
  expect(String(evidence.comment.id)).toBe(entry.comment_id);
  expect(evidence.comment.original_commit_id).toBe(head);
  expect(evidence.comment.original_line).toBe(entry.line);
  expect(evidence.comment.path).toBe(entry.file);
  expect(evidence.comment.side).toBe(entry.side);
  expect(evidence.comment.pull_request_review_id).toBe(evidence.review.id);
  expect(evidence.review.commit_id).toBe(head);
  const source = (path: string) =>
    evidence.sources.find((item: { path: string }) => item.path === path).content as string;
  expect(source(entry.file).split("\n")[1]).toBe("import 'package:sample_codec/codec.dart';");
  const manifest = parse(source("worker/pubspec.yaml"));
  expect(manifest.dependencies.sample_codec).toBeUndefined();
  expect(manifest.dev_dependencies.sample_codec).toBeUndefined();
  expect(parse(source("worker/pubspec.lock")).packages.sample_codec.dependency).toBe("transitive");
  expect(evidence.fix.parents).toEqual([head]);
  expect(evidence.fix.sha).toBe("4444444444444444444444444444444444444444");
  const patch = (path: string) =>
    evidence.fix.files.find((item: { filename: string }) => item.filename === path).patch as string;
  expect(patch("worker/pubspec.yaml")).toContain("+  sample_codec: 0.2.0");
  expect(patch("worker/pubspec.lock")).toContain("-    dependency: transitive");
  expect(patch("worker/pubspec.lock")).toContain('+    dependency: "direct dev"');
});

test("summary-only retry observation never invents an inline identity", async () => {
  const evidence = await Bun.file(new URL("synthetic-lifecycle-evidence.json", fixture)).json();
  expect(evidence.review.id).toBe(2400);
  expect(evidence.review.body).toContain("fixture-run-24");
  expect(evidence.review.body).toContain("summary-note:retry-cache");
  expect(evidence.review.body).toContain("Retry queue setup after a transient failure");
  const storage = evidence.sources.find(
    (item: { path: string }) => item.path === "worker/lib/queue_gate.dart",
  ).content as string;
  expect(storage.split("\n").slice(2, 3).join("\n")).toContain("pending ??= createQueue()");
  const fix = evidence.fix.files.find(
    (item: { filename: string }) => item.filename === "worker/lib/queue_gate.dart",
  ).patch as string;
  expect(fix).toContain("if (pending == job) pending = null;");
  expect(fix).toContain("Error.throwWithStackTrace(failure, trace)");
  const golden = parseGolden(await Bun.file(new URL("synthetic-direct-import.json", fixture)).json());
  expect(golden.entries.some((entry) => entry.file?.endsWith("queue_gate.dart") ?? false)).toBe(false);
});
