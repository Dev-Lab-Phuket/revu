# Third-party notices

Revu is licensed under the [MIT License](LICENSE). That license covers Revu
only; it does not supersede the licenses, copyrights, patent grants, or
notice requirements of third-party components.

## Themes

Bundled theme palette sources, attribution, and adaptations are documented
in [themes/NOTICE.md](themes/NOTICE.md). Retain those notices when
redistributing the themes.

## Dependencies installed by Bun

Dependencies installed by Bun carry their own licenses and notices in their
installed packages. Preserve the applicable upstream materials when
redistributing those packages or incorporating their code into a bundle.
This file is not a complete dependency license inventory.

## Collected OpenTUI notices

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
libraries and the bundled runtime. Audit the actual release artifacts and
retain their required materials; linking to this source file alone does not
replace accompanying notices.

The native notices collected here cover only the installed Darwin ARM64
OpenTUI package. They do not establish cross-platform clearance or complete
coverage of any compiled release. Other targets and dependency versions must
be inspected separately. Missing local license materials for
`@mariozechner/pi-ai` and ONNX-related dependencies remain unresolved by this
collection; do not treat their absence as permission or release clearance.
