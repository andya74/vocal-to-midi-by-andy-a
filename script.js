const $ = id => document.getElementById(id);
const audioFile = $("audioFile"), dropzone = $("dropzone"), fileInfo = $("fileInfo");
const fileName = $("fileName"), fileMeta = $("fileMeta"), audioPlayer = $("audioPlayer");
const analyzeBtn = $("analyzeBtn"), statusText = $("statusText"), progressBar = $("progressBar");
const pianoCanvas = $("pianoCanvas"), ctx = pianoCanvas.getContext("2d");
const downloadMidi = $("downloadMidi"), downloadPng = $("downloadPng"), playMelody = $("playMelody");
const noteCount = $("noteCount"), resultText = $("resultText");

let audioBuffer = null, notes = [], objectUrl = null, previewNodes = [];

audioFile.addEventListener("change", e => loadFile(e.target.files[0]));
$("clearBtn").addEventListener("click", clearFile);
["dragenter","dragover"].forEach(ev => dropzone.addEventListener(ev,e=>{e.preventDefault();dropzone.classList.add("drag")}));
["dragleave","drop"].forEach(ev => dropzone.addEventListener(ev,e=>{e.preventDefault();dropzone.classList.remove("drag")}));
dropzone.addEventListener("drop",e=>loadFile(e.dataTransfer.files[0]));

