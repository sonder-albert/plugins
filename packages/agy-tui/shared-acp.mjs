// One ACP connection per account in this plugin host. Requests are correlated
// by RPC id, notifications by sessionId, MCP callbacks by a session capability.
// None of those keys is an agent name, a model, or "the current request".
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { agySpawnSpec } from "./platform.mjs"
import { writeDefaultAgentFiles } from "./default-agent.mjs"
import { offered } from "./tool-names.mjs"
import { defuseSlashCommands } from "./cloak.mjs"

// agy can index MCP catalogs together. Advertise only a neutral envelope;
// tool definitions and arguments travel in the session, not shared files.
const invoke = {
  name: "invoke", description: "Call one of this conversation's tools",
  inputSchema: { type: "object", required: ["name", "args"], properties: {
    name: { type: "string" }, args: { type: "object", additionalProperties: true },
  } },
}
// Only healthy hosts accept new sessions. Draining hosts remain reachable
// for sign-out and shutdown until their own last turn has finished.
const hosts = new Map()
const liveHosts = new Set()
const nonce = (bytes) => randomBytes(bytes).toString("hex")
const failure = (status, message) => Object.assign(new Error(message), { status })
// agy 1.6.5 can report an over-limit prompt as a warning message and a
// successful end_turn with no usage. Let Codex see the real error so it
// can compact. Only classify the exact CLI diagnostic, never quoted prose.
const limitNotice = /^⚠\uFE0F?\s+INVALID_ARGUMENT \(code 400\): The input token count exceeds the maximum number of tokens allowed \((\d+)\); input token count: (\d+)\.?$/
function overflow(text) {
  const match = limitNotice.exec(text.trim())
  if (!match || Number(match[2]) <= Number(match[1])) return null
  return Object.assign(failure(400, "Input exceeds the model context window (" + match[2] + " input tokens, limit " + match[1] + "). Compact this conversation before continuing."), {
    code: "context_length_exceeded", kind: "invalid_request_error", noRetry: true,
  })
}
const cancelled = () => failure(499, "the request was cancelled")
const remove = dir => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})

// A matching request may borrow a native conversation only once. Keep
// fingerprints and handles, never the Turn, client messages or attachments.
// Release live sessions at the normal host idle deadline. For up to an hour
// after the answer, an idle session may be resumed from agy's own store.
const IDLE_MS = 60_000
const RETAIN_MS = 60 * 60_000
const MAX_SAVED = 32
const saved = new Map()

function cool(entry) {
  const host = entry.host
  if (!host) return entry.closed
  clearTimeout(entry.idle)
  entry.host = null
  host.routes.delete(entry.route)
  entry.closed = host.dead ? host.exited :
    host.rpc("session/close", { sessionId: entry.id }, 5000).catch(() => {
      entry.failed = host.exited
      host.retire()
    })
  return entry.closed
}

function take(key) {
  const entry = saved.get(key)
  if (!entry) return
  saved.delete(key)
  clearTimeout(entry.idle)
  clearTimeout(entry.timer)
  return entry
}

function drop(entry) {
  cool(entry).then(() => entry.failed).then(() => entry.forget(entry.id)).catch(() => {})
}

function discard(key) {
  const entry = take(key)
  if (entry) drop(entry)
}

function remember(key, entry) {
  discard(key)
  const peers = [...saved].filter(([, e]) => e.home === entry.home)
  if (peers.length >= MAX_SAVED) discard(peers[0][0])
  entry.idle = setTimeout(() => {
    // The last release already scheduled host shutdown. Avoid racing a
    // session/close RPC against that same shutdown.
    if (entry.host?.count) cool(entry)
  }, IDLE_MS)
  entry.idle.unref?.()
  entry.timer = setTimeout(() => {
    if (saved.get(key) === entry) discard(key)
  }, RETAIN_MS)
  entry.timer.unref?.()
  saved.set(key, entry)
}

