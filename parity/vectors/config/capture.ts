// Run offline from the workspace root: bun parity/vectors/config/capture.ts
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfigPath, loadConfig, repoRuntimeOverrides, resolveRepoRuntimeConfig } from "../../../src/config.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "revu-config-capture-")));
const home = join(root, "home");
const xdg = join(root, "xdg");
const work = join(root, "repo");

const base = `[review]
unknown_review_key = true
nitpicks = true
ignore = ["host"]
[profiles.custom]
chunk_max_files = 4
[[repos]]
path = "~/../repo"
authors = ["SomeOne"]
profile = "quick"
nitpicks = true
scan = true
ignore = ["repo"]
[prices."deepseek/deepseek-flash"]
input = 2
output = 3
[prices.custom]
input = 4
output = 5
`;
const configured = `[review]
security_mode = "lens"
reviewers = ["security"]
caller_evidence = true
evidence_read_budget = 4
doc_inline_tokens = 20
agents_md_rules = false
review_tests = "full"
second_sample = "risk"
gate = "shadow"
delta_classes = true
escalate_on_risk = false
max_parallel = 4
escalate_max_files = 12
escalate_fan_in = 3
escalate_max_diff_lines = 500
max_planned_runs = 17
max_cost_usd = 0
walkthrough = true
reviewer_effort = { correctness = "high" }
task_timeout_ms = { correctness = 123 }
max_turns = { correctness = 5 }
samples = { correctness = 2 }
chunk_max_files = 5
chunk_max_lines = 100
[profiles.custom]
reviewers = ["guidelines"]
max_tool_reads = 0
verifier_effort = "medium"
correctness_model = "correctness_tests"
verify = false
[engine]
default_backend = "direct"
routes = { correctness = "direct" }
task_timeout_ms = 1000
max_turns = 5
[[repos]]
path = "~/../repo"
linked = ["~/../linked"]
poll = true
scan = true
scan_issues = true
scan_close_resolved = false
scan_interval_minutes = 120
scan_fallback_owner = " Person "
post = true
fix_agent = true
learnings = "repo"
teachers = ["Teacher"]
authors = ["SomeOne"]
full_hunks = ["src/**"]
security_paths = ["auth/**"]
fix_branch_prefix = "fix/rust"
fix_verify = "cargo check"
[[repos.static]]
name = "annotations"
runner = "ci"
source = "annotations"
check = "check"
[[repos.static]]
name = "linter"
runner = "docker"
cmd = "lint"
image = "parity"
artifact = "report"
format = "sarif"
[[repos]]
path = "~/../linked"
[retention]
enabled = false
days = 1
[context]
provider = "gitnexus"
qmd = true
[memory]
provider = "hindsight"
[documentation]
enabled = true
npm_packages = ["revu", "revu"]
[checks]
secrets = false
config_syntax = false
osv_packages = ["@scope/name", "@scope/name"]
[webhook]
listen = "localhost:1234"
path = "/hook"
secret_file = "secret"
max_body_bytes = 123
max_queue = 3
max_queue_per_pr = 2
max_command_age_hours = 0.5
[github]
auth = "app"
app_id = 17
private_key_path = "app.pem"
installations = { "owner/name" = 9 }
approve = "shadow"
[output]
footer = false
footer_url = "https://example.invalid"
footer_label = "Parity"
[tui]
theme = "fixture"
variant = "light"
syntax_downloads = false
[models]
maintainability = "fixture/maintainer"
gate = "fixture/gate"
ask = "fixture/ask"
fixer = "fixture/fix"
[prices.custom]
input = 4
output = 5
cached_input = 2
cache_write = 6
[decisions]
backend = "laya-http"
url = "http://127.0.0.1:9000"
timeout_ms = 123
[decisions.onnx]
model_dir = "./models"
load_timeout_ms = 120
threads = 2
worker = "off"
[decisions.gate]
mode = "shadow"
[decisions.second_sample]
mode = "active"
[decisions.verify_prefilter]
mode = "shadow"
drop_below = 0.12
[decisions.reply]
mode = "active"
[fix]
max_files = 1
max_diff_bytes = 500
timeout_ms = 1000
verify_timeout_ms = 500
max_cost_usd = 1.25
[poll]
max_daily_cost_usd = 0
[hindsight]
url = "http://localhost:1234"
bank_template = "review::{repo}"
recall_dev_bank = true
enabled = false
mutation_timeout_ms = 1500
`;
const direct = `[engine.direct.endpoints.owner]
transport = "openai-codex"
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "http://127.0.0.1:3000/v1"
provider_pin = { "fixture/model" = ["provider"] }
[engine.direct.endpoints.anthropic]
transport = "anthropic"
base_url = "https://api.example.invalid"
api_key_env = "PARITY_API_KEY"
max_tokens = 20000
thinking = true
[engine.direct.models]
"m" = "owner"
[engine.direct.fallback]
owner = "gateway"
`;

