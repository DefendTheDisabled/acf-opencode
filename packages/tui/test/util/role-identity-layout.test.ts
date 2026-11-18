import { expect, test } from "bun:test"
import { promptMetadataLayout } from "../../src/component/prompt/metadata"
import { fitHeaderLeft } from "../../src/routes/session/header"
import { stringWidth } from "../../src/util/string-width"
import { agentIdentityLabel } from "@opencode/client/profile-selection"

test.each([40, 100])(
  "model-aware identity uses native width fitting at %i columns without changing the address",
  (terminalWidth) => {
    const identity = agentIdentityLabel({
      agent: "old",
      model: { providerID: "provider", id: "configured-model-long-id" },
      projectID: "project",
      sessionID: "ses_native_address",
    })!
    const width = terminalWidth - (terminalWidth < 44 ? 9 : 13)
    const layout = promptMetadataLayout({
      width,
      terminalWidth,
      agent: "old",
      identity,
      model: "configured-model-long-id",
      provider: "provider",
      variant: "high",
    })
    expect(layout.model.startsWith("old:configured")).toBe(true)
    expect(stringWidth(`${layout.model} · ${layout.variant}`)).toBeLessThanOrEqual(width)
    expect(identity).toBe("old:configured-model-long-id@project:ses_native_address")
    const header = fitHeaderLeft({ agent: identity, position: "(1 of 2)", usage: "5K tokens" }, width)
    expect(stringWidth(header.agent + header.rest)).toBeLessThanOrEqual(width)
    const native = promptMetadataLayout({
      width,
      terminalWidth,
      agent: "Build",
      model: "Friendly model",
      provider: "Provider",
    })
    expect(native.model).toBe("Friendly model")
  },
)
