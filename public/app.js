"use strict";
const $ = id => document.getElementById(id);
const viewIds = ["home","receiver","controller","invalid"];
const wait = (ms, fn) => setTimeout(fn, ms);
let mode = "home", room = null, receiverToken = null, controllerToken = null, ended = false;
let context = null, buffer = null, gain = null, activeSound = null, activeRemoteSeq = null, activeVoice = null, wakeLock = null;
const PRESETS = {classic:"Klasický ruční zvoneček", silver:"Jemný zvoneček", christmas:"Vánoční zvoneček", small:"Malý zvoneček", traditional:"Tradiční ruční zvonek"};
const DURATION_VALUES = [5,10,15,20,30,45,60];
const presetCache = new Map();
let selectedSound = "classic", customBuffer = null, customFileName = "", soundRevision = 0, loadingSound = false;
let ackSeq = -1, ackStatus = "", lastHandled = -1, receiverBusy = false, receiverTimer = null;
const RECEIVER_STORAGE_KEY = "zvonijezisek.receiver.v1";
let receiverDetails = null;
let commandBusy = false, stopping = false, ringRequest = null, ctrlRevision = 0, ctrlConnected = false;
let ctrlPolling = false, ctrlTimer = null;
const delayButtons = [...document.querySelectorAll("[data-delay]")];

class ApiError extends Error {
  constructor(status, message){super(message);this.status=status;}
}
async function request(path, {method = "GET", data, token} = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(()=>controller.abort(), 4000);
  const headers = {};
  if(token) headers.Authorization = "Bearer " + token;
  const opts = {method, headers, cache:"no-store", signal:controller.signal};
  if(data !== undefined){headers["Content-Type"]="application/json";opts.body=JSON.stringify(data);}
  try{
    const res = await fetch(path, opts);
    let parsed;
    try{parsed=await res.json();}catch(e){parsed={};}
    if(!res.ok) throw new ApiError(res.status, typeof parsed.detail === "string" ? parsed.detail : "Pokyn se nepodařilo odeslat.");
    return parsed;
  }finally{clearTimeout(timeout);}
}
function endpoint(path=""){return "/api/rooms/"+encodeURIComponent(room)+path;}
function show(id){
  mode=id;
  for(const name of viewIds) $(name).hidden=name!==id;
  document.body.classList.toggle("controller-mode",id==="controller");
}
function setDot(el,state){el.classList.toggle("online",state==="online");el.classList.toggle("offline",state==="offline");}
function statusLabel(s){
  const words={
    idle:"Připraven k zazvonění", triggering:"Zvoním…", playing:"Zvonek hraje",
    done:"Zazvoněno", stopping:"Zastavuji…", stopped:"Zastaveno",
    error:"Zvuk se nepodařilo přehrát", missed:"Zvonek nebyl spuštěn. Zkus to znovu."
  };
  return s.status==="scheduled" ? "Zazvoní za "+Math.max(1,Math.ceil(s.remaining_ms/1000))+" s" : (words[s.status] || "Připraveno");
}
function roomGone(error){
  // A captive portal or reverse proxy can return an unrelated HTML 404.
  return error instanceof ApiError && error.status===404 && error.message==="Relace neexistuje nebo vypršela.";
}
function clearReceiver(){
  try{sessionStorage.removeItem(RECEIVER_STORAGE_KEY);}catch(e){}
}
function rememberReceiver(){
  if(!receiverDetails||ended||mode!=="receiver")return;
  try{
    sessionStorage.setItem(RECEIVER_STORAGE_KEY,JSON.stringify({
      ...receiverDetails,sound:selectedSound,duration:ringDuration(),volume:Number($("volume").value)
    }));
  }catch(e){/* Storage may be disabled; normal live session still works. */}
}
function sessionExpired(){
  if(mode==="receiver")clearReceiver();
  ended=true;
  stopAudio();
  if(wakeLock)wakeLock.release().catch(()=>{});
  show("invalid");
}

