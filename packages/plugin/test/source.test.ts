import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { createPluginSources } from "../src/source.js"

function field(value: unknown, key: string) {
  return Object.getOwnPropertyDescriptor(Object(value), key)?.value
}

describe("createPluginSources", () => {
  it("reloads edited local plugins and dependencies under a symlinked directory", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-source-dir-link-")))
    const realDir = path.join(root, "dotfiles-opencode")
    const linkedDir = path.join(root, "config-opencode")
    const sources = createPluginSources(async () => {})

    try {
      await mkdir(path.join(realDir, "plugins"), { recursive: true })
      await writeFile(path.join(realDir, "package.json"), "{}\n")
      await writeFile(path.join(realDir, "plugins", "dep.js"), "export const value = 1\n")
      await writeFile(
        path.join(realDir, "plugins", "entry.js"),
        'import { value } from "./dep.js"\nexport const first = value\n',
      )
      await symlink(realDir, linkedDir, process.platform === "win32" ? "junction" : "dir")

      const entry = pathToFileURL(path.join(linkedDir, "plugins", "entry.js")).href
      const loaded = await sources.read(entry)
      assert.equal(field(loaded.module, "first"), 1)
      assert.equal(field(loaded.module, "default"), undefined)

      await writeFile(path.join(realDir, "plugins", "dep.js"), "export const value = 2\n")
      await writeFile(
        path.join(realDir, "plugins", "entry.js"),
        'import { value } from "./dep.js"\nexport const first = value\nexport default { id: "linked.dir", value }\n',
      )

      const reloaded = await sources.read(entry)
      assert.notEqual(reloaded.version, loaded.version)
      assert.equal(field(reloaded.module, "first"), 2)
      assert.deepEqual(field(reloaded.module, "default"), { id: "linked.dir", value: 2 })
    } finally {
      sources.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reloads a symlinked plugin file after in-place edits", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-source-file-edit-")))
    const targetFile = path.join(root, "store", "plugin.js")
    const linkFile = path.join(root, "plugins", "plugin.js")
    const sources = createPluginSources(async () => {})

    try {
      await mkdir(path.dirname(targetFile), { recursive: true })
      await mkdir(path.dirname(linkFile), { recursive: true })
      await writeFile(targetFile, "export const legacy = true\n")

      if (!(await linkFileOrSkip(targetFile, linkFile))) return

      const entry = pathToFileURL(linkFile).href
      const loaded = await sources.read(entry)
      assert.equal(field(loaded.module, "legacy"), true)
      assert.equal(field(loaded.module, "default"), undefined)

      await writeFile(targetFile, 'export default { id: "linked.file" }\n')

      const reloaded = await sources.read(entry)
      assert.notEqual(reloaded.version, loaded.version)
      assert.deepEqual(field(reloaded.module, "default"), { id: "linked.file" })
    } finally {
      sources.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reloads a symlinked plugin file when the symlink is retargeted", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-source-retarget-")))
    const v1Dir = path.join(root, "store-v1")
    const v2Dir = path.join(root, "store-v2")
    const linkFile = path.join(root, "plugins", "peon.js")
    const sources = createPluginSources(async () => {})

    try {
      await mkdir(v1Dir, { recursive: true })
      await mkdir(v2Dir, { recursive: true })
      await mkdir(path.dirname(linkFile), { recursive: true })
      await writeFile(path.join(v1Dir, "dep.js"), 'export const release = "v1"\n')
      await writeFile(path.join(v1Dir, "peon.js"), 'import { release } from "./dep.js"\nexport const legacy = release\n')
      await writeFile(path.join(v2Dir, "dep.js"), 'export const release = "v2"\n')
      await writeFile(
        path.join(v2Dir, "peon.js"),
        'import { release } from "./dep.js"\nexport default { id: "peon", release }\n',
      )

      if (!(await linkFileOrSkip(path.join(v1Dir, "peon.js"), linkFile))) return

      const entry = pathToFileURL(linkFile).href
      const loaded = await sources.read(entry)
      assert.equal(field(loaded.module, "legacy"), "v1")
      assert.equal(field(loaded.module, "default"), undefined)

      await unlink(linkFile)
      await symlink(path.join(v2Dir, "peon.js"), linkFile)

      const reloaded = await sources.read(entry)
      assert.notEqual(reloaded.version, loaded.version)
      assert.deepEqual(field(reloaded.module, "default"), { id: "peon", release: "v2" })
    } finally {
      sources.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})

async function linkFileOrSkip(target: string, link: string) {
  try {
    await symlink(target, link)
    return true
  } catch (error) {
    if (process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EPERM") {
      return false
    }
    throw error
  }
}
