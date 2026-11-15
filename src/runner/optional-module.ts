export const COMPILED_ONNX_UNSUPPORTED =
  "ONNX decisions are unsupported in compiled revu binaries; run the source/npm CLI instead.";

export type OptionalModuleResolution = { available: true; url: string } | { available: false; error: string };

export function isCompiledBinary(main = Bun.main): boolean {
  return main.includes("/$bunfs/") || /~BUN/i.test(main);
}

export function resolveOptionalModule(
  specifier: string,
  compiled = isCompiledBinary(),
): OptionalModuleResolution {
  if (compiled) return { available: false, error: COMPILED_ONNX_UNSUPPORTED };
  try {
    return { available: true, url: import.meta.resolve(specifier) };
  } catch {
    return {
      available: false,
      error: `optional package ${specifier} is not resolvable; install it with bun add --optional ${specifier}`,
    };
  }
}
