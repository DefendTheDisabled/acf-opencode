// Synthetic replay cases for CP106 v0.8. The expected conversations are captured by the
// actual f92 v1 lowerer + its own SDK serializers in scripts/cp106/v08-v1-oracle.mjs.
interface Replay {
  family: "anthropic" | "openai"
  id: string
  parts: readonly {
    type: "reasoning"
    text: string
    time: { start: number; end?: number }
    metadata?: Record<string, Record<string, string>>
  }[]
  conversation: unknown
}
export const cases: readonly Replay[] = [
  {
    family: "anthropic",
    id: "claude-opus-5-5",
    parts: [
      {
        type: "reasoning",
        text: "Retained signed thinking",
        time: { start: 2, end: 3 },
        metadata: { anthropic: { signature: "fixture-signature-a" } },
      },
      { type: "reasoning", text: "", time: { start: 4 } },
      {
        type: "reasoning",
        text: "",
        time: { start: 5 },
        metadata: { anthropic: { signature: "fixture-signature-b" } },
      },
      {
        type: "reasoning",
        text: "",
        time: { start: 2, end: 3 },
        metadata: { anthropic: { redactedData: "fixture-redacted-data" } },
      },
    ],
    conversation: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Retained signed thinking", signature: "fixture-signature-a" },
          { type: "thinking", thinking: "", signature: "fixture-signature-b" },
          { type: "redacted_thinking", data: "fixture-redacted-data" },
          { type: "text", text: "Visible answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Continue" }] },
    ],
  },
  {
    family: "openai",
    id: "gpt-6.1-sol",
    parts: [
      {
        type: "reasoning",
        text: "Retained reasoning summary",
        time: { start: 2, end: 3 },
        metadata: { openai: { itemId: "rs_fixture_a", reasoningEncryptedContent: "fixture-cipher-a" } },
      },
      { type: "reasoning", text: "", time: { start: 4 } },
      {
        type: "reasoning",
        text: "",
        time: { start: 5 },
        metadata: { openai: { itemId: "rs_fixture_b", reasoningEncryptedContent: "fixture-cipher-b" } },
      },
    ],
    conversation: [
      {
        type: "reasoning",
        id: "rs_fixture_a",
        encrypted_content: "fixture-cipher-a",
        summary: [{ type: "summary_text", text: "Retained reasoning summary" }],
      },
      { type: "reasoning", id: "rs_fixture_b", encrypted_content: "fixture-cipher-b", summary: [] },
      { role: "assistant", content: [{ type: "output_text", text: "Visible answer" }] },
      { role: "user", content: [{ type: "input_text", text: "Continue" }] },
    ],
  },
]
