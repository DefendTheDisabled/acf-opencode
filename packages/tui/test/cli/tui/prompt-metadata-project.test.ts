// ACF CP-ocp-070 (UI-07): prompt.project shows agent@project below the prompt. The project name gives way
// first — shortened to no fewer than 8 columns plus the ellipsis, then dropped — before model, provider or
// variant detail is crowded.
import { expect, test } from "bun:test"
import { promptMetadataLayout } from "../../../src/component/prompt/metadata"

const base = {
  terminalWidth: 120,
  agent: "Build",
  auto: false,
  model: "ACF fake",
  provider: "ACF scripted fake",
  variant: undefined,
}

test("without a project the row is unchanged", () => {
  expect(promptMetadataLayout({ ...base, width: 107 })).toEqual({
    agent: "Build",
    auto: false,
    model: "ACF fake",
    provider: "ACF scripted fake",
    variant: undefined,
  })
})

test("a project that fits is shown as agent@project", () => {
  expect(promptMetadataLayout({ ...base, width: 107, project: "project" }).agent).toBe("Build@project")
})

test("a long project name is shortened before any model detail is dropped", () => {
  // Without the project the full shape takes 34 columns ("Build · ACF fake ACF scripted fake"); width 50 leaves
  // 15 for "@" plus the name.
  const layout = promptMetadataLayout({ ...base, width: 50, project: "a-very-long-project-directory-name" })
  expect(layout.agent).toBe("Build@a-very-long-pr…")
  expect(layout.provider).toBe("ACF scripted fake")
})

test("below eight columns of room the project is dropped and the model detail kept", () => {
  const layout = promptMetadataLayout({ ...base, width: 40, project: "a-very-long-project-directory-name" })
  expect(layout.agent).toBe("Build")
  expect(layout.provider).toBe("ACF scripted fake")
})

test("wide characters are measured in display columns", () => {
  const layout = promptMetadataLayout({ ...base, width: 50, project: "プロジェクト名がとても長いディレクトリ" })
  expect(layout.agent?.startsWith("Build@プロジェクト")).toBe(true)
  expect(layout.agent?.endsWith("…")).toBe(true)
})

test("where the agent itself is hidden (narrow terminals), so is the project", () => {
  const layout = promptMetadataLayout({ ...base, terminalWidth: 40, width: 31, project: "project" })
  expect(layout.agent).toBeUndefined()
})
