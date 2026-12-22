import { accountId } from "./store.js";
import { normalizeProvider, resolveSessionName, validateSessionName } from "../core.js";
import { withAccount, withHub } from "./context.js";
import { route } from "./accounts.js";
import { pin,pinned,serialized,unpin } from "./locks.js";
import { scopedInput } from "./paths.js";

const direct = new Set(["llm_list_providers","llm_requests","llm_write_input","llm_video_status","analysis_status","image_status","hub_accounts"]);
const media={
  llm_muse_video:["muse","video"],llm_grok_video:["grok","video"],llm_x_search:["grok","search"],
  video_understand:["codex","analysis"],image_generate:["codex","image"],image_edit:["codex","image"]
};
export function managedSchema(name,spec){
  if(direct.has(name))return spec;
  return {...spec,inputSchema:{...spec.inputSchema,account:accountId.optional().describe("Pin one account ID. Omitting it uses the configured route.")}};
}
export async function dispatch(hub,name,input,extra,handler,http=false){
  const args=scopedInput(hub,input,http);
  const call=()=>handler(args,extra);
  if(direct.has(name))return withHub(hub,call);
  const [provider,purpose]=media[name]||[normalizeProvider(args.provider),"chat"];
  const signal=extra?.signal;
  async function invoke(account,session){
    return route(hub,{provider,purpose,account,signal},async a=>{
      if(session)pin(hub,provider,session,a.id);
      const body=await call();
      return {...body,accountId:body.accountId??a.id};
    });
  }
  if(!name.startsWith("llm_tmux_"))return invoke(args.account);
  const session=resolveSessionName(provider,args.sessionName);
  validateSessionName(session);
  const bound=pinned(hub,provider,session);
  if(bound && args.account && bound!==args.account)throw Error("Session is pinned to a different account");
  if(["llm_tmux_start","llm_tmux_send","llm_tmux_ask"].includes(name)){
    // Existing sessions never fall through to a fresh account after an error.
    return invoke(bound||args.account,session);
  }
  const id=bound||args.account;
  if(!id)throw Error("No managed session with this name. Start the session first.");
  const a=hub.get(id);
  if(a.provider!==provider)throw Error("Wrong account provider");
  if(!a.enabled && name!=="llm_tmux_kill")throw Error("Account is disabled");
  const inspect=()=>withAccount(hub,a,async()=>{
    const body=await call();
    if(name==="llm_tmux_kill" && body.killed)unpin(hub,provider,session,id);
    return {...body,accountId:id};
  });
  return name==="llm_tmux_kill"?serialized(hub,"kill:"+provider+":"+session,signal,inspect):inspect();
}
