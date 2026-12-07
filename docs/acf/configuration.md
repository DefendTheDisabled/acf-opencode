# Configuring ACF

The README's _Configure_ section gets you started with ACF's configuration template. These notes cover the rest.
[ACF-CHANGES.md](../../ACF-CHANGES.md) describes the features these settings belong to.

## Where the configuration goes

Start from [acf/config/opencode.example.jsonc](../../acf/config/opencode.example.jsonc). Copy it, fill in the values in
angle brackets, and save it as `opencode.jsonc` in OpenCode's config folder: `acf-update status` prints it, or, after
the manual first run, `acf debug paths` does. If an `opencode.jsonc` is already there (the manual route's registration
step creates one with a `skills` list), merge the template's settings into it instead of replacing it, keeping its
`skills`, `plugins` and anything else you set. With the manual route you can instead keep the file elsewhere and set
`OPENCODE_CONFIG` to its path in the shell that starts the background service; OpenCode still reads any configuration
files in its config folder, and the file you name takes precedence over them. The launcher clears that variable and uses
its own folder. Save a first configuration while ACF's service is stopped (`acf-update stop`, or `acf service stop` on
the manual route), so the service reads it when it starts; later edits reload while it runs, though a few settings take
effect only at the next start. One provider and one model profile per agent are enough to begin. The agents' prompts
come from the `prompts` folder of the [ACF hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework):
put that folder next to your copy of the template, so that each agent's `system` line finds `prompts/roles/<role>.md`,
or delete the template's `system` lines to use OpenCode's default prompt. OpenCode logs a warning if a referenced prompt
file is missing or unreadable; an agent whose `system` resolves to empty uses OpenCode's default system prompt. The
template's `<OpenCode temp folder>` is the path `acf debug paths` prints as tmp.

For a project in a folder on this computer, reading, searching and listing files under the system temporary folder
skip the outside-folder (`external_directory`) ask, so that agents can read programs' temporary output without asking
each time; that is ACF's choice. An explicit `external_directory` Deny for a path there still refuses, as does a
plugin's permission hook that denies, and each tool's own permission (`read`, `grep`, `glob`) still applies. Whether a
path is under the temporary folder goes by its real path, on every system: a link there (on Windows, also a junction)
that leads out of it loses the exemption, and the usual rules then match the requested path, not the destination.

## Skills bundled with the fork

