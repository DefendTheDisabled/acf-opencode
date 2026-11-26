// ACF: CP-ocp-114 §2.10 (N-T-TEXT). N's single renderer: the approved templates byte for byte, observed details
// escaped and capped at the 4 KiB explanation, and the marker's own time rendered with its numeric UTC offset.
import { describe, expect, test } from "bun:test"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text.js"

describe("N's text", () => {
  test("each cause renders its §2.10 template exactly", () => {
    expect(text.off).toEqual({
      reference:
        "Links to other homes are off: this home's enrollment reference could not be read. Use the commissioned helper's inspect action.",
      "home-mismatch":
        "Links to other homes are off: these folders do not match this enrollment. If this home was copied, moved or renamed, stop and enroll it under its commission.",
      vault:
        "Links to other homes are off: this home's key folder or identity could not be verified. Inspect the named component before repairing it.",
      identity:
        "Links to other homes are off: this home's key folder or identity could not be verified. Inspect the named component before repairing it.",
      "store-busy":
        "Links to other homes are off: the shared record of homes stayed busy for the two-second setup wait. Native OpenCode is running; restart this home when ready.",
      runtime:
        "Links to other homes are off: this runtime is not qualified for the peer store. Native OpenCode is running.",
      attach:
        "Links to other homes are off: startup's resolved folders do not match the attached provider. Native OpenCode is running.",
      listener:
        "Links to other homes are off: the peer listener, its address or the post-open publication failed. Native OpenCode is running.",
      address:
        "Links to other homes are off: the peer listener, its address or the post-open publication failed. Native OpenCode is running.",
      publication:
        "Links to other homes are off: the peer listener, its address or the post-open publication failed. Native OpenCode is running.",
      "not-active": "This home's peer connection is not active.",
      shutdown: "This home's peer connection is not active.",
    })
    expect(text.leaseDeadline).toBe(
      "INTERLINK_ENROLLED_START_BUSY: another start or an Interlink enrollment helper was last observed holding this home's identity, and no usable registration appeared within 15 seconds. That holder must exit before retrying; an authorized owner may stop a process only after verifying it under the owner procedure.",
    )
  })

  test("an observed detail is escaped and alone shortened to keep the whole within 4 KiB of UTF-8", () => {
    const bytes = (value: string) => new TextEncoder().encode(value).length
    // The limit itself is §2.10's, pinned here independently of the renderer's constant.
    expect(text.LIMIT).toBe(4096)
    expect(text.failure("vault")).toBe(text.off.vault)
    const shown = text.failure("vault", "C:\\vault\u202e\u0007 name")
    expect(shown).toBe(`${text.off.vault} Observed: C:\\vault\\u202e\\u0007 name`)
    for (const unit of ["x", "é", "家", "😀"]) {
      const long = text.failure("vault", unit.repeat(5_000))
      expect([unit, bytes(long) <= text.LIMIT, bytes(long) > text.LIMIT - 8]).toEqual([unit, true, true])
      expect(long.startsWith(`${text.off.vault} Observed: ${unit}`)).toBe(true)
      expect(long.endsWith("…")).toBe(true)
    }
    // The marker's remedy and the lease deadline's tag survive a long target: only the target is shortened.
    const marker = text.disabled(0, "家".repeat(5_000))
    expect(bytes(marker)).toBeLessThanOrEqual(text.LIMIT)
    expect(marker.endsWith("…); run the helper's enable-startup to restore, or retire")).toBe(true)
    // A long home cannot hide the holder: each keeps its own share, and the registration-control sentence stays.
    const holder = "an enrollment helper, PID 1, started fixture-birth"
    const busy = text.busy("家".repeat(5_000), holder)
    expect(bytes(busy)).toBeLessThanOrEqual(4096)
    expect(busy.startsWith(`${text.leaseDeadline} Home "`)).toBe(true)
    // The holder is what the lease last recorded, never a live census; the tag says "last observed", never "holds".
    const recorded = "; the lease's last record of its holder (may be stale; not a live check): "
    expect(text.busy("C:\\Fixture-home", holder)).toBe(
      "INTERLINK_ENROLLED_START_BUSY: another start or an Interlink enrollment helper was last observed holding this home's identity, and no usable registration appeared within 15 seconds. That holder must exit before retrying; an authorized owner may stop a process only after verifying it under the owner procedure." +
        ` Home "C:\\\\Fixture-home"${recorded}${holder}. Registration controls cannot reach an unregistered holder.`,
    )
    expect(busy).toContain(`…${recorded}${holder}.`)
    expect(busy.endsWith("Registration controls cannot reach an unregistered holder.")).toBe(true)
    const both = text.busy("家".repeat(5_000), "😀".repeat(5_000))
    expect(bytes(both)).toBeLessThanOrEqual(4096)
    expect(both).toContain(`…${recorded}😀`)
    expect(text.unverified("家".repeat(5_000), "fixture", true).startsWith(text.leaseUnverified)).toBe(true)
    expect(bytes(text.unverified("家".repeat(5_000), "fixture", false))).toBeLessThanOrEqual(4096)
  })

  test("an expiry that saw only faults says which: the identity seen held, or the binding left unproved by a busy registry; both name the way back", () => {
    const remedy =
      "Inspect this home with the commissioned helper before retrying. To start OpenCode without its links meanwhile, run the helper's disable-startup once this home is stopped and no restart is in progress; after fixing the fault, its enable-startup restores the saved enrollment reference."
    expect(text.unverified("C:\\Fixture-home", "Fixture fault", true)).toBe(
      `The enrolled start found this home's identity held, then could not check its lease again before the 15-second window ended, so native OpenCode did not start. ${remedy} Home "C:\\\\Fixture-home"; last observed: Fixture fault.`,
    )
    expect(text.unverified("C:\\Fixture-home", "Fixture fault", false)).toBe(
      `The enrolled start could not prove this home's binding while the host registry was busy, then could not read its lease before the 15-second window ended, so native OpenCode did not start. ${remedy} Home "C:\\\\Fixture-home"; last observed: Fixture fault.`,
    )
    // The unproved wording asserts nothing it did not observe.
    expect(text.bindingUnverified).not.toContain("held")
  })

  test("the marker's diagnostic uses its own time with a numeric UTC offset and its escaped target", () => {
    const at = Date.UTC(2026, 0, 2, 3, 4)
    expect(text.localTime(at)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}$/)
    const local = new Date(at)
    expect(text.localTime(at).startsWith(`${local.getFullYear()}-`)).toBe(true)
    expect(text.disabled(at, "C:\\Fixture\u2066home")).toBe(
      `cross-home links disabled at startup by the enrolment helper at ${text.localTime(at)} (target C:\\Fixture\\u2066home); run the helper's enable-startup to restore, or retire`,
    )
  })
})
