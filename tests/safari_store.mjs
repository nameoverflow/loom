// Run an isolated origin on loopback. Only test outcomes return to the harness.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
const session = randomUUID();
const assets = new Map([
  ...(await Promise.all(
    ["js_bridge.mjs"].map(async (name) => [
      "/" + name,
      { type: "text/javascript", body: await readFile(new URL("../ui/web/" + name, import.meta.url)) },
    ]),
  )),
  ...(await Promise.all(
    [["loom_ui.mjs", "text/javascript"], ["loom_ui.wasm", "application/wasm"]].map(async ([name, type]) => [
      "/" + name,
      { type, body: await readFile(new URL("../ui/build/web/" + name, import.meta.url)) },
    ]),
  )),
]);
const page =
  '<!doctype html><meta charset="utf-8"><title>Loom · 本机配对存储测试</title><p>正在检查此浏览器的设备密钥存储…</p><script type=module>' +
  String.raw`
import { loadLoomWeb } from "/js_bridge.mjs"
const { storedKeys, sign, verify, sealBox, openBox } = await loadLoomWeb()
let phase="open"
function done(ok,e){
 indexedDB.deleteDatabase("probe")
 document.querySelector("p").textContent=ok?"Loom 测试通过，临时密钥已清除。可以关闭此页。":"此浏览器无法保存设备密钥。"
 fetch(location.pathname+(ok?"/ok":"/failed/"+phase+"/"+(e?.name||"assert")),{method:"POST"})
}
try{
 const db=await new Promise((resolve,reject)=>{
  const r=indexedDB.open("probe",1)
  r.onupgradeneeded=()=>r.result.createObjectStore("keys")
  r.onerror=()=>reject(r.error)
  r.onsuccess=()=>resolve(r.result)
 })
 if(!location.hash){
   phase="keygen";const keys=await storedKeys();phase="write"
   await new Promise((resolve,reject)=>{
    const tx=db.transaction("keys","readwrite")
    tx.onabort=()=>reject(tx.error)
    tx.oncomplete=()=>resolve()
    tx.objectStore("keys").put(keys,1)
   })
   db.close()
   location.hash="verify"
   location.reload()
 }else{
   phase="read";const k=await new Promise((resolve,reject)=>{
    const r=db.transaction("keys").objectStore("keys").get(1)
    r.onerror=()=>reject(r.error)
    r.onsuccess=()=>resolve(r.result)
   })
   db.close()
   if(!k)throw Error();phase="verify";await verify(k.ed,"test",await sign(k,"test",{v:1}))
   phase="encrypt";const {enc,ct}=await sealBox(k.x,"test","",new Uint8Array([1,2]))
   phase="decrypt";const plain=await openBox(k,"test","",enc,ct)
   done(!k.signing.extractable&&!k.decrypt.extractable&&plain.join()==="1,2")
 }
}catch(e){
 if(e.code==="PLATFORM"&&phase==="keygen"){
  indexedDB.deleteDatabase("probe")
  document.querySelector("p").textContent=e.message
  fetch(location.pathname+"/blocked",{method:"POST"})
 }else done(false,e)
}
</script>`;
const server = createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (assets.has(path)) {
    const item = assets.get(path);
    return res.writeHead(200, { "Content-Type": item.type }).end(item.body);
  }
  if (req.url === "/" + session) return res.writeHead(200, { "Content-Type": "text/html" }).end(page);
  if (req.method === "POST" && req.url.startsWith("/" + session + "/")) {
    const blocked = req.url.endsWith("/blocked");
    process.exitCode = req.url.endsWith("/ok") || (blocked && !process.env.REQUIRE_SAFARI_PAIRING) ? 0 : 1;
    console.log(
      blocked
        ? "Safari PLATFORM: refused before device enrollment"
        : process.exitCode
          ? "Safari failed " + req.url.split("/").slice(3).join(" ")
          : "Safari passed non-exportable Ed25519 / X25519 reload and operations",
    );
    clearTimeout(timeout);
    res.end();
    server.close();
    return;
  }
  res.writeHead(404).end();
}).listen(0, "127.0.0.1");
await once(server, "listening");
const timeout = setTimeout(() => {
  process.exitCode = 1;
  console.error("Safari timeout");
  server.close();
}, 30000);
execFileSync("open", ["-g", "-a", "Safari", "http://127.0.0.1:" + server.address().port + "/" + session]);
