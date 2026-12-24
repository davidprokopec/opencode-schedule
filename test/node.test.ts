import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Node from "../src/shared/node.ts"

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "waits-node-"))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe("fileSystem.claim", () => {
  // Every supervisor armed for a wait fires at the same instant, so the claim
  // must hold up against many concurrent callers on the real filesystem, not
  // just a fake: concurrent unlinks of one path were seen to succeed for several
  // racers.
  test("exactly one of many concurrent claims wins, every round", async () => {
    const file = join(directory, "w1.json")
    const winners: Array<number> = []
    for (let round = 0; round < 100; round += 1) {
      await Node.fileSystem.writeNew(file, "{}")
      const results = await Promise.all(
        Array.from({ length: 12 }, () => Node.fileSystem.claim(file)),
      )
      winners.push(results.filter(Boolean).length)
    }
    expect(winners.filter((count) => count !== 1)).toEqual([])
    expect(await readdir(directory)).toEqual([])
  })

  test("is false for a file that does not exist", async () => {
    expect(await Node.fileSystem.claim(join(directory, "w1.json"))).toBe(false)
  })
})
