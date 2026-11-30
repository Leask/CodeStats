# Local CodeStats sync

`npm run build:local-sync` builds the single-run Node executable
`bin/local-sync.mjs`. The generated bundle is ignored by Git and contains no
credentials. It requires Node 26+ and a signed-in Codex CLI on `PATH`.

`npm run install:local-sync` builds and installs the current user's hourly
macOS LaunchAgent. The private `.data/codex-sync.json` file holds Codex and
optional GitHub private metadata settings.
See [the local scheduling guide](../docs/CODEX-LOCAL-SYNC.md).
