# TUI and themes survey

Read-only survey of `src/tui/` and `themes/`. Source line counts refer to this checkout. Main external contracts are semantic unless explicitly called byte/value exact.

## 1. Module inventory

| File | Lines | Responsibility / exported symbols |
|---|---:|---|
| `src/tui/actions.ts` | 117 | Frozen callback DTOs/receipts for TUI actions: `TriageReceipt`, `TriageCallbacks`, `TuiSystemCallbacks`, `TuiRerunCallbacks`, `TuiAskCallbacks` and related types. |
| `src/tui/app.ts` | 2539 | Main OpenTUI application and screens, callbacks/options and input processing; `runTuiApp`, `TuiAppOptions`, `TuiAppCallbacks`, `applyAskInputKeystroke`, `ASK_MAX_QUESTION_CODE_POINTS`. |
| `src/tui/dashboard.ts` | 144 | Dashboard model, key transitions, cost/token formatting and lines: `DashboardModel`, `dashboardLines` and decomposed header/rows/footer. |
| `src/tui/events.ts` | 168 | Pure live/replay reducer: `TuiState`, `initialTuiState`, `reduceEvent`, `replayEvents`, `replayStoredEvents`. |
| `src/tui/findings-layout.ts` | 34 | Responsive list/sidebar layout calculation: `findingsLayout`. |
| `src/tui/findings.ts` | 246 | Finding filtering, selection, detail/list rendering: `parseFilter`, `visibleFindings`, `detailLines`, `findingRowLine`. |
| `src/tui/help.ts` | 67 | Help content: `helpLines`. |
| `src/tui/keys.ts` | 34 | Key predicates, key-name contract and global hints. |
| `src/tui/learnings.ts` | 328 | Learnings list/edit/remove/promotion UI state and rendering, `LearningsCallbacks`, `promotionPreviewLines`. |
| `src/tui/parser-cache.ts` | 222 | Secure parser/query asset cache, SHA-256 integrity checking, inherited query closure, `ParserCache`, `parserCachePath`. |
| `src/tui/parsers.ts` | 76 | Filename-to-catalog-language mapping and exclusions: `canonicalFiletype`, `catalogFiletypeForPath`, `parserExclusions`. |
| `src/tui/progress.ts` | 180 | Progress totals and display, skipped/completed rendering, key handling: `computeTotals`, `progressLines`. |
| `src/tui/syntax.ts` | 25 | Maps paths to filetypes and theme-derived syntax style. |
| `src/tui/text-width.ts` | 27 | Renderer-backed terminal text measurement: `createTextMeasure`. |
| `src/tui/theme-picker.ts` | 95 | Theme picker key state and rendering. |
| `src/tui/theme-render.ts` | 44 | Theme color palette conversion and finding highlight contrast. |
| `src/tui/theme.ts` | 641 | Theme schema, bundled/user/repo loading, capability adaptation, contrast diagnostics, persistence; `loadTheme`, `listThemes`, `contrast`. |
| `src/tui/triage.ts` | 231 | Triage dialog state and receipts rendering/key handling. |
| `src/tui/view.ts` | 104 | Width/height-aware scrolling, windows and text wrapping: `keepVisible`, `clampScroll`, `windowOf`, `wrapLine(s)`. |
| `src/tui/parser-catalog.json` | not counted | Parser asset/catalog metadata used by parser selection and cache. |
| `themes/{catppuccin,default,dracula,github,gruvbox,monochrome,nord,one-dark,solarized,tokyonight}.json` | 82–97 each | Bundled theme JSON; schema and values are consumed by `theme.ts`. |
| `themes/NOTICE.md` | 128 | Theme asset notices/licensing. |

## 2. External contracts a Rust port must reproduce

The TUI is a client of output-event/replay state and typed CLI callbacks; it must not own database or pipeline internals. The list below is the most important subset; detailed upstream event/DB contracts belong to other surveys.