The fork ships the `/sub-instance-interlink` skill with its command-line client, in `acf/skills`. Agents use it to reach
a session by its ID, on their own service or on another one, and to set up and retire isolated test homes for trying a
changed build; it works without native Interlink and grants no Interlink permission. A home run through the
[launcher](launcher.md) needs no registration: each time it starts ACF, the launcher adds the current build's
`acf/skills` through `OPENCODE_CONFIG_CONTENT`, an environment variable that holds a configuration document as text,
rather than through a file; the skills your own configuration lists still load beside them. OpenCode's configuration
skill loader reads its sources in this order: the `skill` and `skills` folders inside configuration folders (OpenCode's
config folder and projects' `.opencode` folders), then the entries of `skills` lists, each a folder or an `http` or
`https` address to fetch skills from, in the order the configuration documents load; a source listed twice keeps its
first place. When more than one source supplies a skill of the same name, the one read last is used. The launcher's
document loads after your global and project configuration, so its bundled copy wins over your skills folders and your
own `skills` entries, with two exceptions: a `skills` entry in managed settings (system-wide configuration an
administrator installs), which load later still, wins when it names a source not listed before it; and if your
configuration itself lists the build's `acf/skills` folder, that entry keeps its earlier place, so a source listed after
it that holds a skill of the same name wins. This order covers the skills configuration lists; plugins can add skills of
their own. [launcher.md](launcher.md) describes the launcher's side. Without the launcher, the first-run guide's
registration step lists `acf/skills` in a new home's `skills`; for an existing home, add the checkout's absolute
`acf/skills` path to `skills` yourself.

## The ISC coordination console

Installing ISC also installs its coordination console, a view inside acf-opencode's terminal interface (TUI). Its jobs
(a job is a group of sessions coordinating related work) appear in the window's sidebar and in `/jobs`, with each job's
messages and plan, and you can post to a job's message log. It also lists the sessions of the window's service that are
open in a tab or running, with actions such as going to a session's tab, interrupting it or copying its ID. ISC's one
`plugins` entry in the home-wide `opencode.jsonc` gives the console to that home's TUI windows, on Windows and Linux,
once you have closed the home's windows, restarted its service and opened a window again. The console's _Open in new
window_ action is Windows-only. ISC's [README](https://github.com/DefendTheDisabled/intersession-coordination) covers
the setup, where the console appears, the conditions it needs and how to leave it out with the TUI's own settings file,
`cli.json`. [The launcher's notes](launcher.md#configuration-and-the-isc-console) cover the value _Open in new window_
uses.

## Settings that moved out of `experimental`

Six settings moved from `experimental.*` to the top level: `interlink`, `permission_timeout`, `continue_loop_on_deny`,
`work_dir`, `content_filter_fallback` and `cache_hold`. Their old names still work and log a deprecation warning. Within
one file, a valid top-level value replaces the old name's value, and an invalid one is skipped, leaving the old name's
value in effect. `cache_hold` is the exception: any top-level value replaces the old one, and one that is not a valid
policy turns holds off for every agent and is reported. Between files, the usual order of configuration sources applies.
`experimental.acf_role_profiles` is ignored with a warning.

## Experimental features in source runs

Upstream turns on its experimental features, the ones registered as feature flags, when OpenCode runs from source,
except opt-in-only flags. ACF runs from source, so in ACF they start off. Turn one on with `OPENCODE_FLAGS=<flag>` or
`experimental.<flag>: true`; this does not lift the refusals [ACF-CHANGES](../../ACF-CHANGES.md) describes for some of
them. Other experimental settings keep their own defaults. Running from source still uses OpenCode's `local` channel,
with its own database file and service registration ([First run](first-run.md)).

## Scheduled prompts

ACF keeps upstream's automations on by default but allows only scheduled prompts: a scheduled prompt starts or steers an
ordinary agent turn with that session's usual permissions. A prompt can run once, at a set time or after a delay, or
repeat on an interval or a cron schedule. ACF refuses command jobs, Code Mode scripts and MCP event watches, and no
setting enables them. Agents can schedule prompts only for their own session, and can pause, resume or delete only their
own session's scheduled prompts. To schedule a prompt in another session, run `/automation` in that session, or use the
service's HTTP API, which this limit does not cover. Agents can list the project's scheduled prompts, with other
sessions' prompt text: up to 80 characters of each, or all of it when the agent reads the list through Code Mode. Do not
put secrets in a scheduled prompt. To turn scheduled prompts off in a project, set top-level `"automations": false` in
its configuration: the automation tools and `/automation` go away there, and its scheduled prompts no longer start; a
prompt that came due meanwhile can run once they are turned back on. `experimental.schedules` and
`experimental.automations` are ignored, with this warning: "This experimental setting is ignored. Scheduled prompts are
enabled by default. To disable them, set top-level "automations": false. This setting does not prevent migration of the
old schedule table." The first start of v2.4.3-acf on an older database converts or removes old schedules either way
([ACF-CHANGES](../../ACF-CHANGES.md#upgrading-from-v225-acf)).

## The terminal's look

The full TUI uses upstream's new layout and colours by default. For the previous look, set both of these in `cli.json`:
`"experimental": { "new-designs": false }` for the layout and `"theme": { "name": "opencode-classic" }` for the colours;
each works without the other. These switches choose the layout and the colours; both layouts include ACF's Sessions
window, Stop, replies and User Task routing.

## Where OpenCode looks for configuration

By default OpenCode looks for configuration in the project's folder and in every folder above it, up to the root of the
drive the project is on: `opencode.json` and `opencode.jsonc` files, and `.opencode` folders, which can hold plugins.
`.claude` and `.agents` folders on that path can supply skills. This is upstream behaviour. A configuration file or
`.opencode` folder there can load plugins (code that runs with your rights), start MCP servers, remove your plugins, and
change agents, instructions and permission rules; `.claude` and `.agents` folders add skills. OpenCode also reads a
folder's `CLAUDE.md` as its instructions where that folder has no `AGENTS.md`; `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1`,
or the broader `OPENCODE_DISABLE_CLAUDE_CODE=1`, turns this off.
If other accounts can create folders or files along that path, check it, including the drive root, for unexpected files
or folders of these names before opening the project.

## MCP boot wait

_On by default for sessions with recorded model usage._ When a project starts after a service restart or is reopened
after idle eviction (after 60 minutes without session activity, by default, OpenCode releases a project's in-memory
services, MCP connections included), its MCP servers connect in the background. If a model request goes out before they
are ready, the missing tools can invalidate the session's cached prompt prefix and the model's earlier reasoning:
Claude's [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks),
and from GPT-6.2 on, the reasoning items OpenAI's Responses API [can drop after a prefix
change](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged). A new chat's first request normally has no
recorded usage yet, so it keeps upstream's two-second grace (#60490). The longer wait uses recorded token usage from
earlier requests, including title generation and compaction, not a count of saved replies. Sessions without recorded
usage, including a fork that has not yet recorded its own usage, keep the two-second grace.

For a qualifying session, a request can wait up to 15 seconds from the start of the project's first connection attempts,
not 15 seconds per server or per request. It proceeds once those servers connect or fail. Disabled servers do not hold
it up, and a later reconnect, or a server added later, still gets two seconds. If time runs out, the request goes ahead
with tools that are ready. Set top-level `mcp_boot_wait_ms` to change the cap; `0` through `2000` turn off the extension
without shortening the two-second grace. Use a nonnegative whole number. The setting is read when the project starts,
and does not change any server's connection timeout.

## Delegation cache keep-alive

_Off unless you turn it on with `cache_hold.enabled`, which applies to agents without their own setting;
`agents.<name>.cache_hold` turns it on or off for one agent._ At [Claude API
prices](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing), a cache read costs a tenth of the
base input price or less, depending on the model, and a one-hour cache write costs twice the base input price. The
Claude API keeps a cached prompt prefix for its TTL (time to live), counted from the start of the latest request that
wrote or read it: five minutes by default, or one hour if the request asks for it. Subagent work can outlast the
five-minute default TTL; in ACF's own use it has stayed outstanding for more than an hour. When the waiting agent
resumes after the cache expires, a long prompt prefix, in ACF's use often hundreds of thousands of tokens, may have to
be written into the cache again. With this feature on, while an agent waits on a subagent, OpenCode sends a _hold_: the
agent's most recent model request again, with a short ping added, so the provider can read the prefix from the cache and
keep it. A request qualifies when its response completed and Core accepted it, its usage reports cache reads and cache
writes that add up to more than zero, and it meets the conditions below. A hold is due 50 minutes after the qualifying
request was sent, by default (`cache_hold.interval_seconds`), and each hold logged as `event=read` starts that interval
again; a wait gets at most three holds by default (`cache_hold.max_holds`, at most 8). A later request that does not
qualify, such as a retry or a fallback, cancels the captured one. OpenCode times each hold from the retention it expects
from the breakpoints' TTL; it cannot tell whether the provider still holds the cache. Holds require OpenCode's native
HTTP transport (not WebSocket), a supported request format, and explicit cache breakpoints (markers in the request that
tell the provider where a reusable prefix ends) whose TTLs exceed the hold interval. Five-minute breakpoints do not
qualify at the default 50-minute interval. Set `providers.<id>.settings.cache.ttl` to `"1h"` to request a one-hour TTL
on supported breakpoints. At the default INFO level, look for `prompt-cache-hold` in the service log (`acf debug paths
log` prints its directory). `event=armed` confirms OpenCode captured a native HTTP request for a possible hold; its
absence does not identify the transport. `event=read` records that the hold reported as many cache-read tokens as the
captured request's cache-read and cache-write tokens together, and no cache-write tokens, `event=miss` means that was
not verified, and `event=declined` means the hold was not sent. OpenCode skips requests with server-side tools or other
recognized options that can start additional work at the provider. It checks the hold response for cache usage and
discards the reply content. The formats held are Anthropic Messages (Anthropic's API and Claude on Vertex), Amazon
Bedrock Converse and OpenRouter Chat. The `anthropic` provider on Anthropic Messages needs no separate provider opt-in;
other provider IDs, including Anthropic-compatible gateways, must each be enabled with
`cache_hold.providers.<id>.enabled`. OpenAI requests are not held; support for caches without explicit breakpoints is
planned. A hold goes only to the destination of the request it repeats, with its authentication applied afresh. Each
hold is a real request, billed or counted against usage limits like other requests. Even on a full cache hit, usage
includes the cached prefix read, any uncached input (including the ping), and the generated output. A hold is an
attempt, not a guaranteed cache hit: it can spare a cache write when the agent resumes after the cache would otherwise
have expired, and it costs extra when it does not. The net effect on cost is not yet quantitatively measured. A
`cache_hold` value that is not a valid policy (for example a `max_holds` outside 1 to 8) turns holds off for every agent
and is reported; a `providers` value that is not an object is ignored with a warning, and an invalid entry in it turns
holds off for that provider only.
