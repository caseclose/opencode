import { createRequire } from "node:module"
import { readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Host } from "./host.js"
import { provides } from "./runtime.js"
import { localSource } from "./source.js"
import { missingPackageTarget } from "./source.package.js"

let generation = Date.now()

export async function prepareSource(entrypoint: string, track: (file: string, directory?: boolean) => void) {
  const entry = new URL(entrypoint)
  const root = fileURLToPath(entry)
  const files = new Set<string>()
  const visit = (file: string, search = "") => {
    if (file !== root && file.split(path.sep).includes("node_modules")) return
    const real = resolveReal(file)
    if (search) {
      delete require.cache[file + search]
      if (real && real !== file) delete require.cache[real + search]
    }
    if (files.has(file)) return
    files.add(file)
    // Bun exposes ESM here too. Delete known keys even when absent: rejected
    // evaluations are not enumerable, but deletion still invalidates them.
    delete require.cache[file]
    if (real && real !== file) delete require.cache[real]
    track(file)
    if (real && real !== file) track(real)
    const base = real ?? file
    if (!/\.[cm]?[jt]sx?$/.test(base)) return
    // Scan dependencies only; the normal runtime loader still owns compilation,
    // package resolution, import attributes, and error reporting.
    const imports = (() => {
      try {
        return new Bun.Transpiler({
          loader: base.endsWith("tsx") ? "tsx" : base.endsWith("jsx") ? "jsx" : /\.[cm]?ts$/.test(base) ? "ts" : "js",
          target: "bun",
        }).scan(readFileSync(base, "utf8")).imports
      } catch {
        return []
      }
    })()
    for (const item of imports) {
      const local =
        item.path.startsWith("./") || item.path.startsWith("../")
          ? new URL(item.path, pathToFileURL(base))
          : localSource(item.path, path.dirname(base))
      if (!local) {
        if (provides(item.path)) continue
        try {
          Bun.resolveSync(item.path, path.dirname(base))
        } catch {
          const target = missingPackageTarget(item.path, base)
          if (target) track(target, true)
        }
        continue
      }
      const requested = fileURLToPath(local)
      // Resolving a workspace symlink can erase its node_modules boundary.
      if (requested.split(path.sep).includes("node_modules")) continue
      try {
        visit(
          item.kind === "require-call"
            ? createRequire(base).resolve(requested)
            : Bun.resolveSync(requested, path.dirname(base)),
          local.search,
        )
      } catch {
        // A missing local dependency may appear on the next save. Leave its
        // actual failure (or optional fallback) to the native loader.
        track(path.dirname(requested), true)
      }
    }
  }
  visit(root)
  const realRoot = resolveReal(root)
  const target = realRoot ? withSearch(pathToFileURL(realRoot), entry.search) : entrypoint
  return { version: String(++generation), load: () => Host.load(target) }
}

function resolveReal(file: string) {
  try {
    return realpathSync(file)
  } catch {
    return undefined
  }
}

function withSearch(url: URL, search: string) {
  if (search) url.search = search
  return url.href
}
