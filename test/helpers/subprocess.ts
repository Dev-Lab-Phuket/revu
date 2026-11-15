const live = new Set<Bun.Subprocess<"ignore", "pipe", "pipe">>();

function kill(proc: Bun.Subprocess<"ignore", "pipe", "pipe">): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function runChecked(
  argv: string[],
  opts: { cwd: string; timeoutMs?: number; env?: Record<string, string | undefined> },
): Promise<string> {
  const { cwd, env, timeoutMs = 3_000 } = opts;
  const proc = Bun.spawn(argv, {
    cwd,
    ...(env === undefined ? {} : { env }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  live.add(proc);
  const stdout = proc.stdout.getReader();
  const stderr = proc.stderr.getReader();
  const readers = [stdout, stderr];
  const read = async (reader: typeof stdout) => {
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  };
  const cancelReads = () => {
    for (const reader of readers) void reader.cancel().catch(() => {});
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill(proc);
    cancelReads();
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([read(stdout), read(stderr), proc.exited]);
    if (timedOut) throw new Error(`${argv.join(" ")} timed out after ${timeoutMs}ms`);
    if (code !== 0) throw new Error(err || `${argv.join(" ")} exited ${code}`);
    return out.trim();
  } finally {
    clearTimeout(timer);
    cancelReads();
    kill(proc);
    await proc.exited;
    live.delete(proc);
  }
}

export async function killLiveSubprocesses(): Promise<void> {
  const children = [...live];
  for (const proc of children) kill(proc);
  await Promise.all(children.map((proc) => proc.exited));
  for (const proc of children) live.delete(proc);
}

export const git = (cwd: string, args: string[], timeoutMs?: number) =>
  runChecked(["git", ...args], { cwd, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
