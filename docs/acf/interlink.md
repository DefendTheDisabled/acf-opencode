# Interlink in detail

The README's [Interlink](../../README.md#interlink) section says what Interlink does and why ACF needs it, and covers
Interlink networking. This page describes how Interlink and User Tasks work.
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
  connected over ACP) as a question. Its title is the task's subject. Its first field carries the agent's explanation,
  and, if the agent offered choices, its questions follow, each with a typed answer of your own as well. When you answer
  on the form, the agent gets your answer and the task is done. When you leave the form (Esc), or a client that cannot
  show forms (such as `opencode run`) cancels it, the agent is told the wait ended without an answer and goes on; the
  task stays open, and you can answer it later as below. In the full TUI, a form whose explanation is too long for the
  space left shows its beginning and a line pointing to the call above it when there is room for them, and otherwise
  the question alone; the call always holds the full text.
- **It doesn't wait** (the default). The agent goes on working, and the task stays open until you answer it or the agent
  cancels it.

The full TUI (OpenCode's full-screen terminal interface; not `opencode mini`, its minimal interactive interface, or the
web app) shows your open User Tasks: a count on the home screen, and rows in the notice banner above each session's
prompt for the open tasks of other sessions and of that session, a waiting task marked `waiting`. The *Needs you* list
lists them all; with `session.pending_asks` on in `cli.json`, it also lists the pending permission requests and
questions the banner covers. It opens from the command palette's *User Tasks* entry, which appears once a User Task has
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

An answer is refused, and your text is kept, when the task is waiting on its form, already closed or answered, or its
session archived or gone, when the answer is empty, or when an undo you have staged would remove the task's call. Two
answers sent at once, for example from two windows, can both be accepted; each is then linked to the task, and the
later one may reach the agent first. Withdrawing a queued answer, or undoing a delivered one, reopens the task unless
another answer to it remains, its call has been undone, or the agent has closed it; a task whose session is archived
stays out of the list. Only the full TUI enters reply mode; Mini and the web app show a waiting task's form but not the
other open tasks. The agent that assigned a task can also cancel it.

Upgrading from the previous version: its TUI's way of answering (choosing a task, then sending any message) does not
work with this Core, and this TUI's reply mode does not work with the previous Core; update both together. Tasks open
before the update stay open and can be answered in reply mode.