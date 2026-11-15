/** Strip only installed GitNexus server guidance, never arbitrary trailing data. */
export function jsonPrefix(text: string): string {
  const marker = text.indexOf("\n\n---");
  if (marker === -1) return text;
  const footer = text.slice(marker);
  const repo = "[^\\r\\n]{1,1024}";
  const known = [
    new RegExp(
      `^\\n\\n---\\n\\*\\*Next:\\*\\* Review d=1 items first \\(WILL BREAK\\)\\. To check affected execution flows, READ gitnexus://repo/${repo}/processes\\.$`,
    ),
    new RegExp(
      `^\\n\\n---\\n\\*\\*Next:\\*\\* Review affected processes\\. Use context\\(\\) on high-risk changed symbols\\. READ gitnexus://repo/${repo}/process/\\{name\\} for full execution traces\\.$`,
    ),
    new RegExp(
      `^\\n\\n---\\n\\*\\*Next:\\*\\* If planning changes, use impact\\(\\{target: "[^"\\r\\n]{1,200}", direction: "upstream"(?:, repo: "[^"\\r\\n]{1,1024}")?\\}\\) to check blast radius\\. To see execution flows, READ gitnexus://repo/${repo}/processes\\.$`,
    ),
  ];
  const inventory =
    "\n\n---\n**Next:** READ gitnexus://repo/{name}/context for any repo above to get its overview and check staleness. If pagination.hasMore is true, call list_repos again with offset set to pagination.nextOffset to fetch the rest.";
  if (footer !== inventory && !known.some((pattern) => pattern.test(footer)))
    throw new Error("unrecognized GitNexus guidance footer");
  const prefix = text.slice(0, marker);
  JSON.parse(prefix);
  return prefix;
}