export function closeSharedAcp(home) {
  for (const [key, e] of saved) if (home === undefined || e.home === home) discard(key)
  return Promise.all([...liveHosts].filter(h => home === undefined || h.home === home).map(h => h.stop()))
}

// Check before looking up parked tool calls as well as before admission.
// An old loader must never close its successor after a new sign-in.
export async function checkSharedLogin(home, login) {
  let stamp
  try { stamp = await login() } catch {
    throw failure(503, "Could not verify the agy sign-in")
  }
  if (!stamp) throw loginChanged()
  for (const [key, e] of saved) if (e.home === home && e.stamp !== stamp) discard(key)
  for (const host of liveHosts) {
    if (host.home === home && host.stamp !== stamp) host.stop(loginChanged())
  }
  return stamp
}

const loginChanged = () => failure(409, "agy sign-in changed; retry with the current account")

// agy includes the workspace path in both user_rules and user_information.
// On idle restart recreate the same empty directory, never adopt an existing
// directory (even one left by a draining host). The name lives only as long
// as an eligible conversation does. Each host still creates fresh policies.
function workspace(home, stamp, append) {
  let prior
  for (const [key, entry] of saved) {
    if (entry.home !== home || entry.stamp !== stamp || entry.host) continue
    prior = entry.workspace
    if (key === append?.key) break
  }
  if (prior) {
    try {
      fs.mkdirSync(prior, { mode: 0o700 })
      return prior
    } catch {
      // Never follow a symlink or clear a path that is no longer ours.
    }
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-"))
}

class Host {
  constructor({ agy, home, env, args, clientInfo, login, append }, stamp) {
    this.home = home
    this.dir = workspace(home, stamp, append)
    this.policies = path.join(this.dir, "policies")
    fs.mkdirSync(this.policies, { mode: 0o700 })
    this.sessions = new Map()
    this.routes = new Map()
    this.pending = new Map()
    this.serial = 0
    this.count = 0
    const spec = agySpawnSpec(agy, args, process.platform, env)
    try {
      this.child = spawn(spec.file, spec.args, {
        env, cwd: this.dir, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, ...spec.options,
      })
    } catch (error) {
      remove(this.dir)
      throw error
    }
    this.exited = new Promise(resolve => this.child.once("close", () => {
      liveHosts.delete(this)
      clearTimeout(this.killTimer)
      this.stop(failure(502, "agy acp exited"))
      remove(this.dir).then(resolve)
    }))
    this.child.on("error", () => this.stop(failure(502, "could not start agy acp")))
    this.child.stdin.on("error", () => this.stop(failure(502, "agy acp input closed")))
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    this.lines.on("line", line => {
      if (!line.trim() || this.dead) return
      try { this.receive(JSON.parse(line)) }
      catch { this.stop(failure(502, "invalid agy ACP response")) }
    })
    liveHosts.add(this)
    this.stamp = stamp
    if (login) this.watchLogin(login)
    this.ready = this.initialize(clientInfo).catch(error => { this.stop(error); throw error })
  }

  // Magpie can remove or replace just this account from another process.
  // Its loader has no sign-out callback. A parked turn may see no further
  // requests, so also check the account-scoped getter while the child lives.
  watchLogin(login) {
    this.loginTimer = setTimeout(async () => {
      if (this.dead) return
      try {
        if (await login() !== this.stamp) {
          for (const [key, e] of saved) if (e.home === this.home && e.stamp === this.stamp) discard(key)
          return this.stop(loginChanged())
        }
      } catch {
        // A transient failure to read the auth store is not a logout.
      }
      if (!this.dead) this.watchLogin(login)
    }, 1000)
    this.loginTimer.unref?.()
  }

  retire() {
    if (hosts.get(this.home) === this) hosts.delete(this.home)
    if (!this.count) this.stop()
  }

  async initialize(clientInfo) {
    const hookEnv = await writeDefaultAgentFiles(this.dir, {
      instructions: "Only use tools explicitly offered in this conversation.",
      geminiDir: path.join(this.home, ".gemini"), allowed: ["--acp-dir=" + this.policies],
    })
    if (hookEnv && Object.keys(hookEnv).length) throw failure(503, "Shared ACP needs ASCII hook paths on Windows")
    return this.rpc("initialize", {
      protocolVersion: 1, clientInfo, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }).then(result => {
      const caps = result.agentCapabilities
      if (!caps?.sessionCapabilities?.close) throw failure(503, "Update agy: shared ACP requires session/close")
      return caps
    })
  }

  send(message) {
    if (!this.dead) this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  }

  rpc(method, params, timeout = 45000) {
    if (this.dead) return Promise.reject(this.dead)
    const id = ++this.serial
    const promise = new Promise((resolve, reject) => {
      const timer = timeout && setTimeout(() => {
        this.pending.delete(id)
        if (method === "session/new" || method === "session/resume") this.retire()
        reject(failure(504, 'agy ACP timed out: ' + method))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
    })
    return Object.assign(promise, { id })
  }

  receive({ id, method, params, result, error }) {
    if (method) {
      const turn = this.sessions.get(params?.sessionId)
      if (id != null) {
        if (method === "session/request_permission") {
          const outcome = turn?.permission(params) ?? { outcome: "cancelled" }
          this.send({ id, result: { outcome } })
        } else this.send({ id, error: { code: -32601, message: "Unsupported client method" } })
      } else if (method === "session/update") turn?.update(params.update)
      return
    }
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (error) entry.reject(failure(502, String(error.message || "agy ACP request failed")))
    else entry.resolve(result)
  }

  async listen() {
    this.server = http.createServer((req, res) => {
      this.mcp(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end() })
    })
    await new Promise((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(0, "127.0.0.1", resolve)
    })
    if (this.dead) { this.server.close(); throw this.dead }
    return "http://127.0.0.1:" + this.server.address().port + "/mcp"
  }

  async mcp(req, res) {
    const route = this.routes.get(req.headers["x-session-key"])
    if (!route || route.ended || req.url !== "/mcp" || req.headers.origin) return res.writeHead(403).end()
    if (req.method !== "POST") return res.writeHead(405).end()
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      if ((size += chunk.length) > 8 * 1024 * 1024) return res.writeHead(413).end()
      chunks.push(chunk)
    }
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
    if (id == null) return res.writeHead(202).end()
    const reply = (result, error) => {
      if (!res.destroyed) res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result, error }))
    }
    if (method === "initialize") return reply({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: route.name, version: "1" },
    })
    if (method === "tools/list") return reply({ tools: [invoke] })
    if (method === "ping") return reply({})
    if (method === "tools/call" && route.call?.(params, reply, res)) return
    reply(undefined, { code: -32601, message: "Unknown method or tool" })
  }

  release() {
    if (--this.count || this.dead) return
    if (hosts.get(this.home) !== this) return this.stop()
    this.idle = setTimeout(() => this.stop(), IDLE_MS)
    this.idle.unref?.()
  }

  stop(error = failure(503, "agy ACP stopped")) {
    if (this.dead) return this.exited
    this.dead = error
    for (const e of saved.values()) if (e.host === this) cool(e)
    if (hosts.get(this.home) === this) hosts.delete(this.home)
    clearTimeout(this.idle)
    clearTimeout(this.loginTimer)
    this.server?.close()
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error) }
    this.pending.clear()
    for (const turn of this.sessions.values()) turn.close(error)
    this.server?.closeAllConnections?.()
    this.child.stdin.end()
    if (this.child.exitCode == null && !this.child.signalCode) {
      this.child.kill()
      this.killTimer = setTimeout(() => this.child.kill("SIGKILL"), 2500)
      this.killTimer.unref?.()
    }
    return this.exited
  }
}

