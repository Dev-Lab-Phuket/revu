import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfigDir } from "../src/config.ts";
import {
  buildDecisionState,
  calibrateAnswer,
  calibrationFor,
  canonicalJson,
  readDecisionCalibration,
} from "../src/stages/decision-state.ts";

test("decision state is deterministic, canonical, and bounded by UTF-8 bytes", () => {
  const source = {
    path: "src/a.ts",
    classification: "source",
    added: 1,
    removed: 0,
    changed_lines: Array(1000).fill("x"),
    hunk_headers: Array(1000).fill("h"),
    rule_ids: Array(1000).fill("r"),
  };
  const result = buildDecisionState(source, "i", "v1");
  expect(result).toBeDefined();
  if (!result) throw new Error("missing decision state");
  expect(result.state.path).toBe("src/a.ts");
  expect(result.state.classification).toBe("source");
  expect((result.state.changed_lines as string[]).length).toBe(0);
  expect((result.state.hunk_headers as string[]).length).toBe(0);
  expect(canonicalJson({ b: 1, a: undefined, values: ["b", "a"] })).toBe('{"b":1,"values":["b","a"]}');
  expect(canonicalJson({ values: ["a", "b"], b: 1 })).not.toBe(canonicalJson({ values: ["b", "a"], b: 1 }));
  expect(buildDecisionState(source, "i", "v1")?.digest).toBe(result.digest);
  const criteria = { "😀": "choice" };
  const cjk = buildDecisionState(
    { changed_lines: Array(1000).fill("漢字😀") },
    "指示😀".repeat(100),
    "v1",
    criteria,
  );
  expect(cjk).not.toBeNull();
  expect(
    Buffer.byteLength(canonicalJson({ state: cjk?.state, instructions: "指示😀".repeat(100), criteria })),
  ).toBeLessThanOrEqual(3600);
  expect(buildDecisionState({ path: "x".repeat(4000) }, "i", "v1")).toBeNull();
});

test("decision state truncates large arrays without scanning every suffix", () => {
  const result = buildDecisionState({ changed_lines: Array(100_000).fill("x") }, "i", "v1");
  const lines = result?.state.changed_lines as string[] | undefined;
  expect(result).not.toBeNull();
  expect(lines?.length).toBeGreaterThan(0);
  expect(lines?.length).toBeLessThan(100_000);
  expect(lines?.every((line) => line === "x")).toBe(true);
});

test("calibration matches sorted option keys and instruction version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-decisions-"));
  try {
    await mkdir(join(dir, "decisions"));
    await writeFile(
      join(dir, "decisions", "calibration.json"),
      JSON.stringify([
        {
          model: "m",
          question: "q",
          options: ["first", "second"],
          instructions_version: "v1",
          temperature: 2,
        },
        { model: "m", question: "q", options: ["first"], temperature: 2 },
        { model: "m", question: "q", instructions_version: "v1", temperature: 2 },
        { model: "m", question: "q", option_count: 2, temperature: 2 },
      ]),
    );
    const rows = await readDecisionCalibration(dir);
    expect(rows).toHaveLength(1);
    const calibration = calibrationFor(rows, "m", "q", ["first", "second"], "v1");
    expect(calibrateAnswer({ p_true: 0.8 }, calibration)).toMatchObject({ p_true: expect.any(Number) });
    expect(calibrationFor(rows, "m", "q", ["second", "first"], "v1")).toBeDefined();
    expect(calibrationFor(rows, "m", "q", ["first", "second"], "v2")).toBeUndefined();
    await writeFile(join(dir, "decisions", "calibration.json"), "bad");
    expect(await readDecisionCalibration(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("calibration belongs to the Revu config directory, not the engine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-calibration-owner-"));
  const configDir = defaultConfigDir({ XDG_CONFIG_HOME: join(dir, "xdg") });
  const engineDir = join(dir, "engine");
  try {
    await Promise.all([
      mkdir(join(configDir, "decisions"), { recursive: true }),
      mkdir(join(engineDir, "decisions"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(configDir, "config.toml"), ""),
      writeFile(
        join(configDir, "decisions", "calibration.json"),
        JSON.stringify([
          { model: "m", question: "q", options: ["yes"], instructions_version: "v1", temperature: 2 },
        ]),
      ),
      writeFile(
        join(engineDir, "decisions", "calibration.json"),
        JSON.stringify([
          { model: "m", question: "q", options: ["yes"], instructions_version: "v1", temperature: 9 },
        ]),
      ),
    ]);
    expect(await readDecisionCalibration(configDir)).toMatchObject([{ temperature: 2 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
