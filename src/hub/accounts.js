import { spawn } from "node:child_process";
import { childEnv, findExecutable, resolveSpawn, runCommand } from "../process.js";
import { PROVIDERS } from "../providers.js";
import { current, withAccount, hasLocalAuth } from "./context.js";
import { providers } from "./store.js";

const statusArgs={codex:["login","status"],claude:["auth","status","--json"],antigravity:["--no-server","login","--status"]};
const loginArgs={codex:["login"],claude:["auth","login"],antigravity:["--no-server","login"],grok:["login"],muse:["login"]};
export const usable=status=>["ready","key-present","file-present"].includes(status);
export function adopt(hub) {
  for(const provider of providers) {
    if(!hub.list().some(a=>a.provider===provider && a.mode==="system"))
      hub.add({id:provider+"-local",provider,mode:"system"});
  }
  return hub.list();
}
export async function probe(hub,a,purpose="chat"){
  let status;
  try {
    status=await withAccount(hub,a,async()=>{
      const exe=PROVIDERS[a.provider].executable;
      if(a.mode==="key" && purpose==="image")return "key-present";
      if(!findExecutable(exe))return "cli-missing";
      if(a.mode==="key")return "key-present";
      const args=statusArgs[a.provider];
      if(!args)return hasLocalAuth(current().env,a.provider)?"file-present":"login-required";
      const run=await runCommand(exe,args,{cwd:hub.home,allowFailure:true,timeoutMs:25000,killTree:true});
      if(run.code!==0)return "login-required";
      if(a.provider==="claude" && JSON.parse(run.stdout).loggedIn!==true)return "login-required";
      if(a.provider==="codex" && /api key/i.test(run.stdout+run.stderr))return "api-login";
      return "ready";
    });
  } catch(e){status=e.message==="Missing API key reference"?"key-missing":"probe-error"}
  hub.recordProbe(a.id,status);
  return status;
}
export async function login(hub,a,device){
  if(a.mode==="key")throw Error("Set the referenced environment variable in the service environment");
  return withAccount(hub,a,()=>new Promise((resolve,reject)=>{
    const cmd=PROVIDERS[a.provider].executable;
    const args=[...loginArgs[a.provider]];
    if(device && ["codex","grok"].includes(a.provider))args.push("--device-auth");
    if(device && a.provider==="antigravity")args.push("--no-browser");
    const env=childEnv();
    if(!findExecutable(cmd,env))throw Error("Provider CLI missing");
    const launch=resolveSpawn(cmd,args,env);
    const child=spawn(launch.command,launch.args,{cwd:hub.home,env,stdio:"inherit",windowsVerbatimArguments:launch.verbatim});
    child.on("error",reject);
    child.on("close",code=>code===0?resolve():reject(Error("Login did not complete")));
  }));
}

// This exception is reserved for a preflight failure or an explicit rejection
// from a trusted API transport. Never infer non-submission from CLI text.
export class NotSubmitted extends Error {}
export async function route(hub,{provider,purpose="chat",account,signal,check=probe},execute){
  const reasons=[];
  for(const candidate of hub.candidates(provider,purpose,account)){
    signal?.throwIfAborted();
    const status=await check(hub,candidate,purpose);
    const a=hub.get(candidate.id);
    if(!a.enabled || !(usable(status) || (status==="api-login" && purpose==="chat"))){
      hub.event(a.id,purpose,"skipped");
      reasons.push(a.id+"="+(a.enabled?status:"disabled"));
      continue;
    }
    signal?.throwIfAborted();
    const at=Date.now();
    let result;
    try {result=await withAccount(hub,a,()=>execute(a))}
    catch(e){
      const skipped=e instanceof NotSubmitted;
      hub.event(a.id,purpose,skipped?"skipped":"error",Date.now()-at);
      if(!skipped) throw e;
      reasons.push(a.id+"=rejected");
      continue;
    }
    hub.event(a.id,purpose,result?.isError || result?.ok===false?"error":"ok",Date.now()-at);
    return result;
  }
  throw Error("No available "+provider+" account ("+reasons.join(", ")+")");
}
