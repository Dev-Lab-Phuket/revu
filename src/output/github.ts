import type { Finding } from "../types.ts";
import { type InlineReviewComment, inlineBody } from "../vcs/provider.ts";
import { type ValidatedSuggestion, renderSuggestion } from "./suggestion.ts";

export interface GithubReviewPlan {
  findings: (Finding & { fingerprint?: string })[];
  inline: (Finding & { fingerprint: string })[];
  overflow: (Finding & { fingerprint?: string })[];
  comments: InlineReviewComment[];
}

export function buildGithubReviewPlan(input: {
  findings: (Finding & { fingerprint?: string })[];
  inline: (Finding & { fingerprint: string })[];
  overflow: (Finding & { fingerprint?: string })[];
  suggestions?: ReadonlyMap<string, ValidatedSuggestion>;
}): GithubReviewPlan {
  const inline = input.inline;
  const overflow = input.overflow;
  return {
    findings: [...inline, ...overflow],
    inline,
    overflow,
    comments: inline.map((finding) => {
      const suggestion = input.suggestions?.get(finding.fingerprint);
      const body = inlineBody(finding, suggestion);
      const generated = suggestion ? renderSuggestion(suggestion, finding) : "";
      const nativeRange =
        suggestion?.committable &&
        suggestion.end > suggestion.start &&
        generated !== "" &&
        body.includes(generated);
      return {
        fingerprint: finding.fingerprint,
        path: finding.file,
        line: finding.line,
        ...(nativeRange ? { end_line: suggestion.end } : {}),
        side: "RIGHT",
        body,
      };
    }),
  };
}
