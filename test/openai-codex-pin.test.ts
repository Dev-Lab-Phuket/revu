import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getModel, getModels, getProviders } from "@mariozechner/pi-ai";
import {
  getOAuthApiKey,
  getOAuthProvider,
  loginOpenAICodex,
  refreshOpenAICodexToken,
} from "@mariozechner/pi-ai/oauth";
import { assertResolvedPackage } from "./helpers/resolved-package.ts";

const packageName = "@mariozechner/pi-ai";
const pinnedVersion = "0.73.1";

describe("OpenAI Codex integration dependency", () => {
  test("pins the exact installed pi-ai version", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const { manifest: installed } = assertResolvedPackage(
      packageName,
      pinnedVersion,
      new URL(import.meta.url),
    );
    expect(manifest.dependencies[packageName]).toBe(pinnedVersion);
    expect(manifest.devDependencies?.[packageName]).toBeUndefined();
    const lock = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
    expect(lock).toContain(`"${packageName}": "${pinnedVersion}"`);
    expect(lock).toContain(`"${packageName}": ["${packageName}@${pinnedVersion}"`);
    expect(installed.name).toBe(packageName);
    expect(installed.version).toBe(pinnedVersion);
    expect(installed.license).toBe("MIT");
    expect(Object.keys(installed.exports).sort()).toEqual(
      [
        ".",
        "./oauth",
        "./google",
        "./mistral",
        "./anthropic",
        "./google-vertex",
        "./bedrock-provider",
        "./openai-responses",
        "./openai-completions",
        "./azure-openai-responses",
        "./openai-codex-responses",
      ].sort(),
    );
  });

  test("imports the OAuth runtime exports without authentication or requests", () => {
    expect(typeof loginOpenAICodex).toBe("function");
    expect(typeof getOAuthApiKey).toBe("function");
    expect(typeof refreshOpenAICodexToken).toBe("function");
    expect(typeof getOAuthProvider).toBe("function");
    expect(getOAuthProvider("openai-codex")).toBeDefined();
  });

  test("exposes the stable model registry without making requests", () => {
    expect(typeof getProviders).toBe("function");
    expect(typeof getModels).toBe("function");
    expect(typeof getModel).toBe("function");
    expect(getProviders()).toContain("openai-codex");
    const models = getModels("openai-codex");
    expect(models.length).toBeGreaterThan(0);
    expect(models).toContainEqual(getModel("openai-codex", "gpt-5.4"));
    for (const model of models) {
      expect(model.provider).toBe("openai-codex");
      expect(model.api).toBe("openai-codex-responses");
    }
  });
});