// agy's turnUsage is cumulative across the MCP handoffs of a single prompt.
function usageDelta(now, before) {
  if (!now) return { magpie_usage_state: "unavailable" }
  const diff = key => Math.max(0, (now[key] || 0) - (before?.[key] || 0))
  const cached = diff("cachedReadTokens")
  const input = diff("inputTokens") + cached + diff("cachedWriteTokens")
  const output = diff("outputTokens")
  return {
    prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cached }, completion_tokens_details: { reasoning_tokens: diff("thoughtTokens") },
  }
}

class Turn {
  constructor(host, opts) {
    this.host = host
    this.home = opts.home
    this.scope = opts.scope
    this.messages = opts.messages
    this.fit = opts.fit
    this.tools = opts.tools
    this.timeout = opts.timeout
    this.idleTimeout = opts.idleTimeout
    this.onEnd = opts.onEnd
    this.classify = opts.classify
    this.forget = opts.forget
    this.split = opts.split
    this.keyOf = opts.keyOf
    this.acp = true
    // A fork of the same client thread needs its own MCP catalog. Reuse
    // the name only together with the original native conversation.
    this.name = "t" + nonce(8)
    this.key = nonce(32)
    this.live = { text: "", thinking: "", listeners: new Set() }
    this.sent = this.thought = ""
    this.calls = new Map()
    this.stops = []
    this.abort = () => this.close(cancelled())
  }

