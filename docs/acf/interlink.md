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
`interlink_parent` tool, where its permission rules allow that; a parent that is itself a subagent must still be waiting
for it. While Interlink is on, conversation input that reaches a session over HTTP, from your terminal, a script or
another client, carries a label naming where it came from, as far as OpenCode can tell (input from an ordinary client
may be labelled unidentified, and system input is not labelled), so agents can tell it from each other's messages; the
label marks origin, it does not authenticate it (`interlink.marker: false` turns the label off).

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
interface, or the web app) presents a notice of pending User Tasks: a count on the home screen, and above each session's
prompt the open tasks of other sessions and of that session. The User Tasks list opens from the command palette's *User
Tasks* entry or a key you bind to the `session.user_tasks` command (none is bound by default), which a plugin can also
offer, for example as a side-panel link. Choosing a task in the strip above a prompt or in the list opens the session
containing it at its **Interlink: User Task to the user** entry, with the agent's full explanation directly below it for
immediate review. Once you have chosen a task, your next message to that session's agent from the full TUI's composer
completes it, whatever it says, while User Tasks are on in that session's project; a message sent without choosing the
task first completes nothing. The agent that assigned a task can also cancel it.
