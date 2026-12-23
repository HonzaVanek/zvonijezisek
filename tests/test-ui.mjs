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
function makeClient(hash="",storage=new Map()){
  const els=new Map(), timers=new Set(), audio={starts:0,stops:0,automaticStops:0,durations:[],loops:[],assets:[]};
  const get=id=>{if(!els.has(id))els.set(id,new Element());return els.get(id);};
  get("volume").value="80";
  get("ring-duration").value="10";
  get("bell-choice").value="classic";
  const delays=[0,5,10,15,20,30,45,60].map(delay=>{const el=delay===0?get("ring-now"):get("delay-"+delay);el.dataset.delay=String(delay);return el;});
  let halted=false, failState=0;
  const docEvents=new Map(), windowEvents=new Map(), requests=[];
  const timer=(fn,ms)=>{
    if(halted)return 0;
    const t=setTimeout(()=>{timers.delete(t);if(!halted)fn();},ms);timers.add(t);return t;
  };
  class FakeAudioContext{
    constructor(){this.state="suspended";this.destination={};this.born=Date.now();}
    get currentTime(){return (Date.now()-this.born)/1000;}
    async resume(){this.state="running";}
    addEventListener(){}
    createGain(){return {gain:{value:0,setValueAtTime(){},linearRampToValueAtTime(){}},connect(){},disconnect(){}};}
    async decodeAudioData(){return {duration:4.8};}
    createBufferSource(){
      const ctx=this;
      let running=false,startTime=0,stopTimer=null;
      function finish(source,automatic){
        if(!running)return;
        running=false;audio.stops++;
        if(automatic)audio.automaticStops++;
        source.onended?.();
      }
      return {
        loop:false,connect(){},disconnect(){},
        start(when=ctx.currentTime){running=true;startTime=when;audio.starts++;audio.loops.push(this.loop);},
        stop(when){
          if(stopTimer!==null)clearTimeout(stopTimer);
          if(!running)return;
          if(when===undefined||when<=ctx.currentTime){finish(this,false);return;}
          audio.durations.push(when-startTime);
          stopTimer=timer(()=>finish(this,true), Math.max(0,(when-ctx.currentTime)*1000));
        }
      };
    }
  }
  const doc={getElementById:get,querySelectorAll:()=>delays,body:new Element(),visibilityState:"visible",addEventListener:(event,fn)=>docEvents.set(event,fn)};
  const sessionStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
  const sandbox={document:doc,window:{AudioContext:FakeAudioContext,addEventListener:(event,fn)=>windowEvents.set(event,fn)},navigator:{},location:{hash,pathname:"/",replace(){}},
                sessionStorage,URLSearchParams,AbortController,fetch:(url,opts)=>{
                  requests.push([url,opts?.method||"GET"]);
                  if(url.includes("/assets/bells/"))audio.assets.push(url);
                  if(url.endsWith("/state")&&failState>0){failState--;return Promise.resolve(new Response("<html>offline proxy</html>",{status:404}));}
                  return fetch(new URL(url,origin),opts);
                },setTimeout:timer,clearTimeout,console};
  vm.createContext(sandbox);
  vm.runInContext(code,sandbox);
  const c={get,audio,storage,requests,emit(event,data={}){return windowEvents.get(event)?.(data);},
    visible(value){doc.visibilityState=value;return docEvents.get("visibilitychange")?.();},
    proxy404(){failState++;},halt(){halted=true;for(const t of timers)clearTimeout(t);}};
  clients.push(c);
  return c;
}
let receiver;
try{
  receiver=makeClient();
  await receiver.get("prepare").click();
  assert.ok(receiver.get("pair-link").value.includes("#ovladac="),"Pair link");
  assert.ok(receiver.get("qr").src.startsWith("data:image/png;base64,"));
  assert.ok(receiver.audio.assets.includes("/assets/bells/classic.mp3"));
  for (const name of ["silver", "christmas", "small", "traditional"]) {
    receiver.get("bell-choice").value=name;
    await receiver.get("bell-choice").listeners.change();
    assert.ok(receiver.audio.assets.includes("/assets/bells/"+name+".mp3"));
    assert.equal(receiver.get("bell-choice").value,name);
    assert.equal(receiver.get("sound-status").textContent,"");
  }
  receiver.get("audio-file").files=[{name:"own.wav",size:5,arrayBuffer:async()=>new ArrayBuffer(5)}];
  await receiver.get("audio-file").listeners.change();
  assert.equal(receiver.get("bell-choice").value,"custom");
  assert.equal(receiver.get("file-name").textContent,"own.wav");
  receiver.get("bell-choice").value="classic";
  await receiver.get("bell-choice").listeners.change();
  assert.equal(receiver.get("file-name").hidden,true);
  const link=receiver.get("pair-link").value;
  const hash=new URL(link).hash;
  let remote=makeClient(hash);
  await until(()=>!remote.get("ring-now").disabled&&remote.get("controller-connection").textContent==="Připojeno k počítači","pairing");
  // Receiver reload/pagehide must not delete the live pairing.
  receiver.get("bell-choice").value="silver";
  await receiver.get("bell-choice").listeners.change();
  receiver.get("volume").value="65";
  receiver.get("volume").listeners.input();
  receiver.emit("pagehide",{persisted:false});
  assert.equal(receiver.requests.some(([url,method])=>method==="DELETE"),false,"pagehide must not delete pairing");
  const storage=receiver.storage;
  receiver.halt();
  receiver=makeClient("",storage);
  await until(()=>receiver.get("pair-link").value===link&&receiver.get("receiver-connection").textContent==="Zvuk připraven","restore receiver");
  assert.equal(receiver.get("bell-choice").value,"silver");
  assert.equal(receiver.get("volume").value,"65");
  assert.ok(receiver.audio.assets.includes("/assets/bells/silver.mp3"));
  // Wrong proxy response is temporary, not proof of an expired room.
  remote.proxy404();
  remote.emit("online");
  await until(()=>remote.get("controller-connection").textContent==="Bez spojení se serverem","transient proxy 404");
  assert.equal(remote.get("invalid").hidden,true);
  remote.visible("hidden");
  remote.visible("visible");
  await until(()=>remote.get("controller-connection").textContent==="Připojeno k počítači"&&!remote.get("ring-now").disabled,"resume after network change");
  remote.halt();
  remote=makeClient(hash); // Mobile tab discarded/reopened using original QR URL.
  await until(()=>remote.get("controller-connection").textContent==="Připojeno k počítači"&&!remote.get("ring-now").disabled,"reopen original mobile link");
  await remote.get("ring-now").click();
  await until(()=>receiver.audio.starts===1,"immediate audio");
  assert.equal(receiver.audio.loops[0],true);
  assert.ok(Math.abs(receiver.audio.durations[0]-10)<.01,"Default duration 10 seconds");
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
  receiver.get("ring-duration").value="5";
  receiver.get("ring-duration").listeners.change();
  assert.match(receiver.get("test-sound").textContent,/5 s/);
  await remote.get("delay-5").click();
  remote.halt(); // Simulates the controller going away after scheduling.
  await until(()=>receiver.audio.starts===2,"server-side countdown without controller polling",7000);
  assert.equal(receiver.audio.loops[1],true);
  assert.ok(Math.abs(receiver.audio.durations[1]-5)<.01,"Selected duration 5 seconds");
  await until(()=>receiver.audio.automaticStops===1,"automatic stop after selected duration",6500);
  assert.equal(receiver.audio.stops,2);
  await receiver.get("end-session").click();
  assert.equal(receiver.storage.size,0,"end clears stored receiver");
  const expired=makeClient(hash);
  await until(()=>!expired.get("invalid").hidden,"explicit end invalidates mobile");
  receiver=null;
  console.log("Frontend/API integration OK: pairing survives reload, restored preset/settings, transient 404, mobile resume/reopen, ring, STOP, cancel, loop, automatic stop and explicit end.");
}catch(error){
  console.error(error);
  process.exitCode=1;
}finally{
  if(receiver)await receiver.get("end-session").click();
  for(const c of clients)c.halt();
}
