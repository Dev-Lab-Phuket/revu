/** Host-only projection of the pinned 1.6.12 CLI's piped terminal frames. */
export interface SnapshotProgress {
  phase:
    | "scanning"
    | "structure"
    | "parsing"
    | "types"
    | "communities"
    | "flows"
    | "storage"
    | "metadata"
    | "done";
  percent: number;
  completed?: number;
  total?: number;
  elapsedMs: number;
  advanced: boolean;
}

// Pinned emitters: run-analyze.js, pipeline-phases/{scan,parse-impl,structure}.js,
// scope-resolution/pipeline/phase.js, community/process-processor.js and lbug-adapter.js.
// Only scanning carries arbitrary repository path detail; all other suffixes are structured.
const count = String.raw`[0-9]+(?:,[0-9]{3})*`;
const language =
  "(?:Javascript|Typescript|Python|Java|C|Cpp|Objective-c|Csharp|Go|Ruby|Rust|Php|Kotlin|Swift|Dart|Vue|Cobol|Zig)";
const table =
  "(?:File|Folder|Function|Class|Protocol|Category|Interface|Method|CodeElement|Community|Process|Section|Struct|Enum|Macro|Typedef|Union|Namespace|Trait|Impl|TypeAlias|Const|Static|Variable|Property|Record|Delegate|Annotation|Constructor|Template|Module|Route|Tool|Destination|BasicBlock)";
const complete = (body: string) => new RegExp(`^(?:${body})$`, "u");
const phases: readonly [RegExp, SnapshotProgress["phase"]][] = [
  [
    complete(String.raw`Scanning repository\.\.\.(?: \([^\r\n]+\))?|Repository scanned successfully`),
    "scanning",
  ],
  [complete(String.raw`Analyzing project structure\.\.\.|Project structure analyzed`), "structure"],
  [
    complete(
      String.raw`Parsing [0-9]+ files in [0-9]+ chunks?\.\.\.|Parsing chunks [0-9]+-[0-9]+/[0-9]+\.\.\.(?: \((?:Parsing\.\.\.|done)\))?|Parsing chunk [0-9]+/[0-9]+(?: \(cache\))?\.\.\.(?: \((?:Parsing\.\.\.|done)\))?`,
    ),
    "parsing",
  ],
  [
    complete(
      String.raw`Resolving types(?: \((?:complete|${language}(?: \[[0-9]+/[0-9]+\])?(?:, ${count} files| — (?:extracting ${count}/${count} files|analyzing types|resolving references|linking symbols)))\))?|Computing method resolution order\.\.\.|Resolving dependency-injection edges\.\.\.`,
    ),
    "types",
  ],
  [
    complete(
      String.raw`Detecting code communities\.\.\.|Building graph for community detection\.\.\.|Running Leiden on [0-9]+ nodes, [0-9]+ edges(?: \(filtered from [0-9]+ symbols\))?\.\.\.|Found [0-9]+ communities\.\.\.|Creating membership edges\.\.\.|Community detection complete!`,
    ),
    "communities",
  ],
  [
    complete(
      String.raw`Detecting execution flows\.\.\.|Finding entry points\.\.\.|Found [0-9]+ entry points, tracing flows\.\.\.|Tracing entry point [0-9]+/[0-9]+\.\.\.|Found [0-9]+ traces, deduplicating\.\.\.|Deduped [0-9]+ → [0-9]+ unique endpoint pairs|Creating [0-9]+ process nodes\.\.\.|Process detection complete!`,
    ),
    "flows",
  ],
  [
    complete(
      String.raw`Streaming CSVs to disk\.\.\.|Loading into LadybugDB\.\.\.|Loading nodes [0-9]+/[0-9]+: ${table} \(${count} rows\)|Loading edges: ${count} across [0-9]+ CSV files|Loading edges: [0-9]+/[0-9]+ files \(${table} -> ${table}\)|Skipping search indexes\.\.\.|Search indexes skipped \(explicitly disabled\)`,
    ),
    "storage",
  ],
  [complete(String.raw`Saving metadata\.\.\.`), "metadata"],
  [complete("Done"), "done"],
];
// cli/format-elapsed.js plus analyze.js:updateBar/elapsedTimer; one optional redraw suffix.
const elapsedSuffix = / \((?:[0-9]+s|[0-9]+m [0-9]+s|[0-9]+h [0-9]+m)\)$/u;

/** Bounded frame state; unknown text never reaches the callback. No liveness inference. */
export function snapshotProgressStream(onProgress?: (value: SnapshotProgress) => void) {
  const decoder = new TextDecoder();
  const started = performance.now();
  let frame = "";
  let previous = "";
  let lastDelivery = Number.NEGATIVE_INFINITY;
  const project = (raw: string): boolean => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape parsing requires matching ESC.
    const text = raw.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[78])/g, "").trim();
    if (!text) return true;
    const match = text.match(/^[█░ ]+ ([0-9]{1,3})% \| (.{1,2048})$/u);
    if (!match || Number(match[1]) > 100) return false;
    const label = match[2];
    if (label === undefined) return false;
    const phase = phases.find(([pattern]) => pattern.test(label.replace(elapsedSuffix, "")))?.[1];
    if (!phase) return false;
    const percent = Number(match[1]);
    const counts = label.match(/^Parsing chunks [0-9]+-([0-9]+)[/]([0-9]+)/);
    const completed = counts ? Number(counts[1]) : undefined;
    const total = counts ? Number(counts[2]) : undefined;
    const validCounts =
      completed !== undefined &&
      total !== undefined &&
      Number.isSafeInteger(completed) &&
      Number.isSafeInteger(total) &&
      completed <= total &&
      total <= 1000000;
    const key = `${phase}:${percent}${validCounts ? `:${completed}/${total}` : ""}`;
    const advanced = key !== previous;
    previous = key;
    const now = performance.now();
    if (advanced || now - lastDelivery >= 1000) {
      lastDelivery = now;
      try {
        onProgress?.(
          Object.freeze({
            phase,
            percent,
            ...(validCounts ? { completed, total } : {}),
            advanced,
            elapsedMs: Math.max(0, Math.round(now - started)),
          }),
        );
      } catch {
        /* Host diagnostics cannot affect execution. */
      }
    }
    return true;
  };
  return (chunk?: Uint8Array): string => {
    let ordinary = "";
    const text = decoder.decode(chunk, { stream: chunk !== undefined });
    for (const character of text) {
      if (character === "\r" || character === "\n") {
        if (!project(frame)) ordinary += frame + character;
        frame = "";
      } else {
        frame += character;
        // Fail closed on unbounded/malformed frames, before accumulating output.
        if (frame.length > 4096) throw new Error("snapshot output exceeded limit");
      }
    }
    if (chunk === undefined && frame) {
      if (!project(frame)) ordinary += frame;
      frame = "";
    }
    return ordinary;
  };
}
