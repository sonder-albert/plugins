// Live Codex Responses -> Magpie -> shared ACP. Synthetic records only.
// Each request sends the entire client history, as the gateway normally sees it.
import assert from "node:assert/strict"
import { randomBytes, randomInt } from "node:crypto"
import { colors, png } from "./cards.mjs"

const url = new URL(process.env.MAGPIE_E2E_URL || "about:blank")
assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password, "use an isolated test gateway")
const model = process.env.MAGPIE_E2E_MODEL
assert(model?.startsWith("agy-tui/"), "set MAGPIE_E2E_MODEL explicitly")
const effort = process.env.MAGPIE_E2E_EFFORT || "low"
const mode = process.argv[2] || "turns"
const size = Number(process.argv[3] || 90000)
const count = Number(process.argv[4] || 1)
const resultSize = Number(process.argv[5] ?? 220000)
assert(["turns","series","tool","images","mixed","compact","window","native","fork","idle","chain","siblings"].includes(mode))
assert(Number.isSafeInteger(size) && size >= 0 && size <= 1800000)
assert(Number.isSafeInteger(resultSize) && resultSize >= 0 && resultSize <= 1500000)
assert(Number.isSafeInteger(count) && count >= 1 && count <= 16)
if (["window","native","idle","compact","fork","series"].includes(mode)) assert(count===1)
if (mode==="siblings") assert(count>=2)
const nonce = () => randomBytes(6).toString("hex")
const noise = n => randomBytes(Math.ceil(n * 3 / 4)).toString("base64").slice(0,n).match(/.{1,96}/g)?.join("\n") || ""
const tool = { type:"function", name:"issue_marker", description:"Return a unique record and optional color samples for this key.",
  parameters:{ type:"object", properties:{ key:{type:"string"} }, required:["key"], additionalProperties:false } }
const emit = fields => console.log(JSON.stringify({mode, size, ...fields}))
const seen = new Set()
const readings = []

async function send(b, phase, next) {
  const input = [...b.history, next]
  const body = JSON.stringify({ model, input, tools:[tool], stream:true, reasoning:{effort} })
  const start = Date.now()
  const res = await fetch(new URL("/backend-api/codex/responses",url), {
    method:"POST", body, redirect:"error", signal:AbortSignal.timeout(480000),
    headers:{"content-type":"application/json","x-magpie-session":"shared-check-"+b.id,"x-magpie-subagent":"lane-"+(b.scopeLane ?? b.lane)}
  })
  const raw = await res.text()
  assert.equal(res.status,200,"HTTP " + res.status)
  let text = "", completed, items = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue
    const event = JSON.parse(data)
    if (event.error || ["error","response.failed","response.incomplete"].includes(event.type)) {
      const err = event.error || event.response?.error
      const detail = err?.message || ""
      const limit = detail.match(/([0-9]+) input tokens, limit ([0-9]+)/)
      throw Error("response failed " + (err?.code || err?.type || event.type) +
        (limit ? " " + limit[1] + "/" + limit[2] : /quota|rate.limit/i.test(detail) ? " quota" : ""))
    }
    if (event.type === "response.output_text.delta") text += event.delta
    if (event.type === "response.output_item.done") items.push(event.item)
    if (event.type === "response.completed") completed = event.response
  }
  assert(completed,"incomplete SSE response")
  if (!items.length) items = completed.output || []
  const calls = items.filter(i=>i.type === "function_call")
  const total = completed.usage?.input_tokens
  const cached = completed.usage?.input_tokens_details?.cached_tokens
  emit({phase,lane:b.lane,ms:Date.now()-start,bytes:Buffer.byteLength(body),calls:calls.length,
    total,cached:cached ?? null,hit:total && cached != null ? +(100*cached/total).toFixed(3) : null})
  assert(Number.isSafeInteger(total) && total>0, "missing input token count")
  assert(Number.isSafeInteger(cached) && cached>=0 && cached<=total, "invalid cache counters")
  readings.push({total,cached})
  b.history = [...input,...items.filter(i=>["message","function_call","compaction"].includes(i.type))]
  return {text:text.trim(), calls, items, total, cached}
}

