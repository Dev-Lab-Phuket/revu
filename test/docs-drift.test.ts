import { describe, expect, test } from "bun:test";
import type { DocumentationClaim } from "../src/input/docs-drift.ts";
import {
  canonicalDocumentationCitation,
  docsCandidates,
  documentationScope,
  finalGateDocumentationFinding,
  gateChunkDocumentationFinding,
  gateDocumentationFinding,
  normalizeDocsPath,
  parseDocumentationClaimBody,
  prepareChunkDocumentation,
  preparedDocumentPaths,
  projectDocumentationClaims,
  selectDocumentationProjections,
} from "../src/input/docs-drift.ts";

const utf8 = new TextEncoder();
const task = {
  file: "src/api/widget.ts",
  classification: "source",
  owned_added: [{ start: 4, end: 5 }],
} as const;
const reader = (files: Record<string, string | Uint8Array>) => ({
  read: async (path: string) => {
    const value = files[path];
    return typeof value === "string"
      ? { kind: "blob" as const, bytes: utf8.encode(value) }
      : value
        ? { kind: "blob" as const, bytes: value }
        : undefined;
  },
});
const finding = (claim: DocumentationClaim, body: string, line = 4) => ({
  id: "f",
  source: "guidelines" as const,
  kind: "bug" as const,
  severity: "high" as const,
  file: task.file,
  line,
  rule_id: claim.id,
  title: "drift",
  body,
  suggestion: "bad",
  confidence: 1,
  verdict: "real" as const,
});
describe("docs drift", () => {
  test("normalizes paths and binds both rename/copy sides", () => {
    expect(normalizeDocsPath("src/a.ts")).toBe("src/a.ts");
    expect(normalizeDocsPath("../a")).toBeUndefined();
    expect(normalizeDocsPath("a\\b")).toBeUndefined();
    expect(docsCandidates("src/a/b.ts").map((x) => x.path)).toEqual([
      "src/a/README.md",
      "src/README.md",
      "README.md",
      "docs/DESIGN.md",
    ]);
    expect(
      preparedDocumentPaths([
        { status: "renamed", oldPath: "README.md", newPath: "docs/a.md" },
        { status: "copied", oldPath: "a", newPath: "docs/b.md" },
      ]),
    ).toEqual(new Set(["README.md", "docs/a.md", "a", "docs/b.md"]));
  });
  test("selects stable base claims, rejects changed docs and normalizes CRLF", async () => {
    const input = {
      base_sha: "base",
      tasks: [task],
      changes: [],
      reader: reader({ "README.md": "# API\r\nsrc/api/widget.ts\r\n", "docs/DESIGN.md": "# ignored\n" }),
    };
    const a = await projectDocumentationClaims(input);
    const b = await projectDocumentationClaims({ ...input, tasks: [task] });
    expect(a.digest).toBe(b.digest);
    expect(a.claims[0]?.text).not.toContain("\r");
    expect(
      (
        await projectDocumentationClaims({
          ...input,
          changes: [{ status: "modified", newPath: "README.md" }],
        })
      ).claims,
    ).toEqual([]);
  });
  test("projects each task separately while reusing document reads", async () => {
    let reads = 0;
    const left = { ...task, file: "src/left.ts" };
    const right = { ...task, file: "src/right.ts" };
    const result = await selectDocumentationProjections({
      base_sha: "b",
      changes: [],
      reader: {
        read: async (path) => {
          reads++;
          return path === "README.md"
            ? { kind: "blob" as const, bytes: utf8.encode("# left\n`left.ts`\n# right\n`right.ts`") }
            : { kind: "missing" as const };
        },
      },
      tasks: [
        { taskKey: "left", files: [left] },
        { taskKey: "right", files: [right] },
      ],
    });
    expect(
      result
        .get("left")
        ?.claims.map((claim) => claim.text)
        .join(),
    ).toContain("left.ts");
    expect(
      result
        .get("right")
        ?.claims.map((claim) => claim.text)
        .join(),
    ).toContain("right.ts");
    expect(reads).toBeLessThanOrEqual(3);
  });
  test("blocks parent README after changed nearest base README", async () => {
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [{ ...task, file: "src/api/widget.ts" }],
      changes: [{ status: "modified", newPath: "src/api/README.md" }],
      reader: reader({
        "src/api/README.md": "# src/api/widget.ts\nnearest",
        "src/README.md": "# src/api/widget.ts\nparent",
        "README.md": "# src/api/widget.ts\nroot",
      }),
    });
    expect(projection.claims.map((claim) => claim.path)).toEqual(["README.md"]);
    expect(projection.omissions.source_bytes).toBeGreaterThan(0);
  });
  test("deduplicates repeated task visits and retains candidate order", async () => {
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [task, task],
      changes: [],
      reader: reader({
        "src/api/README.md": "# src/api/widget.ts\nnearest",
        "README.md": "# src/api/widget.ts\nroot",
        "docs/DESIGN.md": "# src/api/widget.ts\ndesign",
      }),
    });
    expect(projection.claims.map((claim) => claim.path)).toEqual([
      "src/api/README.md",
      "README.md",
      "docs/DESIGN.md",
    ]);
    expect(projection.omissions).toEqual({ documents: 0, sections: 0, source_bytes: 0 });
  });
  test("accounts known omitted bytes and bounds final diagnostics", async () => {
    const section = `# src/api/widget.ts\n${"x".repeat(2_050)}`;
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [task],
      changes: [],
      reader: reader({ "README.md": section, "docs/DESIGN.md": section }),
    });
    expect(projection.omissions.source_bytes).toBeGreaterThan(4_000);
    expect(new TextEncoder().encode(projection.block).byteLength).toBeLessThanOrEqual(8_192);
  });
  test("recognizes closed backtick fences and rejects unclosed fences", async () => {
    for (const [value, expectedClaims] of [
      ["# src/api/widget.ts\n```\nignored\n```", 1],
      ["# src/api/widget.ts\n```\nignored", 0],
    ] as const) {
      const projection = await projectDocumentationClaims({
        base_sha: "b",
        tasks: [task],
        changes: [],
        reader: reader({ "README.md": value }),
      });
      expect(projection.claims).toHaveLength(expectedClaims);
    }
  });
  test("rejects strict utf8, unclosed fences, and overlong whole sections", async () => {
    for (const value of [
      new Uint8Array([0xff]),
      "~~~\n# src/api/widget.ts\n",
      `# src/api/widget.ts\n${"x".repeat(2049)}`,
    ])
      expect(
        (
          await projectDocumentationClaims({
            base_sha: "b",
            tasks: [task],
            changes: [],
            reader: reader({ "README.md": value }),
          })
        ).claims,
      ).toEqual([]);
  });
  test("parses exact raw claim and gates every owned line", async () => {
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [task],
      changes: [],
      reader: reader({ "README.md": "# src/api/widget.ts\nDo not call @x <img src=x>." }),
    });
    const claim = projection.claims[0];
    expect(claim).toBeDefined();
    if (!claim) return;
    expect(parseDocumentationClaimBody(`Claim: ${JSON.stringify("Do not")}\nreason`)).toEqual({
      quote: "Do not",
      body: "reason",
    });
    expect(parseDocumentationClaimBody('Claim: "x"\n')).toBeUndefined();
    const gated = gateDocumentationFinding(finding(claim, `Claim: ${JSON.stringify("Do not")}\nreason`), {
      taskFile: task.file,
      ownedAdded: task.owned_added,
      claims: [claim],
    });
    expect(gated?.severity).toBe("medium");
    expect(gated?.suggestion).toBeUndefined();
    if (!gated) return;
    expect(
      finalGateDocumentationFinding(gated, {
        taskFile: task.file,
        ownedAdded: task.owned_added,
        claims: [claim],
      }),
    ).toBeDefined();
    expect(
      gateDocumentationFinding(finding(claim, `Claim: ${JSON.stringify("Do not")}\nreason`, 3), {
        taskFile: task.file,
        ownedAdded: task.owned_added,
        claims: [claim],
      }),
    ).toBeUndefined();
    expect(canonicalDocumentationCitation(claim, "<img @x ~~~")).toContain("Documentation claim:");
  });

  test("scopes ordinary chunks and batch shares deterministic projections", async () => {
    const chunk = {
      chunk: { id: "left", files: ["src/left.ts"] },
      hunks: [
        {
          file: "src/left.ts",
          text: "@@ -1,1 +2,4 @@\n+x\n+y\n z\n+q",
          new_start: 2,
          new_lines: 4,
          added_lines: [2, 3, 5],
        },
      ],
    } as unknown as Parameters<typeof documentationScope>[0];
    expect([...documentationScope(chunk).ownedAddedByFile]).toEqual([
      [
        "src/left.ts",
        [
          { start: 2, end: 3 },
          { start: 5, end: 5 },
        ],
      ],
    ]);
    let reads = 0;
    const reader = {
      read: async (path: string) => {
        reads++;
        return path === "README.md"
          ? { kind: "blob" as const, bytes: utf8.encode("# `left.ts`\nleft") }
          : { kind: "missing" as const };
      },
    };
    const selected = await selectDocumentationProjections({
      base_sha: "b",
      changes: [],
      reader,
      tasks: [
        {
          taskKey: "left",
          files: [{ file: "src/left.ts", classification: "source", owned_added: [{ start: 2, end: 3 }] }],
        },
      ],
    });
    const projection = selected.get("left");
    if (!projection) throw new Error("missing left projection");
    const claim = projection.claims[0];
    if (!claim) throw new Error("missing documentation claim");
    expect(projection.claims.length).toBeLessThanOrEqual(3);
    expect(reads).toBeLessThanOrEqual(4);
    expect(
      gateChunkDocumentationFinding(
        { ...finding(claim, "x"), rule_id: "other" },
        { ownedAddedByFile: new Map(), projection },
        "raw",
      )?.rule_id,
    ).toBe("other");
    await expect(
      prepareChunkDocumentation({
        base_sha: "b",
        changes: [],
        reader,
        chunks: [chunk, { ...chunk, hunks: [] }],
      }),
    ).rejects.toThrow("duplicate chunk id");
  });
  test("shares nearest README outcomes and blocks parent fallback", async () => {
    const files = {
      "src/api/README.md": "# `one.ts`\nnearest one\n# `two.ts`\nnearest two",
      "src/README.md": "# parent\n`one.ts` `two.ts`",
      "README.md": "# root",
    };
    const tasks = [
      { ...task, file: "src/api/one.ts" },
      { ...task, file: "src/api/two.ts" },
    ];
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks,
      changes: [],
      reader: reader(files),
    });
    expect(projection.claims.map((claim) => claim.path)).toContain("src/api/README.md");
    expect(projection.claims.map((claim) => claim.path)).not.toContain("src/README.md");
    const rejected = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [{ ...task, file: "src/api/one.ts" }],
      changes: [],
      reader: {
        read: async (path) =>
          path === "src/api/README.md"
            ? { kind: "failure" as const, size: 9 }
            : path === "README.md"
              ? { kind: "blob" as const, bytes: utf8.encode("# root") }
              : { kind: "blob" as const, bytes: utf8.encode("# parent\n`one.ts`") },
      },
    });
    expect(rejected.claims.map((claim) => claim.path)).toContain("README.md");
    expect(rejected.omissions.source_bytes).toBe(9);
  });

  test("bounds probes once per task and preserves root evidence after missing ancestors", async () => {
    let reads = 0;
    const files = Array.from({ length: 65 }, (_, index) => ({ ...task, file: `src/d${index}/x.ts` }));
    await selectDocumentationProjections({
      base_sha: "b",
      changes: [],
      reader: {
        read: async () => {
          reads++;
          return { kind: "missing" as const };
        },
      },
      tasks: [{ taskKey: "many", files }],
    });
    expect(reads).toBeLessThanOrEqual(64);
    const root = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [{ ...task, file: "src/a/b/c/widget.ts" }],
      changes: [],
      reader: reader({ "README.md": "# `widget.ts`\nroot" }),
    });
    expect(root.claims.map((claim) => claim.path)).toEqual(["README.md"]);
    expect(root.omissions.source_bytes).toBe(0);
    const segments = Array.from({ length: 65 }, (_, index) => `d${index}`);
    const deepFile = `${segments.join("/")}/widget.ts`;
    const nearestReadme = `${segments.join("/")}/README.md`;
    const deep = await selectDocumentationProjections({
      base_sha: "b",
      tasks: [{ taskKey: "deep", files: [{ ...task, file: deepFile }] }],
      changes: [],
      reader: reader({
        [nearestReadme]: "# `widget.ts`\nnearest",
        "README.md": "# `widget.ts`\nroot",
      }),
    });
    expect(deep.get("deep")?.claims.map((claim) => claim.path)).toEqual([nearestReadme, "README.md"]);
    expect(deep.get("deep")?.omissions).toEqual({ documents: 0, sections: 0, source_bytes: 0 });
  });

  test("excludes whitespace-only ordinary and body ownership", () => {
    const ordinary = {
      chunk: { id: "space", files: ["src/space.ts"] },
      hunks: [
        {
          file: "src/space.ts",
          text: "@@ -1,1 +1,1 @@\n- \n+  ",
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    } as unknown as Parameters<typeof documentationScope>[0];
    const body = {
      ...ordinary,
      work: {
        kind: "body",
        file: "src/space.ts",
        ranges: [{ start: 1, end: 1 }],
        owned_added: [{ start: 1, end: 1 }],
        file_end: 1,
      },
    } as unknown as Parameters<typeof documentationScope>[0];
    expect(documentationScope(ordinary).ownedAddedByFile.size).toBe(0);
    expect(documentationScope(body).ownedAddedByFile.size).toBe(0);
  });

  test("deduplicates ranges before omissions and counts malformed source bytes", async () => {
    const duplicated = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [
        { ...task, file: "src/a.ts" },
        { ...task, file: "src/b.ts" },
      ],
      changes: [],
      reader: reader({ "README.md": "# `a.ts` `b.ts`\nshared" }),
    });
    expect(duplicated.omissions.sections).toBe(0);
    const malformed = "~~~\n# `widget.ts`";
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [task],
      changes: [],
      reader: reader({ "README.md": malformed }),
    });
    expect(projection.omissions.source_bytes).toBe(utf8.encode(malformed).byteLength);
  });

  test("uses bytewise ordering and admits README defaults", async () => {
    const input = {
      base_sha: "b",
      tasks: [
        { ...task, file: "src/ä.ts" },
        { ...task, file: "src/z.ts" },
      ],
      changes: [],
      reader: reader({ "README.md": "Preamble\n# General\nunmatched\n# `z.ts`\nz\n# `ä.ts`\na" }),
    };
    const a = await projectDocumentationClaims(input);
    const b = await projectDocumentationClaims({ ...input, tasks: [...input.tasks].reverse() });
    expect(a.digest).toBe(b.digest);
    expect(a.claims[0]?.text).toBe("Preamble");
    expect(a.claims[1]?.text).toContain("# General");
  });

  test("treats mixed fence markers as malformed", async () => {
    const projection = await projectDocumentationClaims({
      base_sha: "b",
      tasks: [task],
      changes: [],
      reader: reader({ "README.md": "```\n# `widget.ts`\n~~~" }),
    });
    expect(projection.claims).toEqual([]);
  });
});
