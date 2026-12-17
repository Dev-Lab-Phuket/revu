import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServiceCase } from "../shared/case.ts";

const launchd = (failure: string) => async ({ root }: { root: string }) => {
  await writeFile(join(root, "bin", "launchctl"), `#!/bin/sh
printf '%s\n' "$*" >> "$REVU_SERVICE_FIXTURE/launchctl.calls"
case "$1" in bootout) exit 3;; '${failure}') printf '%s\n' "$1 failed" >&2; exit 4;; esac
`);
};
const plist = "Library/LaunchAgents/com.revu.poll.plist";

export const cases: Record<string, ServiceCase> = {
  poll_offline_empty_once: { args: ["poll", "--once"], status: 0 },
  poll_offline_modes_conflict: { args: ["poll", "--once", "--install", "--uninstall"], status: 1 },
  poll_offline_invalid_model_precedes_conflict: { args: ["poll", "--once", "--install", "--model", "no-equals"], status: 1 },
  poll_offline_bad_origin: { args: ["poll", "--once"], status: 0, artifacts: ["gh.calls"], normalize: ["sandbox"], setup: async ({ root, config }) => {
    const init = Bun.spawnSync(["git", "init", "-q", root]);
    if (init.exitCode) throw new Error("git init failed");
    await writeFile(config, `[[repos]]\npath = ${JSON.stringify(root)}\npoll = true\n`);
    await writeFile(join(root, "bin", "gh"), `#!/bin/sh
printf '%s\n' "$*" >> "$REVU_SERVICE_FIXTURE/gh.calls"
printf '%s\n' 'maintainer'
`);
  } },
  poll_offline_launchd_install: { args: ["poll", "--install"], status: 0, artifacts: ["launchctl.calls", plist], normalize: ["sandbox"], setup: launchd("none") },
  poll_offline_launchd_uninstall: { args: ["poll", "--uninstall"], status: 0, artifacts: ["launchctl.calls"], normalize: ["sandbox"], setup: launchd("none") },
  poll_offline_launchd_bootstrap_fails: { args: ["poll", "--install"], status: 1, artifacts: ["launchctl.calls", plist], normalize: ["sandbox"], setup: launchd("bootstrap") },
  poll_offline_launchd_kickstart_fails: { args: ["poll", "--install"], status: 1, artifacts: ["launchctl.calls", plist], normalize: ["sandbox"], setup: launchd("kickstart") },
};