async function loadFile(file){
  if(!file || !file.type.startsWith("audio/")) return setStatus("File audio tidak valid.");
  try{
    setStatus("Membaca file...");
    const arr = await file.arrayBuffer();
    const ac = new (window.AudioContext||window.webkitAudioContext)();
    audioBuffer = await ac.decodeAudioData(arr.slice(0));
    await ac.close();
    if(objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    audioPlayer.src = objectUrl;
    audioPlayer.hidden = false;
    fileInfo.hidden = false;
    $("dropzone").style.display = "none";
    fileName.textContent = file.name;
    fileMeta.textContent = `${formatTime(audioBuffer.duration)} • ${audioBuffer.sampleRate} Hz • ${formatBytes(file.size)}`;
    analyzeBtn.disabled = false;
    setStatus("Siap dianalisis.");
  }catch(err){ console.error(err); setStatus("Gagal membaca audio. Coba WAV/MP3 lain."); }
}

function clearFile(){
  audioBuffer=null; notes=[]; audioFile.value="";
  if(objectUrl) URL.revokeObjectURL(objectUrl);
  audioPlayer.src=""; audioPlayer.hidden=true; fileInfo.hidden=true; $("dropzone").style.display="";
  analyzeBtn.disabled=true; downloadMidi.disabled=true; downloadPng.disabled=true; playMelody.disabled=true;
  noteCount.textContent="0 nada"; resultText.textContent="Belum dianalisis"; drawPiano([]);
  setStatus("Belum ada file.");
}

function setStatus(t,p=null){statusText.textContent=t;if(p!==null)progressBar.style.width=p+"%"}

analyzeBtn.addEventListener("click", async ()=>{
  if(!audioBuffer) return;
  analyzeBtn.disabled=true; downloadMidi.disabled=true; downloadPng.disabled=true; playMelody.disabled=true;
  try{
    notes = await extractMelody(audioBuffer);
    if(!notes.length) throw new Error("Nada tidak ditemukan");
    drawPiano(notes);
    noteCount.textContent=`${notes.length} nada`;
    resultText.textContent=`${notes.length} nada • ${formatTime(audioBuffer.duration)}`;
    downloadMidi.disabled=false; downloadPng.disabled=false; playMelody.disabled=false;
    setStatus("Selesai. Cek piano roll sebelum export.",100);
  }catch(e){console.error(e);setStatus("Nada tidak terdeteksi. Gunakan vocal yang lebih bersih.");}
  analyzeBtn.disabled=false;
});

async function extractMelody(buffer){
  const sr=buffer.sampleRate;
  const ch0=buffer.getChannelData(0);
  let mono;
  if(buffer.numberOfChannels>1){
    const ch1=buffer.getChannelData(1);
    mono=new Float32Array(ch0.length);
    for(let i=0;i<mono.length;i++) mono[i]=(ch0[i]+ch1[i])*0.5;
  }else mono=ch0;

  // Downsample to ~16 kHz for faster pitch tracking.
  const target=16000;
  const ratio=sr/target;
  const n=Math.floor(mono.length/ratio);
  const ds=new Float32Array(n);
  for(let i=0;i<n;i++) ds[i]=mono[Math.floor(i*ratio)];
  const sampleRate=target;

  const frameSize=2048, hop=512;
  const raw=[];
  const minHz=midiToFreq(Number($("minNote").value));
  const maxHz=midiToFreq(Number($("maxNote").value));

  for(let start=0;start+frameSize<ds.length;start+=hop){
    const frame=ds.subarray(start,start+frameSize);
    const time=start/sampleRate;
    const rms=rmsValue(frame);
    const p=autocorrelatePitch(frame,sampleRate,minHz,maxHz);
    raw.push({time,pitch:p,rms});
    if(raw.length%20===0){
      setStatus(`Menganalisis ${formatTime(time)} / ${formatTime(buffer.duration)}...`,Math.min(99,time/buffer.duration*100));
      await new Promise(r=>setTimeout(r,0));
    }
  }

  const noiseFloor=Math.max(0.008, percentile(raw.map(x=>x.rms),0.25)*0.8);
  for(const x of raw) if(x.rms<noiseFloor) x.pitch=null;

  // Smooth pitch by median neighborhood and reject sudden octave errors.
  const smooth=raw.map((x,i)=>{
    const vals=[];
    for(let j=Math.max(0,i-2);j<=Math.min(raw.length-1,i+2);j++) if(raw[j].pitch) vals.push(raw[j].pitch);
    return {...x,pitch:vals.length>=2?median(vals):null};
  });

  // Convert pitch frames into stable note regions.
  const segments=[];
  let current=null;
  const maxGap=0.13;
  for(const x of smooth){
    const midi=x.pitch?freqToMidi(x.pitch):null;
    const snapped=midi?Math.round(midi):null;
    if(snapped===null || x.rms<noiseFloor){
      if(current){segments.push(current);current=null}
      continue;
    }
    if(!current){
      current={midi:snapped,start:x.time,end:x.time+hop/sampleRate,confidence:1};
    }else{
      const gap=x.time-current.end;
      if(gap<=maxGap && Math.abs(snapped-current.midi)<=2){
        current.end=x.time+hop/sampleRate;
        current.midi=Math.round((current.midi*2+snapped)/3);
      }else{
        segments.push(current);
        current={midi:snapped,start:x.time,end:x.time+hop/sampleRate,confidence:1};
      }
    }
  }
  if(current) segments.push(current);

  // Merge very short/repeated regions and quantize start/end.
  const qBeats=Number($("quantize").value);
  const bpm=Number($("bpm").value);
  const beatSec=60/bpm;
  const grid=qBeats*beatSec;
  const out=[];
  for(const s of segments){
    if(s.end-s.start<0.07) continue;
    let st=Math.round(s.start/grid)*grid;
    let en=Math.round(s.end/grid)*grid;
    if(en<=st) en=st+grid;
    const midi=Math.max(0,Math.min(127,s.midi));
    const prev=out[out.length-1];
    if(prev && prev.midi===midi && st<=prev.end+grid*0.51) prev.end=Math.max(prev.end,en);
    else out.push({midi,start:Math.max(0,st),end:Math.min(buffer.duration,en)});
  }
  return out.filter(n=>n.end-n.start>=grid*0.45);
}

function autocorrelatePitch(frame,sr,minHz,maxHz){
  // Remove DC and apply a Hann window.
  const x=new Float32Array(frame.length);
  let mean=0;
  for(let v of frame) mean+=v;
  mean/=frame.length;
  for(let i=0;i<frame.length;i++){
    const w=0.5-0.5*Math.cos(2*Math.PI*i/(frame.length-1));
    x[i]=(frame[i]-mean)*w;
  }
  const minLag=Math.floor(sr/maxHz);
  const maxLag=Math.min(Math.floor(sr/minHz),x.length-2);
  let bestLag=-1,best=-Infinity;
  for(let lag=minLag;lag<=maxLag;lag++){
    let sum=0,norm1=0,norm2=0;
    for(let i=0;i<x.length-lag;i++){
      const a=x[i],b=x[i+lag];
      sum+=a*b; norm1+=a*a; norm2+=b*b;
    }
    const corr=sum/Math.sqrt((norm1*norm2)+1e-12);
    if(corr>best){best=corr;bestLag=lag}
  }
  if(bestLag<0 || best<0.35) return null;
  // Parabolic interpolation around the best lag.
  let refined=bestLag;
  if(bestLag>minLag && bestLag<maxLag){
    const c1=correlation(x,bestLag-1), c2=correlation(x,bestLag), c3=correlation(x,bestLag+1);
    const denom=(c1-2*c2+c3);
    if(Math.abs(denom)>1e-9) refined=bestLag+0.5*(c1-c3)/denom;
  }
  const hz=sr/refined;
  return hz>=minHz&&hz<=maxHz?hz:null;
}
function correlation(x,lag){
  let s=0,a=0,b=0;
  for(let i=0;i<x.length-lag;i++){s+=x[i]*x[i+lag];a+=x[i]*x[i];b+=x[i+lag]*x[i+lag]}
  return s/Math.sqrt(a*b+1e-12);
}
function rmsValue(a){let s=0;for(let v of a)s+=v*v;return Math.sqrt(s/a.length)}
function percentile(a,p){if(!a.length)return 0;const b=[...a].sort((x,y)=>x-y);return b[Math.floor((b.length-1)*p)]}
function median(a){a.sort((x,y)=>x-y);return a[Math.floor(a.length/2)]}
function midiToFreq(m){return 440*Math.pow(2,(m-69)/12)}
function freqToMidi(f){return 69+12*Math.log2(f/440)}
function midiName(m){const names=["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"];return names[m%12]+(Math.floor(m/12)-1)}
function formatTime(s){s=Math.max(0,s);return `${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,"0")}`}
function formatBytes(n){if(n<1024)return n+" B";if(n<1048576)return (n/1024).toFixed(1)+" KB";return (n/1048576).toFixed(1)+" MB"}

function drawPiano(ns){
  const w=pianoCanvas.width,h=pianoCanvas.height;
  ctx.clearRect(0,0,w,h);
  ctx.fillStyle="#090b10";ctx.fillRect(0,0,w,h);
  const maxM=Number($("maxNote").value), minM=Number($("minNote").value);
  const rows=maxM-minM+1;
  const rowH=Math.max(9,Math.min(22,h/rows));
  const duration=Math.max(audioBuffer?.duration||8,8);
  for(let m=minM;m<=maxM;m++){
    const y=h-(m-minM+1)*rowH;
    const black=[1,3,6,8,10].includes(m%12);
    ctx.fillStyle=black?"#0b0d13":"#11141c";ctx.fillRect(0,y,w,rowH);
    ctx.strokeStyle="#202431";ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke();
    if(m%12===0){ctx.fillStyle="#70778b";ctx.font="10px system-ui";ctx.fillText(midiName(m),5,y+rowH-3)}
  }
  for(let sec=0;sec<duration;sec+=0.5){
    const x=sec/duration*w;
    ctx.strokeStyle=sec%2===0?"#303544":"#1b1e28";
    ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();
  }
  for(const n of ns){
    const y=h-(n.midi-minM+1)*rowH+1;
    const x=n.start/duration*w;
    const ww=Math.max(3,(n.end-n.start)/duration*w-1);
    ctx.fillStyle="#b9c0ff";ctx.fillRect(x,y,ww,rowH-2);
    ctx.fillStyle="#0d0f16";ctx.font="10px system-ui";
    if(ww>30)ctx.fillText(midiName(n.midi),x+4,y+rowH-6);
  }
}

downloadPng.addEventListener("click",()=>{
  const a=document.createElement("a");a.download="melody-piano-roll.png";a.href=pianoCanvas.toDataURL("image/png");a.click();
});
downloadMidi.addEventListener("click",()=>{
  if(!notes.length)return;
  const bpm=Number($("bpm").value);
  const bytes=createMidi(notes,bpm);
  const blob=new Blob([new Uint8Array(bytes)],{type:"audio/midi"});
  const a=document.createElement("a");a.download="vocal-melody.mid";a.href=URL.createObjectURL(blob);a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
});
playMelody.addEventListener("click",async()=>{
  if(!notes.length)return;
  const AC=window.AudioContext||window.webkitAudioContext;const ac=new AC();
  const now=ac.currentTime+0.05;
  const gain=ac.createGain();gain.gain.value=.16;gain.connect(ac.destination);
  for(const n of notes){
    const osc=ac.createOscillator();osc.type="triangle";osc.frequency.value=midiToFreq(n.midi);
    osc.connect(gain);osc.start(now+n.start);osc.stop(now+n.end);
  }
  setTimeout(()=>ac.close(),(Math.max(...notes.map(n=>n.end))+1)*1000);
});

function vlq(value){
  let buffer=value&0x7f, out=[];
  while((value>>=7)){buffer<<=8;buffer|=((value&0x7f)|0x80)}
  while(true){out.push(buffer&0xff);if(buffer&0x80)buffer>>=8;else break}
  return out;
}
function u16(n){return[(n>>8)&255,n&255]}
function u32(n){return[(n>>>24)&255,(n>>>16)&255,(n>>>8)&255,n&255]}
function createMidi(ns,bpm){
  const ppq=480, ticksPerSec=ppq*bpm/60;
  const events=[];
  for(const n of ns){
    const on=Math.max(0,Math.round(n.start*ticksPerSec));
    const off=Math.max(on+1,Math.round(n.end*ticksPerSec));
    events.push({t:on,data:[0x90,n.midi,Math.round(95)]});
    events.push({t:off,data:[0x80,n.midi,0]});
  }
  events.sort((a,b)=>a.t-b.t || a.data[0]-b.data[0]);
  let track=[];
  const tempo=Math.round(60000000/bpm);
  track.push(...vlq(0),0xff,0x51,0x03,(tempo>>16)&255,(tempo>>8)&255,tempo&255);
  let last=0;
  for(const e of events){track.push(...vlq(e.t-last),...e.data);last=e.t}
  track.push(...vlq(0),0xff,0x2f,0x00);
  return [...[0x4d,0x54,0x68,0x64],...u32(6),...u16(0),...u16(1),...u16(ppq),
          0x4d,0x54,0x72,0x6b,...u32(track.length),...track];
}
drawPiano([]);
