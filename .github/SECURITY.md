# Security

This is the security policy for acf-opencode, the Agentic Collaboration Framework (ACF) fork of
[OpenCode](https://github.com/anomalyco/opencode). The `SECURITY.md` at the repository root is upstream OpenCode's and
covers upstream's code; for ACF's changes, this file takes its place.

## Reporting

Never report a possible vulnerability in a public issue, pull request, branch, commit or comment.

- **Problems in ACF's changes:** report privately, through GitHub's private vulnerability reporting (this repository's
  **Security** tab, **Report a vulnerability**) or by email to defendthedisabled@gmail.com. Say what is affected, the
  build (the release tag, or the output of `git describe --tags --always --dirty`), how to reproduce it and what it
  allows; attach a fix if you have one. You don't need to prove it exploitable first. Reports written with an agent's
  help are welcome; a person should stand behind them.
- **Problems in code ACF has not changed:** use upstream OpenCode's
  [advisory route](https://github.com/anomalyco/opencode/security/advisories/new) instead, under upstream's own policy
  (the root `SECURITY.md`). If you can't tell which applies, report to us privately; we route it.

We acknowledge your report and coordinate disclosure with you. We don't promise response times.

## What counts

In ACF's changes, any way for model output, a file or a remote party to:
- make a tool call run without the decision your permission rules require: a deny rule that matches it is ignored,
  or an ask or approval is skipped;
- make a permission request count as allowed when it expires unanswered (`permission_timeout`);
- widen an approval beyond what you approved, such as *Allow until restart* reaching another conversation, or a saved
  rule matching more than the pattern you were asked about;
- start a local tool from a model response that was refused, failed, was stopped or ended without a finish reason
  (tools the provider runs on its own side are not covered);
- make undo or redo write or delete outside the paths it checked;
- let an Interlink session reach a session its `interlink` permission rules deny, or let `interlink_parent`, a
  subagent's message to its parent, reach any session other than that subagent's own parent;
- reach a service route ACF added without the service's credential: sign-in integration actions, Interlink and User
  Tasks, restart-scoped approvals, a session's context status, the session-only interrupt or usage figures;
- expose credentials in logs, responses or messages to other sessions;
- make an ACF release build contact upstream OpenCode's update service or run its installers;
- corrupt stored data.

A bug that loses or damages data without anyone able to trigger it on purpose is an ordinary bug: report it as an
issue. Anything else about the background service and its credential is upstream's code: use upstream's route.

## What does not count

ACF keeps upstream's threat model for these:
- **The permission system is not a sandbox.** What ACF guarantees is the permission decision path, not isolation: an
  approved command can do whatever a command run as you can do, and a deny rule covers the commands it matches, not
  another command that does the same thing. For isolation, run OpenCode in a container or virtual machine.
- **Plugins you install** run as you, with your access; they are not attackers in this model.
- **A server you deliberately run without a password.**
- **What model providers do with the data you send them.**
- **MCP servers you configure.**
- **Your own configuration files.**
