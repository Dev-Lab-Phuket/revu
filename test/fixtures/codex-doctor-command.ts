import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DoctorDeps, runDoctor as productionDoctor } from "../../src/cli/doctor.ts";
import { ConfigSchema } from "../../src/config.ts";
export function runDoctor(deps: DoctorDeps) {
  const home = process.env.HOME;
  if (!home) throw new Error("fixture home required");
  return productionDoctor({
    ...deps,
    loadConfig: async () => {
      writeFileSync(join(home, "later-check"), "called");
      return ConfigSchema.parse({ memory: { provider: "file" }, context: { provider: "git" } });
    },
    runnerCheck: async () => ({ ok: true, detail: "offline" }),
    contextFactory: () => ({ check: async () => ({ ok: true, detail: "offline" }) }),
    probeRunner: () => {
      writeFileSync(join(home, "probe-called"), "called");
      throw new Error("offline fixture forbids inference");
    },
  });
}
