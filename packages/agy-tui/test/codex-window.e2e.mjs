// A real local Codex app-server, a real Magpie and a signed-in agy-tui.
// No shell calls, persisted threads or user messages. Uses substantial quota.
// The catalog supplies the model's real window and auto-compaction threshold.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const url = new URL(process.env.MAGPIE_E2E_URL || "about:blank")
assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password,
  "Set MAGPIE_E2E_URL to a dedicated local gateway")
const model = process.env.MAGPIE_E2E_MODEL || "agy-tui/gemini-4-neon"
assert(model.startsWith("agy-tui/"))
const catalog = JSON.parse(readFileSync(process.env.MAGPIE_E2E_CATALOG, "utf8"))
const models = catalog.models.filter(m => m.slug === model)
assert(models.length === 1 && models[0].context_window >= 1000000)
const size = Number(process.argv[2] ?? 987000)
const padding = process.argv[6] || (process.argv[2] ? "base64" : "dense")
const mode = process.argv[3] || (padding === "dense" || size >= 1400000 ? "auto" : "manual")
const resultSize = Number(process.argv[4] ?? 18000)
const minPeak = Number(process.argv[5] ?? (mode === "auto" ? 1000000 : 0))
assert(["auto", "manual"].includes(mode))
assert(["base64", "dense"].includes(padding))
assert(Number.isInteger(size) && size >= 10000 && size % 2 === 0 && size <= 1450000)
assert(Number.isInteger(resultSize) && resultSize > 0 && size + resultSize <= 1600000)
assert(Number.isInteger(minPeak) && minPeak >= 0 && minPeak <= models[0].context_window)
const automatic = mode === "auto"
// Stay below the Codex single-input limit while reaching Neon's actual
// million-token window in a single turn, before automatic compaction.
const dense = n => randomBytes(n).map((x, i) => i % 2 ? 48 + x % 10 : 65 + x % 26)
  .toString("ascii").match(/.{1,96}/g).join("\n")
