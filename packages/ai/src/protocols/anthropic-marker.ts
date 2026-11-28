import type { ContentPart, MediaPart, Message, TextPart, ToolResultPart } from "../schema/messages.js"

export const DEFAULT_BASE_URL = "https://api.anthropic.com/v1"

type MarkerRole = Message["role"] | "system-prompt"
type MarkerPart = TextPart | MediaPart | ToolResultPart

/** ACF: CP-ocp-126. Parts whose ordinary Anthropic lowering can emit an inline marker. Conversation system updates
 * lower separately and are intentionally not eligible for this cut. A user media part either emits or fails lowering. */
export function emits(part: ContentPart, role: "tool"): part is ToolResultPart
export function emits(part: ContentPart, role: MarkerRole): part is MarkerPart
export function emits(part: ContentPart, role: MarkerRole) {
  if (part.type === "text")
    return role === "system-prompt"
      ? part.text.length > 0
      : (role === "user" || role === "assistant") && part.text.trim().length > 0
  if (part.type === "media") return role === "user"
  return part.type === "tool-result" && role === "tool"
}
