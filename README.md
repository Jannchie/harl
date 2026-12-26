# harl

English | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

<p>
  <a href="https://github.com/Jannchie/harl/releases/latest"><img src="https://img.shields.io/github/v/release/Jannchie/harl" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="license"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/tokens.svg?project=harl&amp;range=all" alt="Harness Tokens"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/cost.svg?project=harl&amp;range=all" alt="Harness Cost"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/badge/jannchie/hours.svg?project=harl&amp;range=all" alt="Harness Time"></a>
</p>

harl archives the session logs of AI coding agents (Claude Code, Codex, GitHub Copilot Chat in VS Code, preferred-harness (pfh), dsh and Pi) into a local, append-only, content-addressed store, and serves a web dashboard for browsing conversations and analyzing token usage, cost and time.

Agent harnesses rotate, compact or delete their own logs; harl keeps a byte-exact copy of every version. Each capture stores only the lines it has not seen before, so a 520 MiB log directory archives to about 150 MiB and later captures cost a few KiB. All harnesses are normalized into one event stream, so the dashboard compares them on the same terms. Optionally, [harl cloud](https://harl.jannchie.com) turns hourly totals into badges and cards such as the ones on this page.

## Install

```sh
# Windows (PowerShell)
irm https://github.com/Jannchie/harl/releases/latest/download/install.ps1 | iex
# macOS / Linux
curl -fsSL https://github.com/Jannchie/harl/releases/latest/download/install.sh | sh
```

The installer verifies the sha256 checksum and installs to `~/.harl/bin`.

## Quick start

```sh
harl service install    # run harl serve at login and restart it if it exits
```

Open http://127.0.0.1:7461. The server captures existing sessions on startup, then watches the session folders and captures changes incrementally. To run it in the foreground instead, use `harl serve --open`.

The dashboard groups sessions by git repository (all clones and worktrees of a repository count as one project) and shows tokens, cost, time, context usage and the full conversation of each session. A yearly report (`/year`) sums up the year and exports it as an image to share; neither shows project names or session titles. The Phrases page (`/phrases`) counts how often the AI or you use a word or phrase, over time and per model.

New releases are installed automatically by the running server. Set `[update] auto = false` in `~/.harl/config.toml` to only show a notification, or run `harl update` manually.

## Usage

```sh
harl capture                 # snapshot all session files once
harl status                  # storage overview and compression ratio
harl events <path-part>      # print a session as canonical events (NDJSON)
harl check --all             # restore every snapshot and verify it byte for byte
harl --help                  # full command list
```

The web UI and the CLI are available in English, Simplified Chinese and Japanese. The web UI follows the browser language and has a switcher in the sidebar; the CLI follows `HARL_LANG`, then `LC_ALL` / `LANG`, then the system language.

## Use from Claude Code and other MCP clients

harl is an MCP server, so an agent can look up past sessions, usage and the archive itself. All tools are read-only and nothing leaves the machine. With `harl serve` (or the service) running:

```sh
claude mcp add --transport http harl http://127.0.0.1:7461/mcp
```

For clients that only speak stdio (it reads the archive directly and does not need the server):

```sh
claude mcp add harl -- harl mcp
```

Tools: `list_projects`, `list_sessions`, `search_sessions`, `read_session`, `usage_summary` (tokens, time and equivalent API cost), `storage_status`. `search_sessions` is a fuzzy full-text search over the conversations themselves.

## Badges and cards

harl cloud receives hourly totals per model and harness: tokens, cost, sessions, time, and lines and characters changed by edit tools. Prompts, code, file paths and repository addresses never leave the machine. Every figure starts private; each one, and each project, can be made public or visible by link.

```sh
harl cloud login           # confirm once in the browser with a passkey
harl cloud project add     # inside a repository: report it as a project of its own
harl cloud preview         # show what would be uploaded, without sending anything
```

harl cloud is also a remote MCP server. Add `https://harl.jannchie.com/mcp` to Claude, Claude Code, Cursor or any MCP client, approve it once in the browser, and ask about your usage, change visibility or get badge markdown from the chat:

```sh
claude mcp add --transport http harl https://harl.jannchie.com/mcp
```

Badges and cards are configured and copied at [harl.jannchie.com/embeds](https://harl.jannchie.com/embeds). The images below are this repository's own usage, counted by harl:

<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/tokens.svg?project=harl&amp;range=all" alt="harl tokens" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/cost.svg?project=harl&amp;range=all" alt="harl cost" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/time.svg?project=harl&amp;range=all" alt="harl time" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/sessions.svg?project=harl&amp;range=all" alt="harl sessions" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/lines.svg?project=harl&amp;range=all" alt="harl lines" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/chars.svg?project=harl&amp;range=all" alt="harl chars" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/trend.svg?project=harl" alt="harl trend" width="49%"></a>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/models.svg?project=harl&amp;range=all" alt="harl models" width="49%"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/summary.svg?project=harl&amp;range=all" alt="harl summary"></a>
</p>
<p>
  <a href="https://harl.jannchie.com/u/jannchie?project=harl"><img src="https://harl.jannchie.com/card/jannchie/heatmap.svg?project=harl" alt="harl heatmap"></a>
</p>

Card kinds are `tokens`, `cost`, `time`, `sessions`, `lines`, `chars`, `summary`, `models`, `trend` and `heatmap`; badges are `tokens`, `cost`, `sessions`, `hours` and `model`. Each URL accepts `project`, `range` (`7d`, `30d`, `90d`, `365d`, `all`, a month or an ISO week), `lang`, and `theme` for cards or `style` for badges. See [docs/cloud.md](docs/cloud.md).

## Multiple machines

harl syncs through any S3-compatible bucket (S3, Cloudflare R2, MinIO, B2) or a shared folder; no server is required. Each machine pushes its own data, and the machine running the dashboard pulls the others. Configure the remote in `~/.harl/config.toml`:

```toml
[remote]
url = "s3://my-bucket/harl"        # or a folder: url = "D:/nas/harl"
pull = true                        # set to false on capture-only machines

[remote.options]                   # passed to object_store; unset aws_* keys are read from environment variables
aws_endpoint = "https://<account>.r2.cloudflarestorage.com"
aws_region = "auto"
```

On a machine that only collects sessions, run `harl service install --agent`: it captures and syncs without starting the web UI. Sync is incremental in both directions; `harl sync` runs it once by hand (it pulls only if `pull` is on, or with `--pull-only`).

Autostart is per user: a windowless `harlw.exe` launched from the HKCU Run key on Windows (logs in `~/.harl/logs/harl.log`), a launchd agent on macOS, and a systemd user service on Linux (run `sudo loginctl enable-linger $USER` on servers without a login session). `harl service start`, `stop`, `restart` and `status` control it.

## Build from source

```sh
pnpm install && pnpm build:all   # builds web/dist, then the release binary with the UI embedded
pnpm dev                         # Vite on 127.0.0.1:7462, proxying /api to harl serve on 127.0.0.1:7461
pnpm dev:sample                  # same, but against generated sample sessions instead of your own data
```

Storage format, sync protocol, statistics methodology and the JSON API are described in [docs/architecture.md](docs/architecture.md); the cloud service in [docs/cloud.md](docs/cloud.md).

## License

MIT. The context view is derived from [dsh-context](https://github.com/bowenliang123/dsh-context) (Apache-2.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
