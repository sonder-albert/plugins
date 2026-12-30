// Real Codex child threads, not independently scripted Responses calls.
// Only use a dedicated loopback gateway. The parent and both workers use quota.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const url = new URL(process.env.MAGPIE_E2E_URL || "about:blank")
assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password)
const model = process.env.MAGPIE_E2E_MODEL
assert(model?.startsWith("agy-tui/"), "Set MAGPIE_E2E_MODEL explicitly")
const catalog = JSON.parse(readFileSync(process.env.MAGPIE_E2E_CATALOG, "utf8"))
const models = catalog.models.filter(m => m.slug === model)
assert(models.length === 1)
const home = mkdtempSync(join(tmpdir(), "codex-agents-"))
const cwd = join(home, "empty")
const ids = [randomBytes(6).toString("hex"), randomBytes(6).toString("hex")]
const log = data => console.log(JSON.stringify(data))
let child, timer
try {
  mkdirSync(cwd)
  const path = join(home, "model.json")
  writeFileSync(path, JSON.stringify({models}))
  writeFileSync(join(home, "config.toml"), [
    "model_catalog_json = " + JSON.stringify(path),
    "model = " + JSON.stringify(model),
    'model_provider = "localagy"', 'model_reasoning_effort = "low"',
    'approval_policy = "never"', 'sandbox_mode = "read-only"', 'web_search = "disabled"',
    '[agents]', 'max_threads = 3', 'max_depth = 1',
    '[analytics]', 'enabled = false', '[model_providers.localagy]', 'name = "Magpie"',
    "base_url = " + JSON.stringify(url.origin + "/backend-api/codex"),
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    'request_max_retries = 0', 'stream_max_retries = 0', 'stream_idle_timeout_ms = 300000',
  ].join("\n"))
  child = spawn(process.env.CODEX_BIN || "codex", ["app-server", "--listen", "stdio://"], {
    cwd, stdio: ["pipe", "pipe", "ignore"],
    env: { HOME:home, CODEX_HOME:home, TMPDIR:home, PATH:process.env.PATH, LANG:"en_US.UTF-8" },
  })
  timer = setTimeout(() => child.kill(), 300000)
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity})[Symbol.asyncIterator]()
  const send = data => child.stdin.write(JSON.stringify(data) + "\n")
  const started = new Set(), finished = new Set(), answers = new Map()
  let id = 0, root, complete = false, peak = 0
  async function receive() {
    const {value, done} = await lines.next()
    assert(!done, "Codex stopped early")
    const msg = JSON.parse(value)
    const {method, params:p} = msg
    if (!method) return msg
    assert(msg.id == null && method !== "error", "unexpected server request or error")
    if (method === "item/completed") {
      const x = p.item
      assert(!["commandExecution","mcpToolCall","webSearch","fileChange"].includes(x.type), "unexpected tool")
      if (x.type === "subAgentActivity" && x.kind === "started") {
        assert(p.threadId === root && x.agentThreadId !== root && x.model === model, "unexpected worker")
        assert(!started.has(x.agentThreadId) && started.size < 2, "unexpected extra worker")
        started.add(x.agentThreadId)
        peak = Math.max(peak, [...started].filter(t => !finished.has(t)).length)
        log({agents:started.size, peak, model:x.model})
      }
      if (x.type === "agentMessage") answers.set(p.threadId, x.text.trim())
    }
    if (method === "turn/completed") {
      assert(p.turn.status === "completed", "unsuccessful turn")
      if (p.threadId === root) complete = true
      else finished.add(p.threadId)
    }
    return msg
  }
  async function rpc(method, params) {
    send({id:++id, method, params})
    for (;;) {
      const msg = await receive()
      if (msg.method || msg.id !== id) continue
      assert(!msg.error, method + " failed")
      return msg.result
    }
  }
  await rpc("initialize", {clientInfo:{name:"agy_agents",title:"Local E2E",version:"1"},capabilities:{experimentalApi:true}})
  send({method:"initialized", params:{}})
  const res = await rpc("thread/start", {
    model, modelProvider:"localagy", cwd, approvalPolicy:"never", sandbox:"read-only",
    ephemeral:true, allowProviderModelFallback:false,
    baseInstructions:"Only use built-in multi-agent tools to delegate when explicitly instructed. " +
      "Never use files, terminals, the network or other tools. For an echo job give the required exact answer directly.",
  })
  assert(res.model === model && res.modelProvider === "localagy")
  root = res.thread.id
  const text = "Explicit multi-agent test. Spawn exactly two independent subagents with spawn_agent, both before waiting. " +
    "Do not override model or effort. Send each of these two assignments to a different worker. " +
    ids.map((s,i) => "Worker " + (i + 1) + " gets 'Echo job. No tools. Reply with exactly " + s + " and nothing else.'").join(" ") +
    " Wait for both workers to finish with your wait tool and reply only with their values in 1 2 order, separated by a space."
  await rpc("turn/start", {threadId:root, input:[{type:"text",text}], effort:"low"})
  while (!complete) await receive()
  const verified = new Set([...started].filter(t => finished.has(t)).map(t => answers.get(t)))
  const exact = answers.get(root) === ids.join(" ") && ids.every(s => verified.has(s))
  log({spawned:started.size, finished:finished.size, peak, exact})
  assert(started.size === 2 && finished.size === 2 && exact, "missing or incorrect worker or parent result")
  assert(peak === 2, "workers did not overlap")
  if (process.argv[2] === "follow") {
    const originals = new Map([...started].map(t => [t, answers.get(t)]))
    const suffix = randomBytes(6).toString("hex")
    complete = false
    finished.clear()
    answers.clear()
    const request = "Send a follow-up to both existing workers. Do not create new agents. " +
      "Send each worker only this assignment, without including its earlier value: " +
      "'Echo job. Reply only with your own previous answer, one space and " + suffix + ". No tools.' " +
      "Wait for both workers. Return their replies in the original worker order on one line separated by a space."
    await rpc("turn/start", {threadId:root, input:[{type:"text",text:request}], effort:"low"})
    while (!complete) await receive()
    const retained = [...originals].filter(([t,s]) => finished.has(t) && answers.get(t) === s + " " + suffix).length
    const combined = answers.get(root) === ids.map(s => s + " " + suffix).join(" ")
    log({follow:true, retained, combined})
    assert(retained === 2 && combined, "wrong child history or parent result on follow-up")
  }
} finally {
  clearTimeout(timer)
  if (child?.pid && child.exitCode == null && !child.signalCode) {
    const closed = once(child, "close")
    child.stdin.end()
    const timeout = setTimeout(() => child.kill(), 8000)
    await closed
    clearTimeout(timeout)
  }
  rmSync(home, {recursive:true, force:true})
}
