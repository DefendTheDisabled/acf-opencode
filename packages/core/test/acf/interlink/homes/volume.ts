// CP-ocp-115: the controller's own reading of a Windows drive's volume GUID, independent of N's store, so a
// repair-permissions refusal shown in N's volume-GUID spelling can be tied to the vault's very volume. In-process
// kernel32 only: no child process and no write.
import { dlopen, FFIType } from "bun:ffi"

/** `\\?\Volume{GUID}\` for the drive of `file` (`GetVolumeNameForVolumeMountPointW` on its `X:\` mount point). */
export function vaultVolume(file: string) {
  if (process.platform !== "win32") throw new Error("A volume GUID is a Windows reading")
  const drive = /^([A-Za-z]):\\/.exec(file)?.[1]
  if (!drive) throw new Error("The vault is not on a drive-letter path")
  const kernel = dlopen("kernel32.dll", {
    GetVolumeNameForVolumeMountPointW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  })
  try {
    const mount = Buffer.from(`${drive}:\\\0`, "utf16le")
    const name = Buffer.alloc(100 * 2)
    if (kernel.symbols.GetVolumeNameForVolumeMountPointW(mount, name, 100) === 0)
      throw new Error(`The volume of ${drive}: could not be read`)
    const guid = name.toString("utf16le").replace(/\0.*$/s, "")
    if (!/^\\\\\?\\Volume\{[0-9a-fA-F-]{36}\}\\$/.test(guid)) throw new Error("The volume name is not a volume GUID")
    return { drive: `${drive}:`, guid }
  } finally {
    kernel.close()
  }
}
