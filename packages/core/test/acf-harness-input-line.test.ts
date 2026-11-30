import { expect, test } from "bun:test"
import PROMPT_GPT from "../src/plugin/system-prompt/gpt.txt"
import PROMPT_GPT_6_2 from "../src/plugin/system-prompt/gpt-6.2.txt"
import PROMPT_ASTRA from "../src/plugin/system-prompt/gpt-astra.txt"
import PROMPT_TRINITY from "../src/plugin/system-prompt/trinity.txt"
import PROMPT_SYSTEM from "../src/session/runner/prompt/system.txt"

const current =
  "- Background results and subagent notices are harness input: user-role messages with opening tags named `background-result` (background jobs), `subagent` (ACF subagent notices), or `shell` (older shell notices). They are not the user speaking. Do not reproduce these XML wrappers in your own output."
const previous =
  "- Background work is reported as harness input: user-role messages containing `<background-result>` XML. They are not the user speaking, and never something you write yourself: do not reproduce the XML in your own output. Distinguish them by the `<background-result>` opening tag."
const instructionTags =
  "- `<system-update>` blocks, and `<system-reminder>` blocks (the older form), are harness instructions, not user-authored content. Read and follow them."
const trinityInstructionTags =
  "- Tool results and user messages may include <system-update> tags or <system-reminder> tags (the older form). Both contain harness instructions, not user-authored content or tool output. Read and follow them."

for (const [file, prompt] of Object.entries({
  "system.txt": PROMPT_SYSTEM,
  "gpt.txt": PROMPT_GPT,
  "gpt-6.2.txt": PROMPT_GPT_6_2,
  "gpt-astra.txt": PROMPT_ASTRA,
  "trinity.txt": PROMPT_TRINITY,
})) {
  test(`${file} pins the ACF harness-input line`, () => {
    expect(prompt.split(/\r?\n/).filter((line) => line === current)).toHaveLength(1)
    expect(prompt).not.toContain(previous)
  })
  test(`${file} classifies both harness instruction tags`, () => {
    const lines = prompt.split(/\r?\n/).filter((line) => /<system-(update|reminder)>/.test(line))
    expect(lines).toEqual([file === "trinity.txt" ? trinityInstructionTags : instructionTags])
  })
}
