export * as AcfPermissionText from "./text.js"

import type { Permission } from "../../permission.js"

export const description =
  "Re-raise a permission request that was declined because nobody answered it in time, with your reason shown to the user. It then waits for the user's answer with no time limit, so use it when you need that exact access and your work should wait for the user."

export const field = {
  request_id: "The request_id from the no-reply error.",
  reason:
    "What the access is for, and why a folder or tool you can already use will not do. One or two plain sentences the user can judge quickly.",
}

export const rejected = "The user rejected permission to use this specific tool call."
export const once =
  "Allowed once. Run the original operation again now; this approval covers the next matching permission request in this session only."
export const always = "Allowed for this project until removed. Run the original operation again."
export const session =
  "Allowed for this conversation and its subagents in this project location until OpenCode's server restarts, this project's settings reload, the idle project is unloaded (about an hour by default), or this approval is removed. Run the original operation again."
export const allowed = (request: Permission.Request) =>
  `${request.action} (${request.resources.join(", ")}) is now allowed. Run the original operation again.`

export const missing = (id: string) =>
  `No request "${id}" declined for no reply is known in this session; use the request_id from a no-reply error in this session.`
export const pending = (id: string) => `A petition for request "${id}" is already waiting for the user's answer.`
export const declined = (id: string) =>
  `The petition for request "${id}" was declined: the user rejected it, or rejected another request in this session while it waited. Continue with the rest of your work and report what you could not do.`

export const noReply = (request: Permission.Request, minutes: number, rules: Permission.Ruleset) => {
  const roots = [
    ...new Set(
      rules
        .filter((rule) => rule.action === "external_directory" && rule.effect === "allow" && rule.resource !== "*")
        .map((rule) => rule.resource),
    ),
  ]
  return [
    `No reply: the user did not answer the permission request for ${request.action} (${request.resources.join(", ")}) within ${minutes} minute${minutes === 1 ? "" : "s"}, so it was declined.`,
    ...(request.action === "external_directory"
      ? [
          `Folders this permission already allows: your project directory${roots.length > 0 ? `, ${roots.join(", ")}` : ""}. If the path was a mistake, correct it and retry.`,
        ]
      : []),
    `If you need this exact access, call request_access with request_id "${request.id}" and your reason; the request then waits for the user's answer. Otherwise, continue with the rest of your work and report what you could not do.`,
  ].join("\n\n")
}
