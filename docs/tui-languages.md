# TUI syntax languages

The Rust viewer uses bundled native grammars and the shipped filename table.
It renders plain text while a parser loads and when the grammar or query is
unavailable. It does not download WASM parsers or consume the legacy parser
cache. See `crates/revu-tui/assets/syntax/` and the `tui_render` acceptance tests.

## Archived TypeScript behavior

The rest of this document records the TypeScript implementation at `9edfdfb`.
Its source, fixtures and audit commands below apply only to that checkout.
The unmodified reference parser catalog now also lives at
`crates/revu-tui/assets/syntax/parser-catalog.json`.

Finding filenames selected syntax automatically using Linguist 9.5.0 metadata
and OpenTUI filename conventions. Built-in JavaScript, TypeScript, TSX, Markdown
and Zig were offline; `.tsx` selected `typescriptreact`. Other compatible
languages initially rendered plain text while their parser loaded.

```toml
[tui]
syntax_downloads = false # default true; verified cached parsers still work
```

Only the detected language WASM and its highlight-query dependency closure are
downloaded. Fixed HTTPS URLs use `https://unpkg.com/tree-sitter-wasm@2.0.4/out/…`.
Redirects are refused. Each response has a five-second deadline and decoded-size
bound; exact byte length and SHA-256 must match the release-owned shipped
`src/tui/parser-catalog.json` before atomic local cache publication. Runtime never
fetches checksums from the CDN. Go requires 219,141 decoded bytes, not the entire
120,930,389-byte unpacked parser package. That package is not a runtime dependency.

Cache: `$XDG_CACHE_HOME/revu/parsers/2.0.4`, or `~/.cache/revu/parsers/2.0.4`.
Cache contents are verified before registration. Failures stay plain and are not
retried repeatedly during the same TUI session. Existing gutters, source text,
conceal:false, wrapping and NO_COLOR behavior are unchanged.

## Compatibility evidence

The inspected 105-entry package passed WASM loading for all entries, query
compilation and exact token/group capture fixtures for 99 entries after query
inheritance composition. Six exclusions remain plain:

- GDScript: highlights refer to absent `tool_statement`.
- LaTeX, Typst, Vimdoc: unsupported three-argument `#set!` predicate.
- Vue: absent inherited `html_tags` query and unsupported `#set!`.
- XML: WASM trap parsing `<hello/>`.

Inherited highlight closure is bounded and release-owned: Angular→HTML,
Arduino→C++→C, CUDA→C++→C, GLSL/Objective-C→C, Razor→C#, Templ→Go,
Terraform→HCL. Catalog injection queries are not enabled. Filename coverage is
limited to maintained metadata; ambiguous extensions follow OpenTUI conventions.

## Maintenance and licensing

Catalog hashes/sizes were captured from UNPKG metadata for exact npm release
2.0.4; updates require deliberate review and compatibility testing, never runtime
discovery. Routine tests use one compressed offline Go fixture and fake transport;
they do not install or download the full catalog. Historical full-catalog token
fixtures remain in `test/tui-parser-fixtures.ts` as compatibility evidence.

Linguist ships MIT licensing and ThirdPartyNoticeText. tree-sitter-wasm wrapper
is MIT, but its README states grammar/query assets retain upstream licensing.
The package does not provide a comprehensive per-grammar license manifest.
Upstream sources and notices must be reviewed when redistributing parser assets;
downloads are upstream package assets, not relicensed by revu. The Go fixture is
from tree-sitter-go v0.25.0; full MIT notice: test/fixtures/tui-go-parser.LICENSE
(Copyright 2014 Max Brunsfeld).

Detection audit currently reaches 88 catalog entries through maintained filename
metadata. Other compatible entries are internal/ambiguous or lack matched metadata:
angular, arduino, comment, dtd, git_rebase, markdown_inline, ocaml_interface,
ocaml_type, psv, query, terraform. Angular templates share HTML; Arduino commonly
shares C++; OCaml interfaces use OpenTUI OCaml; Terraform uses HCL. This is not
a claim of 99 distinct automatically detected languages.

Developer audits (local assets only; no install/download):
`bun run test/tui-parser-audit.ts /absolute/path/to/tree-sitter-wasm/out`
and `bun run test/tui-parser-detection-audit.ts`. The first validates hashes,
compiles inherited queries and checks token fixtures. Catalog TypeScript is an
overlay-only query not used at runtime; built-in TS/TSX stay unchanged.

`docs/tui-parser-sources.json` records upstream source/dependency references.
Multi-grammar families map xml→dtd, hcl→terraform, ocaml→ocaml_interface/ocaml_type,
csv→psv/tsv, typescript→tsx, markdown→markdown_inline. References do not assert
unverified upstream licenses.

Cache boundary: reject symlink ancestors (except macOS /var), require an owner-only
cache root, use O_NOFOLLOW bounded filehandle hashing and inode checks, and recheck
before registration. A malicious same-owner process replacing files afterward is
outside this host-local boundary; revu does not sandbox its owner.
