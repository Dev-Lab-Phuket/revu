export const REPO_CONFIG_FILES = [".revu.yaml", ".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"] as const;

export type RepoConfigSource = "yaml" | "coderabbit";
export interface RepoConfig {
  path: string;
  dir: string;
  source: RepoConfigSource;
  text: string;
  ignored: string[];
}
export type RepoConfigReader = (path: string) => Promise<string | undefined>;

export async function resolveRepoConfig(
  file: string,
  read: RepoConfigReader,
): Promise<RepoConfig | undefined> {
  const parts = normalizePath(file).split("/").slice(0, -1);
  for (let i = parts.length; i >= 0; i--) {
    const dir = parts.slice(0, i).join("/");
    const candidates = REPO_CONFIG_FILES.map((name) => (dir ? `${dir}/${name}` : name));
    const texts = await Promise.all(candidates.map(read));
    const selected = texts.findIndex((text) => text !== undefined);
    const path = candidates[selected];
    const text = texts[selected];
    if (!path || text === undefined) continue;
    return {
      path,
      dir,
      source: selected < 2 ? "yaml" : "coderabbit",
      text,
      ignored: candidates.slice(selected + 1).filter((_, index) => texts[index + selected + 1] !== undefined),
    };
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}
