# Scoped QMD wiki context

Revu optionally includes bounded, untrusted wiki excerpts in review prompts.
Revu searches an existing host QMD index; it never creates an index, indexes
documents, or builds embeddings.
The `qmd` program may write during startup, including when listing collections:
QMD can save its model defaults and refresh collection metadata in the existing
SQLite database. Revu does not request those writes or run QMD indexing commands.

1. Make the `qmd` executable available on the host `PATH`. Use an existing
   collection or register your documentation directory yourself, for example
   `qmd --index index collection add /absolute/path/to/wiki --name team-docs`.
2. Run `revu init` if you do not have a host config, then run `revu qmd sync`.
   It matches collection folders to GitHub origins, including linked worktrees,
   and previews changes for all repositories. It keeps manual names that still
   exist and removes stale names. It reports kept names whose folders belong to a
   different repository. It enables QMD only if `qmd` is unset; an
   explicit `qmd = false` remains off. Use `--yes` only to approve a write without
   an interactive prompt. Use the global `--config` option to select a different
   config file.

   **Check the mappings before approving.** Passages from every mapped collection
   can be sent to the review model, including private or ignored notes in a
   collection folder if QMD indexed them. Revu never adds collections or indexes
   their contents. Run `revu qmd sync` again after adding, renaming, or removing
   collections in QMD. Sync offers detected collections again after you remove
   them from a mapping. If you left one out on purpose, do not use `--yes`;
   decline the proposed changes and edit the mappings by hand.
3. Run `revu doctor` from that checkout or worktree. It checks only mapped
   collections and reports availability and document counts when it can read
   a complete supported listing. A missing host index is unavailable; neither
   Doctor nor a review creates it. It also skips QMD if the effective origin disagrees with
   the shared origin. It does not issue review queries or print document names,
   content, or subprocess diagnostics.

### Manual mapping

Alternatively, edit `~/.config/revu/config.toml` (or `$XDG_CONFIG_HOME/revu/config.toml`),
including if sync refuses a layout it cannot preserve:

```toml
[context]
qmd = true

[context.qmd_collections]
"owner/repo" = ["team-docs"]
```

Use the lowercase GitHub `owner/repo` from the checkout's single local
`remote.origin.url`, not a directory name. Linked worktrees use their shared
repository config. For a fork PR, map the base repository being reviewed, not
its head fork. Each mapping takes 1–8 distinct names, at most 64 characters each,
starting with a letter or digit and containing only ASCII letters, digits, `_`
and `-`.

`qmd = true` without a matching mapping does not search anything. With
no trusted repository identity, no mapping, or a failed lookup, reviews proceed
without wiki excerpts. An implicitly discovered checkout-relative config
cannot grant QMD access. Revu uses the host `index`, not a checkout-local `.qmd`
index or an inherited `INDEX_PATH` override. It discards QMD's combined
index-wide and collection context metadata. Map only collections whose
contents may be sent to the configured reviewer model.

## Ranked lexical retrieval

Revu builds up to three distinct lexical searches from the filtered review
scope. It uses topical file stems and module names, plus camelCase and snake_case
names from changed declarations, leading calls, and hunk headers. Files without
changed lines supply topics only if the review has no changed lines. For example,
`crates/revu-engine/src/context/qmd.rs` gives `qmd context`, and
`crates/revu-engine/src/pipeline/execute.rs` gives `pipeline`. Revu does not
use full paths, full source lines, or author instructions as search terms, and
filters obvious credential-like names. The scan examines each changed line on
its own; a line inside a multiline comment or string can still supply a name
if it looks like a declaration or leading call. Search terms go only to the
local `qmd` process.

Searches share one two-second budget and 16,000 captured stdout bytes. Missing
indexes, command errors, timeouts, or incomplete responses discard evidence
for the whole review. Revu does not create the index. Only passages in
authorized collections with a numeric score of at least 0.20 (and at most 1.0)
are eligible. QMD scores a term found in most documents near zero, so very
small collections may return hits but contribute no evidence.

Each ordinary chunk considers only hits from topics supplied by files it
reviews, not by files listed as other changes. At most three searches are
shared across the review, so some chunks in a large review may get no evidence.
Per chunk, Revu ranks hits by descending score with deterministic ties and keeps
the best passage per document URI within three passages and 8,000 compact JSON
bytes for the `hits` payload. Retrieved content remains untrusted.

The QMD stage counts returned rows before filtering. Included passages count
distinct passages across reviewer prompts actually sent. Included bytes sum the
rendered evidence blocks once per chunk, regardless of reviewers, samples, or
retries. Cached and skipped chunks do not contribute to either included count.
