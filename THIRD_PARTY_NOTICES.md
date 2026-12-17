# Third-party notices

Revu is licensed under the [MIT License](LICENSE). That license covers Revu
only; it does not supersede the licenses, copyrights, patent grants, or
notice requirements of third-party components.

## Themes

Bundled theme palette sources, attribution, and adaptations are documented
in [themes/NOTICE.md](themes/NOTICE.md). Retain those notices when
redistributing the themes.

## Rust build dependencies

Use the locked Cargo dependency graph for the target and feature set being
redistributed to identify the applicable upstream notices. Bundled syntax assets
include the [C# highlight query notice](crates/revu-tui/assets/syntax/c-sharp.LICENSE).
This file is not a complete inventory for any release target.

## Archived OpenTUI notices

The following files were retained verbatim from the locally installed
`@opentui/core@0.8.0` and `@opentui/core-darwin-arm64@0.8.0` packages:

- [OpenTUI core MIT license](docs/licenses/opentui-core/LICENSE), including
  `Copyright (c) 2025 opentui`.
- [Darwin ARM64 native package MIT license](docs/licenses/opentui-darwin-arm64/LICENSE).
- [Ghostty and included Unicode notices](docs/licenses/opentui-darwin-arm64/LICENSE-GHOSTTY).
- [Little CMS license](docs/licenses/opentui-darwin-arm64/LICENSE-LCMS2).
- [libwebp license](docs/licenses/opentui-darwin-arm64/LICENSE-LIBWEBP),
  [authors](docs/licenses/opentui-darwin-arm64/AUTHORS-LIBWEBP), and
  [patent grant](docs/licenses/opentui-darwin-arm64/PATENTS-LIBWEBP).
- [stb licenses](docs/licenses/opentui-darwin-arm64/LICENSE-STB).
- [Wuffs license](docs/licenses/opentui-darwin-arm64/LICENSE-WUFFS).

## Compiled releases and collection limits

Compiled releases must be accompanied by all applicable licenses and notices
for the components actually included, including target-specific native
libraries. Audit the actual release artifacts and retain their required
materials; linking to this source file alone does not replace accompanying
notices. The archived OpenTUI notices describe the retired TypeScript package,
not the Rust binary. Audit optional ONNX dependencies separately before
redistributing a feature-enabled build.