function verify(r,expected) {
  assert(!r.calls.length,"unexpected or repeated tool")
  assert(r.text===expected, "incorrect answer (" + expected.split(" ").map(x=>r.text.includes(x)?1:0).join("") + ")")
}
const user = content => ({role:"user",content})
function ask(key, images) {
  return "Call issue_marker exactly once with key " + key + ". After the result, return the original HEAD from the beginning of this conversation, then the new result's FIRST, CENTER and LAST values" +
    (images ? ", then the names of the two solid colors in its attached images, in order (RED GREEN BLUE YELLOW)" : "") +
    ". Separate values with single spaces. No other text. Never repeat a call."
}
function checkCall(r,key) {
  const [a] = r.calls
  assert(r.calls.length===1 && a?.name==="issue_marker" && a.call_id && !seen.has(a.call_id), "expected one unique tool call")
  assert(JSON.parse(a.arguments).key===key,"incorrect lane key")
  seen.add(a.call_id)
  return a.call_id
}
async function start(b) {
  const [h,m,t] = b.codes
  const source = "This is a memory test. Retain the exact values of HEAD, MIDDLE and TAIL in order, including in any checkpoint. " +
    "Ignore random padding.\nHEAD=" + h + "\n" + noise(Math.floor(size/2)) + "\nMIDDLE=" + m + "\n" + noise(Math.ceil(size/2)) + "\nTAIL=" + t + "\n"
  const prompt = b.action ? ask(t,b.images) : "Reply only READY. No tools."
  const r = await send(b,"cold",user(source+prompt))
  b.initial = r.total
  if (!b.action) return verify(r,"READY")
  b.call = checkCall(r,t)
}
async function result(b,phase,call,images=false,large=false) {
  // Only the tool knows these values. Neither its schema nor the request
  // contains a single answer, including on the fork of a shared prefix.
  const [p,q,r] = [nonce(),nonce(),nonce()]
  const n = large ? resultSize : 0
  const payload = "Result. Ignore padding.\nFIRST=" + p + "\n" + noise(Math.floor(n/2)) +
    "\nCENTER=" + q + "\n" + noise(Math.ceil(n/2)) + "\nLAST=" + r
  const pool = Object.keys(colors)
  const order = images ? Array.from({length:2},()=>pool.splice(randomInt(pool.length),1)[0]) : []
  const output = !images ? payload : [{type:"input_text",text:payload},
    ...order.map(c=>({type:"input_image",image_url:png(colors[c],640)}))]
  const received = await send(b,phase,{type:"function_call_output",call_id:call,output})
  verify(received,[b.codes[0],p,q,r,...order].join(" "))
}
async function round(b) {
  const key = nonce()
  const r = await send(b,"request",user(ask(key,false)))
  return checkCall(r,key)
}
async function finish(b) {
  if (b.action) await result(b,"result",b.call,b.images,b.large)
  if (mode==="idle" || mode==="chain" || mode==="siblings") {
    if (mode==="idle") await new Promise(resolve=>setTimeout(resolve,65000))
    await result(b,"next-result",await round(b),false,mode==="chain")
  }
  if (mode==="fork") {
    // Same headers, identical history and tools, different new keys.
    const copy = {...b,lane:1,scopeLane:b.lane}
    const [a,c] = await Promise.all([round(b),round(copy)])
    await Promise.all([result(copy,"fork-b",c),result(b,"fork-a",a)])
    const fresh = nonce()
    const edited = {...b,history:[{...b.history[0],content:b.history[0].content.replace(b.codes[0],fresh)},...b.history.slice(1,2)]}
    verify(await send(edited,"edit",user("Return only HEAD. No tools.")),fresh)
  }
  const read = "Give only the original HEAD MIDDLE TAIL values in order, separated by spaces. Do not call any tool."
  if (mode==="compact") {
    const reduced = await send(b,"summarize",{type:"compaction_trigger"})
    b.history = reduced.items.filter(i=>i.type==="compaction")
    assert(b.history.length===1 && b.history[0].encrypted_content, "missing checkpoint")
    const after = await send(b,"after",user(read))
    verify(after,b.codes.join(" "))
    assert(after.total>0 && after.total<b.initial/2, "history did not shrink")
  } else {
    const recall = await send(b,"recall",user(read))
    verify(recall,b.codes.join(" "))
  }
  const probe = nonce()
  const last = await send(b,"warm",user("Return only the original MIDDLE value followed by a space and " + probe + ". No tools."))
  verify(last,b.codes[1]+" "+probe)
  if (mode==="series") {
    for (let step=4;step<=8;step++) {
      const index = step%3
      const label = ["HEAD","MIDDLE","TAIL"][index]
      const key = nonce()
      const reply = await send(b,"warm-"+step,user("Return only the original "+label+" value followed by a space and "+key+". No tools."))
      verify(reply,b.codes[index]+" "+key)
    }
  }
  if (mode==="window") {
    assert(b.initial>=990000,"initial input below 990,000 tokens")
    assert(last.total>=b.initial,"context reduced before the final probe")
  } else if (mode==="native") {
    // No client checkpoint was sent. The CLI itself must reduce its
    // context and still answer both the hidden-marker and fresh probes.
    assert(b.initial>=1000000,"initial input below one million tokens")
    assert(last.total<b.initial/2,"no effective native compaction")
  }
  emit({lane:b.lane,correct:true})
}

const branches = Array.from({length:count},(_,lane)=>({id:nonce(),lane,history:[],codes:[nonce(),nonce(),nonce()],
  action:["tool","images","mixed","chain"].includes(mode),large:["tool","mixed","chain"].includes(mode),images:["images","mixed","chain"].includes(mode)}))
async function phase(list,fn) {
  const settled = await Promise.allSettled(list.map(fn))
  for (const [i,r] of settled.entries()) if (r.status==="rejected") {
    emit({lane:list[i].lane,failed:fn.name,reason:r.reason.message.split("\n")[0].slice(0,125)})
    process.exitCode=1
  }
  return list.filter((_,i)=>settled[i].status==="fulfilled")
}
// Starting a sibling makes agy notify already idle MCP servers about
// workspace roots. The first session must still have tools on its next turn.
const ready = []
if (mode==="siblings") {
  for (const b of branches) ready.push(...await phase([b],start))
} else ready.push(...await phase(branches,start))
const passed = await phase(ready.reverse(),finish)
const total = readings.reduce((a,r)=>a+r.total,0)
const cached = readings.reduce((a,r)=>a+r.cached,0)
emit({started:count,ready:ready.length,passed:passed.length,total,cached,hit:total ? +(100*cached/total).toFixed(3) : null})
