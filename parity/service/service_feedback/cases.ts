import { writeFile } from "node:fs/promises";
import { StateDb } from "../../../src/state/db.ts";
import { join } from "node:path";
import type { ServiceCase } from "../shared/case.ts";

function configure(root: string, config: string, inferred: string) {
  const checkout = join(root, "selected");
  const init = Bun.spawnSync(["git", "init", "-q", checkout]);
  if (init.exitCode) throw new Error("git init failed");
  const origin = Bun.spawnSync(["git", "-C", checkout, "remote", "add", "origin", "https://github.com/owner/name.git"]);
  if (origin.exitCode) throw new Error("git remote add failed");
  return Promise.all([
    writeFile(config, ""),
    writeFile(join(root, "bin", "gh"), `#!/bin/sh
printf '%s\n' "$*" >> "$REVU_SERVICE_FIXTURE/gh.calls"
case "$1 $2" in
  'pr view')
    if [ "$3" = --json ]; then
      [ "$PWD" = "$REVU_SERVICE_FIXTURE/selected" ] || exit 96
      printf '%s\n' '${inferred}'
      exit 0
    fi
    printf '%s\n' '{"number":7,"baseRefName":"main","baseRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","headRefName":"feature","headRefOid":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","author":{"login":"author"},"state":"OPEN","isDraft":false}' ;;
  'api graphql') printf '%s\n' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}}' ;;
  *) exit 97 ;;
esac
`),
  ]).then(() => undefined);
}

const fingerprint = "a".repeat(40);
async function prepareThread({ root, config, modelUrl }: { root: string; config: string; modelUrl?: string }) {
  const result = Bun.spawnSync(["/bin/sh", join(import.meta.dir, "thread-fixture.sh")], {
    cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root, REVU_SERVICE_FIXTURE: root,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  const head = (await Bun.file(join(root, "head")).text()).trim();
  const sample = (id: string, login: string, body: string, index: number) => ({ id, body, path: "sample.rs", originalLine: 1,
    originalCommit: { oid: head }, createdAt: `2026-01-01T00:00:0${index}Z`, author: { __typename: "User", login } });
  await writeFile(join(root,"thread.json"), JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: {
    pageInfo: {hasNextPage:false}, nodes:[{id:"thread",isResolved:false,viewerCanResolve:true,path:"sample.rs",line:1,
      comments:{pageInfo:{hasNextPage:false},nodes:[sample("original","revu[bot]",`Review finding\n\n<!-- revu:${fingerprint} -->`,0),
        sample("human","author","I have considered this carefully.",1)]}}],
  }}}}}));
  await writeFile(config, `[models]\nclassifier = "fixture/classifier"\n[engine.direct.endpoints.fixture]\ntransport = "openai-compatible"\nbase_url = ${JSON.stringify(modelUrl)}\n[engine.direct.models]\n"fixture/*" = "fixture"\n`);
  // Use v32 created by the reference layer; seed only the posted finding.
  const statePath = join(root,"state.db");
  const state = await StateDb.open(statePath);
  state.close();
  const { Database } = await import("bun:sqlite");
  const db = new Database(statePath);
  try {
    db.run("INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',7,'2026-01-01T00:00:00.000Z')");
    db.run("INSERT INTO findings(repo,pr,fingerprint,file,line,severity,comment_id,posted_at) VALUES ('owner/repo',7,?,'sample.rs',1,'medium','original','2026-01-01T00:00:00.000Z')",[fingerprint]);
  } finally { db.close(); }
}

export const cases: Record<string, ServiceCase> = {
  service_feedback_classify_and_resolve: { args:["feedback","7"],status:0,modelRequests:1,setup:prepareThread,
    artifacts:["reply-request.json","resolved"], model: async (req) => {
      if (new URL(req.url).pathname !== "/v1/chat/completions" || !JSON.stringify(await req.json()).includes("I have considered this carefully.")) throw new Error("unexpected classifier request");
      return Response.json({ choices:[{message:{content:'```json\n{"outcome":"accepted","confidence":0.9}\n```'},finish_reason:"stop"}], usage:{prompt_tokens:10,completion_tokens:4} });
    } },
  service_feedback_explicit: { args: ["feedback", "7", "--repo", "selected", "--model", "classifier=offline/model"], status: 0, artifacts: ["gh.calls"], setup: ({ root, config }) => configure(root, config, "7") },
  service_feedback_inferred: { args: ["feedback", "--repo", "selected"], status: 0, artifacts: ["gh.calls"], setup: ({ root, config }) => configure(root, config, "7") },
  service_feedback_inference_failed: { args: ["feedback", "--repo", "selected"], status: 1, artifacts: ["gh.calls"], setup: ({ root, config }) => configure(root, config, "null") },
  service_feedback_invalid_pr: { args: ["feedback", "0", "--repo", "missing"], status: 1 },
  service_feedback_config_precedes_pr: { args: ["feedback", "0"], status: 1, normalize: ["sandbox"], setup: ({ config }) => writeFile(config, "[invalid") },
};
