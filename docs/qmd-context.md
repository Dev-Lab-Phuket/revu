# Scoped QMD wiki context

Revu optionally includes bounded, untrusted wiki excerpts in review prompts.
It searches an existing host QMD index; it does not create, update, or embed one.

1. Make the `qmd` executable available on the host `PATH`. Use an existing
   collection or register your documentation directory yourself, for example
   `qmd --index index collection add /absolute/path/to/wiki --name team-docs`.
2. In `~/.config/revu/config.toml` (or `$XDG_CONFIG_HOME/revu/config.toml`), add:

   ```toml
   [context]
   qmd = true

   [context.qmd_collections]
   "owner/repo" = ["team-docs"]
   ```

   Use the lowercase GitHub `owner/repo` from the checkout's single local
   `remote.origin.url`, not a directory name. Git linked worktrees use their
   shared repository config. For a fork PR, map the base repository being
   reviewed, not the fork identified by the head metadata. Each mapping takes
   1–8 distinct collection names, at most 64 characters each, beginning with an
   ASCII letter or digit and containing only letters, digits, `_` and `-`.
3. Run `revu doctor` from that checkout or worktree. It checks only mapped
   collections and reports availability and document counts when it can read
   a complete supported listing. A missing host index is unavailable; Doctor
   does not create it. It also skips QMD if the effective origin disagrees with
   the shared origin. It does not issue review queries or print document names,
   content, or subprocess diagnostics.

**Migration:** An old `[context] qmd = true` without a matching mapping no
longer searches anything. Add the explicit mapping above or disable QMD. With
no trusted repository identity, no mapping, or a failed lookup, reviews proceed
without wiki excerpts. An implicitly discovered checkout-relative config
cannot grant QMD access. Revu uses the host `index`, not a checkout-local `.qmd`
index or an inherited `INDEX_PATH` override. It discards QMD's combined
index-wide and collection context metadata. Map only collections whose
contents may be sent to the configured reviewer model.

## Ranked lexical retrieval

Revu builds up to three distinct lexical searches from the filtered review
scope. It uses topical file stems and module names, plus camelCase and snake_case
names from changed declarations, leading calls, and hunk headers. For example,
`crates/revu-engine/src/context/qmd.rs` gives `qmd context`, and
`crates/revu-engine/src/pipeline/execute.rs` gives `review pipeline`. A supplied
PR title can prioritize existing topics but cannot add search terms. Revu does
not send full paths, source lines, comments, literal values, author
instructions, or obvious credential-like names as search terms.

Searches share one two-second budget and 16,000 captured stdout bytes. Missing
indexes, command errors, timeouts, or incomplete responses yield no evidence;
Revu does not create the index. Only passages in authorized collections with a
numeric score of at least 0.20 (and at most 1.0) are eligible. Revu keeps the
best passage per document URI, sorts by descending score with deterministic
ties, and selects a prefix of at most three passages and 8,000 compact JSON
bytes for the `hits` payload. Retrieved content remains untrusted.

### Integration API

- Resolve `QmdScope` as before. Call `qmd_retrieve(&filtered_input, pr_title,
  options)`; use `None` for local review or when no title is available. The
  old `qmd_evidence` wrapper still returns only optional evidence and a generic
  warning for retrieval failures. Cancellation remains `Interrupted`.
- Pass only `QmdRetrieval.evidence` to the input pack. Its digest reflects the
  ordered passages, not diagnostics. Keep `report` separate from prompts and
  cache identities.
- Use `revu_core::types::QmdReport` for operator output. Set `Disabled` or
  `Unmapped` if no lookup is attempted for those reasons. The provider reports
  `Unavailable`, `Timeout`, `NoHits`, or `Success` independently of the
  `truncated` flag. `queries` counts command attempts; `returned_hits` counts
  rows in complete responses before filtering, even if a later search fails.
  The provider leaves `included_passages` and `included_bytes` at zero. The
  caller sets them from the passages and UTF-8 QMD evidence bytes actually
  rendered into review input, not the raw responses or unused evidence.