| Contract | Exactness | Evidence |
|---|---|---|
| Stable app entry `runTuiApp(options)` and callback boundary; UI mutations return authoritative receipts (`committed`, `pending`, `conflict`, `failed`, `aborted`, `unavailable`) rather than optimistic local state. | Semantic API/values | `src/tui/app.ts:146-223,334`; `src/tui/actions.ts:2-3,20-40,47-63`; `src/tui/learnings.ts:14-21,49-76` |
| Event reducer/replay consumes the existing `OutputEvent` and stored envelopes, preserving sequence semantics and event attributes; TUI does not redefine event protocol. | Value-for-value event semantics | `src/tui/events.ts:1-3,46-168` |
| TUI command is attached through CLI; rendering/layout is app-side and callbacks supply state/actions. Exact CLI flags are owned by CLI survey, not inferred from these modules. | Semantic boundary | `src/tui/app.ts:146-223`; `src/cli/tui.ts` is the integration counterpart (not surveyed internally) |
| Abort exit code `130`; incomplete guarded attach `1`; partial terminal run nonzero (at least `2` or policy); completed result follows finding-severity policy. | Exact values / semantic policy | `docs/output-protocol.schema.json` and CLI policy are outside owned paths; corroborating project record in Phase 9 memory. Not derivable solely from TUI source. |
| Theme JSON schema has required named tokens; ten bundled theme names are embedded and themes are loaded from bundled assets with user/repository overrides. | Value-for-value theme names/tokens; JSON semantic schema | `src/tui/theme.ts:14-70,72-130`; `themes/*.json` |
| Runtime theme configuration includes theme selection, variant/capability and theme dirs; `[tui] syntax_downloads = false` disables on-demand parser downloads (downloads otherwise default on). | Semantic configuration | `src/tui/theme.ts:62-70,133-185`; syntax download configuration is CLI/config-owned and not located under `src/tui` in this survey. |
| Parser cache path is `$XDG_CACHE_HOME/revu/parsers/<catalog.version>` if XDG cache is absolute, else `~/.cache/revu/parsers/<catalog.version>`. | Exact path construction | `src/tui/parser-cache.ts:37-39` |
| Parser assets are accepted only when byte size and `sha256-<base64(SHA-256(bytes))>` match catalog integrity; filesystem cache has no-follow, ownership, mode and symlink checks. | Exact algorithm and security behavior | `src/tui/parser-cache.ts:41-45,48-69,70-93` |
| Terminal width uses display-cell width, not UTF-8 bytes/code points; wrapping handles CRLF, CR, LF, blank/trailing rows and hard word breaks. | Semantic rendering | `src/tui/view.ts:60-104`; `src/tui/app.ts:367-376`; `src/tui/text-width.ts:4-27` |
| Keyboard navigation contract includes j/k or arrows, Enter, Escape, q, ?, `/`, Tab and Ctrl-C; theme picker/navigation use the same key event concepts. | Exact key meanings | `src/tui/keys.ts:12-34`; area-specific handlers in `src/tui/{dashboard,findings,learnings,triage,theme-picker}.ts` |
| Theme file format is JSON with palette keys and color encodings (`rgb`, indexed `ansi`, `default`); color capability modes include truecolor/ansi256/ansi16/monochrome and variants dark/light. | Value-for-value enum/schema | `src/tui/theme.ts:36-55`; bundled files `themes/*.json` |
| Finding excerpt syntax highlighting is optional; parser absence falls back to plain text, catalog is lazy/on-demand and cache is disposable/cancellable. | Semantic fallback/lifecycle | `src/tui/syntax.ts:1-25`; `src/tui/parser-cache.ts:94-109`; parser catalog `src/tui/parser-catalog.json` |
| User/repo theme and parser-cache paths must not follow unsafe symlinks; themes are bundled fallback and diagnostics expose adjusted/unverifiable/warning states. | Semantic security/diagnostic contract | `src/tui/theme.ts:44-70,143-230`; `src/tui/parser-cache.ts:48-93` |

No TUI-owned database tables/columns, registry digest, finding fingerprint, rule-id construction, or model prompt files were found as TUI-owned contracts. They are upstream/cross-area concerns and should be taken from the relevant surveys/specifications rather than recreated here. TUI does not emit CLI output events itself; it reduces them.

## 3. npm packages and Bun built-ins

| Dependency / built-in | TUI use | Suggested Rust equivalent |
|---|---|---|
| `@opentui/core` (`src/tui/app.ts`, `syntax.ts`, `text-width.ts`, `parsers.ts`, etc.) | Imperative terminal renderer, key/render types, parser/tree-sitter and syntax-style facilities. | No direct equivalent; implement UI behind a renderer abstraction using `ratatui` + `crossterm`; parser/highlighting via `tree-sitter` crates if retained. |
| `linguist-languages` (`src/tui/parsers.ts`) | Canonical language/filetype lookup. | Small vendored mapping derived from catalog, or `linguist`-compatible mapping crate; preserve exclusions. |
| Node built-ins `node:crypto`, `node:fs`, `node:fs/promises`, `node:os`, `node:path` (`parser-cache.ts`, `theme.ts`) | Hashing, safe atomic cache I/O, home/path resolution and theme loading. | `sha2`, `base64`, `std::fs`, `dirs`, `cap-std`/`rustix` for stronger no-follow/permission semantics. |
| Bun `Bun.stringWidth` (`app.ts`, `findings.ts`, `progress.ts`, `view.ts`) | Unicode display-cell width for truncation/wrapping. | `unicode-width`; confirm grapheme/emoji behavior against fixtures. |
| Bun file API appears in TUI test helper `test/tui-ask.test.ts:211` | Reads source text for assertion; not runtime TUI behavior. | Standard filesystem test helper. |
| No `bun:` imports were found under `src/tui` or `themes`; no other Bun runtime API appears there beyond `Bun.stringWidth`. | — | — |

Package versions are in `package.json:43-61`; this area uses `@opentui/core`, `linguist-languages`, and Node/Bun built-ins, not the other listed project dependencies.

## 4. Cross-area dependencies

