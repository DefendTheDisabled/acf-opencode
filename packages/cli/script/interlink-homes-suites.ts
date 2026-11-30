// CP-ocp-115: pure suite names shared by the CLI bridge and the test controller.
export const initialCases = {
  "h-smoke": "K-H-SMOKE",
  "h-nh1-held": "K-FI-NH1 (d) held",
  "h-nh1-failed": "K-FI-NH1 (d) failed",
  "h-nh1-recovered": "K-FI-NH1 (d) recovered",
  "h-retry": "K-H-RETRY",
  "h-retry-control": "K-H-RETRY control",
  "h-passive": "K-H-PASSIVE",
  "h-passive-control": "K-H-PASSIVE control",
  "h-nh11-h": "K-FI-NH11 (h)",
  "h-nh11-i": "K-FI-NH11 (i)",
  "h-nh11-i-control": "K-FI-NH11 (i) control",
  "h-h2d-off": "K-FI-H2d off",
  "h-h2d-linked": "K-FI-H2d linked",
  "h-h2d-control": "K-FI-H2d control",
  "h-h2d-held": "K-FI-H2d held",
  "h-end-restart-grace": "K-FI-END-RESTART-GRACE",
  "h-r1m1-restart": "K-FI-R1M1 restart",
  "h-r1m1-no-candidate": "K-FI-R1M1 no candidate",
  "h-r1m1-no-change": "K-FI-R1M1 no change",
  "h-s72": "K-FI-S72",
  "h-s72-fenced": "K-FI-S72 fenced",
  "h-s72-control": "K-FI-S72 control",
  "h-h2b-open": "K-FI-H2b open",
  "h-h2b-closed": "K-FI-H2b closed",
  "h-s74": "K-FI-S74",
  "h-s75": "K-FI-S75",
  "h-rk2c": "K-FI-RK2c",
  "h-rk2c-every": "K-FI-RK2c every",
  "h-rk2c-resume": "K-FI-RK2c resume step",
  "h-rk2c-shutdown": "K-FI-RK2c shutdown",
  "h-waiting": "K-H-WAITING",
  "h-waiting-control": "K-H-WAITING control",
  "h-waiting-restored": "K-H-WAITING restored",
  "h-h2c": "K-FI-H2c",
  "h-check-1": "K-H-CHECK-1",
  "h-check-1-control": "K-H-CHECK-1 control",
  "h-check-2": "K-H-CHECK-2",
  "h-r1h2": "K-FI-R1H2",
  "h-r1h2-hazard": "K-FI-R1H2 hazard",
  "h-r1h2-done": "K-FI-R1H2 done",
  "h-nh4p": "K-FI-NH4 (p)",
  "h-ctl6": "K-CTL-6",
  "h-copy-owner": "K-FI-END-COPY-OWNER",
  "h-nh10": "K-FI-NH10",
  "h-nh10-exposed": "K-FI-NH10 exposed",
  "h-s83": "K-FI-S83",
  "h-nh12c": "K-FI-NH12 (c)",
  "h-nh12c-control": "K-FI-NH12 (c) control",
  "h-nh12f": "K-FI-NH12 (f)",
  "h-barrier-commit": "K-FI-NH7 / BARRIER / H2a: commit",
  "h-barrier-interrupt": "K-FI-NH7 / BARRIER / H2a: interrupt",
} as const

/** K's copy plans: their runs also allocate the copy home's own port. */
export const copySuites: readonly string[] = ["h-copy-owner", "h-nh10", "h-nh10-exposed"]

/** K's downgrade plans: their runs also name the verified pre-K source. */
export const preKSuites: readonly string[] = ["h-r1h2", "h-r1h2-hazard", "h-nh4p", "h-ctl6"]

export type InitialSuite = keyof typeof initialCases
/** CP-ocp-114's N rows in CP-ocp-115 §9.1, on real homes: standalone suites with their own cases, not K plans. */
export const nSuites = ["h-lease-hang", "h-helper-target", "h-roots-case", "h-offline-acts", "h-crash-recovery"] as const
export type NSuite = (typeof nSuites)[number]
export const isNSuite = (input: string): input is NSuite => (nSuites as readonly string[]).includes(input)
/**
 * CP-ocp-114 §14.21 H-NO-TEST-HOME, on real homes started in the ACF launcher's environment shape: the functional rows
 * (active, copies, renamed folders), the registry-guard-busy rows, C20's pre-lease timing alone and C20(c)'s boot
 * publication heartbeat alone (each of the last two under an exclusive timing claim). Standalone suites.
 */
export const nthSuites = ["h-no-test-home", "h-no-test-home-busy", "h-no-test-home-timing", "h-no-test-home-heartbeat"] as const
export type NthSuite = (typeof nthSuites)[number]
export const isNthSuite = (input: string): input is NthSuite => (nthSuites as readonly string[]).includes(input)
/** Every suite whose run allocates the copy home's own port: K's copy plans and H-NO-TEST-HOME's beside copy. */
export const copyPortSuites: readonly string[] = [...copySuites, "h-no-test-home"]
/**
 * The canonical smoke on Windows' ordinary lane (CP-ocp-115 §9.1's ordinary custody rows): ordinary helpers and
 * boots, with the run's vault in the user's account folder, so N walks its real ancestor chain.
 */
export const ordinaryVaultSuite = "smoke-ordinary"
const standalone = [
  "pilot", "pair", "smoke", ordinaryVaultSuite, "n-registry-control", "n-address-control", "corpus", "corpus-unrecorded",
  ...nSuites, ...nthSuites,
] as const
export type Suite = (typeof standalone)[number] | InitialSuite
export const suites: readonly string[] = [...standalone, ...Object.keys(initialCases)]

export function isSuite(input: string | undefined): input is Suite {
  return input !== undefined && suites.includes(input)
}
