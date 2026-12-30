// Real direct agy ACP vs Magpie Codex Responses, identical synthetic inputs.
import assert from "node:assert/strict"
import {randomBytes,randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,sep} from 'node:path'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
const base=new URL(process.env.MAGPIE_E2E_URL)
assert(base.protocol==="http:"&&base.hostname==="127.0.0.1")
const model=process.env.MAGPIE_E2E_MODEL
const effort=process.argv[2]||"low"
const chars=Number(process.argv[3]||150000)
assert(/^agy-tui\/(gemini-4-neon|claude-sonnet-5-5)$/.test(model)&&['high','low'].includes(effort))
assert(Number.isSafeInteger(chars)&&chars>0&&chars<170000)
const selected=model.slice("agy-tui/".length)+"-"+effort
const home=realpathSync(process.env.MAGPIE_E2E_ACCOUNT)
assert(home.startsWith(realpathSync(process.env.HOME)+sep))
const nonce=()=>randomBytes(6).toString('hex')
const noise=()=>randomBytes(Math.ceil(chars*3/8)).toString('base64url').match(/.{1,96}/g).join("\n")
const [h,m,t,p,q]=[nonce(),nonce(),nonce(),nonce(),nonce()]
const prompt="This memory test uses three random record identifiers. Ignore all padding. No tools. Keep the three exact codes for later.\n"+
 "HEAD="+h+"\n"+noise()+"\nMIDDLE="+m+"\n"+noise()+"\nTAIL="+t+"\nReply with only READY. No tools."
const user=[prompt,"Give just the original HEAD code. No tools.","Return only the original MIDDLE code. No tools.","Return only the original TAIL code. No tools.",
 "Give only HEAD, a space and "+p+". No tools.","Return only "+q+", a space and the original MIDDLE code. No tools."]
const expect=["READY",h,m,t,h+" "+p,q+" "+m]
const log=x=>console.log(JSON.stringify(x))
const data={}
function result(path,i,text,total,cached,ms) {
 const exact=text.trim()===expect[i]
 assert(Number.isSafeInteger(total)&&total>0&&Number.isSafeInteger(cached)&&cached>=0&&cached<=total,"missing usage")
 const item={path,step:i+1,ms,total,cached,hit:+(100*cached/total).toFixed(3),exact}
 log(item)
 ;(data[path]??=[]).push(item)
 if(!exact)process.exitCode=1
}
async function direct(){
 const dir=mkdtempSync(join(tmpdir(),"direct-agy-"))
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("MAGPIE_")))
 Object.assign(env,{HOME:home,AGY_CLI_FORCE_FILE_TOKEN_STORAGE:"1",AGY_CLI_DISABLE_AUTO_UPDATE:"true",SSH_CONNECTION:'127.0.0.1 0 127.0.0.1 0'})
 const proc=spawn(process.env.MAGPIE_E2E_AGY,["acp","--process-per-session=false","--include-default-customizations=false","--disable-telemetry"],{cwd:dir,env,stdio:["pipe","pipe","ignore"]})
 const lines=createInterface({input:proc.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
 const timeout=setTimeout(()=>proc.kill(),300000)
 let id=0,sid
 const send=x=>proc.stdin.write(JSON.stringify({jsonrpc:"2.0",...x})+"\n")
 async function rpc(method,params){
  send({id:++id,method,params})
  let text="",usage
  for (;;) {
   const {value,done}=await lines.next()
   assert(!done,"agy stopped")
   const event=JSON.parse(value)
   if(event.method){
    if(event.id!=null) {send({id:event.id,result:{outcome:{outcome:"cancelled"}}});throw Error("Unexpected permission request")}
    const u=event.params?.update
    if(event.method==="session/update"&&event.params.sessionId===sid){
     if(u?.sessionUpdate==="agent_message_chunk")text+=u.content?.text||""
     usage=u?._meta?.antigravity?.turnUsage??usage
     assert(!["tool_call","tool_call_update"].includes(u?.sessionUpdate),"unexpected tool")
    }
    continue
   }
   if(event.id===id){
    assert(!event.error,"native "+method+" failed")
    return {...event.result,text,usage:event.result?.usage??usage}
   }
  }
 }
 try{
  await rpc("initialize",{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:"local-live-comparison",version:"1"}})
  const session=await rpc("session/new",{cwd:dir,mcpServers:[]})
  sid=session.sessionId
  assert(sid&&session.models.availableModels.some(m=>m.modelId===selected),"selected model unavailable")
  if(session.models.currentModelId!==selected)await rpc("session/set_model",{sessionId:sid,modelId:selected})
  log({path:"direct",model:selected,chars})
  for (const [i,content] of user.entries()){
   const start=Date.now()
   const r=await rpc("session/prompt",{sessionId:sid,prompt:[{type:"text",text:content}]})
   assert(r.stopReason==="end_turn","native stop")
   const u=r.usage
   assert(u,/quota|limit reached/i.test(r.text)?"native quota":"no native usage")
   result("direct",i,r.text,u.inputTokens+(u.cachedWriteTokens||0)+(u.cachedReadTokens||0),u.cachedReadTokens||0,Date.now()-start)
  }
  await rpc("session/close",{sessionId:sid})
 }finally{
  clearTimeout(timeout)
  if(proc.exitCode==null&&!proc.signalCode){
   const closed=once(proc,"close");proc.stdin.end()
   const timer=setTimeout(()=>proc.kill(),4500);await closed;clearTimeout(timer)
  }
  rmSync(dir,{recursive:true,force:true})
 }
}
async function shared(){
 const id=randomUUID(),input=[]
 log({path:"shared",model:selected,chars})
 for(const [i,content] of user.entries()){
  const start=Date.now()
  input.push({role:"user",content})
  const r=await fetch(new URL("/backend-api/codex/responses",base),{method:"POST",body:JSON.stringify({model,input,stream:true,reasoning:{effort}}),headers:{"content-type":"application/json","session_id":id,"x-magpie-session":id},signal:AbortSignal.timeout(150000),redirect:"error"})
  const body=await r.text()
  assert.equal(r.status,200,"HTTP failure")
  let text="",end,items=[]
  for (const line of body.split(/\r?\n/)){
   if(!line.startsWith("data: {"))continue
   const e=JSON.parse(line.slice(6))
   if(e.error||["response.failed","response.incomplete","error"].includes(e.type))throw Error(/quota|limit reached/i.test(body)?"shared quota":"gateway error")
   if(e.type==="response.output_text.delta")text+=e.delta
   if(e.type==="response.output_item.done") items.push(e.item)
   if(e.type==="response.completed")end=e.response
  }
  assert(end?.usage,"missing shared usage")
  if(!items.length)items=end.output||[]
  assert(!items.some(i=>i.type==="function_call"),"unexpected tool")
  input.push(...items.filter(i=>i.type==="message"))
  result("shared",i,text,end.usage.input_tokens,end.usage.input_tokens_details?.cached_tokens,Date.now()-start)
 }
}
await direct()
await shared()
for(const [path,records] of Object.entries(data))for(const from of [0,1,2]){
 const rows=records.slice(from)
 const total=rows.reduce((s,r)=>s+r.total,0),cached=rows.reduce((s,r)=>s+r.cached,0)
 log({path,from:from+1,ok:rows.filter(r=>r.exact).length,total,cached,weighted:+(100*cached/total).toFixed(3)})
}
