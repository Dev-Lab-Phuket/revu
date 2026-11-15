import { type DoctorCheck, checkCodexEndpoints } from "../../src/cli/doctor.ts";
import { ConfigSchema } from "../../src/config.ts";
import { inspectIsolatedCodexSdk } from "../../src/runner/codex-isolation.ts";

const operation = process.argv[2];
if (operation === "inspect") console.log(JSON.stringify(await inspectIsolatedCodexSdk()));
else {
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: {
          sub: {
            transport: "openai-codex",
            auth_file: process.argv[3],
            model_map: { "openai/probe": "gpt-5.4" },
          },
          paid: { transport: "openai-compatible", base_url: "https://paid.invalid", api_key_env: "FAKE_KEY" },
        },
        models: { "openai/**": "sub" },
        fallback: { sub: "paid" },
      },
    },
  });
  const checks: DoctorCheck[] = [];
  await checkCodexEndpoints(checks, config, {
    deep: operation !== "local",
    codexEndpoints: ["sub"],
    ci: operation === "ci",
  });
  console.log(JSON.stringify(checks));
}
