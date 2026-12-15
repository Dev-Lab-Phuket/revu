// Capture host configuration projections from the unchanged TypeScript loader.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../../src/config.ts";

const inputs = [
  { name: "defaults", toml: "" },
  { name: "explicit", toml: `[review]\nnitpicks=false\nignore=[]\nmax_tool_reads=0\nmax_cost_usd=0\n[output]\nfooter=false\n[[repos]]\npath="/revu-oracle/nonexistent"\nauthors=["SomeOne"]\n[prices.test]\ninput=4\noutput=5` },
  { name: "aliases", toml: `[review]\nmin_severity="low"\ninline_min_severity="high"\nnitpicks=false\nmax_comments=7\nmax_inline=18\nprofile="quick"\nsamples=2\n[profiles.local]\nchunk_max_files=4` },
  { name: "price-collision", toml: `[prices."deepseek/deepseek-flash"]\ninput=2\noutput=3` },
  { name: "bad-type", toml: `[review]\nmax_parallel="a"` },
  { name: "bad-bound", toml: `[retention]\ndays=0` },
  { name: "bad-toml", toml: `[review\na=true` },
  { name: "direct", toml: `[engine.direct.endpoints.owner]\ntransport="openai-codex"\n[engine.direct.endpoints.local]\ntransport="openai-compatible"\nbase_url="http://127.1.2.3/v1"\n[engine.direct.models]\n"m"="owner"\n[engine.direct.fallback]\nowner="local"` },
  { name: "unknown-model-target", toml: `[engine.direct.models]\nfoo="absent"` },
];
const dir = await mkdtemp(join(tmpdir(), "revu-config-oracle-"));
try {
  const file = join(dir, "config.toml");
  const vectors = [];
  for (const input of inputs) {
    await writeFile(file, input.toml);
    try { vectors.push({ ...input, result: await loadConfig(file) }); }
    catch (error) { vectors.push({ ...input, error: (error as Error).message }); }
  }
  await writeFile(new URL("../vectors/identity/config.json", import.meta.url), JSON.stringify(vectors, null, 2) + "\n");
} finally {
  await rm(dir, { recursive: true, force: true });
}