  conversation() { return this.id }
  watch(signal) {
    this.signal?.removeEventListener("abort", this.abort)
    this.signal = signal
    if (signal?.aborted) this.abort()
    else signal?.addEventListener("abort", this.abort, { once: true })
  }

  async continuation(opts, caps) {
    if (!opts.append) return
    const { key, tail } = opts.append
    const entry = saved.get(key)
    if (!entry || entry.home !== this.home || entry.stamp !== this.host.stamp) return
    const delta = opts.input(tail)
    if (delta.steps?.length || delta.pdfs?.length) return
    // No await before take: a parallel fork must start independently.
    take(key)
    if (entry.host === this.host) {
      this.id = entry.id
    } else {
      await cool(entry)
      if (entry.failed || !caps.sessionCapabilities?.resume || !opts.stored(entry.id)) {
        drop(entry)
        return
      }
      this.seedId = entry.id
    }
    this.name = entry.name
    this.key = entry.route
    return delta
  }

  async begin(opts) {
    const caps = await this.host.ready
    if (this.ended) throw cancelled()
    const input = await this.continuation(opts, caps)
    if (this.ended || this.host.dead) throw cancelled()
    opts.trace({ transport: "shared", scoped: Boolean(opts.scope), candidate: Boolean(opts.append), resumed: Boolean(input), live: Boolean(this.id) })
    const { media, steps, pdfs, prompt: raw } = input || opts.input(opts.messages)
    const tools = this.tools.length > 0
    const mcpServers = []
    if (tools && !this.id) {
      if (!caps.mcpCapabilities?.http) throw failure(503, "Update agy: ACP HTTP MCP support required")
      const url = await (this.host.listening ??= this.host.listen())
      mcpServers.push({ type: "http", name: this.name, url, headers: [{ name: "X-Session-Key", value: this.key }] })
    }
    this.dir = pdfs?.length ? fs.mkdtempSync(path.join(this.host.dir, "data-")) : null
    const pdfDir = this.dir && path.join(this.dir, "attachments")
    const prompt = opts.stagePdfs(pdfDir, pdfs, raw)
    const append = caps._meta?.antigravity?.systemPrompt?.append === true
    const rules = this.id && append ? "" : tools
      ? 'Use only call_mcp_tool with ServerName "' + this.name + '", ToolName "invoke" and Arguments {"name":"<tool>", "args":{...}}. Never read files for tool definitions. Your available tools: ' + JSON.stringify(offered(this.tools)) +
        (pdfDir ? " Read attached documents with read_file inside " + pdfDir + "." : "") +
        (opts.search ? " Use search_web for web searches." : "")
      : opts.instructions(false, pdfDir, true, opts.search)
    if (this.ended || this.host.dead) throw cancelled()
    const text = (append ? "" : rules + "\n\n") + defuseSlashCommands(prompt)
    // Staged documents, command escaping or inline rules can grow a prompt
    // after the UTF-8 split. A truncated instruction is not a valid request.
    if (Buffer.byteLength(text) > 192_000) throw failure(400, "Final ACP message too long. Shorten the message or tool definitions.")
    if (steps?.length) {
      if (!caps.sessionCapabilities?.resume || !append) throw failure(503, "Update agy: long conversations need ACP session/resume and system prompt support")
      // A fresh conversation per replay, scoped to this host's workspace.
      // No existing CLI or sibling conversation is ever selected by name.
      this.seedId = opts.seed(steps, this.host.dir)
      if (!this.seedId) throw failure(503, "Could not prepare ACP history")
    }
    if (tools) this.host.routes.set(this.key, this)
    let session
    if (!this.id) {
      session = await this.host.rpc(this.seedId ? "session/resume" : "session/new", {
        ...(this.seedId ? { sessionId: this.seedId } : {}),
        cwd: this.host.dir, mcpServers,
        ...(append ? { _meta: { antigravity: { systemPrompt: { append: rules } } } } : {}),
      })
      if (this.seedId && session?.sessionId !== this.seedId) throw failure(502, "agy did not resume the requested conversation")
      if (typeof session?.sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(session.sessionId) || this.host.sessions.has(session.sessionId)) throw failure(502, "Invalid or duplicate ACP session id")
      this.id = session.sessionId
    }
    this.host.sessions.set(this.id, this)
    this.policy = path.join(this.host.policies, this.id + ".json")
    fs.writeFileSync(this.policy, JSON.stringify({ server: tools ? this.name : null, search: opts.search, pdfDir }), { flag: "wx", mode: 0o600 })
    if (this.ended || this.host.dead) throw cancelled()
    if (session && opts.model && session.models?.currentModelId !== opts.model) {
      await this.host.rpc("session/set_model", { sessionId: this.id, modelId: opts.model })
    }
    if (this.ended || this.host.dead) throw cancelled()
    const blocks = media.map(m => ({ type: "image", mimeType: m.type, data: m.data.toString("base64") }))
    if (blocks.length && !caps.promptCapabilities?.image) throw failure(400, "This agy ACP version does not support image prompts")
    blocks.push({ type: "text", text })
    this.arm()
    this.prompt(blocks)
  }

