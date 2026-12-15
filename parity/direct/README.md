# Direct foundation fixtures

`identity.json` was captured against TypeScript commit `9edfdfb73dab85e739a73b6014fbc1b9e6d36574`. The capture checks the reference revision and tracked reference files, sets up a separate child HOME/XDG/config/state, uses only synthetic credentials, and injects the two transport functions to capture the outgoing body without inference. Install from the reference lock with `bun install --frozen-lockfile` if its dependencies are absent; the wrapper handles this before running the capture.

```sh
bash parity/direct/capture.sh /path/to/reference parity/direct/identity.json
bash parity/direct/capture.sh /path/to/reference /path/to/scratch/identity.json
cmp parity/direct/identity.json /path/to/scratch/identity.json
```

The fixtures distinguish raw bundled assets from runtime prompts and include endpoint identity, request shapes, route diagnostics, normalized ignore sources, and JSON fence modes. Cargo consumes the committed fixture and does not invoke Bun.
