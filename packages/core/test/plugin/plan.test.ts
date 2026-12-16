import { describe, expect } from "bun:test"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Layer, Option, Types } from "effect"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Agent } from "@opencode/core/agent"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Tool } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import path from "path"
import { location as makeLocation } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_plan_test")
const plan = Agent.ID.make("plan")
const home = "/home/plan-test"
const planDirectory = path.join(home, ".opencode", "plan")

/** Runs the plan plugin against stubbed domains, capturing the plan agent and the tool hook. */
const run = Effect.fnUntraced(function* (options?: {
  readonly directory?: string
  readonly projectDirectory?: string
  readonly local?: boolean
}) {
  let toolHook: ((input: ToolHooks["execute.after"]) => Effect.Effect<void>) | undefined
  const defaults = Agent.Info.default(plan)
  const planAgent: Types.DeepMutable<Agent.Info> = {
    ...defaults,
    permissions: [...defaults.permissions],
  }
  const driver = Environment.makeMemoryDriver()
  const directory = AbsolutePath.make(options?.directory ?? "/workspace")
  const projectDirectory = AbsolutePath.make(options?.projectDirectory ?? directory)
  const environment = Environment.make(
    options?.local === false ? Environment.ID.make("wrk_remote") : Environment.localID,
    driver,
    { local: options?.local !== false },
  )
  yield* PlanPlugin.Plugin.effect(
    host({
      location: new Location.Info({
        directory,
        project: {
          id: Project.ID.global,
          directory: projectDirectory,
          canonical: projectDirectory,
        },
      }),
      agent: {
        get: () => Effect.die("unused agent.get"),
        list: () => Effect.die("unused agent.list"),
        reload: () => Effect.die("unused agent.reload"),
        transform: (callback) => {
          callback({
            list: () => [planAgent],
            get: (id) => (id === plan ? planAgent : undefined),
            default: () => {},
            update: (id, update) => {
              if (id === plan) update(planAgent)
            },
            remove: () => {},
          })
          return Effect.succeed({ dispose: Effect.void })
        },
      },
      tool: {
        transform: () => Effect.die("unused tool.transform"),
        reload: () => Effect.die("unused tool.reload"),
        list: () => Effect.die("unused tool.list"),
        hook: (name, callback) => {
          if (name === "execute.after") {
            // Hook names and callbacks are correlated, but TypeScript does not narrow this generic registration API.
            // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
            toolHook = callback as unknown as (input: ToolHooks["execute.after"]) => Effect.Effect<void>
          }
          return Effect.succeed({ dispose: Effect.void })
        },
      },
    }),
  ).pipe(
    Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home })),
    Effect.provideService(Environment.Service, environment),
  )
  if (!toolHook) return yield* Effect.die("plan plugin did not register a tool hook")
  return { toolHook, files: Environment.makeFiles(driver), planAgent }
})

type ToolErrorEvent = Extract<ToolHooks["execute.after"], { readonly status: "error" }>

const toolError = (tool: "edit" | "write" | "patch", error: Tool.Error): ToolErrorEvent => ({
  tool,
  codemode: false,
  input: {},
  sessionID,
  agent: plan,
  messageID: SessionMessage.ID.make("msg_plan_tool"),
  id: Tool.CallID.make("call_plan_tool"),
  status: "error",
  error,
})

describe("plan plugin instructions", () => {
  it.effect("gives the plan agent its own enter and leave texts without replacing its prompt", () =>
    Effect.gen(function* () {
      const { planAgent } = yield* run()
      expect(planAgent.system).toBeUndefined()
      const instructions = planAgent.instructions
      if (typeof instructions !== "object") return yield* Effect.die("expected selected and unselected instructions")
      expect(instructions.selected).toContain("You are in Plan mode")
      expect(instructions.selected).toContain("use the `question` tool when available")
      expect(instructions.selected).not.toContain("directly in the conversation")
      expect(instructions.selected).toContain("Do not create or update plan files unless the user explicitly asks you to")
      expect(instructions.selected).toContain(planDirectory)
      expect(instructions.selected).toContain("Do not modify any other files")
      expect(instructions.unselected).toContain("You are no longer the Plan agent, so you are NO LONGER in Plan mode")
    }),
  )
})

