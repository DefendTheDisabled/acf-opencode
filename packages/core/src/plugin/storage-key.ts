export * as PluginStorageKey from "./storage-key.js"

/** The existing plugin KV namespace: UTF-16 code units, not Unicode code points. */
export const namespace = (pluginID: string) =>
  `plugin:${pluginID
    .split("")
    .map((value) => value.charCodeAt(0).toString(16).padStart(4, "0"))
    .join("")}:`

export const key = (pluginID: string, key: string) => namespace(pluginID) + key