// Receiver. Sound decoding and playback never upload user audio to the server.
function initSound(){
  if(!context){
    const AudioCtor=window.AudioContext||window.webkitAudioContext;
    if(!AudioCtor)throw new Error("Tento prohlížeč nepodporuje zvuk.");
    context=new AudioCtor();
    gain=context.createGain();
    gain.gain.value=Number($("volume").value)/100;
    gain.connect(context.destination);
    context.addEventListener("statechange",()=>{
      $("unlock").hidden=context.state==="running";
    });
  }
}
async function enableSound(){
  initSound();
  await context.resume();
  if(context.state!=="running")throw new Error("Zvuk není povolen. Zkus znovu kliknout.");
}
async function presetBuffer(name){
  if(!Object.prototype.hasOwnProperty.call(PRESETS,name))throw new Error("Neznámý zvuk.");
  if(presetCache.has(name))return presetCache.get(name);
  const response=await fetch("/assets/bells/"+name+".mp3",{cache:"no-store"});
  if(!response.ok)throw new Error("Zvuk není dostupný.");
  const decoded=await context.decodeAudioData(await response.arrayBuffer());
  presetCache.set(name,decoded);
  return decoded;
}
function ringDuration(){
  const value=Number($("ring-duration").value);
  return DURATION_VALUES.includes(value)?value:10;
}
function updateTestLabel(){
  $("test-sound").textContent="Vyzkoušet zvonění ("+ringDuration()+" s)";
  $("test-sound").disabled=loadingSound||!buffer;
}
function beginSoundChange(){
  loadingSound=true;
  updateTestLabel();
  $("sound-status").textContent="Načítám zvuk…";
  return ++soundRevision;
}
function finishSoundChange(revision){
  if(revision!==soundRevision)return;
  loadingSound=false;
  $("bell-choice").value=selectedSound;
  updateTestLabel();
}
function selectBuffer(name,next){
  stopAudio();
  buffer=next;
  selectedSound=name;
  $("bell-choice").value=name;
  $("file-name").hidden=name!=="custom";
  if(name==="custom")$("file-name").textContent=customFileName;
  $("sound-status").textContent="";
  rememberReceiver();
}
async function keepScreenAwake(){
  try{
    if(navigator.wakeLock && document.visibilityState==="visible" && (!wakeLock || wakeLock.released))
      wakeLock=await navigator.wakeLock.request("screen");
  }catch(e){/* Optional: explicit on-screen instructions remain. */}
}
function stopAudio(){
  const old=activeSound, remote=activeRemoteSeq, voice=activeVoice;
  activeSound=null;activeRemoteSeq=null;activeVoice=null;
  if(remote!==null&&ackSeq===remote&&ackStatus==="playing")ackStatus="done";
  if(old){try{old.stop();}catch(e){}try{old.disconnect();}catch(e){}}
  if(voice){try{voice.disconnect();}catch(e){}}
}
function playAudio(remoteSeq=null){
  if(!context||context.state!=="running"||!buffer||!gain||loadingSound)throw new Error("Zvuk na počítači není připravený.");
  stopAudio();
  const duration=ringDuration();
  const source=context.createBufferSource();
  const voice=context.createGain();
  const start=context.currentTime;
  const end=start+duration;
  source.buffer=buffer;
  source.loop=true;
  source.connect(voice);
  voice.connect(gain);
  // A short fade removes abrupt clicks at the beginning and the automatic end.
  voice.gain.setValueAtTime(0,start);
  voice.gain.linearRampToValueAtTime(1,start+.012);
  voice.gain.setValueAtTime(1,end-.09);
  voice.gain.linearRampToValueAtTime(0,end);
  activeSound=source;activeRemoteSeq=remoteSeq;activeVoice=voice;
  source.onended=()=>{
    if(activeSound!==source)return;
    activeSound=null;activeRemoteSeq=null;activeVoice=null;
    source.disconnect();voice.disconnect();
    if(remoteSeq!==null && ackSeq===remoteSeq)ackStatus="done";
    if(remoteSeq===null) $("sound-status").textContent="Zkušební zvonění skončilo.";
  };
  source.start(start);
  // The audio engine owns this deadline, not a throttled browser timer.
  source.stop(end);
}
function renderReceiver(s){
  setDot($("receiver-dot"),s.ready?"online":"offline");
  $("receiver-connection").textContent=s.ready?"Zvuk připraven":"Zvuk není připraven";
  $("receiver-state").textContent=statusLabel(s);
  setDot($("phone-dot"),s.controller_online?"online":"");
  $("phone-status").textContent=s.controller_online?"Mobil připojen":"Čeká na mobil";
}
function applyCommand(s){
  if(s.seq<=lastHandled)return;
  if(s.kind==="stop"){
    lastHandled=s.seq;stopAudio();ackSeq=s.seq;ackStatus="stopped";
  }else if(s.kind==="ring"&&s.status==="triggering"&&!s.expired){
    if(loadingSound||!buffer||!context||context.state!=="running")return;
    lastHandled=s.seq;ackSeq=s.seq;
    try{
      playAudio(s.seq);
      ackStatus="playing";
    }catch(error){ackStatus="error";$("sound-status").textContent=error.message;}
  }else if(s.kind==="ring"&&s.status==="playing"&&activeRemoteSeq!==s.seq){
    // After a receiver reload, the old in-memory audio source is gone.
    lastHandled=s.seq;ackSeq=s.seq;ackStatus="done";
  }else if(s.kind==="ring"&&s.expired){
    lastHandled=s.seq;
  }
}
async function receiverPoll(){
  if(ended||mode!=="receiver"||receiverBusy)return;
  clearTimeout(receiverTimer);receiverTimer=null;
  receiverBusy=true;
  try{
    const data={ready:Boolean(context&&context.state==="running"&&buffer&&!loadingSound),ack_seq:ackSeq,ack_status:ackStatus};
    const s=await request(endpoint("/receiver"),{method:"POST",token:receiverToken,data});
    if(!ended){applyCommand(s);renderReceiver(s);}
  }catch(e){
    if(roomGone(e)){sessionExpired();return;}
    setDot($("receiver-dot"),"offline");
    $("receiver-connection").textContent="Bez spojení se serverem";
    $("receiver-state").textContent="Obnovuji připojení…";
  }finally{
    receiverBusy=false;
    if(!ended&&mode==="receiver")receiverTimer=wait(500,receiverPoll);
  }
}
function openReceiver(details){
  receiverDetails=details;
  room=details.room_id;receiverToken=details.receiver_token;
  $("qr").src=details.qr;
  $("pair-link").value=details.controller_url;
  show("receiver");
  rememberReceiver();
  receiverPoll();
}
async function prepare(){
  $("prepare").disabled=true;
  $("home-status").textContent="Připravuji zvoneček…";
  try{
    // Resume from the real button press before any server round-trip.
    await enableSound();
    await keepScreenAwake();
    buffer=await presetBuffer("classic");
    const res=await request("/api/rooms",{method:"POST",data:{}});
    openReceiver(res);
  }catch(e){
    $("home-status").textContent=e instanceof ApiError?e.message:"Příprava se nepodařila. Zkus to znovu.";
    $("prepare").disabled=false;
    if(wakeLock)wakeLock.release().catch(()=>{});
  }
}
function restoreReceiver(){
  let saved;
  try{saved=JSON.parse(sessionStorage.getItem(RECEIVER_STORAGE_KEY)||"null");}catch(e){return false;}
  if(!saved||!(/^[A-Za-z0-9_-]{22}$/).test(saved.room_id)||!(/^[A-Za-z0-9_-]{32}$/).test(saved.receiver_token)||
     typeof saved.controller_url!=="string"||typeof saved.qr!=="string"||!saved.qr.startsWith("data:image/png;base64,"))return false;
  const {sound,duration,volume,...details}=saved;
  if(DURATION_VALUES.includes(duration))$("ring-duration").value=String(duration);
  if(Number.isFinite(volume)&&volume>=0&&volume<=100)$("volume").value=String(volume);
  $("volume-value").textContent=$("volume").value+" %";
  selectedSound=sound==="custom"||Object.prototype.hasOwnProperty.call(PRESETS,sound)?sound:"classic";
  $("bell-choice").value=selectedSound;
  $("unlock").hidden=false;
  // The original pairing survives a reload. Browsers can require a new
  // user gesture before audio is permitted; never report ready prematurely.
  openReceiver(details);
  keepScreenAwake();
  try{
    initSound();
    context.resume().then(()=>{$("unlock").hidden=context.state==="running";}).catch(()=>{});
  }catch(e){
    $("sound-status").textContent=e.message;
    updateTestLabel();
    return true;
  }
  if(selectedSound==="custom"){
    $("sound-status").textContent="Po obnovení stránky znovu vyberte vlastní zvuk.";
    updateTestLabel();
  }else{
    const name=selectedSound;
    const revision=beginSoundChange();
    presetBuffer(name).then(next=>{
      if(!ended&&revision===soundRevision)selectBuffer(name,next);
    }).catch(e=>{
      if(!ended&&revision===soundRevision)$("sound-status").textContent=e.message;
    }).finally(()=>finishSoundChange(revision));
  }
  return true;
}
$("prepare").addEventListener("click",prepare);
$("copy").addEventListener("click",async()=>{
  try{
    if(!navigator.clipboard)throw new Error("clipboard");
    await navigator.clipboard.writeText($("pair-link").value);
    $("copy").textContent="Zkopírováno";
    wait(1600,()=>{$("copy").textContent="Kopírovat odkaz";});
  }catch(e){$("pair-link").focus();$("pair-link").select();$("copy").textContent="Odkaz je vybraný";}
});
$("pair-link").addEventListener("click",()=>$("pair-link").select());
$("bell-choice").addEventListener("change",async()=>{
  const name=$("bell-choice").value;
  const revision=beginSoundChange();
  try{
    const next=name==="custom"?customBuffer:await presetBuffer(name);
    if(!next)throw new Error("Nejdřív vyber vlastní soubor.");
    if(revision===soundRevision)selectBuffer(name,next);
  }catch(e){if(revision===soundRevision)$("sound-status").textContent=e.message;}
  finally{finishSoundChange(revision);}
});
$("audio-file").addEventListener("change",async()=>{
  const file=$("audio-file").files[0];
  if(!file)return;
  if(file.size>20*1024*1024){
    $("sound-status").textContent="Vyber zvuk menší než 20 MB.";
    $("audio-file").value="";return;
  }
  const revision=beginSoundChange();
  try{
    const next=await context.decodeAudioData(await file.arrayBuffer());
    if(next.duration>180)throw new Error("Vyber zvuk kratší než 3 minuty.");
    if(revision===soundRevision){
      customBuffer=next;customFileName=file.name;
      $("custom-option").disabled=false;
      selectBuffer("custom",next);
    }
  }catch(e){if(revision===soundRevision)$("sound-status").textContent="Soubor se nepodařilo přehrát. Zkus jiný MP3 nebo WAV (max. 3 minuty).";}
  finally{$("audio-file").value="";finishSoundChange(revision);}
});
$("ring-duration").addEventListener("change",()=>{updateTestLabel();rememberReceiver();});
$("volume").addEventListener("input",()=>{
  const value=Number($("volume").value);
  $("volume-value").textContent=value+" %";
  if(gain)gain.gain.value=value/100;
  rememberReceiver();
});
$("test-sound").addEventListener("click",async()=>{
  try{await enableSound();playAudio();$("sound-status").textContent="Zkušební zvonění ("+ringDuration()+" s).";}
  catch(e){$("sound-status").textContent=e.message;}
});
$("local-stop").addEventListener("click",async()=>{
  stopAudio();
  if(ackStatus==="playing")ackStatus="stopped";
  $("sound-status").textContent="Zastaveno.";
  if(!room)return;
  try{
    const s=await request(endpoint("/command"),{method:"POST",token:receiverToken,data:{action:"stop",delay:0}});
    applyCommand(s);renderReceiver(s);
  }catch(e){$("sound-status").textContent="Místní zvuk zastaven. Server nepotvrdil zrušení odpočtu.";}
});
$("unlock").addEventListener("click",async()=>{
  try{
    await enableSound();await keepScreenAwake();
    $("sound-status").textContent=buffer?"Zvuk opět připraven.":"Vyberte zvuk zvonečku.";
    receiverPoll();
  }
  catch(e){$("sound-status").textContent=e.message;}
});
$("end-session").addEventListener("click",async()=>{
  ended=true;clearReceiver();stopAudio();if(wakeLock)wakeLock.release().catch(()=>{});
  try{await request(endpoint(),{method:"DELETE",token:receiverToken});}catch(e){}
  location.replace(location.pathname);
});
function reconnectVisible(){
  if(ended||document.visibilityState!=="visible")return;
  if(mode==="receiver"){
    keepScreenAwake();
    receiverPoll();
  }else if(mode==="controller"){
    if(!commandBusy&&!stopping){
      ctrlConnected=false;
      setDot($("controller-dot"),"offline");
      $("controller-connection").textContent="Ověřuji připojení…";
      for(const b of delayButtons)b.disabled=true;
      $("stop").disabled=true;
    }
    controllerPoll();
  }
}
document.addEventListener("visibilitychange",reconnectVisible);
window.addEventListener("pageshow",reconnectVisible);
window.addEventListener("online",reconnectVisible);
window.addEventListener("pagehide",e=>{
  // A reload, tab navigation or browser lifecycle event must never delete
  // the pairing. Only the explicit End session button may close the room.
  if(mode==="receiver"&&!ended&&!e.persisted)stopAudio();
});