describe("plan plugin mutations", () => {
  it.effect("does not create the Plan directory during activation", () =>
    Effect.gen(function* () {
      const { files } = yield* run()
      expect(Option.isNone(yield* files.stat(planDirectory).pipe(Effect.option))).toBe(true)
    }),
  )

  it.effect("allows edits only inside the Plan directory", () =>
    Effect.gen(function* () {
      const { planAgent } = yield* run()
      expect(Permission.evaluate("edit", path.join(planDirectory, "work.md"), planAgent.permissions).effect).toBe(
        "allow",
      )
      expect(Permission.evaluate("edit", "/workspace/source.ts", planAgent.permissions).effect).toBe("deny")
      expect(Permission.evaluate("edit", "source.ts", planAgent.permissions).effect).toBe("deny")
    }),
  )

  it.effect("allows edits inside the Plan directory when the location contains it", () =>
    Effect.gen(function* () {
      const { planAgent: fromHome } = yield* run({ directory: home })
      expect(Permission.evaluate("edit", path.join(".opencode", "plan", "work.md"), fromHome.permissions).effect).toBe(
        "allow",
      )
      expect(Permission.evaluate("edit", path.join(".opencode", "other.md"), fromHome.permissions).effect).toBe("deny")
      expect(Permission.evaluate("edit", "source.ts", fromHome.permissions).effect).toBe("deny")

      const { planAgent: fromOpencode } = yield* run({ directory: path.join(home, ".opencode") })
      expect(Permission.evaluate("edit", path.join("plan", "work.md"), fromOpencode.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "other.md", fromOpencode.permissions).effect).toBe("deny")

      const { planAgent: fromWorktreeSubdir } = yield* run({
        directory: path.join(home, "projects", "app"),
        projectDirectory: home,
      })
      expect(
        Permission.evaluate("edit", path.join("..", "..", ".opencode", "plan", "work.md"), fromWorktreeSubdir.permissions)
          .effect,
      ).toBe("allow")
      expect(Permission.evaluate("edit", "source.ts", fromWorktreeSubdir.permissions).effect).toBe("deny")

      const { planAgent: fromPlanDir } = yield* run({ directory: planDirectory })
      expect(Permission.evaluate("edit", "/workspace/source.ts", fromPlanDir.permissions).effect).toBe("deny")
      expect(Permission.evaluate("edit", "../other.ts", fromPlanDir.permissions).effect).toBe("deny")

      const { planAgent: remote } = yield* run({ directory: home, local: false })
      expect(Permission.evaluate("edit", path.join(".opencode", "plan", "work.md"), remote.permissions).effect).toBe(
        "deny",
      )
    }),
  )

  it.live("allows FileAccess-resolved edits in the Plan directory when running in the home directory", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const homeDir = AbsolutePath.make(tmp.path)
      return yield* Effect.gen(function* () {
        const global = yield* Global.Service
        const location = yield* Location.Service
        const access = yield* FileAccess.Service
        const defaults = Agent.Info.default(plan)
        const planAgent: Types.DeepMutable<Agent.Info> = {
          ...defaults,
          permissions: [...defaults.permissions],
        }
        yield* PlanPlugin.Plugin.effect(
          host({
            location,
            agent: {
              get: () => Effect.die("unused agent.get"),
              list: () => Effect.die("unused agent.list"),
              reload: () => Effect.die("unused agent.reload"),
              transform: (callback) => {
                callback({
                  list: () => [planAgent],
                  get: (id) => (id === plan ? planAgent : undefined),
                  default: () => {},
                  update: (id, update) => {
                    if (id === plan) update(planAgent)
                  },
                  remove: () => {},
                })
                return Effect.succeed({ dispose: Effect.void })
              },
            },
            tool: {
              transform: () => Effect.die("unused tool.transform"),
              reload: () => Effect.die("unused tool.reload"),
              list: () => Effect.die("unused tool.list"),
              hook: () => Effect.succeed({ dispose: Effect.void }),
            },
          }),
        )

        const resolvedAbsolute = yield* access.resolve({
          path: path.join(global.home, ".opencode", "plan", "003-example.md"),
          kind: "file",
        })
        const resolvedRelative = yield* access.resolve({
          path: path.join(".opencode", "plan", "003-example.md"),
          kind: "file",
        })
        const resolvedOther = yield* access.resolve({
          path: path.join(global.home, "notes.md"),
          kind: "file",
        })
        expect(Permission.evaluate("edit", resolvedAbsolute.resource, planAgent.permissions).effect).toBe("allow")
        expect(Permission.evaluate("edit", resolvedRelative.resource, planAgent.permissions).effect).toBe("allow")
        expect(Permission.evaluate("edit", resolvedOther.resource, planAgent.permissions).effect).toBe("deny")
      }).pipe(
        Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home: homeDir })),
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node]), [
            Global.node.replace(Layer.succeed(Global.Service, Global.Service.of({ ...Global.make(), home: homeDir }))),
            Location.node.replace(
              Layer.succeed(Location.Service, Location.Service.of(makeLocation(Location.Ref.make({ directory: homeDir })))),
            ),
          ]),
        ),
      )
    }),
  )

  it.effect("allows external directories without asking", () =>
    Effect.gen(function* () {
      const { planAgent } = yield* run()
      expect(
        Permission.evaluate("external_directory", path.join(planDirectory, "*"), planAgent.permissions).effect,
      ).toBe("allow")
      expect(Permission.evaluate("external_directory", "/outside/*", planAgent.permissions).effect).toBe("allow")
    }),
  )

  it.effect("rewrites blocked mutation failures with the Plan directory", () =>
    Effect.gen(function* () {
      const { toolHook } = yield* run()
      for (const tool of ["edit", "write", "patch"] as const) {
        const event = toolError(
          tool,
          new ToolFailure({
            message: "Unable to modify file",
            error: new Permission.BlockedError({
              rules: [],
              permission: "edit",
              resources: ["source.ts"],
            }),
          }),
        )
        yield* toolHook(event)
        expect(event.error.message).toContain("outside the Plan directory")
        expect(event.error.message).toContain(planDirectory)
      }
    }),
  )

  it.effect("preserves mutation failures unrelated to permissions", () =>
    Effect.gen(function* () {
      const { toolHook } = yield* run()
      const error = new ToolFailure({ message: "oldString was not found" })
      const event = toolError("edit", error)
      yield* toolHook(event)
      expect(event.error).toBe(error)
    }),
  )
})
