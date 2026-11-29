/* Human Distance: compass heading + on-device voice detection.
   No audio is stored or sent: only a loudness level and a voice yes/no per second. */
window.HDSense = (() => {
  'use strict';
  const S = {heading:null, compass:'off', mic:'off', level:-90, floor:-70, voice:false, voiceShare:0};

  // ---- compass ----
  let compassOn = false;
  function onOri(e){
    if (e.webkitCompassHeading != null && !isNaN(e.webkitCompassHeading)) S.heading = e.webkitCompassHeading;     // iOS
    else if (e.absolute && e.alpha != null) S.heading = (360 - e.alpha) % 360;                                     // Android
  }
  // must be called straight from a tap (iOS asks for permission)
  function startCompass(){
    if (compassOn) return;
    const go = () => { compassOn = true; S.compass = 'on';
      window.addEventListener('deviceorientation', onOri);
      window.addEventListener('deviceorientationabsolute', onOri);
      setTimeout(() => { if (S.heading == null) S.compass = 'none'; }, 3000);
    };
    try {
      if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function'){
        DeviceOrientationEvent.requestPermission().then(r => r === 'granted' ? go() : (S.compass = 'denied')).catch(() => S.compass = 'denied');
      } else go();
    } catch(e){ S.compass = 'none'; }
  }

  // ---- voice activity (speech-band energy vs adaptive noise floor) ----
  let ac = null, an = null, micStream = null, data = null, timer = null, hist = [];
  function startMic(){
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      ac.resume && ac.resume();
    } catch(e){ S.mic = 'none'; return; }
    if (micStream) return;
    S.mic = 'asking';
    navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false, noiseSuppression:false, autoGainControl:false}, video:false})
      .then(s => {
        micStream = s;
        const src = ac.createMediaStreamSource(s);
        an = ac.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0.3;
        src.connect(an);
        data = new Float32Array(an.frequencyBinCount);
        S.mic = 'on'; hist = []; loop();
      })
      .catch(() => { S.mic = 'denied'; });
  }
  function stopMic(){
    clearTimeout(timer); timer = null;
    if (micStream){ micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    an = null; S.voice = false; S.voiceShare = 0;
    if (S.mic === 'on') S.mic = 'off';
  }
  function loop(){
    if (!an) return;
    an.getFloatFrequencyData(data);
    const hz = ac.sampleRate / an.fftSize;
    let speech = 0, all = 0;
    for (let i = 1; i < data.length; i++){
      const f = i * hz; if (f > 8000) break;
      const p = Math.pow(10, data[i] / 10);
      all += p; if (f >= 250 && f <= 3500) speech += p;
    }
    const lvl = 10 * Math.log10(speech + 1e-12);
    S.level = lvl;
    // noise floor: drops fast, rises slowly
    S.floor = lvl < S.floor ? lvl : S.floor + 0.015;
    const frac = all > 0 ? speech / all : 0;
    const voiced = lvl > S.floor + 9 && frac > 0.55;
    hist.push(voiced ? 1 : 0); if (hist.length > 30) hist.shift();          // last 1.5 s at 20 Hz
    S.voiceShare = hist.reduce((a, b) => a + b, 0) / hist.length;
    if (S.voiceShare > 0.35) S.voiceUntil = Date.now() + 2000;              // hold 2 s across pauses
    S.voice = (S.voiceUntil || 0) > Date.now();
    timer = setTimeout(loop, 50);
  }

  return {S, startCompass, startMic, stopMic};
})();