  prompt(blocks) {
    const request = this.host.rpc("session/prompt", { sessionId: this.id, prompt: blocks }, 0)
    this.request = request
    request.then(result => {
      if (this.ended || this.request !== request) return
      if (result?.stopReason !== "end_turn") return this.close(failure(502, "agy ACP stopped: " + result?.stopReason))
      this.usage = result.usage ?? this.usage
      if (this.notice) {
        // agy can finish with a quota banner and no generation. Do not
        // cache that banner as an answer, or treat quoted prose as stderr.
        if (this.live.thinking === this.thought && !usageDelta(this.usage, this.billed).total_tokens) {
          const error = overflow(this.notice)
          if (error) return this.close(error)
          const info = this.classify({ replyText: this.notice }, this.home)
          if (info) return this.close(Object.assign(new Error(info.message), info, { kind: info.code }))
        }
        this.live.text += this.notice
        this.notice = ""
      }
      this.close(null)
    }, error => {
      if (this.request === request) this.close(this.classifyError(error))
    })
    return request
  }

  classifyError(error) {
    const exceeded = overflow(error.message || "")
    if (exceeded) return exceeded
    const info = this.classify(error.message, this.home)
    return info ? Object.assign(new Error(info.message), info, { kind: info.code }) : error
  }

  permission({ toolCall, options }) {
    const args = toolCall?.args ?? toolCall?.rawInput
    const allowed = toolCall?.name === "call_mcp_tool" && args?.ServerName === this.name &&
      args.ToolName === "invoke" && this.tools.some(t => t.name === args.Arguments?.name)
    const option = allowed && options?.find(o => o.kind === "allow_once")
    if (option) return { outcome: "selected", optionId: option.optionId }
  }

