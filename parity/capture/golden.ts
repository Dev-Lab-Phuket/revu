import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

interface Case { args: string[]; groups?: string[]; normalize?: string[] }
const project = process.cwd();
const inventory = resolve(project, process.argv[2] ?? "crates/revu/tests/golden");
const bun = process.execPath;

async function files(dir: string, relative = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(dir, relative), { withFileTypes: true })) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) out.push(...await files(dir,path));
    else if (entry.isFile()) out.push(path);
    else throw new Error(`Unsupported fixture entry: ${path}`);
  }
  return out.sort();
}

async function cases(dir: string): Promise<string[]> {
  const entries = await readdir(dir,{withFileTypes:true});
  if (entries.some((e)=>e.isFile() && e.name === "case.json")) return [dir];
  return (await Promise.all(entries.filter((e)=>e.isDirectory()).map((e)=>cases(join(dir,e.name))))).flat().sort();
}

function validateArgs(args: string[], dir: string) {
  for (const arg of args) {
    // The CLI accepts both separate and inline values, with path expansion
    // for ~. Check positionals too (e.g. learnings apply <proposal-file>).
    const value = arg.startsWith("--") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
    if (isAbsolute(value) || value.startsWith("~") || value.includes("\\") || value.split("/").includes("..")) {
      throw new Error(`Unsafe fixture argument in ${dir}: paths must stay relative to the sandbox`);
    }
  }
}

async function checkDirectory(path: string) {
  const info = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return false;
  if (!info.isDirectory()) throw new Error(`Unsupported fixture directory: ${path}`);
  return true;
}

async function checkExpected(expected: string) {
  if (await checkDirectory(expected)) await files(expected);
}

async function bounded(stream: ReadableStream<Uint8Array>, budget: {left:number}, abort: AbortController) {
  const reader = stream.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    budget.left -= value.byteLength;
    if (budget.left < 0) { abort.abort(); throw new Error("TypeScript CLI output cap exceeded"); }
    chunks.push(value);
  }
}

const inventoryCases = await checkDirectory(inventory) ? await cases(inventory) : [];
if (!inventoryCases.length) throw new Error("No golden cases found");
for (const dir of inventoryCases) {
  const spec: Case = JSON.parse(await readFile(join(dir,"case.json"),"utf8"));
  if (!Array.isArray(spec.args) || spec.args.some((x)=>typeof x!=="string") || spec.normalize?.some((x)=>x!=="sandbox")) throw new Error(`Invalid case: ${dir}`);
  validateArgs(spec.args, dir);
  const expected = join(dir, "expected");
  await checkExpected(expected);
  const root = await mkdtemp(join(tmpdir(), "revu-golden-capture-"));
  try {
    const child = join(root,"child");
    const cwd = join(root,"work");
    await mkdir(child);
    await mkdir(cwd);
    const input = join(dir,"input");
    if (await checkDirectory(input)) {
      for (const path of await files(input)) {
        const dest=join(cwd,path);
        await mkdir(resolve(dest,".."),{recursive:true});
        await cp(join(input,path),dest);
      }
    }
    const abort = new AbortController();
    const proc = Bun.spawn([bun,"run",join(project,"src/cli/index.ts"),...spec.args], {
      cwd,
      env:{ PATH:"/usr/bin:/bin", HOME:child, XDG_CONFIG_HOME:child, XDG_DATA_HOME:child, REVU_STATE_PATH:join(child,"state.db"), TMPDIR:child,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH:"0",
        GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_SYSTEM:"/dev/null", GIT_TERMINAL_PROMPT:"0", GIT_ALLOW_PROTOCOL:"" },
      stdin:"ignore",stdout:"pipe",stderr:"pipe",signal:abort.signal,killSignal:"SIGKILL",
    });
    const timer = setTimeout(() => abort.abort(), 5000);
    try {
      const budget={left:1024*1024};
      const [stdout,stderr,status] = await Promise.all([bounded(proc.stdout,budget,abort),bounded(proc.stderr,budget,abort),proc.exited]);
      if (abort.signal.aborted || proc.signalCode !== null) throw new Error(`TypeScript CLI timed out or was killed: ${dir}`);
      const normalize = (bytes:Buffer) => spec.normalize?.includes("sandbox") ? replaceBytes(replaceBytes(bytes,cwd,"<sandbox>"),child,"<sandbox>") : bytes;
      await checkExpected(expected);
      await mkdir(expected,{recursive:true});
      const written = await files(cwd);
      await rm(join(expected,"files"),{force:true,recursive:true});
      if (written.length) await cp(cwd,join(expected,"files"),{recursive:true});
      const childFiles = await files(child);
      await rm(join(expected,"home-files"),{force:true,recursive:true});
      if (childFiles.length) await cp(child,join(expected,"home-files"),{recursive:true});
      // Replace directory entries instead of opening existing output files
      // for writing; even a hard link must not modify its other names.
      const staged = await mkdtemp(join(expected, ".capture-"));
      try {
        for (const [name, bytes] of [["stdout", normalize(stdout)], ["stderr", normalize(stderr)], ["status", `${status}\n`]] as const) {
          const file = join(staged, name);
          await writeFile(file, bytes);
          await rename(file, join(expected, name));
        }
      } finally {
        await rm(staged, { force: true, recursive: true });
      }
    } finally {
      clearTimeout(timer);
      if (proc.exitCode===null && proc.signalCode===null) proc.kill("SIGKILL");
      await proc.exited;
    }
  } finally {
    await rm(root,{force:true,recursive:true});
  }
}

function replaceBytes(bytes:Buffer, from:string, to:string):Buffer {
  const chunks=[];
  let offset=0;
  for (let i=bytes.indexOf(from,offset);i>=0;i=bytes.indexOf(from,offset)) {
    chunks.push(bytes.subarray(offset,i),Buffer.from(to));
    offset=i+Buffer.byteLength(from);
  }
  chunks.push(bytes.subarray(offset));
  return Buffer.concat(chunks);
}
