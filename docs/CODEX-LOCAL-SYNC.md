# Hourly local CodeStats sync on macOS

The current-user LaunchAgent publishes Codex usage and optional GitHub
repository and activity statistics each hour, verifies both publications
independently, and exits. Codex uses the signed-in CLI’s `account/usage/read`.
The GitHub collector reuses the owner’s local GitHub CLI OAuth session and
publishes the two GitHub datasets together.

## Build and install

Prerequisites: macOS, Node 26+, a signed-in Codex CLI on `PATH`, and the existing
private `.data/codex-sync.json` key installed for the intended Worker. Add the
optional [GitHub settings](DEPLOYMENT.md#github) under its `github` key. The
scheduled command refuses missing, unsafe, uninstalled or mismatched keys. It
does not run Wrangler, create a key or rotate a cloud secret. Initial manual
setup, if required for a different installation, remains `npm run sync:codex`.

```sh
npm run install:local-sync
```

This builds the standalone Node bundle `bin/local-sync.mjs` and installs
`~/Library/LaunchAgents/com.leask.codestats.sync.plist` for the current
user, without sudo. No provider `.env` or `.dev.vars` file is loaded. The job
has explicit executable/project paths and reuses the current Codex home.

The schedule is every hour at minute 00, with one run on loading. `KeepAlive`
is false. A calendar trigger missed during sleep is coalesced into one run
after the Mac wakes. A native `lockf -k -s -t 0` lock prevents overlapping
runs, including manual triggers below. Each invocation has a 220-second
overall deadline and bounded account, upload, and readback requests.

## Verify and operate

```sh
launchctl print "gui/$(id -u)/com.leask.codestats.sync"
# Run once now; this does not kill or overlap an existing run:
launchctl kickstart "gui/$(id -u)/com.leask.codestats.sync"
```

Successful jobs exit with status 0 and log one sanitized completion record per
provider in `~/Library/Logs/CodeStats/sync.log`. Errors use `sync-error.log`
in the same private directory. The last Codex aggregate receipt is stored at
`.data/codex-sync-worker.json` with mode 0600. The publisher checks the
observation timestamp and aggregate values through the Worker's stats API.

An uncertain response is never followed by a repeated POST. A later invocation
first reads back the previous attempt, then obtains a new observation. The
existing single-observation import endpoint rejects old/equal timestamps.

To stop and remove the user schedule:

```sh
launchctl bootout "gui/$(id -u)/com.leask.codestats.sync"
rm "$HOME/Library/LaunchAgents/com.leask.codestats.sync.plist"
```

The generated bundle and private credentials/receipts remain separate. To
change code, rebuild and reinstall after an active invocation has finished.

References: [Codex account usage](https://learn.chatgpt.com/docs/app-server#7-token-usage-chatgpt),
[Apple calendar scheduling](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/ScheduledJobs.html),
and the installed `launchd.plist(5)` / `lockf(1)` manuals.