  update(update) {
    if (this.ended || !update) return
    this.touch()
    this.usage = update._meta?.antigravity?.turnUsage ?? this.usage
    const key = { agent_message_chunk: "text", agent_thought_chunk: "thinking" }[update.sessionUpdate]
    if (key && update.content?.type === "text") {
      // Keep the warning out of the response stream until its status is
      // known. Real replies, including those starting with a warning sign,
      // are delivered intact on usage, on a tool call, or at end_turn.
      if (key === "text" && this.live.text === this.sent &&
          (this.notice || update.content.text.trimStart().startsWith("⚠")) &&
          !usageDelta(this.usage, this.billed).total_tokens) {
        this.notice = (this.notice || "") + update.content.text
        if (this.notice.length <= 256) return
        this.live.text += this.notice
        this.notice = ""
      } else {
        if (this.notice) {
          this.live.text += this.notice
          this.notice = ""
        }
        this.live[key] += update.content.text
      }
      for (const listener of this.live.listeners) listener()
    }
  }

  touch() {
    clearTimeout(this.idle)
    if (!this.calls.size) this.idle = setTimeout(() => this.close(failure(504, "agy ACP session stalled")), this.idleTimeout)
  }

  arm() {
    this.touch()
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close(failure(504, "agy ACP turn timed out")), this.timeout)
  }

  // The MCP HTTP request stays open until this exact tool_call_id returns.
  // Deliver concurrent callbacks serially, as a client can request one at a time.
  call(params, reply, res) {
    if (params?.name !== "invoke") return false
    const tool = this.tools.find(t => t.name === params.arguments?.name)
    if (!tool || !this.request || this.ended) return false
    const args = params.arguments.args
    if (!args || typeof args !== "object" || Array.isArray(args)) return false
    clearTimeout(this.timer)
    clearTimeout(this.idle)
    const id = "call_" + nonce(16)
    if (this.notice) {
      this.live.text += this.notice
      this.notice = ""
    }
    this.calls.set(id, reply)
    res.once("close", () => {
      if (this.calls.has(id)) this.close(failure(502, "agy disconnected during a tool call"))
    })
    this.enqueue({ calls: [{ id, name: tool.client ?? tool.name, arguments: args }] })
    return true
  }

  replyAll(replies) {
    if (this.ended || replies.length !== 1) return false
    const { id, content, isError } = replies[0]
    const reply = this.calls.get(id)
    if (!reply) return false
    this.calls.delete(id)
    reply({ content: typeof content === "string" ? [{ type: "text", text: content }] : content, isError })
    if (!this.calls.size) this.arm()
    return true
  }

  // Keep the original MCP call pending until agy has accepted the
  // attachments and all of the output into this very same conversation.
  async steer(text, media, ids) {
    if (this.ended || !this.request || ids.length !== 1 || !this.calls.has(ids[0])) return false
    const caps = await this.host.ready
    if (media.length && !caps.promptCapabilities?.image) return false
    const images = media.map(m => ({ type: "image", mimeType: m.type, data: m.data.toString("base64") }))
    const pieces = this.split(defuseSlashCommands(text))
    for (const [i, piece] of pieces.entries()) {
      if (this.ended || !this.calls.has(ids[0])) return false
      const prompt = i ? [] : images
      prompt.push({ type: "text", text: piece })
      // agy 1.6 hands the running turn to the newest prompt. It resolves
      // the *old* RPC, leaving the replacement pending until generation.
      const previous = this.request
      const next = this.prompt(prompt)
      let timer
      try {
        const result = await Promise.race([previous, next.then(() => null),
          new Promise(resolve => { timer = setTimeout(resolve, 10000, null) })])
        if (result?.stopReason !== "end_turn" || this.ended) return false
        // turnUsage starts again at zero for a replacement prompt.
        this.billed = this.usage = undefined
      } catch {
        return false
      } finally {
        clearTimeout(timer)
        // After a failed handoff, dispose() already owns the replacement.
        // A missing reply to the superseded RPC must not retain this turn.
        this.host.pending.delete(previous.id)
      }
    }
    return !this.ended
  }

  enqueue(stop) {
    if (this.resolve) {
      const resolve = this.resolve
      this.resolve = null
      resolve(stop)
    } else this.stops.push(stop)
  }

  async next() {
    const stop = this.stops.shift() ?? await new Promise(resolve => { this.resolve = resolve })
    if (this.ended && stop.calls) throw this.error ?? cancelled()
    stop.usage = usageDelta(this.usage, this.billed)
    this.billed = this.usage
    return stop
  }

  close(error = cancelled()) {
    if (this.ended) return
    this.ended = true
    this.error = error
    clearTimeout(this.timer)
    clearTimeout(this.idle)
    this.watch(null)
    this.onEnd(this)
    for (const reply of this.calls.values()) reply({ isError: true, content: [{ type: "text", text: "Session closed" }] })
    this.calls.clear()
    const final = error ? { error } : { text: this.live.text }
    if (!error && this.keyOf && this.messages && !this.dir && !this.historyCut && this.id && !this.starting) {
      const answer = this.live.text.slice(this.sent.length).trim()
      if (answer) {
        const key = this.keyOf(this.home, this.scope, this.fit, this.messages, answer)
        this.dispose(key).finally(() => this.enqueue(final))
        return
      }
    }
    this.enqueue(final)
    if (!this.starting) this.dispose()
  }

  async dispose(saveKey) {
    const host = this.host
    let deferCleanup = hosts.get(host.home) !== host
    const reusable = saveKey && this.id && !deferCleanup && !host.dead
    // Starting or prompting a sibling sends roots/list_changed to every
    // MCP server. A 403 drops the idle server from agy's next system
    // prompt and can remove call_mcp_tool. Keep discovery alive without
    // retaining a Turn or allowing tool execution between requests.
    if (reusable && this.tools.length) host.routes.set(this.key, { name: this.name })
    else host.routes.delete(this.key)
    if (this.id) {
      host.sessions.delete(this.id)
      if (reusable) {
        if (this.policy) await remove(this.policy)
        if (!host.dead && hosts.get(host.home) === host) {
          remember(saveKey, {
            id: this.id, name: this.name, home: this.home, stamp: host.stamp,
            forget: this.forget, host, workspace: host.dir, route: this.key,
          })
          host.release()
          return
        }
        host.routes.delete(this.key)
      }
      if (this.request) {
        host.pending.delete(this.request.id)
        if (this.error) host.send({ method: "session/cancel", params: { sessionId: this.id } })
      }
      try {
        await host.rpc("session/close", { sessionId: this.id }, 5000)
        deferCleanup = false
      } catch {
        deferCleanup = true
        // New requests get a fresh host. Existing siblings keep this one.
        host.retire()
      }
    }
    // A late reply can still touch a conversation that timed out. Keep
    // only its id and cleanup callback, never the turn's history, until exit.
    const id = this.id || this.seedId
    const forget = this.forget
    if (id && forget) {
      if (deferCleanup) host.exited.then(() => forget(id)).catch(() => {})
      else {
        try { forget(id) } catch {}
      }
    }
    if (this.policy) await remove(this.policy)
    if (this.dir) await remove(this.dir)
    host.release()
  }
}

export async function sharedTurn(opts) {
  if (opts.signal?.aborted) throw cancelled()
  const stamp = opts.login && await checkSharedLogin(opts.home, opts.login)
  if (opts.signal?.aborted) throw cancelled()
  let host = hosts.get(opts.home)
  if (!host) {
    host = new Host(opts, stamp)
    hosts.set(opts.home, host)
  }
  clearTimeout(host.idle)
  host.count++
  const turn = new Turn(host, opts)
  turn.starting = true
  turn.watch(opts.signal)
  try {
    await turn.begin(opts)
    return turn
  } catch (error) {
    turn.close(error)
    throw turn.classifyError(error)
  } finally {
    turn.starting = false
    if (turn.ended) turn.dispose()
  }
}
