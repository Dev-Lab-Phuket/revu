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
   a complete supported listing. A missing host index is unavailable; neither
   Doctor nor a review creates it. It also skips QMD if the effective origin disagrees with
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
