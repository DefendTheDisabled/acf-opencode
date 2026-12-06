# Interlink in detail

The README's [Interlink](../../README.md#interlink) section says what Interlink does and why ACF needs it, and covers
Interlink networking. This page describes how Interlink and User Tasks work, and how to link two homes on one computer
([Between homes on one computer](#between-homes-on-one-computer)).
[ACF-CHANGES.md](../../ACF-CHANGES.md#multi-agent-work) lists its settings and defaults.

Interlink is on in ACF's configuration template and off by default (`interlink.enabled`). In OpenCode v2, a managed
background service holds the sessions, and TUI windows and commands connect to it as clients; a session started with
`--standalone` runs outside it. ACF runs lead agents in several top-level sessions at once, often in different projects,
each session with its own context. Interlink makes the top-level sessions on one OpenCode service peers, able to give
each other work directly, when it is on for both sessions' projects; `--standalone` sessions cannot use it. A lead agent
tasks or messages another session's lead with one call to the Interlink tool (`interlink`), which returns without
waiting. A task expects an answer: the recipient answers by sending a return that names the task, and the return reaches
the sender as a tracked reply. A message expects no reply. If the recipient is busy, by default a task waits until its
current turn ends, and a message or return reaches it between its model steps; the sender can choose either. OpenCode
stamps each delivery with its sender and time, keeps the list of tasks still owed, and brings that list up to date after
Stop, undo or a restart: for example, stopping a session closes the tasks it was holding and tells their senders, while
the tasks it had sent stay open. The `session_status` tool shows an agent the sessions it may contact and its open
tasks. Two limits keep an exchange between agents from running unchecked. By default an agent can send at most 64
Interlink tasks and messages in one turn, User Tasks included. And when the tasks and messages sent between two
sessions, in both directions, reach 100, the next one needs `interlink_reset` permission, which asks you unless a rule
decides it; a return that closes a task is not counted. Both limits can be configured. `interlink` permission rules
decide which agents may reach which. A subagent that can delegate can also message its own parent with the
`interlink_parent` tool, where its permission rules allow that; when the parent is itself a subagent, only while both
runs are still open and the parent is not stopping or stopped. An asynchronous run can stay open after the call that
started it has returned: that call returns at once with a receipt saying the subagent is running, not with its answer.

When Interlink and its origin labels are on for the receiving session, OpenCode labels the prompts it admits over HTTP,
so agents can tell them from each other's messages:
- typed into the composer (the box where you type a message) of the full TUI or `opencode mini`:
  `[From <name> · terminal · HH:MM]`, where `<name>` is your configured `username` (`user` if it is unset or blank);
- sent by OpenCode's command line without being typed into a composer (`opencode run`, Mini's start-up text given as an
  argument or piped in, or the TUI's `--prompt` start-up text):
  `[From OpenCode's command line, sender not identified · HH:MM]`, since a person or a script may have run the command;
- sent with the Interlink command-line client: `[Interlink message via script, claimed sender "<name>" · HH:MM]`, or
  `[Interlink message via script, sender not given · HH:MM]` if it has no usable sender claim;
- anything else: `[From an unidentified local program · HH:MM]`, for example another program's prompt. The full TUI's
  automatic resend after you choose *Subscribe* in its *Free limit reached* dialog gets this label too, unless the
  original prompt was recorded as command-line; then the resend gets the command-line label, with the new time.

The terminal and command-line labels add ` · /<command>` when a slash command passes its origin on to the prompt. Where
Interlink is on, the service records the sending route of a slash command it receives over HTTP, such as a configured
command you submit from the full TUI or `opencode mini`. If the full TUI sends a configured command from `--prompt` at
start-up, it uses the command-line route. `opencode run` sends prompt text, not a slash command invocation. Commands
defined in your configuration pass that origin on to the prompts they send; a plugin's own command can omit it. Prompts
sent internally without an origin and OpenCode's own notices do not get these labels. Interlink's own messages carry
their own first line. A label marks origin; it does not authenticate it (`interlink.marker: false` turns the labels
off).

Peer tasking with tracked replies is what lets ACF work as a team of leads rather than one hierarchy under one session:
leads in different projects hand each other work and get answers back while their own work goes on. This fork's first
release was prepared that way, across ACF's component projects. Stock OpenCode's delegation reaches only a session's own
subagents. Before Interlink, ACF's leads used an external messaging script that could not tell when a session had been
stopped, its work undone or OpenCode restarted.

## User Tasks

User Tasks are off unless `interlink.user_tasks` is `true`, and they need Interlink on; ACF's example configuration
turns them on. When a primary agent needs a decision or input from you, it sends a User Task; `interlink` permission
rules for `@user` set which agents may (ACF's example configuration allows its Principal). Subagents cannot send them.
Where User Tasks are on, agents there do not have OpenCode's own question tool: a User Task does its work, so the agent
has one way to ask you rather than two.

A User Task is sent in one of two ways, and the agent chooses:

- **It waits** (`async: false`), when its next step needs your answer. The task's form takes the prompt's place in its
  session, as a question does, and also appears in the other OpenCode clients (`opencode mini`, the web app, and editors
  connected over ACP) as a question. Over ACP, a form whose subject, field names, descriptions or choice labels contain
  a credential word (such as password, token, secret or API key) is withheld: its wait ends, and the task stays open for
  the full TUI. Its title is the task's subject. Its first field carries the agent's explanation, and, if the agent
  offered choices, its questions follow, each with a typed answer of your own as well. When you answer on the form, the
  agent gets your answer and the task is done. When you leave the form (Esc), or a client that cannot show forms (such
  as `opencode run`) cancels it, the agent is told the wait ended without an answer and goes on; the task stays open,
  and you can answer it later as below. In the full TUI, a form whose explanation is too long for the space left shows
  its beginning and a line pointing to the call above it when there is room for them, and otherwise the question alone;
  the call always holds the full text.
- **It doesn't wait** (the default). The agent goes on working, and the task stays open until you answer it or the agent
  cancels it.

The full TUI (OpenCode's full-screen terminal interface; not `opencode mini`, its minimal interactive interface, or the
web app) shows your open User Tasks: a count on the home screen, and rows in the notice banner above each session's
prompt for the open tasks of other sessions and of that session, a waiting task marked `waiting`. The *User Tasks* list
holds them all under *Pending*; with `session.pending_asks` on in `cli.json`, *Pending* also lists, after them, the
pending permission requests and then the questions the banner covers: a request put to you is a task for you as well.
Each row is two lines. The first is the banner's own mark (`◇` a User Task, `△` a permission request, `?` a question)
and what it asks. The second, muted, is for a User Task `sent <time> · <age> ago`, with `· waiting` while its form
waits, then the session it was sent from: its title, or, when another listed session has the same title or it has
none, its title with its project and the end of its ID. `<time>` is as the transcript's message footers show a time:
the clock today, else the clock and the date. Permission requests and questions carry no time, so their second line is
where they wait. It opens from the command palette's *User Tasks* entry, which appears once a User Task has
been sent on the service or while `session.pending_asks` is on, or from a key you bind to the `session.user_tasks`
command (none is bound by default), which a plugin can also offer, for example as a side-panel link; *Answer pending
questions* opens it too when more than one item is waiting.

Choosing a task in the notice banner or in the list opens the session containing it at its **Interlink: User Task to the
user** entry, with the agent's full explanation directly below it. A waiting task opens with its form. Any other open
task puts that session's prompt in reply mode: a line above the prompt reads `↳ Replying to User Task: <subject> · Esc
to leave`, and the next message you send there, with any files you attach, is your answer. Esc leaves reply mode, and a
second Esc then works as usual. Shell commands (`!`) and slash commands run as usual in reply mode and do not answer
the task. Your answer appears in the session marked `◇ Answer to User Task "<subject>"`, and the agent sees it labelled
as the answer to that task. An answer sent while the agent is busy is accepted and reaches the agent as any message
sent then would.

An answer is refused, and the draft is kept, when the task is waiting on its form, already closed or answered, or its
session archived or gone, when the answer is empty, or when an undo you have staged would remove the task's call. Two
answers sent at once, for example from two windows, can both be accepted; each is then linked to the task, and the
later one may reach the agent first. Withdrawing a queued answer, or undoing a delivered one, reopens the task unless
another answer to it remains, its call has been undone, or the agent has closed it; a task whose session is archived
stays out of the list. Only the full TUI enters reply mode; Mini and the web app show a waiting task's form but not the
other open tasks. The agent that assigned a task can also cancel it.

Upgrading from the previous version: its TUI's way of answering (choosing a task, then sending any message) does not
work with this Core, and this TUI's reply mode does not work with the previous Core; update both together. Tasks open
before the update stay open and can be answered in reply mode.

### Completed

The *User Tasks* list ends with a section, *Completed*: up to 10 User Tasks that have ended, of sessions that still
exist and are not archived, newest first. Each row's second line says how the task ended, when (`<time>` as above) and
how long ago, then its session:

- `answered <time> · <age> ago`: answered by a message, at its delivery;
- `answer queued <time> · <age> ago`: the answer still waits in its session's queue, at the time it was queued;
- `answered on the form <time> · <age> ago`;
- `cancelled by the agent <time> · <age> ago`: the agent closed it;
- `cancelled by undo`: its call was undone. No record says when, so these rows come after the others.

Choosing a row opens its session at the agent's call, which shows the call and its explanation, and never enters reply
mode; a row cancelled by undo cannot be opened. The section reads the same records as the open tasks above it, in the same read, so
a task is never in both. To find them it reads at most the 500 most recently closed tasks, and ranks those by when each
really ended (an agent can close a task while your answer to it is being prepared; the task then reads answered, at the
answer's time). So when many of those 500 belong to archived or deleted sessions, the section shows fewer than 10, and a
task closed before them and answered later is missed. The list's response (`GET /api/experimental/interlink/user-tasks`)
carries the section as `recent`.

### User Activity

The Sessions window has a view, *User Activity*, between *Sessions* and *Shell*. The palette's *User Activity*, or a key
bound to the `session.user_activity` command (none is bound by default), opens the window on it; so does Tab in the
window. It lists, newest first, the messages you typed in the full TUI or `opencode mini` and your answers on User Task
forms, across every session on the service.

Each entry's first line is when it was delivered, as the transcript's footers show a time, and how long ago
(`2:05 PM · 12m ago`), then its session's title, project and agent as they are now (a
session renamed, moved or switched to another agent since shows its new ones), then `archived`, `subagent session` or
`via /<command>` where they apply. Below it: `◇ Answer to User Task "<subject>"` when the message answered one,
including answers sent under the previous version of User Tasks, which are found by their stored link, or
`◇ Answered on the form: "<subject>"`; the message's first two lines and `+N more lines`; and its files and skills by
name. → shows the whole message, up to 4,000 characters, as far as the window has room, and ← folds it again; a last
line, `… the rest opens in the session (Enter)`, says when there is more. Enter opens the session at the message, or at
the call for a form answer, never in reply mode.

Each request to the service examines at most 1,500 stored messages and 500 User Task rows. That bounds how much one
request reads while it holds the service, which runs every session on one thread, and the service can run other
sessions between requests. (On one large history, requests of 2,000 whose records were not in memory took 80-150 ms;
the limit is set from that cost per record, a fit, not a promise.) So opening the view, *Load older* and *Show newest*
each make up to 10 requests in turn, reaching back at most 15,000 stored messages, and stop after the page that
brings the entries found to 20 or more, or at the end of the log; choosing one stops the reads of any chosen before
it. The last row says *Reading older activity…* meanwhile. *Read back to <time>. Load older* then says how far the
reads reached. Moving onto that row reads on only when the last action found entries,
counting from its latest restart if a changed record sent it back to the top, or when the last refresh that changed the
list found some; Enter always does. *No older recorded activity* marks the end.

While the view shows only what it read on opening, it reads that again, with the same limits, shortly after any
message is delivered in any session, after an undo is staged, cleared or committed, after a session is renamed, moved,
archived, unarchived, deleted or switched to another agent, when a User Task changes, and on a reconnect; it shows the
result once that is complete. If those reads fail, the view says so; if they stop short, after a changed record sent
them back to the top, the list stays as it was. Either way the next change reads again. With older entries loaded by
*Load older*, it shows *Newer activity may be listed · Show newest* instead, and reads nothing until you choose it.

Like the list, the view reads the stored records on each request, and nothing is copied into a separate store, so undo,
delete, fork and archive need no repair: an undone message leaves the log as it leaves the transcript, the copies a fork
or a context handover makes are not listed twice, and an archived session's entries stay, marked. With the service's
Interlink off, the view says `User Activity is off on this service.`

A message is listed as yours when its stored origin says the full TUI or Mini sent it (origin kind `user`). That is a
recorded fact about the message, not proof of who typed it: a local program that sends the terminal's client header is
recorded the same way. The view misses:

- what you type in a project where Interlink is off, since no origin is recorded there;
- what you type in the web app or an editor connected over ACP;
- everything from before origins were recorded, including sessions imported from v1;
- answers sent under the previous version of User Tasks whose message no longer exists (withdrawn, undone or deleted).

Other clients read the same log from `GET /api/experimental/interlink/user-activity?cursor=&limit=` (`limit` 1 to 50,
default 50). It answers `{ status: "page", entries, cursor?, through?, more, spent }`; `{ status: "reload" }` for a
cursor that does not decode or whose boundary no longer matches, meaning read the first page again; or
`{ status: "disabled" }` while the service's Interlink is off. It activates no project, and `spent` counts the read's
work against its limits.

## Between homes on one computer

_Interlink networking, phase 1a: off until a home is enrolled._ A home is a set of configuration, data and state folders
with its own background service and database, such as the [launcher](launcher.md)'s home. Once two homes on the same
computer are enrolled, under the same user account, an agent in one can task and message sessions in the other with the
same Interlink calls it uses on its own service. The homes' services connect over loopback with mutual TLS, so the
connection does not leave the computer. The sending service saves each item and retries it until the other service
decides it; the receiving service checks which home connected and applies the checks it applies to a local task.
Returns and replies come back the same way. The link proves which home connected, not which session a caller named.
It gives the other home no shell, file or configuration access of its own; delivered work can use the receiving agent's
permitted tools, as local Interlink work can. Homes on other computers, invites and team networks are later phases.

### What a home needs

- **An isolated home.** Its configuration, data and state folders must be inside one home folder: the launcher's home,
  or OpenCode's XDG folders set inside one folder. A home whose folder is your user profile cannot be enrolled, because
  the vault (below) lives in your profile.
- **Its own service port.** The launcher's `install` saves a free port in the home's
  `config/opencode/service-local.json`. Install the second home while the first one runs, or give the second a different
  `port` there while it is stopped.
- **The same Bun and ACF build the home runs**, for the helper below. In a launcher home, `acf-update status` names
  both.

### Enrolling two homes

Enrollment is done by a helper, `packages/cli/script/interlink-peer.ts`, on a **stopped** home. It refuses while the
home's service is registered and its process is alive; it stops nothing itself.

Each launcher home has its own `acf` and `acf-update` commands. Run them by their path, so that each acts on the home
you mean, as in [the launcher's guide](launcher.md). The examples below use the home `acf-oc-home`, its slot `a` and the
`bun` on your `PATH`: use the current slot and the Bun that this home's `acf-update status` names.

1. Stop the home: `~/acf-oc-home/acf-update stop`, or in PowerShell `& "$HOME\acf-oc-home\acf-update.cmd" stop`.
2. From the `packages/cli` folder of the home's current slot, run `enroll`. In PowerShell on Windows:

   ```powershell
   cd $HOME\acf-oc-home\slots\a\packages\cli
   bun --no-env-file --no-install script/interlink-peer.ts enroll `
     --home-root $HOME\acf-oc-home `
     --data-root $HOME\acf-oc-home\data\opencode `
     --state-root $HOME\acf-oc-home\state\opencode `
     --config-root $HOME\acf-oc-home\config\opencode `
     --database $HOME\acf-oc-home\data\acf.db `
     --vault $env:LOCALAPPDATA\ACF\interlink\vault `
     --channel local
   ```

   On Linux the vault is `~/.local/share/acf/interlink/vault`. A new account may not have `~/.local/share` yet; `enroll`
   then creates it, owner-only, as it does `acf/interlink` (see **The vault** below):

   ```bash
   cd ~/acf-oc-home/slots/a/packages/cli
   bun --no-env-file --no-install script/interlink-peer.ts enroll \
     --home-root ~/acf-oc-home \
     --data-root ~/acf-oc-home/data/opencode \
     --state-root ~/acf-oc-home/state/opencode \
     --config-root ~/acf-oc-home/config/opencode \
     --database ~/acf-oc-home/data/acf.db \
     --vault ~/.local/share/acf/interlink/vault \
     --channel local
   ```

   Every path must be absolute. `--data-root` and `--state-root` are the `opencode` folders inside the home's data and
   state folders, as OpenCode resolves them; the data, state and configuration folders and the database must all be
   inside the home. `--database` is the file the home uses (`data/acf.db` in a launcher home). `--channel` is the
   build's channel: `local` for a home the launcher runs, whose settings and registration files are named
   `service-local.json`.
3. It prints one line of JSON: `"type":"enrolled"`, a `reference` with the home's `serviceID` and `homeGrantID`,
   `accountIdentity` (`created` for the first home enrolled into a vault, `reused` after), `bound` (the data and state
   folders the enrollment binds) and `lookup` (the enrollment file it wrote, `interlink-peer.json` in the state folder).
   Keep the `homeGrantID`: retiring the home needs it, and `inspect` shows it again. A refusal prints one line on
   standard error and exits with code 1; follow what it says, and run `inspect` before retrying when it says so.
4. Enroll the second home the same way: stop it with its own `acf-update`, work from its own current slot, and give its
   own `--home-root`, `--data-root`, `--state-root`, `--config-root` and `--database`, but the **same** `--vault`. Then
   start both homes, each with its own command, for example `~/acf-oc-home/acf service start` (in PowerShell
   `& "$HOME\acf-oc-home\acf.cmd" service start`), or open each home's `acf`. Their services find each other through the
   vault.

**The vault** is a private folder that holds the account's identity keys and the shared record of enrolled homes. It
must be outside every home, so a home copied or restored elsewhere does not carry the keys: a copy starts with its links
off instead of acting as the original. If its parent is missing, `enroll` creates only the `ACF\interlink` folders
(Linux `acf/interlink`) above it, and on Linux also `.local/share` when that is missing directly in your home folder
(`$HOME`, an absolute path, its `.local` not a link leading elsewhere). It refuses any other missing parent folder,
naming it. The vault and every folder above it must
be changeable only by your account and the system's own accounts; otherwise `enroll` refuses, for example:

> The vault's folder chain is not safe at "…": other accounts can write to the ancestor. Move the vault beneath folders
> no other account can change, or have that folder's owner restrict it, then retry.

The default places, under your profile, normally meet this. `inspect` reports the same check without changing anything.

### Before a cross-home task is accepted

Each side applies the rules it applies to a local task:

- **On the sending home**, Interlink is on for the sender's project, the sender's agent has an `interlink` rule that
  allows the target session's agent, and the per-turn and per-pair limits apply.
- **On the receiving home**, Interlink is on for the target's project; the target is a contactable top-level session
  with the agent the item names; and that agent can use the `interlink` tool, so it can return the task. A request that
  needs a project loaded there waits up to 4 seconds and is then retried; at most 2 such loads run at once, and 8
  distinct projects an hour.

In 1a every enrolled home on the account can reach the others' contactable sessions: there is no list of allowed homes.
ACF's configuration template already has the rules for its Principal; in each home's `config/opencode/opencode.jsonc`
the parts that matter are:

```jsonc
{
  "interlink": { "enabled": true },
  "agents": {
    "principal": {
      "permissions": [
        { "action": "interlink", "resource": "principal", "effect": "allow" },
        { "action": "interlink", "resource": "principal#*", "effect": "allow" },
      ],
    },
  },
}
```

### What agents see

On a home that is not enrolled, the tools offer no fields for other homes, and a call that names another service or
an `interlink://` reference is refused, with a note on how to reach a session on the agent's own service:

> This service is not joined to other services, so `service` and `interlink://` references cannot be used here.
> Nothing was sent.

Earlier builds dropped those fields and ran the call on the agent's own service.

On an enrolled home with Interlink on:

- `interlink` has a `service` field naming the other home by its label, its ID or an Interlink reference. The label has
  two parts, the computer's and the home's: in phase 1a it is `Local device:` followed by the home's label, which by
  default comes from its folder name, for example `Local device:acf-oc-home-2`. Letter case does not matter; inside
  either part a colon is written `%3A` and a percent sign `%25`. The home's part alone, `acf-oc-home-2`, also works
  when it names exactly one home on this computer; a service ID or a reference keeps its own meaning, so for a home
  whose label is spelled like a service ID, give the full label. A label can be shortened or shared, so when unsure
  use the ID: the `serviceID`, `srv_…`, that home's `enroll` and `inspect` print.
  A session there can also be named by the reference its delivered items show,
  `interlink://srv_…/session/ses_…?local=host_…`, given as `sessionID` with `service` left out.
- To start a new session there, a task gives `target_project` and `agent` instead of `sessionID`, plus `model_profile`
  when that agent has model profiles, as the template's Principal does; a start without it is refused with the profile
  the other home would pick. `target_project` is that home's project ID, the project's exact recorded name, or the
  absolute path of its directory there; a folder's name is not necessarily its recorded name.
- An item to another home is kept and retried until that home decides it or its time runs out: 1 hour, or 24 hours for
  a return. The call's result says whether it was accepted, is still waiting, or may have arrived, and the agent is
  told the outcome later. A remote task is answered with a `return` citing it, as a local one is. A cancel withdraws a
  task its session has not read; one already read is closed there and its session is told, but a turn already running
  is not interrupted.
- `session_status` has a `service` field (mode `"active"` with `service` lists the other home's contactable sessions)
  and a mode `"peers"`: items to and from other homes that are not final, open relationships, whether this home's links
  are on, and whether a retirement has finished here. It shows the relationships this home has recorded, each by the
  other home's ID; it is not a list of enrolled homes, so it is not the place to look up a name for the first call.

### The helper's other actions

Each takes the same operands as `enroll` unless noted; all but `inspect` need the home stopped. `--help` lists them.

- `inspect`: read-only. Reports the folders, the enrollment file, the vault's custody and whether the enrollment
  matches its grant. Use it before enrolling, and whenever something looks wrong.
- `renew`: reissues the home's certificate under the same grant, keeping its keys and IDs. Nothing renews
  automatically; a home's certificate is valid until the account's enrollment certificate expires, ten years after the
  first enrollment into the vault.
- `repair-permissions`: restores the vault's own permissions after they were changed. It refuses a file owned by
  another account, which the vault's owner must correct by hand.
- `retire --grant <homeGrantID>`: ends the home's membership. Its next start with a current build closes its
  cross-home work; start it once and check that `session_status` mode `"peers"` shows the retirement finished before
  running an older build there. Another home learns of the retirement at its next successful check of the shared
  record: when it next deals with this home, at its own next start, or about once a minute while it has an open task or
  a waiting input with this home. With no open work between them there is no timer, so it may not learn of it for some
  time.
- `disable-startup` and `enable-startup`, with only `--home-root`, `--state-root`, `--vault`, `--channel` and
  `--confirm-stopped`: for a crash in native code that stops an enrolled home on every start. `disable-startup` sets the
  enrollment file aside, so the home starts without links and says who disabled them and when; `enable-startup` puts it
  back once the cause is fixed. Neither retires the home or deletes anything. If a crashed service left its registration
  file behind, both work once the process it records is gone; run them on the computer whose service wrote it.

### When something fails

- **A fault OpenCode can catch** still lets the home start, with its links to other homes off. `session_status` mode
  `"peers"` says so with the cause: `Links to other services: off since <time>: <cause>.`, or `did not start:
  <cause>. Restarting this service tries again.` While links are off no new cross-home request is accepted; work already
  accepted continues, and its replies wait to be sent.
- **The shared record of homes busy at start-up**: the start waits up to two seconds; if it stays busy, links stay off
  until the next restart.
- **Another start or the helper holding the home**: the start waits up to 15 seconds, then stops without starting
  OpenCode, with a line beginning `INTERLINK_ENROLLED_START_BUSY: another start or an Interlink enrollment helper was
  last observed holding this home's identity`. The service itself exits with code 75; `service start` reports the same
  line and exits with code 1. Let the holder finish, then start again.
- **The home's identity lock cannot be read at all**: the start fails as an ordinary error when its 15 seconds end,
  saying what it saw and how to start without links meanwhile (`disable-startup`, with the home stopped).

### Limits in phase 1a

- One computer and one user account. It does not protect against programs running under your own account, which can
  read the keys, or against an administrator.
- In tests, a Windows home reached a home in WSL, but the reverse direction timed out; the cause is unknown.
- A copied or moved home starts with its links off and its inherited cross-home work waiting. Enrolling it again, while
  stopped, gives it a new identity; its next start ends the old work without sending it. A move cannot keep that work.
- Restoring an older database under the same identity needs no new enrollment, but lost acceptance records can let an
  unanswered request run twice when it is retried.
- There is no way to leave the network while running: retirement is done on a stopped home.
- If a home and its records disappear for good, a task it accepted can stay open at its sender.

Its design and tests are CP-ocp-113, CP-ocp-114 and CP-ocp-115; [ACF-CHANGES](../../ACF-CHANGES.md#multi-agent-work)
lists it as *Interlink between homes on one computer*.