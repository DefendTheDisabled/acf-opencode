import { expect, test } from "bun:test"

if (process.env.SAFE02_WRAPPER_PROBE === "true") {
  test("package test wrapper removes an inherited Git redirect", async () => {
    const target = process.env.SAFE02_REDIRECT_NAME
    const output = process.env.SAFE02_WRAPPER_OUTPUT
    if (!target || !output) throw new Error("Explicit wrapper probe is missing its target or output")
    const same = (name: string) =>
      process.platform === "win32" ? name.toUpperCase() === target.toUpperCase() : name === target
    expect(Object.keys(process.env).find(same)).toBeUndefined()
    expect(process.env.SAFE02_NON_REDIRECT_SENTINEL).toBe("retained")
    await Bun.write(output, JSON.stringify({ redirect: target, sentinel: "retained" }))
  })
}
