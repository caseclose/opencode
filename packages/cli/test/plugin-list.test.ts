import { describe, expect, test } from "bun:test"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

describe("plugin startup wait", () => {
  test("plugin list waits for a cold location's initial plugin activation", async () => {
    await using root = await tmpdir()
    const steps: string[] = []
    const plugin = {
      id: "local.codesearch",
      source: { type: "local", path: path.join(root.path, "plugins", "codesearch.ts") },
      features: { server: true },
      state: { status: "active" },
    }

    using server = pluginServer((_request, url) => {
      if (url.pathname !== "/api/plugin") return new Response("Not found", { status: 404 })
      const loaded = steps.includes("plugins: none")
      steps.push(loaded ? "plugins: loaded" : "plugins: none")
      return Response.json(located(root.path, loaded ? [plugin] : []))
    })

    const result = await cli(root.path, ["plugin", "list", "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(result.stdout).toContain("local.codesearch")
    expect(result.stdout).not.toContain("No plugins found")
    expect(steps.slice(0, 2)).toEqual(["plugins: none", "plugins: loaded"])
  })

  test("plugin check waits for a cold location before inspecting a configured package", async () => {
    await using root = await tmpdir()
    const steps: string[] = []
    const target = "@fixture/cold-check"
    const plugin = {
      id: "fixture.cold-check",
      source: { type: "package", target, version: "1.0.0" },
      features: { server: true },
      state: { status: "active" },
    }

    using server = pluginServer(async (request, url) => {
      if (url.pathname === "/api/plugin") {
        const loaded = steps.includes("plugins: none")
        steps.push(loaded ? "plugins: loaded" : "plugins: none")
        return Response.json(located(root.path, loaded ? [plugin] : []))
      }

      if (url.pathname === "/api/plugin/check" && request.method === "POST") {
        steps.push("check")
        return Response.json(located(root.path, [plugin]))
      }

      return new Response("Not found", { status: 404 })
    })

    const result = await cli(root.path, ["plugin", "check", target, "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(result.stdout).toContain("fixture.cold-check 1.0.0 (current)")
    expect(steps).toEqual(["plugins: none", "plugins: loaded", "plugins: loaded", "check"])
  })

  test("plugin update waits for a cold location before updating an outdated package", async () => {
    await using root = await tmpdir()
    const steps: string[] = []
    const updated: string[][] = []
    const target = "@fixture/cold-update"
    const plugin = {
      id: "fixture.cold-update",
      source: { type: "package", target, version: "1.0.0" },
      features: { server: true },
      state: { status: "active" },
    }

    using server = pluginServer(async (request, url) => {
      if (url.pathname === "/api/plugin") {
        const loaded = steps.includes("plugins: none")
        steps.push(loaded ? "plugins: loaded" : "plugins: none")
        return Response.json(located(root.path, loaded ? [plugin] : []))
      }

      if (url.pathname === "/api/plugin/check" && request.method === "POST") {
        steps.push("check")
        return Response.json(
          located(root.path, [{ ...plugin, source: { ...plugin.source, outdated: true } }]),
        )
      }

      if (url.pathname === "/api/plugin/update" && request.method === "POST") {
        steps.push("update")
        const payload: unknown = await request.json()
        if (
          typeof payload === "object" &&
          payload !== null &&
          "targets" in payload &&
          Array.isArray(payload.targets)
        )
          updated.push(payload.targets.filter((item): item is string => typeof item === "string"))
        return new Response(null, { status: 204 })
      }

      return new Response("Not found", { status: 404 })
    })

    const result = await cli(root.path, ["plugin", "update", target, "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(result.stdout).toContain('Updated Server plugin "fixture.cold-update"')
    expect(updated).toEqual([[target]])
    expect(steps).toEqual(["plugins: none", "plugins: loaded", "plugins: loaded", "check", "update"])
  })
})

function pluginServer(fetch: (request: Request, url: URL) => Response | Promise<Response>) {
  return Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") {
        return Response.json({
          version: OPENCODE_VERSION,
          pid: process.pid,
          urls: [],
          paths: { tmp: "/tmp/opencode" },
        })
      }

      if (url.pathname === "/api/model/default") {
        return Response.json(located(process.cwd(), null))
      }

      return fetch(request, url)
    },
  })
}

function located<T>(directory: string, data: T) {
  return {
    location: {
      directory,
      project: { id: "project", directory, canonical: directory },
    },
    data,
  }
}

const cliDir = path.join(import.meta.dir, "..")

async function cli(root: string, args: string[]) {
  const child = Bun.spawn(
    [process.execPath, `--config=${path.join(cliDir, "bunfig.toml")}`, "run", path.join(cliDir, "src/index.ts"), ...args],
    {
      cwd: root,
      env: isolatedEnv(root),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}
