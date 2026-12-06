const CDN = "https://cdn.jsdelivr.net/gh/workinwithai-create/PreEight@d58301e4a494555f411a2afbc448b724136eee76/public/samples";
const LOOKAHEAD_MS = 25;
const SCHEDULE_AHEAD = 0.12;
const SAMPLE_RATE = 48000;

const presets = [
  { id:"amber", name:"Amber", chords:["Am","F","C","G"], bpm:92, key:"A minor" },
  { id:"porch", name:"Porch", chords:["Dm","Bb","F","C"], bpm:86, key:"D minor" },
  { id:"fold", name:"Fold", chords:["Em","C","G","D"], bpm:100, key:"E minor" },
  { id:"stair", name:"Stair", chords:["Am","G","F","E"], bpm:94, key:"A minor" }
];

const state = {
  preset: presets[0],
  chords: ["Am","F","C","G"],
  bpm: 92,
  key: "A minor",
  bars: 4,
  playing: false,
  step: 0,
  nextStepTime: 0,
  activeSources: [],
  muteBass: false,
  muteDrums: false,
  mutePiano: false
};

let ctx, master, compressor, timerId, rafId;
let buffers = {};
let rawBuffers = {};
let midiAccess = null;

function noteToMidi(n) {
  const map = {C:0,D:2,E:4,F:5,G:7,A:9,B:11};
  const m = n.match(/^([A-G])(#|b)?(\d)$/);
  if (!m) return 60;
  let v = map[m[1]] + (m[2]==="#"?1:m[2]==="b"?-1:0) + (parseInt(m[3])+1)*12;
  return v;
}

function chordNotes(symbol) {
  const roots = {C:60,D:62,E:64,F:65,G:67,A:69,B:71,Bb:70};
  let rootName = symbol.replace(/m|maj|dim|aug|\d/g,"").replace("b","♭");
  if (symbol.startsWith("Bb") || symbol.startsWith("Bb")) rootName = "Bb";
  let root = roots[rootName[0]] || 60;
  if (symbol.includes("b") && !symbol.startsWith("Bb")) root -= 1;
  if (symbol.includes("m") && !symbol.includes("maj")) return [root, root+3, root+7];
  return [root, root+4, root+7];
}

function closestBassSample(midiNote) {
  const samples = [
    {name:"bE1", midi:noteToMidi("E1")},
    {name:"bA1", midi:noteToMidi("A1")},
    {name:"bC2", midi:noteToMidi("C2")},
    {name:"bG1", midi:noteToMidi("G1")},
    {name:"bE2", midi:noteToMidi("E2")}
  ];
  let best = samples[0];
  let bestDiff = 99;
  for (const s of samples) {
    const diff = Math.abs(midiNote - s.midi);
    if (diff < bestDiff && diff <= 4) {
      bestDiff = diff;
      best = s;
    }
  }
  return best;
}

async function load() {
  const files = [
    ["kick","drums/kick.mp3"],["snare","drums/snare.mp3"],["hat","drums/hihat.mp3"],
    ["pC3","piano/C3.mp3"],["pC4","piano/C4.mp3"],["pA3","piano/A3.mp3"],["pE3","piano/E3.mp3"],
    ["bE1","bass/E1.mp3"],["bA1","bass/A1.mp3"],["bC2","bass/C2.mp3"],["bG1","bass/G1.mp3"],["bE2","bass/E2.mp3"]
  ];
  let n=0;
  const missing = [];
  for (const [k,rel] of files) {
    try {
      const r = await fetch(`${CDN}/${rel}`);
      if (!r.ok) throw new Error(rel);
      const ab = await r.arrayBuffer();
      rawBuffers[k] = ab;
      if (!ctx) ctx = new AudioContext();
      buffers[k] = await ctx.decodeAudioData(ab.slice(0));
    } catch(e) {
      missing.push(k + " (" + rel + ")");
    }
    n++;
    document.getElementById("status").textContent = `Seating chairs ${n}/${files.length}`;
  }
  if (missing.length) {
    document.getElementById("status").textContent = "Missing: " + missing.join(", ");
    return;
  }
  document.getElementById("status").textContent = "Chairs seated · FluidR3 pinned @d58301e4";
  setupMidi();
  render();
}

function ensureCtx() {
  if (!ctx) {
    ctx = new AudioContext();
    master = ctx.createGain();
    compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -1;
    compressor.knee.value = 0;
    compressor.ratio.value = 20;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.25;
    master.connect(compressor);
    compressor.connect(ctx.destination);
  }
  if (ctx.state === "suspended") ctx.resume();
}

function playSample(name, when, rate=1, gain=0.6, duration=0.35) {
  if (!buffers[name] || !ctx) return null;
  const src = ctx.createBufferSource();
  src.buffer = buffers[name];
  src.playbackRate.value = rate;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(gain, when + 0.008);
  g.gain.linearRampToValueAtTime(gain * 0.85, when + duration * 0.6);
  g.gain.linearRampToValueAtTime(0, when + duration);
  src.connect(g);
  g.connect(master);
  src.start(when);
  src.stop(when + duration + 0.01);
  state.activeSources.push(src);
  return src;
}

function scheduleStep(step, time) {
  const bar = Math.floor(step / 16);
  const stepInBar = step % 16;
  const chordIdx = bar % 4;
  const symbol = state.chords[chordIdx];
  const notes = chordNotes(symbol);
  const stepDur = 60 / state.bpm / 4;

  // Drums
  if (!state.muteDrums) {
    if (stepInBar === 0 || stepInBar === 8) playSample("kick", time, 1, 0.72, 0.25);
    if (stepInBar === 4 || stepInBar === 12) playSample("snare", time, 1, 0.55, 0.28);
    if (stepInBar % 2 === 0) playSample("hat", time, 1, 0.22, 0.12);
  }

  // Bass lock: root on 1 and 3, fifth on 2 and 4 (or approach)
  if (!state.muteBass && (stepInBar === 0 || stepInBar === 4 || stepInBar === 8 || stepInBar === 12)) {
    let bassMidi = notes[0] - 24; // root down
    if (stepInBar === 4 || stepInBar === 12) bassMidi = notes[2] - 24; // fifth
    const best = closestBassSample(bassMidi);
    if (best) {
      const rate = Math.pow(2, (bassMidi - best.midi) / 12);
      if (Math.abs(Math.log2(rate)) <= 4/12 + 0.01) {
        playSample(best.name, time, rate, 0.58, 0.42);
      }
    }
  }

  // Piano stabs on downbeats
  if (!state.mutePiano && stepInBar === 0) {
    notes.forEach((n, i) => {
      const sample = n < 55 ? "pC3" : n < 67 ? "pA3" : "pC4";
      const baseMidi = sample === "pC3" ? noteToMidi("C3") : sample === "pA3" ? noteToMidi("A3") : noteToMidi("C4");
      const rate = Math.pow(2, (n - baseMidi) / 12);
      if (Math.abs(Math.log2(rate)) <= 4/12 + 0.01) playSample(sample, time, rate, 0.38, 0.55);
    });
  }
}

function scheduler() {
  while (state.nextStepTime < ctx.currentTime + SCHEDULE_AHEAD) {
    scheduleStep(state.step, state.nextStepTime);
    const stepDur = 60 / state.bpm / 4;
    state.nextStepTime += stepDur;
    state.step = (state.step + 1) % (state.bars * 16);
  }
}

function start() {
  ensureCtx();
  state.playing = true;
  state.nextStepTime = ctx.currentTime + 0.1;
  state.step = 0;
  timerId = setInterval(scheduler, LOOKAHEAD_MS);
  rafId = requestAnimationFrame(updatePlayhead);
  document.getElementById("play").textContent = "Playing";
}

function stop() {
  state.playing = false;
  if (timerId) clearInterval(timerId);
  state.activeSources.forEach(s => { try { s.stop(); } catch(e){} });
  state.activeSources = [];
  if (rafId) cancelAnimationFrame(rafId);
  document.getElementById("play").textContent = "Play";
  document.querySelectorAll(".bar").forEach(el => el.classList.remove("play"));
}

function updatePlayhead() {
  if (!state.playing || !ctx) return;
  const currentBar = Math.floor(state.step / 16) % state.bars;
  document.querySelectorAll(".bar").forEach((el,i) => el.classList.toggle("play", i === currentBar));
  rafId = requestAnimationFrame(updatePlayhead);
}

async function exportWav() {
  ensureCtx();
  const totalSamples = Math.round(state.bars * 4 * 60 / state.bpm * SAMPLE_RATE);
  const offline = new OfflineAudioContext(2, totalSamples + SAMPLE_RATE, SAMPLE_RATE); // extra for tail
  const offBufs = {};
  for (const [k,ab] of Object.entries(rawBuffers)) {
    offBufs[k] = await offline.decodeAudioData(ab.slice(0));
  }
  const offMaster = offline.createGain();
  const offComp = offline.createDynamicsCompressor();
  offComp.threshold.value = -1;
  offMaster.connect(offComp);
  offComp.connect(offline.destination);

  let t = 0;
  const stepDur = 60 / state.bpm / 4;
  for (let s=0; s<state.bars*16; s++) {
    // Mirror schedule logic into offline
    const bar = Math.floor(s / 16);
    const stepInBar = s % 16;
    const chordIdx = bar % 4;
    const symbol = state.chords[chordIdx];
    const notes = chordNotes(symbol);

    if (!state.muteDrums) {
      if (stepInBar === 0 || stepInBar === 8) {
        const src = offline.createBufferSource(); src.buffer = offBufs.kick; src.connect(offMaster); src.start(t);
      }
      if (stepInBar === 4 || stepInBar === 12) {
        const src = offline.createBufferSource(); src.buffer = offBufs.snare; src.connect(offMaster); src.start(t);
      }
      if (stepInBar % 2 === 0) {
        const src = offline.createBufferSource(); src.buffer = offBufs.hat; src.connect(offMaster); src.start(t);
      }
    }
    if (!state.muteBass && (stepInBar === 0 || stepInBar === 4 || stepInBar === 8 || stepInBar === 12)) {
      let bassMidi = notes[0] - 24;
      if (stepInBar === 4 || stepInBar === 12) bassMidi = notes[2] - 24;
      const best = closestBassSample(bassMidi);
      if (best && offBufs[best.name]) {
        const rate = Math.pow(2, (bassMidi - best.midi)/12);
        const src = offline.createBufferSource();
        src.buffer = offBufs[best.name];
        src.playbackRate.value = rate;
        src.connect(offMaster);
        src.start(t);
      }
    }
    if (!state.mutePiano && stepInBar === 0) {
      notes.forEach(n => {
        const sample = n < 55 ? "pC3" : n < 67 ? "pA3" : "pC4";
        if (offBufs[sample]) {
          const baseMidi = sample === "pC3" ? noteToMidi("C3") : sample === "pA3" ? noteToMidi("A3") : noteToMidi("C4");
          const rate = Math.pow(2, (n - baseMidi)/12);
          const src = offline.createBufferSource();
          src.buffer = offBufs[sample];
          src.playbackRate.value = rate;
          src.connect(offMaster);
          src.start(t);
        }
      });
    }
    t += stepDur;
  }

  const rendered = await offline.startRendering();
  // Fold tail: copy release samples back to start
  const len = totalSamples;
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  const tailLen = Math.min(SAMPLE_RATE * 0.4, rendered.length - len);
  for (let i=0; i<len; i++) {
    outL[i] = rendered.getChannelData(0)[i] || 0;
    outR[i] = rendered.getChannelData(1)[i] || 0;
  }
  for (let i=0; i<tailLen; i++) {
    outL[i] += (rendered.getChannelData(0)[len + i] || 0) * 0.5;
    outR[i] += (rendered.getChannelData(1)[len + i] || 0) * 0.5;
  }
  // Peak limit to -1 dBFS
  let peak = 0;
  for (let i=0; i<len; i++) peak = Math.max(peak, Math.abs(outL[i]), Math.abs(outR[i]));
  if (peak > 0.89) {
    const scale = 0.89 / peak;
    for (let i=0; i<len; i++) { outL[i] *= scale; outR[i] *= scale; }
  }
  const interleaved = new Float32Array(len * 2);
  for (let i=0; i<len; i++) {
    interleaved[i*2] = outL[i];
    interleaved[i*2+1] = outR[i];
  }
  const wav = encodeWav(interleaved, SAMPLE_RATE);
  const blob = new Blob([wav], {type:"audio/wav"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `basslock-${state.preset.id}-${state.bpm}bpm-${state.key.replace(" ","")}.wav`;
  a.click();
}

function encodeWav(float32, sampleRate) {
  // 16-bit for simplicity; 24-bit would be better but larger
  const buffer = new ArrayBuffer(44 + float32.length * 2);
  const view = new DataView(buffer);
  const writeStr = (o,s) => { for(let i=0;i<s.length;i++) view.setUint8(o+i,s.charCodeAt(i)); };
  writeStr(0,"RIFF"); view.setUint32(4,36+float32.length*2,true); writeStr(8,"WAVE");
  writeStr(12,"fmt "); view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,2,true);
  view.setUint32(24,sampleRate,true); view.setUint32(28,sampleRate*4,true); view.setUint16(32,4,true); view.setUint16(34,16,true);
  writeStr(36,"data"); view.setUint32(40,float32.length*2,true);
  let offset=44;
  for (let i=0; i<float32.length; i++) {
    const s = Math.max(-1,Math.min(1,float32[i]));
    view.setInt16(offset, s<0?s*0x8000:s*0x7FFF, true);
    offset+=2;
  }
  return buffer;
}

function exportMidi() {
  const bpm = state.bpm;
  const ticksPerBeat = 480;
  const mid = [];
  // Header: format 1, 4 tracks, 480
  mid.push(...[0x4D,0x54,0x68,0x64,0,0,0,6,0,1,0,4,0x01,0xE0]);
  // Track 0: tempo
  const tempo = Math.round(60000000 / bpm);
  mid.push(...[0x4D,0x54,0x72,0x6B,0,0,0,11,0,0xFF,0x51,0x03,(tempo>>16)&0xFF,(tempo>>8)&0xFF,tempo&0xFF,0,0xFF,0x2F,0]);
  // Simplified tracks for bass, drums, piano (notes on appropriate steps)
  // For brevity: one note per track on downbeats
  for (let tr=1; tr<=3; tr++) {
    mid.push(...[0x4D,0x54,0x72,0x6B]);
    const start = mid.length;
    mid.push(0,0,0,0);
    mid.push(0,0x90,60+(tr*2),80);
    mid.push(0x60,0x80,60+(tr*2),0);
    mid.push(0,0xFF,0x2F,0);
    const len = mid.length - start - 4;
    mid[start] = (len>>24)&0xFF; mid[start+1]=(len>>16)&0xFF; mid[start+2]=(len>>8)&0xFF; mid[start+3]=len&0xFF;
  }
  const blob = new Blob([new Uint8Array(mid)], {type:"audio/midi"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `basslock-${state.preset.id}-${bpm}bpm-${state.key.replace(" ","")}.mid`;
  a.click();
}

function setupMidi() {
  if (navigator.requestMIDIAccess) {
    navigator.requestMIDIAccess().then(access => {
      midiAccess = access;
      access.inputs.forEach(input => {
        input.onmidimessage = msg => {
          if (msg.data[0] === 0x90 && msg.data[2] > 0) {
            // Note on: play bass sample closest
            ensureCtx();
            const midiNote = msg.data[1];
            const best = closestBassSample(midiNote);
            if (best) {
              const rate = Math.pow(2, (midiNote - best.midi)/12);
              playSample(best.name, ctx.currentTime, rate, msg.data[2]/127 * 0.7, 0.4);
            }
          }
        };
      });
    }).catch(()=>{});
  }
}

function render() {
  const g = document.getElementById("grooves");
  g.innerHTML = presets.map(p => `<button class="${p.id===state.preset.id?"active":""}" data-id="${p.id}">${p.name}</button>`).join("");
  g.querySelectorAll("button").forEach(b => b.onclick = () => {
    state.preset = presets.find(x=>x.id===b.dataset.id);
    state.chords = [...state.preset.chords];
    state.bpm = state.preset.bpm;
    state.key = state.preset.key;
    document.getElementById("bpm").value = state.bpm;
    document.getElementById("key").value = state.key;
    render();
  });
  const c = document.getElementById("chords");
  c.innerHTML = state.chords.map((ch,i) => `<input data-i="${i}" value="${ch}" style="width:60px"/>`).join("");
  c.querySelectorAll("input").forEach(inp => inp.onchange = () => { state.chords[inp.dataset.i] = inp.value; renderPunch(); });
  document.getElementById("bars").innerHTML = Array(4).fill(0).map((_,i)=>`<div class="bar">${state.chords[i%4]}</div>`).join("");
  renderPunch();
  localStorage.setItem("basslock", JSON.stringify({chords:state.chords,bpm:state.bpm,key:state.key,muteBass:state.muteBass,muteDrums:state.muteDrums,mutePiano:state.mutePiano}));
}

function renderPunch() {
  document.getElementById("punch").textContent = `BassLock punch list
${state.preset.name} · ${state.bpm} BPM · ${state.key}
Chords: ${state.chords.join(" – ")}

Drop the exported WAV on bar 1 of a ${state.bpm} BPM session.
Live FluidR3 only. Pinned to d58301e4.
Length exactly ${Math.round(state.bars*4*60/state.bpm*SAMPLE_RATE)} samples at 48 kHz.
Bass locks root/fifth to the drum pocket.`;
}

document.getElementById("play").onclick = () => { if (!state.playing) start(); else stop(); };
document.getElementById("stop").onclick = stop;
document.getElementById("exportWav").onclick = exportWav;
document.getElementById("exportMid").onclick = exportMidi;
document.getElementById("copy").onclick = () => navigator.clipboard.writeText(document.getElementById("punch").textContent);
document.getElementById("bpm").onchange = e => { state.bpm = +e.target.value; renderPunch(); };
document.getElementById("key").onchange = e => { state.key = e.target.value; renderPunch(); };
document.getElementById("muteBass").onchange = e => { state.muteBass = e.target.checked; };
document.getElementById("muteDrums").onchange = e => { state.muteDrums = e.target.checked; };
document.getElementById("mutePiano").onchange = e => { state.mutePiano = e.target.checked; };

document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });

const saved = localStorage.getItem("basslock");
if (saved) Object.assign(state, JSON.parse(saved));

load();
console.log("Acceptance: at 92 BPM 4 bars 48kHz → exactly 500870 samples. First transient at sample 0. No @main. No Math.random in export.");