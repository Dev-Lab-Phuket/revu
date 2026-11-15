import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertOwnedTestPath, testChildEnv } from "../helpers/isolation.ts";
import { testSandbox } from "../preload.ts";

test("owned child resource boundary", () => {
  const escapeKey = process.env.ISOLATION_ESCAPE;
  if (escapeKey) {
    process.env[escapeKey] = "/synthetic-outside-sandbox";
    return;
  }
  const target = process.env.ISOLATION_TARGET;
  if (target) {
    // Explicit test resource access must pass the ownership boundary before opening.
    assertOwnedTestPath(testSandbox.sandbox, target);
    writeFileSync(target, "owned child write");
  } else {
    const env = testChildEnv();
    expect(env.HOME).toBe(testSandbox.sandbox);
    expect(env.XDG_CONFIG_HOME).toBe(testSandbox.sandbox);
    expect(env.REVU_STATE_PATH).toBe(testSandbox.statePath);
    expect(env.TMPDIR).toBe(tmpdir());
    writeFileSync(join(tmpdir(), "owned-temp"), "safe");
  }
});
