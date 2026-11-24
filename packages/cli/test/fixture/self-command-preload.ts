// ACF (CP-ocp-118): marks that a forwarded --preload ran.
declare global {
  var acfSelfCommandPreload: boolean | undefined
}

globalThis.acfSelfCommandPreload = true

export {}
