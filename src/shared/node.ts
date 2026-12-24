import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { FileSystem } from "./store.ts"

/**
 * The real filesystem.
 *
 * `writeNew` uses the exclusive `wx` flag so two processes allocating a wait
 * id at the same time cannot both win. `writeOver` writes to a temporary file
 * and renames, so a reader never sees a half-written record.
 */
export const fileSystem: FileSystem = {
  mkdir: async (path) => {
    await mkdir(path, { recursive: true })
  },
  readdir: (path) => readdir(path),
  readFile: (path) => readFile(path, "utf8"),
  writeNew: async (path, contents) => {
    await writeFile(path, contents, { encoding: "utf8", flag: "wx" })
  },
  writeOver: async (path, contents) => {
    const temporary = join(
      path.slice(0, path.lastIndexOf("/") + 1),
      `.${Math.random().toString(36).slice(2)}.tmp`,
    )
    await writeFile(temporary, contents, "utf8")
    await rename(temporary, path)
  },
  remove: async (path) => {
    await rm(path)
  },
  // Renamed to a name only this caller knows, rather than unlinked: under
  // Bun and Node alike, concurrent `unlink` calls on one path were observed to
  // resolve successfully for several racers, so every supervisor armed for a
  // wait delivered it. `rename` of a single source is atomic, so exactly one
  // racer moves the file and the rest get ENOENT. The temporary name does not
  // end in `.json`, so `list` and id allocation never see it.
  claim: async (path) => {
    const temporary = `${path}.${randomUUID()}.claim`
    try {
      await rename(path, temporary)
    } catch (cause) {
      // ENOENT means someone else claimed it first, which is a lost race
      // rather than a failure.
      if (isMissing(cause)) return false
      throw cause
    }
    // Ownership is already settled; a leftover temporary file is inert, so a
    // failed cleanup must not turn this win into a lost wait.
    await unlink(temporary).catch(() => undefined)
    return true
  },
}

const isMissing = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT"
