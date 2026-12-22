import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import path from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { privateDir } from "./store.js";

const active=new AsyncLocalStorage();
export const current=()=>active.getStore();
const safe=/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|TERM|COLORTERM|NO_COLOR|USER|USERNAME|LOGNAME|SHELL|DISPLAY|WAYLAND_DISPLAY|SYSTEMDRIVE|TZ|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
export const keyNames={codex:"CODEX_API_KEY",claude:"ANTHROPIC_API_KEY",grok:"XAI_API_KEY",muse:"META_API_KEY"};

export function environment(hub,a,source=process.env) {
  const isolated=a.mode!=="system";
  const home=isolated?privateDir(path.join(hub.profiles,a.id)):homedir();
  const env=Object.fromEntries(Object.entries(source).filter(([k,v])=>safe.test(k)&&v!==undefined));
  const local=isolated?path.join(home,"AppData","Local"):source.LOCALAPPDATA;
  const tmp=isolated?privateDir(path.join(home,"tmp")):source.TEMP||source.TMPDIR||"/tmp";
  Object.assign(env,{HOME:home,USERPROFILE:home,XDG_CONFIG_HOME:path.join(home,".config"),
    XDG_DATA_HOME:path.join(home,".local","share"),XDG_STATE_HOME:path.join(home,".local","state"),
    XDG_CACHE_HOME:path.join(home,".cache"),TMP:tmp,TEMP:tmp,TMPDIR:tmp});
  if(process.platform==="win32"){
    env.APPDATA=isolated?path.join(home,"AppData","Roaming"):source.APPDATA;
    env.LOCALAPPDATA=local;
    env.HOMEDRIVE=path.parse(home).root.slice(0,2);
    env.HOMEPATH=home.slice(2);
    if(isolated){privateDir(env.APPDATA);privateDir(local)}
  }
  switch(a.provider){
    case "codex":
      env.CODEX_HOME=path.join(home,".codex");
      if(isolated){
        privateDir(env.CODEX_HOME);
        const file=path.join(env.CODEX_HOME,"config.toml");
        try {writeFileSync(file,'cli_auth_credentials_store = "file"\n',{flag:"wx",mode:0o600})}
        catch(e){if(e.code!=="EEXIST")throw e}
      }
      break;
    case "claude":env.CLAUDE_CONFIG_DIR=path.join(home,".claude");break;
    case "grok":env.GROK_HOME=path.join(home,".grok");break;
    case "muse":env.MUSE_AUTH_PATH=path.join(env.XDG_CONFIG_HOME,"muse","auth.json");break;
  }
  if(a.mode==="key"){
    const value=source[a.keyRef];
    if(!value?.trim()) throw Error("Missing API key reference");
    env[keyNames[a.provider]]=value.trim();
  }
  return env;
}

export function hasLocalAuth(env,provider){
  const file=provider==="grok"?path.join(env.GROK_HOME,"auth.json"):env.MUSE_AUTH_PATH;
  return !!file && existsSync(file);
}

export function withAccount(hub,a,fn){
  return active.run({hub,account:a,env:environment(hub,a)},fn);
}