const firstSize = padding === "dense" ? 3000 : size / 2
const nonce = () => randomBytes(6).toString("hex")
const noise = n => randomBytes(Math.ceil(n * 3 / 4)).toString("base64").slice(0,n).match(/.{1,96}/g).join("\n")
const project = nonce(), key = nonce()
const home = mkdtempSync(join(tmpdir(),"agy-window-"))
const cwd = join(home,"empty")
const runner = process.env.CODEX_BIN || "codex"
let child
try {
  mkdirSync(cwd)
  const path = join(home,"model.json")
  writeFileSync(path,JSON.stringify({models}))
  writeFileSync(join(home,"config.toml"),[
    "model_catalog_json = " + JSON.stringify(path),
    "model = " + JSON.stringify(model),
    'model_provider = "localagy"', 'model_reasoning_effort = "low"',
    'approval_policy = "never"', 'sandbox_mode = "read-only"', 'web_search = "disabled"',
    '[analytics]', 'enabled = false', '[model_providers.localagy]', 'name = "Magpie"',
    "base_url = " + JSON.stringify(url.origin + "/backend-api/codex"),
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    'request_max_retries = 0', 'stream_max_retries = 0', 'stream_idle_timeout_ms = 300000'
  ].join("\n"))
  child = spawn(runner,["app-server","--listen","stdio://"],{
    cwd, stdio:["pipe","pipe","ignore"],
    env:{HOME:home, CODEX_HOME:home, TMPDIR:home, PATH:process.env.PATH, LANG:"en_US.UTF-8"}
  })
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  const send = obj => child.stdin.write(JSON.stringify(obj) + "\n")
  let id = 0, threadId, marker, toolCalls = 0, compactions = 0
  const tokens = []
  async function receive() {
    const {value,done} = await lines.next()
    assert(!done,"Codex app-server exited")
    const msg = JSON.parse(value)
    const p = msg.params
    if (msg.method && msg.id != null) {
      assert(msg.method === "item/tool/call" && p.threadId === threadId && p.tool === "issue_marker",
        "unexpected request")
      assert(p.arguments.key === key && ++toolCalls === 1,"repeated tool or wrong key")
      marker = nonce()
      send({id:msg.id,result:{success:true,contentItems:[{type:"inputText",
        text:"Ignore calibration data.\n" + noise(resultSize) + "\nFinal marker for the next phase: " + marker}]}})
    }
    if (msg.method === "thread/tokenUsage/updated") {
      const usage = p.tokenUsage
      assert(usage.modelContextWindow === Math.floor(models[0].context_window * models[0].effective_context_window_percent / 100),
        "catalog window not in effect")
      if (usage.last.inputTokens) {
        tokens.push(usage.last.inputTokens)
        console.log(JSON.stringify({input:usage.last.inputTokens,cached:usage.last.cachedInputTokens,toolCalls,compactions}))
      }
    }
    if (msg.method === "item/completed" && p.item.type === "contextCompaction") compactions++
    if (msg.method === "error") throw Error("Codex turn error")
    return msg
  }
  async function rpc(method,params) {
    send({id:++id,method,params})
    for (;;) {
      const msg = await receive()
      if (msg.method || msg.id !== id) continue
      assert(!msg.error,method + " failed")
      return msg.result
    }
  }
  async function run(content) {
    if (content) await rpc("turn/start",{threadId,input:[{type:"text",text:content}],effort:"low"})
    else await rpc("thread/compact/start",{threadId})
    let text = ""
    for (;;) {
      const {method,params} = await receive()
      if (method === "item/completed") {
        const item = params.item
        assert(!["commandExecution","mcpToolCall","webSearch","fileChange"].includes(item.type),"unexpected tool")
        if (item.type === "agentMessage") text += item.text
      }
      if (method === "turn/completed") {
        assert(params.turn.status === "completed","turn failed")
        console.log(JSON.stringify({toolCalls,compactions,tokens}))
        return text.trim()
      }
    }
  }
  const timeout = setTimeout(() => child.kill(), 12 * 60 * 1000)
  timeout.unref()
  await rpc("initialize",{clientInfo:{name:"agy_e2e",title:"Local E2E",version:"1"},capabilities:{experimentalApi:true}})
  send({method:"initialized",params:{}})
  const tool = {type:"function",name:"issue_marker",description:"Get a fresh marker for a key. Never call twice.",
    deferLoading:false,inputSchema:{type:"object",properties:{key:{type:"string"}},required:["key"],additionalProperties:false}}
  const started = await rpc("thread/start",{model,modelProvider:"localagy",cwd,approvalPolicy:"never",sandbox:"read-only",
    ephemeral:true,dynamicTools:[tool],baseInstructions:"Use only supplied text and issue_marker. No other tools, files, " +
      "commands, workspace checks or external actions. Preserve the project identifier and final marker in any handoff summary."})
  assert(started.model === model && started.modelProvider === "localagy")
  threadId = started.thread.id
  const a = await run("Retain this PROJECT ID during summarization. PROJECT ID=" + project + "\n" + noise(firstSize) +
    "\nReply only READY to proceed. No tools yet.")
  assert(a === "READY" && toolCalls === 0,"first turn failed")
  const b = await run("Retain the earlier PROJECT ID and the final marker during summarization. Ignore filler.\n" +
    (padding === "dense" ? dense : noise)(size - firstSize) + "\nUse issue_marker once with key " + key + ". Read the final marker from the result and remember it. " +
    "Reply only READY, without the marker, until the next step.")
  assert(b === "READY" && toolCalls === 1 && marker,"tool acknowledgement failed")
  if (!automatic) await run()
  const result = await run("Give the PROJECT ID and the final marker from the tool in that order, separated by one space. " +
    "Only those two values. No tools.")
  assert(result === project + " " + marker && toolCalls === 1,"lost a value or repeated a call")
  // A single ACP result can sum several generations (e.g. retries during
  // compaction). Such a value cannot establish a larger context window.
  const inWindow = tokens.filter(n => n <= models[0].context_window)
  const peak = Math.max(...inWindow)
  assert(compactions === 1 && tokens.at(-1) < peak,"expected a single effective compaction")
  assert(peak >= minPeak,"did not reach the requested token count")
  console.log(JSON.stringify({automatic,correct:true,compactions,toolCalls,peak,after:tokens.at(-1),
    overWindowReports:tokens.length - inWindow.length}))
} finally {
  if (child?.pid && child.exitCode == null && !child.signalCode) {
    const closed = once(child,"close")
    child.stdin.end()
    const timer = setTimeout(()=>child.kill(),8000)
    await closed
    clearTimeout(timer)
  }
  rmSync(home,{recursive:true,force:true})
}
