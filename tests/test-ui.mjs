/** Integration smoke test: the real frontend script in a minimal DOM/audio simulation,
 *  making requests to a running test server. This is not a real-browser audio test.
 *  Run: node tests/test-ui.mjs http://127.0.0.1:8787
 */
import vm from "node:vm";
import fs from "node:fs";
import assert from "node:assert/strict";

const origin=process.argv[2]||"http://127.0.0.1:8787";
const code=fs.readFileSync(new URL("../public/app.js",import.meta.url),"utf8");
const clients=[];
const nap=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,label,timeout=6500){
  const end=Date.now()+timeout;
  do{if(check())return;await nap(50);}while(Date.now()<end);
  throw new Error("Timeout: "+label);
}
class Element{
  constructor(){this.listeners={};this.textContent="";this.hidden=false;this.disabled=false;this.value="";this.dataset={};this.classList={toggle(){}};}
  addEventListener(event,fn){this.listeners[event]=fn;}
  click(){return this.listeners.click?.();}
  focus(){} select(){}
}
function makeClient(hash=""){
  const els=new Map(), timers=new Set(), audio={starts:0,stops:0};
  const get=id=>{if(!els.has(id))els.set(id,new Element());return els.get(id);};
  get("volume").value="80";
  const delays=[0,5,10,15,20,30,45,60].map(delay=>{const el=delay===0?get("ring-now"):get("delay-"+delay);el.dataset.delay=String(delay);return el;});
  let halted=false;
  const timer=(fn,ms)=>{
    if(halted)return 0;
    const t=setTimeout(()=>{timers.delete(t);if(!halted)fn();},ms);timers.add(t);return t;
  };
  class FakeAudioContext{
    constructor(){this.state="suspended";this.destination={};}
    async resume(){this.state="running";}
    addEventListener(){}
    createGain(){return {gain:{value:0},connect(){}};}
    async decodeAudioData(){return {duration:100};}
    createBufferSource(){let running=false;return {connect(){},disconnect(){},start(){running=true;audio.starts++;},stop(){if(running){running=false;audio.stops++;}}};}
  }
  const doc={getElementById:get,querySelectorAll:()=>delays,body:new Element(),visibilityState:"visible",addEventListener(){}};
  const sandbox={document:doc,window:{AudioContext:FakeAudioContext,addEventListener(){}},navigator:{},location:{hash,pathname:"/",replace(){}},
                URLSearchParams,AbortController,fetch:(url,opts)=>fetch(new URL(url,origin),opts),
                setTimeout:timer,clearTimeout,console};
  vm.createContext(sandbox);
  vm.runInContext(code,sandbox);
  const c={get,audio,halt(){halted=true;for(const t of timers)clearTimeout(t);}};
  clients.push(c);
  return c;
}
let receiver;
try{
  receiver=makeClient();
  await receiver.get("prepare").click();
  assert.ok(receiver.get("pair-link").value.includes("#ovladac="),"Pair link");
  assert.ok(receiver.get("qr").src.startsWith("data:image/png;base64,"));
  const hash=new URL(receiver.get("pair-link").value).hash;
  const remote=makeClient(hash);
  await until(()=>!remote.get("ring-now").disabled&&remote.get("controller-connection").textContent==="Připojeno k počítači","pairing");
  await remote.get("ring-now").click();
  await until(()=>receiver.audio.starts===1,"immediate audio");
  await until(()=>!remote.get("stop").disabled,"stop available");
  await remote.get("stop").click();
  await until(()=>receiver.audio.stops===1,"stop playing audio");
  await until(()=>remote.get("controller-state").textContent==="Zastaveno","stop acknowledged");
  await remote.get("delay-5").click();
  assert.match(remote.get("controller-state").textContent,/Zazvoní za/);
  await remote.get("stop").click();
  await until(()=>remote.get("controller-state").textContent==="Zastaveno","cancel countdown");
  await nap(5200);
  assert.equal(receiver.audio.starts,1,"cancelled countdown must not ring");
  await remote.get("delay-5").click();
  remote.halt(); // Simulates the controller going away after scheduling.
  await until(()=>receiver.audio.starts===2,"server-side countdown without controller polling",7000);
  await receiver.get("local-stop").click();
  assert.equal(receiver.audio.stops,2);
  console.log("Frontend/API integration OK: pairing, immediate ring, stop, cancel, phone away.");
}catch(error){
  console.error(error);
  process.exitCode=1;
}finally{
  if(receiver)await receiver.get("end-session").click();
  for(const c of clients)c.halt();
}
