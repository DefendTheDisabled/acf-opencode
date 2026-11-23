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
turns them on. When a primary agent needs the user's attention, it can assign the user a task asynchronously and keep
working; `interlink` permission rules for `@user` set which agents may (ACF's example configuration allows its
Principal). The full TUI (OpenCode's full-screen terminal interface; not `opencode mini`, its minimal interactive
interface, or the web app) shows your pending User Tasks: a count on the home screen, and rows in the notice banner
above each session's prompt for the open tasks of other sessions and of that session. The User Tasks list opens from the
command palette's *User Tasks* entry, which appears once a User Task has been sent on the service, or a key you bind to
the `session.user_tasks` command (none is bound by default), which a plugin can also offer, for example as a side-panel
link. Choosing a task in the notice banner or in the list opens the session containing it at its **Interlink: User Task
to the user** entry, with the agent's full explanation directly below it for immediate review. Once the service records
your choice, the next message it accepts from the full TUI or Mini composer in that same session completes the task,
whatever the message says, if the task is still open and User Tasks are on in that session's project; so a task chosen
in the full TUI can be answered from Mini. Without a recorded choice, a message completes no task. Automatically sent
start-up text, `opencode run` and the full TUI's automatic resend after *Subscribe* in its *Free limit reached* dialog
never complete one. The agent that assigned a task can also cancel it.