interface Input {
  name: string;
  xdg?: boolean;
  explicit?: string;
  files?: Record<string, string>;
  directories?: string[];
}
const runtimeFile = (name: string, contents: string): Input => ({
  name, explicit: "settings.toml", files: { "repo/settings.toml": base, "repo/.revu.yaml": contents },
});
const inputs: Input[] = [
  { name: "missing-default" },
  { name: "explicit-missing-no-fallback", explicit: "missing.toml", files: { "home/.config/revu/config.toml": "invalid" } },
  { name: "home", files: { "home/.config/revu/config.toml": "[review]\nmax_inline=7" } },
  { name: "xdg-over-home", xdg: true, files: { "home/.config/revu/config.toml": "invalid", "xdg/revu/config.toml": "[review]\nmax_inline=8" } },
  { name: "explicit-over-xdg", xdg: true, explicit: "chosen.toml", files: { "xdg/revu/config.toml": "invalid", "repo/chosen.toml": "[review]\ninline_min_severity='high'\nmin_severity='low'\nnitpicks=false\nmax_inline=18\nmax_comments=7\nignore=[]\nmax_tool_reads=0\nprofile='quick'\nsamples=2\n[profiles.custom]\nchunk_max_files=4\n[output]\nfooter=false" } },
  { name: "configured-host-schema", files: { "home/.config/revu/config.toml": configured } },
  { name: "direct-valid", files: { "home/.config/revu/config.toml": direct } },
  { name: "direct-unknown-key", files: { "home/.config/revu/config.toml": "[engine.direct]\nunknown=true" } },
  { name: "direct-legacy-engine", files: { "home/.config/revu/config.toml": "[engine]\nrunner='opencode'" } },
  { name: "direct-missing-model-target", files: { "home/.config/revu/config.toml": "[engine.direct.models]\nm='absent'" } },
  { name: "bad-toml", files: { "home/.config/revu/config.toml": "[review\na=true" } },
  { name: "strict-retention", files: { "home/.config/revu/config.toml": "[retention]\nunknown=true" } },
  { name: "yaml-precedence", explicit: "settings.toml", files: {
    "repo/settings.toml": base,
    "repo/.revu.yaml": "revu: {profile: custom, nitpicks: false, ignore: [], scan: false, engine: {direct: {}}}\n",
    "repo/.revu.yml": "revu: {profile: deep}\n",
    "repo/.coderabbit.yaml": "revu: {profile: triage}\n",
  } },
  { name: "yaml-yml-fallback", files: { "repo/.revu.yml": "revu: {scan: false, ignore: [], scan_fallback_owner: ' Person '}\n", "repo/.coderabbit.yml": "revu: {scan: true}\n" } },
  { name: "yaml-coderabbit-only", files: { "repo/.coderabbit.yaml": "revu: {scan: true}\n" } },
  runtimeFile("yaml-missing-block", "reviews: {}\n"),
  runtimeFile("yaml-null", "revu: null\n"),
  runtimeFile("yaml-scalar", "revu: false\n"),
  runtimeFile("yaml-empty-object", "revu: {}\n"),
  runtimeFile("yaml-unknown-only", "revu: {unrecognized: true}\n"),
  runtimeFile("yaml-invalid-syntax", "revu: [\n"),
  runtimeFile("yaml-invalid-schema", "revu: {nitpicks: 'false'}\n"),
  runtimeFile("yaml-agents", "revu: {agents: [{name: ' Local ', instructions: Check, include: ['src/**'], exclude: ['src/test/**']}]}\n"),
  runtimeFile("yaml-agents-strict", "revu: {agents: [{name: Local, instructions: Check, unknown: true}]}\n"),
  runtimeFile("yaml-unknown-profile", "revu: {profile: not-configured}\n"),
  { name: "yaml-read-failure", directories: ["repo/.revu.yaml"], files: { "repo/.revu.yml": "revu: {scan: true}\n" } },
];

// Only the stable diagnostic prefix is a contract. YAML, filesystem and schema
// libraries can append different explanations for the same failing operation.
function diagnostics(values: string[]) {
  return values.map((value) => value.match(/^(?:Repo config ignored:|\.revu\.ya?ml: revu ignored:)/)?.[0] ?? value);
}

try {
  const paths = [{}, { HOME: "." }, { HOME: "" }, { HOME: home },
    { HOME: home, XDG_CONFIG_HOME: xdg }, { HOME: home, XDG_CONFIG_HOME: "" }]
    .map(({ HOME, XDG_CONFIG_HOME }) => ({ home: HOME, xdg: XDG_CONFIG_HOME, path: defaultConfigPath({ HOME, XDG_CONFIG_HOME }) }));
  const cases = [];
  for (const input of inputs) {
    for (const dir of [home, xdg, work]) {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir);
    }
    for (const directory of input.directories ?? []) await mkdir(join(root, directory));
    for (const [path, text] of Object.entries(input.files ?? {})) {
      const dest = join(root, path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, text);
    }
    process.env.HOME = home;
    if (input.xdg) process.env.XDG_CONFIG_HOME = xdg;
    else delete process.env.XDG_CONFIG_HOME;
    process.chdir(work);
    let config;
    try { config = await loadConfig(input.explicit); }
    catch (error) {
      cases.push({ ...input, hostError: (error as Error).message });
      continue;
    }
    const extracted = await repoRuntimeOverrides(work);
    const runtime = { ...extracted, diagnostics: diagnostics(extracted.diagnostics) };
    try {
      const effective = await resolveRepoRuntimeConfig(config, config.repos.find((repo) => repo.path === work), work);
      cases.push({ ...input, config, runtime, effective: { repo: effective.repo ?? null, diagnostics: diagnostics(effective.diagnostics) } });
    } catch (error) {
      cases.push({ ...input, config, runtime, effectiveError: (error as Error).message });
    }
  }
  const replaceRoot = (_key: string, value: unknown) => typeof value === "string" ? value.replaceAll(root, "<sandbox>") : value;
  await writeFile(new URL("./composed.json", import.meta.url), JSON.stringify({ paths, cases }, replaceRoot, 2) + "\n");
} finally {
  process.chdir(dirname(root));
  await rm(root, { recursive: true, force: true });
}