// Controller. The server owns the countdown, so locking the phone cannot cancel it.
function renderController(s){
  ctrlConnected=true;
  const ready=s.ready;
  setDot($("controller-dot"),s.receiver_online?(ready?"online":""): "offline");
  $("controller-connection").textContent=ready?"Připojeno k počítači":s.receiver_online?"Počítač nemá povolený zvuk":"Počítač není připojen";
  $("controller-state").textContent=(!ready&&s.status==="idle")?"Čekám na počítač":statusLabel(s);
  const blocked=["scheduled","triggering","playing","stopping"].includes(s.status);
  for(const b of delayButtons)b.disabled=commandBusy||stopping||!ready||blocked;
  $("stop").disabled=stopping;
}
function controllerOffline(){
  ctrlConnected=false;
  setDot($("controller-dot"),"offline");
  $("controller-connection").textContent="Bez spojení se serverem";
  $("controller-state").textContent="Obnovuji připojení…";
  for(const b of delayButtons)b.disabled=true;
  $("stop").disabled=true;
}
async function controllerPoll(){
  if(ended||mode!=="controller"||ctrlPolling)return;
  clearTimeout(ctrlTimer);ctrlTimer=null;
  ctrlPolling=true;
  try{
    if(!commandBusy&&!stopping){
      const stamp=ctrlRevision;
      try{
        const s=await request(endpoint("/state"),{token:controllerToken});
        if(stamp===ctrlRevision&&!commandBusy&&!stopping)renderController(s);
      }catch(e){
        if(roomGone(e)){sessionExpired();return;}
        if(stamp===ctrlRevision&&!commandBusy&&!stopping)controllerOffline();
      }
    }
  }finally{
    ctrlPolling=false;
    if(!ended&&mode==="controller")ctrlTimer=wait(900,controllerPoll);
  }
}
async function ring(delay){
  if(commandBusy||stopping||!ctrlConnected)return;
  commandBusy=true;
  const stamp=++ctrlRevision;
  $("controller-error").textContent="";
  for(const b of delayButtons)b.disabled=true;
  const current=request(endpoint("/command"),{method:"POST",token:controllerToken,data:{action:"ring",delay}});
  ringRequest=current;
  try{
    const s=await current;
    if(stamp===ctrlRevision){commandBusy=false;renderController(s);}
  }catch(e){
    if(stamp===ctrlRevision){
      commandBusy=false;
      if(roomGone(e)){sessionExpired();return;}
      if(e instanceof ApiError&&e.status===409){
        $("controller-error").textContent=e.message;
        try{
          const s=await request(endpoint("/state"),{token:controllerToken});
          if(stamp===ctrlRevision)renderController(s);
        }catch(err){if(stamp===ctrlRevision)controllerOffline();}
      }else controllerOffline();
    }
  }finally{if(ringRequest===current)ringRequest=null;}
}
async function stop(){
  if(stopping||!ctrlConnected)return;
  const previous=ringRequest;
  ctrlRevision++;commandBusy=true;stopping=true;
  $("stop").disabled=true;
  $("controller-error").textContent="";
  for(const b of delayButtons)b.disabled=true;
  try{
    const send=()=>request(endpoint("/command"),{method:"POST",token:controllerToken,data:{action:"stop",delay:0}});
    let s=await send();
    if(previous){try{await previous;}catch(e){}s=await send();}
    commandBusy=false;stopping=false;renderController(s);
  }catch(e){
    commandBusy=false;stopping=false;
    if(roomGone(e)){sessionExpired();return;}
    $("controller-error").textContent="STOP nebyl potvrzen. Zkontroluj spojení.";
    controllerOffline();
  }
}
for(const button of delayButtons)button.addEventListener("click",()=>ring(Number(button.dataset.delay)));
$("stop").addEventListener("click",stop);
const pairing=new URLSearchParams(location.hash.slice(1)).get("ovladac");
if(pairing!==null){
  const match=pairing.match(/^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{32})$/);
  if(match){room=match[1];controllerToken=match[2];show("controller");controllerPoll();}
  else show("invalid");
}else if(!restoreReceiver())show("home");
