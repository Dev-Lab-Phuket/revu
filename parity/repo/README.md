# Repository parity seeds

The capture calls the TypeScript functions from reference commit `9edfdfb`; it does not invoke a review, use a provider, open state, or access the network. Set up capture dependencies separately with `bun install --frozen-lockfile` if `node_modules/` is missing.

```sh
sh parity/repo/capture.sh crates/revu/tests/golden
```

Pass another destination to compare independent runs. The launcher provides fresh HOME, XDG config/data, state and temp paths only to the capture child, with no inherited credentials. The fixtures contain no machine paths, clocks, or random IDs. Rust acceptance reads the committed JSON and does not invoke Bun:

```sh
bash ci/accept.sh repo_git --offline -p revu-engine --test repo_foundation
bash ci/accept.sh repo_git --offline -p revu --test golden
bash ci/accept.sh repo_rules --offline -p revu --test golden
bash ci/accept.sh repo_chunks --offline -p revu --test golden
```

`repo_git` compares actual Rust diff hunks, and `repo_rules` compares rule and issue identity. The initial `repo_chunks` seed checks recorded-input and rerun fixture hashes and boundary consistency; it does not claim Rust chunk packing or positioned GFM parity. The same vector includes full inputs, recorded bytes, chunk boundaries, and TypeScript GFM prose coordinates and omissions for those feature owners to consume.
