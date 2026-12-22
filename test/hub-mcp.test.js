import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hub } from "../src/hub/store.js";
import { createServer } from "../src/server.js";
import { listen,serviceToken } from "../src/hub/web.js";
import { httpHandler } from "../src/hub/mcp.js";
import { dispatch } from "../src/hub/dispatch.js";
import { current } from "../src/hub/context.js";
import { pin, pinned,acquire } from "../src/hub/locks.js";
import { allowedPath } from "../src/hub/paths.js";

async function setup(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"hub-mcp-"));
  const h=new Hub(dir);t.after(async()=>{h.close();await fs.rm(dir,{recursive:true,force:true})});
  return h;
}
test("all 17 router tools exposed on managed MCP, custom command and stateDir blocked",async t=>{
  const h=await setup(t);
  const legacy=createServer(),managed=createServer(h);
  const [l,r]=InMemoryTransport.createLinkedPair();
  const c=new Client({name:"test",version:"1"});
  await managed.connect(r);await c.connect(l);
  t.after(async()=>{await c.close();await managed.close();await legacy.close()});
  const {tools}=await c.listTools();
  const names=tools.map(x=>x.name);
  const old=Object.keys(legacy._registeredTools);
  assert.equal(old.length,17);
  for(const name of old)assert.ok(names.includes(name));
  const muse=tools.find(x=>x.name==="llm_muse_video");
  for(const key of ["account","referenceImages","previous_video"])assert.ok(muse.inputSchema.properties[key]);
  assert.match(muse.description,/State at about 5 seconds/);
  for(const args of [{command:"bogus"},{stateDir:os.tmpdir()}]){
    const out=await c.callTool({name:"llm_tmux_start",arguments:{provider:"muse",...args}});
    assert.equal(out.isError,true);assert.match(out.content[0].text,/disabled|fixed state/);
  }
});
test("authenticated stateless MCP works through the SDK and cannot use admin credentials",async t=>{
  const h=await setup(t);
  const server=await listen(h,0,{mcp:httpHandler(h)});
  const url=new URL("http://127.0.0.1:"+server.address().port+"/mcp");
  t.after(()=>server.close());
  const admin=await fetch(url,{method:"POST",headers:{authorization:"Bearer "+serviceToken(h)},body:"{}"});
  assert.equal(admin.status,401);
  const c=new Client({name:"web-test",version:"1"});
  await c.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:"Bearer "+serviceToken(h,"mcp")}}}));
  t.after(async()=>{await c.close()});
  assert.ok((await c.listTools()).tools.length>=18);
  const result=await c.callTool({name:"hub_accounts",arguments:{}});
  assert.deepEqual(JSON.parse(result.content[0].text).accounts,[]);
});
test("tmux pins persist after reordering, cross-process leases exclude duplicate workers",async t=>{
  const h=await setup(t);
  for(const id of ["one","two"])h.add({provider:"muse",id});
  pin(h,"muse","ask","two");
  h.update("one",{priority:0});
  const second=new Hub(h.home);try {
  const unlock=acquire(h,"key");assert.equal(acquire(second,"key"),null);unlock();
  const next=acquire(second,"key");assert.equal(typeof next,"function");next();
  const args={provider:"muse",sessionName:"ask"};
  assert.equal((await dispatch(second,"llm_tmux_status",args,{},()=>({id:current().account.id}))).id,"two");
  await assert.rejects(dispatch(h,"llm_tmux_status",{...args,account:"one"},{},()=>assert.fail()),/pinned/);
  await dispatch(h,"llm_tmux_kill",args,{},()=>({killed:true}));
  assert.equal(pinned(h,"muse","ask"),undefined);
  } finally {second.close()}
});
test("workspace policy rejects canonical escapes and access to account state",async t=>{
  const h=await setup(t);const exchange=path.join(h.home,"exchange");
  await fs.mkdir(exchange);
  const input=path.join(exchange,"sample.mp4");await fs.writeFile(input,"fixture");
  assert.equal(allowedPath(h,input,true),input);
  assert.throws(()=>allowedPath(h,path.join(h.home,"hub.sqlite"),true));
  const alias=path.join(exchange,"alias");
  await fs.symlink(h.home,alias,process.platform==="win32"?"junction":"dir");
  assert.throws(()=>allowedPath(h,path.join(alias,"hub.sqlite"),true));
});

test("managed paid video replay requires no enabled account and does not submit twice",async t=>{
  const h=await setup(t);
  const a=h.add({id:"m1",provider:"muse"});
  const {withAccount}=await import("../src/hub/context.js");
  const {generateMuseVideo}=await import("../src/muse-video.js");
  const options={stateDir:h.state,prompt:"quiet river",idempotencyKey:"river-v1"};
  let calls=0;
  await assert.rejects(withAccount(h,a,()=>generateMuseVideo(options,async()=>{calls++;throw Error("lost result")})));
  h.update(a.id,{enabled:false});
  const replay=await dispatch(h,"llm_muse_video",options,{},args=>generateMuseVideo(args,()=>assert.fail()));
  assert.equal(replay.accountId,"m1");assert.equal(replay.reused,true);assert.equal(replay.status,"unknown");
  assert.equal(calls,1);
  await assert.rejects(dispatch(h,"llm_muse_video",{...options,prompt:"different"}, {},args=>generateMuseVideo(args,()=>assert.fail())),/different video/);
});
