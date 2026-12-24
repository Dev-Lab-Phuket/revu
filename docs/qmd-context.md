# Scoped QMD wiki context

Set `qmd = true` under `[context]` in your trusted host `config.toml`.
Run `revu init` if you need a config. Neither `.revu.yaml` nor an implicitly
found checkout-relative config can enable QMD. Put `qmd` on the host `PATH`.
Both indexes require a single local GitHub origin that matches the review.

**Check what you index.** The review model may receive untrusted excerpts from
anything QMD indexed under a selected collection folder. This includes ignored
notes and files in nested repositories if you indexed them. Revu never creates
or updates an index. QMD itself may save model defaults or metadata at startup.

## Project index

Keep `.qmd/` out of Git. Run these commands from the main checkout root.
If a script sets the working directory, make sure `PWD` matches it.
QMD 2.8.3 uses `PWD` to decide where to create `.qmd/`.

```sh
qmd init
qmd collection add docs --name team-docs
qmd update
```

Revu looks for `.qmd/index.yaml` first, then `.qmd/index.yml`. It ignores a
tracked `.qmd`. Linked worktrees use the main checkout. A nested repository
never inherits a parent index. A project index wins over any home mapping.
It needs no `revu qmd sync`.

Revu reads each collection's `path` relative to the root and expands `~`.
It keeps existing folders in this repository, not folders in nested checkouts
or linked worktrees. The name rules below apply. No matches means `unmapped`.
A symlinked `.qmd`, invalid config, missing `index.sqlite` or more than eight
matching collections means `unavailable`. Neither result starts QMD or falls
back to the home index. Reviews continue without excerpts.

Run `revu doctor` in the checkout or worktree. It names the selected index and
checks only the collections a review would search. It reports document counts
when available. It does not run review queries or print document names or text.

## Home index

Without a project index, Revu searches only mapped collections in the home
`index`. An inherited `INDEX_PATH` does not select the database.

1. Use an existing collection or register one yourself, for example
   `qmd --index index collection add /absolute/path/to/wiki --name team-docs`.
2. Run `revu qmd sync`.
   It matches collection folders to GitHub origins, including linked worktrees,
   and previews changes for all repositories. It keeps manual names that still
   exist and removes stale names. It reports kept names whose folders belong to a
   different repository. It enables QMD only if `qmd` is unset; an
   explicit `qmd = false` remains off. Use `--yes` only to approve a write without
   an interactive prompt. Use the global `--config` option to select a different
   config file.

   **Check the mappings before approving.** Run sync again after adding, renaming
   or removing collections. Sync offers detected names again if you remove them
   from a mapping. If you left one out on purpose, decline the proposed changes
   and edit the mappings by hand.
3. Run `revu doctor` to check the mapped collections. A missing home index is
   `unavailable`. A missing mapping or an origin mismatch is `unmapped`.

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

## Ranked lexical retrieval

Revu discards QMD's combined index-wide and collection context metadata.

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