- `src/tui` imports `src/types.ts` (`app`, `dashboard`, `events`, `findings`, `learnings`) and `src/output/{protocol,stored-event,summary}.ts` (`events`, `progress`). Those protocol/types are external contracts owned by output/core areas.
- `src/tui` imports `themes/*.json`; theme assets are also included in package files (`package.json:15-20`).
- CLI integration (`src/cli/tui.ts`, `src/cli/local.ts`, `src/cli/pr.ts`) imports/launches the TUI and supplies callbacks; do not survey their internal orchestration here.
- Test imports of TUI files show consumers outside TUI: `test/equivalence-cli.test.ts`, `test/gate-accounting.test.ts`, `test/local-learning-compat.test.ts`; a fixture also imports `syntax.ts`, `theme.ts`, and `theme-render.ts`.
- No direct imports from state, memory, runner, VCS or pipeline directories are present in `src/tui`; the CLI adapter is the integration boundary. This maintains the intended no-direct-DB/memory ownership boundary.

## 5. Tests covering the area

Line counts from `wc -l`. Test modules importing TUI source directly or via dynamic import are listed; audit/probe/fixture helpers are noted separately.

| File | Lines | Behaviour pinned |
|---|---:|---|
| `test/tui-ask.test.ts` | 214 | Ask input behavior and action-source contract. |
| `test/tui-cli.test.ts` | 2378 | CLI/TUI callback and integration behavior. |
| `test/tui-doctor-cancellation.test.ts` | 118 | Cancellation and cleanup. |
| `test/tui-events.test.ts` | 646 | Event reducer and replay. |
| `test/tui-learnings.test.ts` | 208 | Learning preview presentation. |
| `test/tui-model.test.ts` | 1107 | Pure state, key handling, filtering, layout/model helpers. |
| `test/tui-parser-cache.test.ts` | 214 | Parser cache and filetype resolution. |
| `test/tui-progress.test.ts` | 18 | Progress totals. |
| `test/tui-render.test.ts` | 6069 | Headless rendering, lifecycle, visual/layout/async behavior. |
| `test/tui-rerun.test.ts` | 342 | TUI exact rerun adapter behavior. |
| `test/tui-responsive.test.ts` | 44 | Responsive finding layout. |
| `test/tui-startup-enrichment.test.ts` | 148 | Startup dashboard enrichment. |
| `test/tui-startup.test.ts` | 56 | Startup behavior. |
| `test/tui-system-actions.test.ts` | 289 | Safe system/editor actions. |
| `test/tui-text-width.test.ts` | 34 | Unicode width and wrapping. |
| `test/tui-theme.test.ts` | 672 | Theme loading, validation, palette, contrast and picker. |
| `test/tui-triage.test.ts` | 492 | Triage UI and authoritative receipts. |
| `test/equivalence-cli.test.ts` | 15+ | Cross-implementation equivalence uses `events.ts` state reducer. |
| `test/gate-accounting.test.ts` | 23+ | Gate accounting reducer/progress rendering. |
| `test/local-learning-compat.test.ts` | 655+ | Type-level TUI theme/app integration compatibility. |
| `test/fixtures/standalone-excerpt.ts` | 4+ | Standalone syntax/theme fixture. |
| `test/tui-parser-audit.ts`, `test/tui-parser-detection-audit.ts`, `test/tui-startup-probe.ts` | helper scripts | Parser catalog closure/detection and startup probe; not named `.test.ts` acceptance suites. |

The three `+` counts indicate direct imports begin at those lines and the files contain substantial unrelated content; whole-file lengths were not included in the initial focused `wc` list for these cross-area tests/helpers.

## 6. Porting risks

1. **Terminal lifecycle and async ordering:** selection/detail requests may finish stale; generation/destruction checks, subscriptions, cancellation, and `finishOnce()` must preserve cleanup and exactly-once quit (`src/tui/app.ts:334+`).
2. **Unicode and display width:** Bun width semantics, CJK/emoji, tabs, CRLF/lone-CR/LF, blank/trailing rows and wrapped style propagation affect scroll alignment (`src/tui/view.ts:60-104`, `src/tui/app.ts:367-376`).
3. **Filesystem cache security:** parser cache rejects symlinks, unsafe ancestors, weak permissions and integrity mismatches; safe atomic writes and cancellation need equivalent OS-level guarantees (`src/tui/parser-cache.ts:41-109`).
4. **Theme fallback and contrast:** capability detection, light/dark resolution, malformed user/repo themes, diagnostics and reduced-color finding highlighting are behavior, not just palette loading (`src/tui/theme.ts:133-230,569-641`).
5. **OpenTUI native/parser runtime:** parser downloads, catalog exclusions, query inheritance, native asset availability and plain-text fallback must remain optional and shutdown-safe (`src/tui/parser-cache.ts`, `src/tui/parsers.ts`, `src/tui/syntax.ts`).

## 7. Estimated Rust size

- **Application:** ~7,000–10,000 Rust LOC.
- **Tests:** ~5,000–8,000 Rust LOC.
- Justification: source is ~5,200 TypeScript lines plus ten theme/catalog assets; a Rust implementation must retain renderer, reducer, layouts, cache/theme safety, callback DTOs and extensive headless/lifecycle coverage, while Rust’s explicit state and error types generally expand implementation and tests.
