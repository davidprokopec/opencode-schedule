import { expect, test } from "bun:test"
import { join } from "node:path"
import { Host } from "@opencode/plugin/host"
import manifest from "../src/gui/plugin.toml"

test("registry installs use the host's OpenTUI without installing its native packages", async () => {
  const pkg = await Bun.file(join(import.meta.dir, "..", "package.json")).json()
  expect(pkg.dependencies).not.toHaveProperty("@opentui/core")
  expect(pkg.dependencies).not.toHaveProperty("@opentui/solid")
})

test("the desktop host resolves the packaged Rune manifest and its entry point", async () => {
  const directory = join(import.meta.dir, "..")
  const { gui, guiError } = Host.resolve({ directory })
  expect(guiError).toBeUndefined()
  expect(gui).toEqual({
    format: "psychoscript",
    manifest: new URL("../src/gui/plugin.toml", import.meta.url).href,
  })
  const pkg = await Bun.file(join(directory, "package.json")).json()
  expect(manifest.version).toBe(pkg.version.split("-dev.")[0])
  expect(manifest.capabilities).toEqual(["server-rpc"])
  expect(await Bun.file(join(directory, "src/gui", manifest.entry)).exists()).toBe(true)
})
