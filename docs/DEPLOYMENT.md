# Deploy your own CodeStats

[Back to CodeStats](../README.md) · [README embedding](EMBEDDING.md) · [Usage details](AI-USAGE.md)

One deployment combines **GitHub, WakaTime, Codex, OpenRouter and Anthropic API** for its
configured profile and optional username-selected public profiles.
Node.js and Cloudflare Workers share collectors, rendering,
routes and cache policy. Enable the services you use; Codex, OpenRouter and Anthropic API are
optional, and missing usage data is never replaced with a fabricated zero.
Public IDs use `github`, `wakatime` and `codex` parameters, not a generic
`username`. Any explicit ID selects isolated anonymous mode; omitted owner
accounts and credentials are not inherited, even when the ID matches the owner.

## Choose your source connections

| Source | Connection | Node.js | Cloudflare Workers |
| --- | --- | --- | --- |
| GitHub | Username; optional owner classic PAT/OAuth token for full data | Public REST or token-bound GraphQL | Public REST or token-bound GraphQL |
| WakaTime | Public username/range; optional owner OAuth fallback or token-only identity | Direct API collection | Direct API collection |
| Codex | Optional bare public ID; account login/sync required for usage | Read enabled local account aggregates | Receive enabled aggregate-only imports |
| OpenRouter | Management key on the local collector | Direct account analytics | Receive signed aggregate imports |
| Anthropic API | Organization Admin key | Direct organization usage API | Direct organization usage API |

GitHub has separate repository and personal-activity caches. These are two
datasets from **one** service, not extra sources. Each WakaTime range has its
own cache; the selected range does not change any usage provider's reporting
window. All five integrations are included in the application; no plugin or
separate package is required. See [usage setup](AI-USAGE.md).

## Credentials

### GitHub

For a keyless public card, set only `GITHUB_USERNAME` or use `?github=ID`.
This uses anonymous REST for profile, owned public repository metadata, stars,
forks and Search totals for authored PRs, merged PRs, issues and commits. It does
not enumerate per-repository language endpoints or individual commits. Language
bytes, calendar/review totals, private repositories and organization/collaborator
inventories are unavailable. Missing values remain unknown, not zero.

