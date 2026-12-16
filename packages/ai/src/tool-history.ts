import type { Tool } from "@opencode/schema/tool"
import { type Message, ToolMessage, ToolResultPart, type ToolCallPart } from "./schema/messages.js"
import { isRecord } from "./utils/record.js"

const EMPTY_TOOL_OUTPUT = "(no tool output)"
const MISSING_TOOL_RESULT = "Tool result missing"

const isToolContentItem = (item: unknown): item is Tool.Content => {
  if (!isRecord(item)) return false
  if (item.type === "text") return typeof item.text === "string"
  if (item.type === "file") return typeof item.uri === "string" && typeof item.mime === "string"
  return false
}

export function normalizeToolHistory(messages: ReadonlyArray<Message>) {
  const normalized: Message[] = []
  const pending = new Map<string, ToolCallPart>()
  // System updates cannot sit between a tool call and its results, so they wait until every pending call is answered.
  const held: Message[] = []
  const releaseHeld = () => {
    if (pending.size > 0) return
    normalized.push(...held)
    held.length = 0
  }
  const appendMissingResults = () => {
    if (pending.size > 0) normalized.push(missingToolResults(pending.values()))
    pending.clear()
    releaseHeld()
  }

  for (const message of messages) {
    if (message.role === "user" || message.role === "assistant") appendMissingResults()

    if (message.role === "tool") {
      const tool = normalizeToolMessage(message, pending)
      if (tool) normalized.push(tool)
      releaseHeld()
      continue
    }

    if (message.role === "system" && pending.size > 0) {
      held.push(message)
      continue
    }

    normalized.push(message)
    if (message.role !== "assistant") continue
    for (const part of message.content) {
      if (part.type === "tool-call" && part.providerExecuted !== true) pending.set(part.id, part)
    }
  }
  appendMissingResults()

  return normalized.length === messages.length && normalized.every((message, index) => message === messages[index])
    ? messages
    : normalized
}

function missingToolResults(calls: Iterable<ToolCallPart>) {
  return new ToolMessage({
    role: "tool",
    content: [...calls].map((call) =>
      ToolResultPart.make({
        id: call.id,
        name: call.name,
        namespace: call.namespace,
        result: MISSING_TOOL_RESULT,
        resultType: "error",
      }),
    ),
  })
}

function normalizeToolMessage(message: ToolMessage, pending: Map<string, ToolCallPart>): Message | undefined {
  const content = message.content.map((part) => {
    if (part.type !== "tool-result" || part.providerExecuted === true) return part
    const call = pending.get(part.id)
    if (call) pending.delete(part.id)
    return normalizeToolResult(part, call)
  })
  if (content.length === 0) return undefined
  if (content.every((part, index) => part === message.content[index])) return message
  return new ToolMessage({ ...message, content })
}

function normalizeToolResult(part: ToolResultPart, call: ToolCallPart | undefined): ToolResultPart {
  const named =
    call === undefined || (part.name === call.name && part.namespace === call.namespace)
      ? part
      : { ...part, name: call.name, namespace: call.namespace }
  const raw: unknown = named.result
  if (!isRecord(raw)) {
    return {
      ...named,
      result: {
        type: "text",
        value: typeof raw === "string" && raw !== "" ? raw : EMPTY_TOOL_OUTPUT,
      },
    }
  }
  if (named.result.type === "text" && named.result.value === "")
    return { ...named, result: { type: "text", value: EMPTY_TOOL_OUTPUT } }
  if (named.result.type === "error" && named.result.value === "")
    return { ...named, result: { type: "error", value: EMPTY_TOOL_OUTPUT } }
  if (named.result.type === "json" && named.result.value === undefined)
    return { ...named, result: { type: "text", value: EMPTY_TOOL_OUTPUT } }
  if (named.result.type === "text" || named.result.type === "error" || named.result.type === "json") return named
  if (named.result.type !== "content") return { ...named, result: { type: "json", value: raw } }
  if (typeof raw.value === "string")
    return { ...named, result: { type: "text", value: raw.value === "" ? EMPTY_TOOL_OUTPUT : raw.value } }
  if (!Array.isArray(raw.value)) return { ...named, result: { type: "text", value: EMPTY_TOOL_OUTPUT } }
  const value = raw.value.filter((item): item is Tool.Content => isToolContentItem(item) && (item.type !== "text" || item.text !== ""))
  if (value.length === 0) return { ...named, result: { type: "text", value: EMPTY_TOOL_OUTPUT } }
  if (value.length === raw.value.length) return named
  return { ...named, result: { type: "content", value } }
}
