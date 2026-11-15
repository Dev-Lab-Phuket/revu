export function hasUnsafeTextControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.codePointAt(0);
    return (
      code !== undefined &&
      (code <= 8 ||
        (code >= 11 && code <= 12) ||
        (code >= 14 && code <= 31) ||
        code === 127 ||
        (code >= 128 && code <= 159))
    );
  });
}

export function hasControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.codePointAt(0);
    return code !== undefined && (code <= 31 || (code >= 127 && code <= 159));
  });
}