Metadata collection is bounded to ten pages of 100 repositories. Above that
limit, selected repository count, stars and forks are omitted explicitly.
Incomplete Search responses and transient errors retain saved data instead of
publishing partial totals. Anonymous calls share the outgoing IP's
[60 requests/hour limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
and [10 Search requests/minute limit](https://docs.github.com/en/rest/search/search#rate-limit).
The cache is important when one instance serves many public names.

For public repository and language statistics with a read-only token, choose
**Public repositories** when creating a [fine-grained PAT](https://github.com/settings/personal-access-tokens/new)
and leave additional permissions unselected. Set `GITHUB_VISIBILITY=public`
and store the token in `GITHUB_TOKEN`. Repository and language statistics use
GraphQL, while indexed public commit totals use the anonymous REST collector.

For more repository statistics, use the optional local private metadata collector.
Keep `GITHUB_VISIBILITY=public` and retain the public-only `GITHUB_TOKEN` binding.
Create a separate fine-grained PAT for the desired user or organization, with
only **Metadata: Read**. An organization can enforce its own expiration and
approval requirements. Use the personal PAT on Flora to collect owner-scoped
private repository counts, stars, forks, and language bytes. Personal commits,
PRs, issues and review metrics continue to use the public collectors.

Create a file named `github-private-sync.json` under
`~/Library/Application Support/CodeStats/` with permissions `0600`.
Set `origin` to the HTTPS Worker origin, `username` to the configured GitHub
login, `resourceOwner` to the PAT's owner scope, `token` to the Metadata PAT,
and `syncToken` to 32 random bytes encoded as hexadecimal. The optional
`includeForks` boolean must match `GITHUB_INCLUDE_FORKS` and defaults to true.
Install just the `syncToken` value as the Worker's `GITHUB_PRIVATE_SYNC_TOKEN`
secret. Run `npm run build:github-private-worker`, then run
`node bin/github-private-sync.mjs`. The publisher signs the aggregate, checks
the saved observation, and keeps the PAT and repository identities on Flora.
Explicit public profiles remain limited to public data.
[GitHub Metadata permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens#repository-permissions-for-metadata).

#### Legacy full activity mode

For the best full card, configure the account name and an owner-bound token.
Create a [classic PAT](https://github.com/settings/tokens/new) belonging to the
account in `GITHUB_USERNAME`. For full public/private statistics, select:

- `repo`: repositories and activity visible to the token, including private work.
- `read:user`: account and activity access; the broader `user` scope covers it.
- `read:org`: organization membership; broader inherited organization scopes work.

An existing OAuth token with these scopes also works. CodeStats does not provide
an OAuth login flow. Fine-grained PATs are not a substitute for the current full-mode
scope checks. Organization SSO and token policies still apply.

The collector makes read requests, although the classic `repo` permission also
grants write access. `GITHUB_VISIBILITY=all` publishes aggregate counts that can
include private work, but not private repository names, IDs or code. The reduced
`public` mode omits extended personal activity and rank data.

### WakaTime

Set `WAKATIME_USERNAME` to a username or account UUID, without a URL, and publish
the desired statistics range. Public data is requested first for the exact
`all_time`, `last_7_days` or `last_30_days` range. A complete public response wins
even when an OAuth token is configured.

For the best unattended setup, also supply a server-side **OAuth access token**
as `WAKATIME_TOKEN` with `read_stats.languages` (or `read_stats`) and `email`.
The latter permits the documented `/users/current` owner check; its raw profile
and email payload is discarded, retaining only the resolved account identity.
Only when public data is unavailable,
recalculating or invalid does CodeStats verify that owner and retry the **same
range** with OAuth. A mismatched owner is rejected. Rate limits, network/5xx
errors and redirects do not cause authenticated retry. An editor heartbeat API
key is not interchangeable with the OAuth token.

Token-only setup is supported: leave `WAKATIME_USERNAME` empty and provide OAuth.
The owner is resolved before choosing a persistent cache identity. Username-only
public URL profiles never receive the deployment's token or this fallback.

Public and OAuth data are not intrinsically more or less complete. Compare the
same range, cutoff, timeout/preferences and Other-inclusive total; public profile
settings can affect what is visible. CodeStats neither picks the larger result
nor mixes periods or payloads. See the official [Stats and Users API](https://wakatime.com/developers).

[WakaTime's personal OAuth page](https://wakatime.com/oauth) provides a token
after login. CodeStats does not issue or exchange OAuth tokens. It does not
silently substitute another period when a range is unavailable or recalculating.
[WakaTime API reference](https://wakatime.com/developers).

### Codex

Codex auto-enables from `CODEX_USERNAME` or the automatically installed sync key.
Set `CODEX_USERNAME` to a bare ID such as `your-id`; CodeStats builds
`https://chatgpt.com/u/your-id` itself. A public ID/link is not an authorization
grant. Anonymous profile pages require sign-in for usage, so `?codex=ID` displays
its canonical link with unavailable metrics and never uses owner CLI/imports.
An explicit `CODEX_USAGE_ENABLED=false` disables the integration even with an
ID or sync secret. For local CLI collection without either setting, opt in with
`CODEX_USAGE_ENABLED=true`. Otherwise, omit this override. When upgrading an old
`.env` sample that sets the flag to `false`, remove that line to use auto-enabling.

- **Node:** run under a user with the Codex CLI installed on `PATH` and an
  existing supported Codex-service login. CodeStats starts a bounded child
  `codex app-server --stdio` and reads `account/usage/read`; it does not copy
  login credentials or inspect chat history. API-key-only or third-party-provider
  logins may not provide this account summary.
- **Worker:** the edge runtime cannot start your desktop CLI. Deploy the current
  version, then run the bridge from a computer signed in to both Codex and
  Wrangler. Its local `wrangler.jsonc` must name the Worker serving the target
  HTTPS origin:

  ```sh
  npm run sync:codex -- https://stats.example.com
  ```

  After reading local usage, the command verifies the destination through
  Cloudflare's authenticated Worker/domain metadata. It then generates a 32-byte random secret, saves it
  privately in ignored `.data/codex-sync.json`, and installs `CODEX_SYNC_TOKEN`
  on that Worker through Wrangler's standard input. Later syncs reuse the key
  without redeploying. A failed install retains the generated key for a retry
  of the same command. No token entry or separate initialization command is
  required. Do not add the program-managed sync key to Build settings or secret
  files; later deployment commands preserve it.

  This builds the Node helper, reads the account summary locally and posts only
  validated numeric aggregates plus their observation time to
  `/api/usage/codex`. The destination must be an HTTPS origin; HTTP is accepted
  only for loopback development. No Codex login token is sent to the Worker.

A custom `CODESTATS_DATA_DIR` also selects the private sync-key directory;
preserve it when repeating syncs. Node normally reads its own local Codex login
and needs no bridge key. Existing advanced Node/loopback import integrations
remain compatible as described in [usage details](AI-USAGE.md#cloudflare-worker).

The bridge is manual; CodeStats creates no timer or scheduler. Repeat the sync
when you want a new observation. Opening the card does not refresh an imported
Codex snapshot's age. The current implementation does not scrape a
`chatgpt.com/u/...` profile or use an OpenAI API billing key for these statistics.

### OpenRouter

For a local Node.js service, set `OPENROUTER_API_KEY` to an OpenRouter
**Management key** in its private environment. For a Cloudflare Worker, configure
the [local OpenRouter sync](AI-USAGE.md#openrouter) and install the separate
`OPENROUTER_SYNC_TOKEN` as a Worker Secret. The Management key stays on the
collection machine.

The collector makes one unfiltered daily aggregate query for tokens and request
counts across the account. Its default interval is the **last 367 completed UTC
days**, not lifetime. Today's partial UTC day is excluded. Optionally set the
local sync setting `since`, or `OPENROUTER_USAGE_SINCE=YYYY-MM-DD` on Node.js,
for a shorter interval. The collector rejects intervals longer than 367 days.
The card's Tokens/day and Tokens/week are interval averages, including inactive
days. Total prompts counts API requests. See [metric definitions](AI-USAGE.md).

### Anthropic API

Set `ANTHROPIC_ADMIN_KEY` to an **organization Admin key**. Collection enables
automatically on both runtimes; there is no provider plugin or separate enable
flag. An ordinary model-inference key does not grant this organization-report
access. CodeStats makes read-only requests to
`/v1/organizations/usage_report/messages` and keeps the key on the server.

This source measures organization-wide **Claude API** token usage, not Claude
Pro/Max subscription activity. Its default is the **last 30 completed UTC days**;
`ANTHROPIC_USAGE_SINCE=YYYY-MM-DD` optionally sets the start. It displays the sum
of uncached input, cache-read input, cache-creation input and output, with its
own reporting period, cache and refresh time. Other providers' ranges and totals
stay separate. See [Anthropic setup and metric scope](AI-USAGE.md#anthropic-api).

The builder includes an Anthropic source checkbox, status panel and focused
view. `?sources=anthropic` selects only the configured organization;
`?view=anthropic` changes presentation to its focused card. Neither option
grants API access. Any public account ID instead selects isolated public mode
and cannot read the deployment owner's Anthropic credentials or saved usage.

## Node.js

Use Node.js **26 or newer**, npm and Git. Local Node installations can follow
the package manager; `.nvmrc` records the build baseline.

```sh
git clone https://github.com/Leask/CodeStats.git
cd CodeStats
npm ci
cp .env.example .env
# Edit usernames and credentials; configure only the sources you need.
chmod 600 .env
npm start
```

Open `http://127.0.0.1:8791/build`. The root URL and `/card.svg` serve the
transparent SVG. A cold statistics request can take tens of seconds; later
requests reuse saved data while each source follows its own freshness state.

For public hosting:

1. Use your host's process manager to run the service from the project directory.
2. Put a public HTTPS reverse proxy in front of `127.0.0.1:8791`, serving at the
   origin's root path. GitHub must fetch the image without a login or VPN.
3. Preserve `.data/` across restarts/releases. In containers, mount a persistent
   volume; set `HOST=0.0.0.0` only when the listener must cross that network.
4. If Codex is enabled, the service user must have the CLI and supported login.
   Keeping only a copied `.env` on an unrelated host does not supply that login.
5. Set the deployed public HTTPS origin in the builder, then copy its Markdown.

`npm start` builds and runs Node. To build separately:

```sh
npm run build:node
node --env-file-if-exists=.env dist/node.mjs
```

Existing process environment values take precedence. `npm start` loads
`.dev.vars` first, then `.env`; `.env` wins between those files. A new Node
installation needs only `.env`. Its persistent SQLite cache requires no external
database or Cloudflare account. This Node dotenv behavior differs from Wrangler:
when Wrangler finds `.dev.vars`, it does not also load `.env`.

## Cloudflare Workers

Use the locked Wrangler dependency, Node.js 26+ tooling and a Cloudflare account.
The included SQLite Durable Object keeps snapshots inside Cloudflare; no separate
KV or D1 database is needed. SQLite Durable Objects are available on Free and
Paid plans, with plan-specific limits. Choose capacity for the profile's refresh
workload; local validation is not a production-capacity test.
[Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

### One-click deployment

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FLeask%2FCodeStats)

The button opens Cloudflare's template setup flow. Sign in to Cloudflare,
connect GitHub, and choose a repository name and Worker name. Cloudflare copies
the source into your account, so subsequent changes belong to your repository.
Replace the template's GitHub and WakaTime usernames with your own; they need
not be the same. Provider credentials are optional: fill only the services you
want, or add their runtime Secrets after the initial deployment.

The setup page discovers public settings from `wrangler.jsonc` `vars`, and
Secret names from the active empty assignments in `.dev.vars.example`.
`package.json` binding descriptions explain their scopes. No example contains
real keys, and no provider Secret is required just to deploy a public card.

Keep the detected **Deploy command** `npm run deploy`. The detected build check
may remain in place; Wrangler bundles the Worker during deployment. Cloudflare
provisions the `SNAPSHOTS` Durable Object from the binding and existing SQLite
migration. Do not remove that migration or add a separate database manually.
No cron, daemon, or GitHub Actions workflow is required.

After deployment, open `/build`, confirm the selected sources and observation
times, then copy the Markdown snippet. Credentials can also be added through
the deployed Worker's **Settings → Variables and Secrets** as **Secrets**.
Use the [settings precedence](#build-and-runtime-settings) below to avoid a
later Build overwriting a newer runtime value.

Codex account data still requires the
[aggregate-only local bridge](AI-USAGE.md#cloudflare-worker). A Deploy button
cannot access a local CLI login or make an arbitrary public Codex ID readable.

This uses Cloudflare's supported [Deploy button
flow](https://developers.cloudflare.com/workers/platform/deploy-buttons/).

### Configure and preview

In `wrangler.jsonc`, replace the Worker `name`, `vars.GITHUB_USERNAME` and
`vars.WAKATIME_USERNAME`. For Codex imports, run the bridge after deployment to
automatically create/install its sync key; the optional `CODEX_USERNAME` belongs
in `vars`. The sync key is not a deployment input.
No separate enable flag is required. `DEFAULT_RANGE` may be omitted and defaults
to `all_time`.
Set nonsecret options such as `ANTHROPIC_USAGE_SINCE` in `vars` only when you
want to override the defaults.

Keep the `SNAPSHOTS` binding, class name and existing `v1/new_sqlite_classes`
migration. Do not remove or retag a deployed migration. Keep `keep_names: false`
and `minify: false`: the builder serializes shared helpers and must not acquire
an undefined browser-side `__name` helper.

```sh
cp .dev.vars.example .dev.vars
# Fill GITHUB_TOKEN and any enabled-service secrets.
chmod 600 .dev.vars
npm run dev:worker
```

Use `.dev.vars` for the GitHub token, optional WakaTime OAuth token and Anthropic
Admin key. Install OpenRouter's import key directly as a Worker Secret. The Codex
bridge manages its own sync key. Usernames, enable flags and Worker reporting dates belong in Wrangler
`vars`, not this upload file.
Neither sample contains real credentials.

Local Worker state is in `.wrangler/state`, separate from Node's `.data/`.
Neither cache is uploaded to production. Run only one local service on port
8791 at a time. Open `/build`; use the Node preview for local Codex CLI data.
Automatic bridge setup targets deployed HTTPS Workers. Advanced local Worker
imports retain their existing shared-key compatibility path; see
[usage details](AI-USAGE.md#cloudflare-worker).

### First deployment

```sh
npx wrangler login
npm run deploy -- --secrets-file .dev.vars
```

This explicitly uploads the secrets-only dotenv file as runtime secrets and
applies the configured Durable Object migration. `npm run deploy` also forwards
supported nonempty process/Build settings, but does not upload a local
`.dev.vars` automatically without `--secrets-file`. Secrets omitted from an
upload are preserved from the previous Worker version. JSON secret files are
also supported. Use `npm run deploy -- --dry-run` for a compile-only check.
[Cloudflare secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

To update one credential through a secure prompt or the dashboard:

```sh
npx wrangler secret put GITHUB_TOKEN
# Only for the services you enabled:
npx wrangler secret put WAKATIME_TOKEN
npx wrangler secret put OPENROUTER_SYNC_TOKEN
npx wrangler secret put ANTHROPIC_ADMIN_KEY
```

These commands update the deployed Worker, not just local preview. Never put
credential values in command arguments. Use the public Workers URL printed at
deploy time or your custom domain in the README generator. Keep the Worker
identity, profile usernames, binding and migration history stable to retain the
cache. The Codex sync command automatically installs its dedicated key and
enables imports unless `CODEX_USAGE_ENABLED=false` overrides it. After
deployment, run the local Codex sync against the public origin.

### Workers Builds dashboard

Optional Git integration can use the repository root, an empty **Build command**
and **Deploy command** `npm run deploy`. `npm run deploy:ci` remains a
compatibility alias for the same command. Wrangler bundles TypeScript itself.
Use the Node version in `.nvmrc`; leave the repository's bundle settings intact.

The deployment command copies only supported CodeStats settings from the build
environment into the deployed Worker. Configure provider credentials under
**Build settings** as Secrets where needed for GitHub, WakaTime and Anthropic.
The Codex and OpenRouter sync keys are managed through the runtime. Public settings such as `CODEX_USERNAME` and
`WAKATIME_USERNAME` are passed as runtime Variables. Cloudflare build-auth tokens
and unrelated environment values are never forwarded as Worker bindings.

Provider secrets use a temporary private JSON file and Wrangler's
`--secrets-file` option; values never appear in CLI arguments, and the file is
removed when deployment finishes or fails. Missing/empty secret values preserve
existing runtime secrets. The command uses `--keep-vars`; this retains other
dashboard Variables but does not ignore explicitly supplied config or CLI values.
Directly managed runtime Secrets under the deployed Worker's
**Settings → Variables and Secrets** remain supported. Plain `npx wrangler deploy`
does not perform this build-to-runtime forwarding. Inspect `/build` and
`/api/stats` after saving/deploying changes.

### Build and runtime settings

Build settings are process input to the deployment job. Worker runtime bindings
are what the deployed service reads through `env`. They are different scopes;
a credential stored only in Build settings does not become a Worker Secret by
itself. The unified `npm run deploy` command performs this explicit transfer:

| Input | Deployed result |
| --- | --- |
| Allowlisted public process/Build settings, such as `GITHUB_USERNAME` | Wrangler `--var` runtime Variables |
| Explicitly empty GitHub/WakaTime/Codex usernames | Empty runtime Variables; do not silently restore the template account |
| Allowlisted nonempty provider secrets | Temporary private JSON passed with `--secrets-file`, creating runtime Secrets |
| Explicit `--secrets-file` values | Merged in memory; a nonempty file value wins over the same process/Build secret |
| Missing/empty provider secret values | Omitted from the upload; existing runtime Secrets remain |
| `CODEX_SYNC_TOKEN`, `OPENROUTER_SYNC_TOKEN` and legacy `OPENROUTER_API_KEY` | Omitted from Build environment and secret-file forwarding |
| Cloudflare Build authentication and unrelated environment variables | Used only by the deployment process; never made Worker bindings |

Public process/Build values override the same keys in `wrangler.jsonc`; explicit
Wrangler config values may still replace the same runtime Variable on a later
deploy. `--keep-vars` is not a promise that every existing value wins. Secret
values never appear in command arguments or the repository.

Choose one maintained source for each setting. If a credential exists in Build
settings, updating only its runtime copy is insufficient: the next deployment
will reapply the Build value. Update that Build Secret as well, or remove the
Build copy and manage the credential exclusively in runtime **Variables and
Secrets**. Apply the same rule to public settings such as usernames. This
avoids the repeated “configured in Build, missing or outdated at runtime” case.

Variables and Secrets are both read through `env`, but Secrets hide credential
values. After a previously missing GitHub token is added, the next request
retries that configuration error; ordinary failures keep their normal cooldown.
No Cron Trigger or GitHub Actions sync workflow is created automatically.

## Optional background refresh

Requests collect public username profiles on demand. They are never added to a
background queue, and an optional configured-profile refresh cannot access their
cache namespaces. Existing last-good behavior applies to every refresh.

On **Node**, set `AUTO_REFRESH_SECONDS=21600` to refresh configured sources for
`DEFAULT_RANGE` while the service process runs. The default `0` disables it;
enabled intervals are at least 60 seconds. This creates no operating-system
daemon or external timer, and it stops when the process closes. Each interval
requests a refresh even if the previous observation is still fresh, while retry
cooldowns remain respected. Choose an interval that fits upstream limits;
`FRESH_SECONDS` continues to control normal visitor requests.
Codex imports retain their original observation time.

On **Workers**, the scheduled handler refreshes only the configured profile and
`DEFAULT_RANGE`. Opt in by adding this top-level block to `wrangler.jsonc` and
deploying it yourself:

```jsonc
{
    // Merge into the existing configuration; preserve its vars and bindings.
    "triggers": {
        "crons": ["0 */6 * * *"]
    }
}
```

That expression runs every six hours in UTC. Keep the existing binding and
migration. No trigger is shipped or deployed automatically. For an existing
trigger, set `"crons": []` and deploy to disable it; merely removing the key does
not disable a previously installed trigger.
[Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/),
[Wrangler trigger configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#triggers).

A scheduled refresh cannot start a desktop CLI on Workers or make an old Codex
import fresh. Import a newer observation through the separate authenticated bridge.
Scheduled calls request fresh collection but still honor retry/rate-limit waits.

## Settings

Replace sample account IDs before deployment. Options apply to both runtimes
unless a row says otherwise.

| Setting | Default / required value | Purpose |
| --- | --- | --- |
| `GITHUB_USERNAME` | Empty on Node unless configured | Public account name; token mode must match the owner |
| `GITHUB_TOKEN` | Optional | Fine-grained public-only PAT in `public` mode or owner-bound classic PAT/OAuth for full private coverage |
| `GITHUB_VISIBILITY` | `all` | Public/private aggregates; `public` is reduced mode |
| `GITHUB_REPOSITORY_AFFILIATIONS` | `OWNER,COLLABORATOR,ORGANIZATION_MEMBER` | Repository inventory filter |
| `GITHUB_INCLUDE_FORKS` | `true` | Include fork bytes and owned forks' stars |
| `GITHUB_INCLUDE_OWN_CONTRIBUTIONS` | `true` | Include owned repos in contributed-repository counts |
| `WAKATIME_USERNAME` | Empty unless configured | Public username/UUID; token-only resolves its owner |
| `WAKATIME_TOKEN` | Optional | Same-owner OAuth fallback; scopes `email` plus `read_stats.languages`/`read_stats` |
| `DEFAULT_RANGE` | Optional; `all_time` | Initial WakaTime range only; may be omitted on either runtime |
| `CODEX_USAGE_ENABLED` | Optional override | Omit to auto-enable with a Codex ID/sync secret; `false` disables it, `true` enables local CLI collection without an ID/secret |
| `CODEX_USERNAME` | Optional bare ID | Enables the configured integration and provides its canonical profile link; does not grant account access |
| `OPENROUTER_API_KEY` | Optional local Management key | Enable account analytics on Node.js |
| `OPENROUTER_SYNC_TOKEN` | Optional dedicated runtime secret | Accept signed OpenRouter aggregate imports |
| `OPENROUTER_USAGE_SINCE` | Last 367 completed UTC days | Optional shorter `YYYY-MM-DD` start on Node.js |
| `ANTHROPIC_ADMIN_KEY` | Optional organization Admin key | Auto-enable organization API usage; not a Claude Pro/Max subscription |
| `ANTHROPIC_USAGE_SINCE` | Last 30 completed UTC days | Optional organization-usage `YYYY-MM-DD` UTC start date |
| `FRESH_SECONDS` | `21600` | Six-hour freshness interval; minimum 60 seconds |
| `RETRY_SECONDS` | `900` | Fifteen-minute retry cooldown; minimum 60 seconds |
| `AUTO_REFRESH_SECONDS` | `0` or `off` | Node-only configured-profile refresh; integer 60–2147483 seconds when enabled |
| `HOST` | `127.0.0.1` | Node listener only |
| `PORT` | `8791` | Node port only |
| `CODESTATS_DATA_DIR` | `.data` | Persistent Node cache directory only |

## Cache and verification

Five services retain independent observations. GitHub repository and activity
data are cached separately, WakaTime has one entry per range, and each enabled
usage provider has its own reporting window and last-success time.

- **Cold:** wait for a first bounded fetch. Unavailable fields show a dash.
- **Fresh:** reuse the saved observation within the configured freshness interval.
- **Stale:** return the last good values while a request-triggered refresh runs.
- **Failed refresh:** keep old values and their original success time. Retry after
  the cooldown, or later if GitHub specifies a longer rate-limit wait.
- **Imported Codex:** only a newer authenticated sync updates its observation;
  viewing the card cannot make it fresh again.

Successful snapshots have no deletion TTL. Preserve storage on upgrades. Scope
changes may need a new cache entry; collector-version changes preserve supported
prior snapshots while new data is fetched. Configured-profile background refresh
is opt-in as described above; public URL names stay on demand.

Configured/private caches and public-query caches are isolated even for identical
names. Provider/range entries retain independent errors, cooldowns and last-good
values; changing `view` or `sources` is not permission to merge them. A public
service can receive many distinct names: use normal hosting rate/access controls
and persistent-storage monitoring to bound traffic and growth. The collector's
request/time/body limits do not impose a global limit on the number of visitors.

Token-only WakaTime resolution changes only its own WakaTime cache namespace.
It does not move GitHub/OpenRouter/Anthropic observations or Codex aggregate imports into a
different store. Unresolved OAuth identities cannot read another owner's WakaTime
cache, and failures leave the other configured sources intact. Node bounds its
in-memory public-profile cache; evicting an idle instance does not delete its
persisted snapshots. Durable public-profile storage has no automatic deletion TTL.

SVG responses also have five-minute HTTP caching; GitHub's image proxy can add
its own delay. The footer and builder show provider refresh ages. Use the builder's
GitHub details and `/api/stats` to inspect the separately cached repository and
activity observations. Fresh means a recent successful observation, not complete
lifetime coverage or synchronized reporting periods across all five providers.

After deployment:

1. Open `/build`, review each configured source and its scope/last-success time.
2. Inspect `/api/stats`; verify optional usage providers are present only when enabled.
3. Confirm `/` and `/card.svg` return the public transparent SVG.
4. On Workers with Codex enabled, run one authenticated sync and check its saved age.
5. Copy the builder's linked Markdown and verify the actual rendered README.

`/health` establishes HTTP runtime readiness, not successful authentication to all
five providers. Its configuration booleans are `githubTokenConfigured`,
`wakatimeTokenConfigured`, `codexUsageEnabled`, `openrouterTokenConfigured`,
`openrouterSyncConfigured` and `anthropicTokenConfigured`.
They describe credential presence or enable intent, not a verified Codex login,
successful sync or upstream access. They contain no tokens or hashes; the source
snapshots are the collection evidence.
Last-good data still requires the application and its storage to be reachable.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Another profile appears | Replace sample usernames; Worker IDs belong in `wrangler.jsonc` |
| Codex/OpenRouter/Anthropic absent from the default SVG | Their builder cards say Not enabled until configured; only enabled usage services become default SVG rows |
| GitHub token missing after successful deploy | Add a runtime Secret under the Worker's Settings, not only Build settings |
| Public GitHub lacks bytes, rank or calendar totals | Expected anonymous REST scope; use owner name+token in configured mode for full data |
| GitHub scope/identity error | Token owner, classic/OAuth scopes, SSO authorization and organization policies |
| WakaTime unavailable or calculating | Exact published range, owner-match and OAuth `email` plus read-stats permissions; no period substitution |
| Public ID has no Codex/OpenRouter/Anthropic usage | Expected: Codex requires account access; OpenRouter and Anthropic have no anonymous username usage API and never inherit owner data |
| Codex unavailable on Node | CLI on the service user's `PATH`, supported account login and usage endpoint |
| Codex unavailable/stale on Worker | Current version deployed, local Codex/Wrangler login, correct Worker in `wrangler.jsonc`, one successful sync; remove an explicit disable override |
| Automatic Codex key install fails | Keep its private saved key, verify Wrangler login/configured Worker, then retry the same sync command |
| Codex import rejected | Newer observation, HTTPS origin, matching separate secret of at least 32 characters |
| OpenRouter usage is unavailable | Check the local Management key, Worker sync key and most recent verified import |
| OpenRouter differs from website lifetime total | The card uses its labeled completed-day analytics interval, not the private profile page |
| Anthropic API usage unavailable | Configure an organization Admin key, check organization access and the requested UTC interval; a normal inference key or Claude Pro/Max subscription is insufficient |
| README image broken | Public HTTPS endpoint, no authentication gate, correct domain, no key in URL |
| Builder says `__name is not defined` | Restore `keep_names: false` / `minify: false`, rebuild and test the generated Worker |
| Old values remain | Original success time, source errors, retry cooldown and image caching |
| Node listener/cache fails | Port, `HOST`/`PORT`, service-owned private cache directory and persistent volume |
| Worker limit/storage error | Runtime logs, binding/migration and current account limits; retain the cache |
