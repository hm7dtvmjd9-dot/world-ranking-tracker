/**
 * MindBioClockModule (v11.0)
 * 1) RISE-Style Biological Clock & Circadian Peak Planner (Tab: 'bioclock')
 * 2) Mental Training (8,18 m Run-Up Metronome + Video-Tap Calibration),
 *    Basic Meditation (Merlin-Style Breath Pacer & Gong Timer) &
 *    Curated Yoga / Regenerative Mobility YouTube Hub (Tab: 'mental')
 */
const MindBioClockModule = (() => {
  const BIOCLOCK_KEY = 'luka_bioclock_cfg_v1';
  const METRONOME_KEY = 'luka_metronome_presets_v1';
  const METRONOME_CLOUD_KEY = '__sync_metronome_v1__';

  // ==================== 1. BIO-CLOCK (RISE-STYLE CIRCADIAN ENGINE) ====================
  function getBioCfg() {
    const def = {
      wakeTime: '07:30',
      sleepNeedH: 8.5,
      sleepLast7AvgH: 8.1,
      compStartTime: '15:30',
      compName: 'Frankfurter Wintercup (10.01.)'
    };
    try {
      return { ...def, ...JSON.parse(localStorage.getItem(BIOCLOCK_KEY) || '{}') };
    } catch {
      return def;
    }
  }

  function saveBioCfg(patch) {
    const next = { ...getBioCfg(), ...patch };
    localStorage.setItem(BIOCLOCK_KEY, JSON.stringify(next));
    renderBioClock();
  }

  function timeToMin(hhmm) {
    const [h, m] = String(hhmm || '07:30').split(':').map(Number);
    return ((h || 0) * 60 + (m || 0) + 1440) % 1440;
  }

  function minToTime(min) {
    const m = ((Math.round(min) % 1440) + 1440) % 1440;
    const hh = Math.floor(m / 60);
    const mm = m % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  function circadianEnergyAtOffsetH(hSinceWake) {
    // Two-process model approximation (RISE-style):
    // 0-1.5h: Grogginess ramp | 2.5-5.5h: Morning Peak | 6.5-8.5h: Afternoon Dip | 9-12.5h: Athletic Peak | 14h+: Melatonin Wind-down
    if (hSinceWake < 0) return 15;
    if (hSinceWake <= 1.5) return 38 + (hSinceWake / 1.5) * 42;
    if (hSinceWake <= 5.0) return 80 + Math.sin(((hSinceWake - 1.5) / 3.5) * Math.PI) * 12;
    if (hSinceWake <= 8.5) return 80 - Math.sin(((hSinceWake - 5.0) / 3.5) * Math.PI) * 26;
    if (hSinceWake <= 12.5) return 78 + Math.sin(((hSinceWake - 8.5) / 4.0) * Math.PI) * 20;
    if (hSinceWake <= 15.5) return Math.max(22, 78 - ((hSinceWake - 12.5) / 3.0) * 52);
    return 18;
  }

  function renderBioClock() {
    const host = document.getElementById('tabContentBioclock');
    if (!host) return;
    const cfg = getBioCfg();
    const wakeM = timeToMin(cfg.wakeTime);
    const bedTargetM = wakeM + (24 - cfg.sleepNeedH) * 60;
    const sleepDebtH = Math.max(0, Number(((cfg.sleepNeedH - cfg.sleepLast7AvgH) * 7).toFixed(1)));
    const debtColor = sleepDebtH <= 2 ? 'text-emerald-300' : sleepDebtH <= 5 ? 'text-amber-300' : 'text-rose-300';

    const now = new Date();
    const nowM = now.getHours() * 60 + now.getMinutes();
    let sinceWakeH = (nowM - wakeM) / 60;
    if (sinceWakeH < -4) sinceWakeH += 24;
    const curEnergy = Math.round(circadianEnergyAtOffsetH(sinceWakeH));

    const phases = [
      { name: '🌅 Grogginess / Tageslicht', start: wakeM, end: wakeM + 90, col: '#94a3b8', tip: '10 Min Tageslicht + 500 ml Wasser + Elektrolyte. Kein MaxV-Sprint!' },
      { name: '🎯 Morning Peak (Fokus & Technik)', start: wakeM + 150, end: wakeM + 330, col: '#38bdf8', tip: 'Bestes Fenster für Studium, Videoanalyse, Kordi & technische Anläufe.' },
      { name: '😴 Afternoon Dip (Regen / Nap)', start: wakeM + 390, end: wakeM + 510, col: '#fbbf24', tip: '20 Min Power-Nap (vor 15:30), Physio, Mobility oder leichte Aufgaben.' },
      { name: '⚡ Athletic Peak (PB-Fenster!)', start: wakeM + 540, end: wakeM + 750, col: '#10b981', tip: 'Höchste Kerntemperatur (+0,8 °C) & Nervenleitgeschwindigkeit → Sprung, ZUL, FCT & Wettkampf!' },
      { name: '🌙 Melatonin Wind-Down', start: bedTargetM - 120, end: bedTargetM, col: '#a855f7', tip: 'Kein helles Licht, Yoga/Atemübung, Magnesium 250 mg, Schlafmaske.' }
    ];

    const caffCutoff = minToTime(bedTargetM - 9 * 60);
    const lastMealCutoff = minToTime(bedTargetM - 3 * 60);

    // Competition Reverse-Engineering Planner
    const compM = timeToMin(cfg.compStartTime);
    const idealWakeForCompM = compM - 10.5 * 60; // ~10.5h before comp puts comp right in Athletic Peak!
    const compDeltaFromPeakH = Math.abs(((compM - wakeM + 1440) % 1440) / 60 - 10.5);
    const compCircScore = Math.max(55, Math.min(100, Math.round(100 - compDeltaFromPeakH * 8)));

    // Build SVG Circadian Curve (wake -> wake + 17h)
    const svgW = 640, svgH = 155, padL = 24, padR = 14, padT = 16, padB = 26;
    const pts = [];
    for (let h = 0; h <= 17; h += 0.25) {
      const x = padL + (h / 17) * (svgW - padL - padR);
      const e = circadianEnergyAtOffsetH(h);
      const y = svgH - padB - (e / 100) * (svgH - padT - padB);
      pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    const nowClampedH = Math.max(0, Math.min(17, sinceWakeH));
    const nowX = padL + (nowClampedH / 17) * (svgW - padL - padR);
    const nowY = svgH - padB - (curEnergy / 100) * (svgH - padT - padB);

    const xTicks = [0, 3, 6, 9, 12, 15, 17].map(h => ({
      x: padL + (h / 17) * (svgW - padL - padR),
      lbl: minToTime(wakeM + h * 60)
    }));

    host.innerHTML = `
      <div class="max-w-6xl mx-auto px-3 sm:px-4 py-4 space-y-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-lg space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800">
            <div>
              <h2 class="text-sm sm:text-base font-black text-white font-mono uppercase flex items-center gap-2">
                <span>🌙</span> BIO-CLOCK &amp; CIRCADIANER LEISTUNGSPLANER (RISE-PRINZIP)
              </h2>
              <p class="text-[11px] text-slate-400 font-mono mt-0.5">
                2-Prozess-Modell (Innere Uhr + Schlaf-Schuld) für optimales Trainings-, Essens-, Koffein- &amp; Wettkampf-Timing
              </p>
            </div>
            <div class="flex items-center gap-2 text-xs font-mono">
              <span class="px-2.5 py-1 rounded-full bg-emerald-950 border border-emerald-600/60 text-emerald-300 font-black">Jetzt (${minToTime(nowM)}): ${curEnergy}% Energie</span>
              <span class="px-2.5 py-1 rounded-full bg-slate-950 border border-slate-700 ${debtColor} font-bold">Schlaf-Schuld (7d): ${sleepDebtH} h</span>
            </div>
          </div>

          <!-- Controls -->
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 font-mono text-xs">
            <div class="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
              <label class="text-[10px] text-slate-400 uppercase block mb-1">⏰ Aufwachzeit heute</label>
              <input type="time" value="${cfg.wakeTime}" onchange="MindBioClockModule.saveBioCfg({wakeTime:this.value})" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white font-bold" />
            </div>
            <div class="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
              <label class="text-[10px] text-slate-400 uppercase block mb-1">💤 Persönlicher Schlafbedarf (h)</label>
              <input type="number" step="0.25" min="6.5" max="10.5" value="${cfg.sleepNeedH}" onchange="MindBioClockModule.saveBioCfg({sleepNeedH:parseFloat(this.value)||8.5})" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white font-bold" />
            </div>
            <div class="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
              <label class="text-[10px] text-slate-400 uppercase block mb-1">📊 Ø Schlaf letzte 7 Tage (h)</label>
              <input type="number" step="0.1" min="4" max="11" value="${cfg.sleepLast7AvgH}" onchange="MindBioClockModule.saveBioCfg({sleepLast7AvgH:parseFloat(this.value)||8.0})" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white font-bold" />
            </div>
          </div>

          <!-- Circadian SVG Curve -->
          <div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
              <span class="text-cyan-300 font-bold">📈 Circadiane Leistungskurve heute</span>
              <span class="text-slate-400">☕ Koffein-Cutoff: <b class="text-amber-300">${caffCutoff}</b> · 🍽️ Letztes großes Essen: <b class="text-emerald-300">${lastMealCutoff}</b> · 🛏️ Bett-Ziel: <b class="text-purple-300">${minToTime(bedTargetM)}</b></span>
            </div>
            <svg viewBox="0 0 ${svgW} ${svgH}" class="w-full h-auto">
              <!-- Athletic Peak Highlight Band (9h..12.5h) -->
              <rect x="${(padL + (9 / 17) * (svgW - padL - padR)).toFixed(1)}" y="${padT}" width="${((3.5 / 17) * (svgW - padL - padR)).toFixed(1)}" height="${svgH - padT - padB}" fill="rgba(16,185,129,0.13)" rx="6" />
              <!-- Afternoon Dip Highlight Band (6.5h..8.5h) -->
              <rect x="${(padL + (6.5 / 17) * (svgW - padL - padR)).toFixed(1)}" y="${padT}" width="${((2.0 / 17) * (svgW - padL - padR)).toFixed(1)}" height="${svgH - padT - padB}" fill="rgba(251,191,36,0.09)" rx="6" />
              <polyline fill="none" stroke="#38bdf8" stroke-width="3" stroke-linecap="round" points="${pts.join(' ')}" />
              <line x1="${nowX.toFixed(1)}" y1="${padT}" x2="${nowX.toFixed(1)}" y2="${svgH - padB}" stroke="#f43f5e" stroke-width="1.8" stroke-dasharray="4 3" />
              <circle cx="${nowX.toFixed(1)}" cy="${nowY.toFixed(1)}" r="5.5" fill="#f43f5e" stroke="#ffffff" stroke-width="2" />
              <text x="${(padL + (10.75 / 17) * (svgW - padL - padR)).toFixed(1)}" y="${padT + 12}" text-anchor="middle" fill="#6ee7b7" font-size="10" font-weight="700" font-family="Manrope, monospace">⚡ ATHLETIC PEAK</text>
              ${xTicks.map(t => `<text x="${t.x.toFixed(1)}" y="${svgH - 7}" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="Manrope, monospace">${t.lbl}</text>`).join('')}
            </svg>
          </div>

          <!-- 5 Daily Circadian Windows -->
          <div class="grid grid-cols-1 md:grid-cols-5 gap-2 font-mono">
            ${phases.map(p => `
              <div class="bg-slate-950 border border-slate-800 rounded-xl p-2.5 space-y-1" style="border-top:3px solid ${p.col}">
                <div class="text-[11px] font-black text-white">${p.name}</div>
                <div class="text-xs font-bold" style="color:${p.col}">${minToTime(p.start)} – ${minToTime(p.end)}</div>
                <div class="text-[10.5px] text-slate-300 font-sans leading-snug">${p.tip}</div>
              </div>
            `).join('')}
          </div>

          <!-- Competition / Key-Session Timing Optimizer -->
          <div class="bg-emerald-950/25 border border-emerald-500/40 rounded-xl p-3.5 space-y-2.5 font-mono">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="text-xs font-black text-emerald-300 uppercase">🏆 Wettkampf- &amp; Sprung-Timing-Rechner</div>
              <span class="px-2 py-0.5 rounded bg-slate-950 border border-emerald-600/50 text-emerald-300 text-[11px] font-bold">Circadian-Match: ${compCircScore}/100</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <input type="text" value="${cfg.compName}" onchange="MindBioClockModule.saveBioCfg({compName:this.value})" class="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white" placeholder="Wettkampf / Einheit" />
              <div class="flex items-center gap-2">
                <span class="text-slate-400 whitespace-nowrap">Startzeit Weitsprung:</span>
                <input type="time" value="${cfg.compStartTime}" onchange="MindBioClockModule.saveBioCfg({compStartTime:this.value})" class="flex-1 bg-slate-950 border border-emerald-600/60 rounded-lg px-2.5 py-1.5 text-emerald-300 font-bold" />
              </div>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
              <div class="bg-slate-950/85 border border-slate-800 rounded-lg p-2"><div class="text-slate-400 text-[9.5px]">Ideales Aufwachen</div><div class="text-sm font-black text-cyan-300">${minToTime(idealWakeForCompM)}</div><div class="text-[9.5px] text-slate-400">~10,5h vor Start</div></div>
              <div class="bg-slate-950/85 border border-slate-800 rounded-lg p-2"><div class="text-slate-400 text-[9.5px]">Pre-Comp Carbs</div><div class="text-sm font-black text-amber-300">${minToTime(compM - 210)}</div><div class="text-[9.5px] text-slate-400">3,5h vor Start</div></div>
              <div class="bg-slate-950/85 border border-slate-800 rounded-lg p-2"><div class="text-slate-400 text-[9.5px]">Warm-up Start</div><div class="text-sm font-black text-white">${minToTime(compM - 60)}</div><div class="text-[9.5px] text-slate-400">60 Min vorher</div></div>
              <div class="bg-slate-950/85 border border-slate-800 rounded-lg p-2"><div class="text-slate-400 text-[9.5px]">Orthomol Perform / Koffein</div><div class="text-sm font-black text-emerald-300">${minToTime(compM - 45)}</div><div class="text-[9.5px] text-slate-400">45 Min vor 1. Versuch</div></div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // ==================== 2. 8,18m RUN-UP METRONOME + MEDITATION + YOGA HUB ====================
  const DEFAULT_METRONOME_PRESETS = [
    {
      id: 'gorzow-818-19',
      name: '🚀 Gorzów 8,18 m PB (19 Schritte + Absprung + 0,80 s Flug)',
      description: 'Progressive 19-Schritt-Anlaufkurve: Beschleunigung → MaxV (218 ms) → 2L lang (232 ms) → 1L kurz/aktiv (194 ms) → TD Brett-Akzent → Landung (+800 ms).',
      // Exact inter-step contact intervals in ms (19 ground contacts + landing beat at +800ms)
      intervalsMs: [0, 365, 330, 305, 285, 270, 258, 248, 240, 234, 229, 225, 222, 220, 218, 217, 218, 232, 194, 800],
      cues: {
        1: 'Ruhiger, druckvoller Auftakt',
        6: 'Groß aufrichten · Hüfte hoch',
        12: 'Locker rollen · Schultern tief',
        15: 'MaxV halten · raumgreifend',
        17: '2L: lang bleiben (nicht stechen)',
        18: '1L: aktiv absenken & durchziehen',
        19: '📌 BRETT! Rechter Arm lang · Brust groß',
        20: '🏖️ LANDUNG! Fersen vor · Rumpf stabil'
      }
    },
    {
      id: 'halle-15-step',
      name: '⚡ 15-Schritt Hallen-Anlauf (Kalbach / Training)',
      description: '15 Schritte mit aktivem Rhythmus-Übergang in 2L → 1L → Brett (ideal zum Übertragen aus 15er-Sprüngen).',
      intervalsMs: [0, 355, 320, 295, 275, 260, 248, 238, 231, 226, 223, 221, 220, 234, 196, 780],
      cues: {
        1: 'Aktiv losrollen',
        7: 'Hüfte hoch · nicht sitzen',
        12: 'Locker beschleunigen',
        14: '1L: kurz & knackig',
        15: '📌 BRETT! Knie 146° laden · Arm blocken',
        16: '🏖️ LANDUNG! Fersen raus'
      }
    },
    {
      id: 'tech-11-step',
      name: '🎯 11-Schritt Technik-Anlauf',
      description: 'Kurzer 11-Schritt-Rhythmus für saubere Flug-Rumpfstabilität (≤ 7°) & aktive Landung.',
      intervalsMs: [0, 345, 310, 285, 266, 252, 242, 234, 229, 238, 198, 760],
      cues: {
        1: 'Sauberer Rhythmus',
        6: 'Groß bleiben',
        10: '1L: aktiv absenken',
        11: '📌 BRETT! Oberkörper ruhig (≤7°)',
        12: '🏖️ LANDUNG!'
      }
    }
  ];

  let mentalSubTab = 'metronome'; // 'metronome' | 'meditation' | 'yoga'
  let activePresetId = 'gorzow-818-19';
  let metroSpeedPct = 100; // 50..115%
  let metroLoop = false;
  let metroPlaying = false;
  let metroTimers = [];
  let metroActiveStep = 0;
  let audioCtx = null;

  // Video-Tap Calibration state
  let tapVideoUrl = null;
  let tapVideoRate = 1.0;
  let tapRawTimesSec = [];

  function getAllMetroPresets() {
    try {
      const custom = JSON.parse(localStorage.getItem(METRONOME_KEY) || '[]');
      return [...custom, ...DEFAULT_METRONOME_PRESETS];
    } catch {
      return [...DEFAULT_METRONOME_PRESETS];
    }
  }

  function getActiveMetroPreset() {
    const all = getAllMetroPresets();
    return all.find(p => p.id === activePresetId) || all[0];
  }

  function ensureAudioCtx() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function playClickSound(freq = 880, durMs = 45, vol = 0.35, type = 'triangle') {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, ctx.currentTime);
    gain.gain.setValueAtTime(vol, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durMs / 1000);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + durMs / 1000 + 0.01);
  }

  function stopMetronome() {
    metroPlaying = false;
    metroTimers.forEach(t => clearTimeout(t));
    metroTimers = [];
    metroActiveStep = 0;
    updateMetroHighlight(0, 'Bereit — Kopfhörer aufsetzen, Augen schließen & Start drücken.');
    const btn = document.getElementById('metroPlayBtn');
    if (btn) btn.textContent = '▶ Anlauf-Metronom starten';
  }

  function updateMetroHighlight(stepNum, cueText) {
    metroActiveStep = stepNum;
    document.querySelectorAll('.metro-step-pad').forEach(el => {
      const sn = Number(el.dataset.step);
      el.classList.toggle('bg-cyan-400', sn === stepNum);
      el.classList.toggle('text-slate-950', sn === stepNum);
      el.classList.toggle('scale-110', sn === stepNum);
    });
    const cueEl = document.getElementById('metroLiveCueBox');
    if (cueEl && cueText) cueEl.textContent = cueText;
  }

  function toggleMetronome() {
    if (metroPlaying) {
      stopMetronome();
      return;
    }
    ensureAudioCtx();
    const preset = getActiveMetroPreset();
    if (!preset?.intervalsMs?.length) return;
    metroPlaying = true;
    const btn = document.getElementById('metroPlayBtn');
    if (btn) btn.textContent = '⏹ Stoppen';

    const scale = 100 / Math.max(40, Math.min(125, metroSpeedPct));
    const totalSteps = preset.intervalsMs.length;
    const takeoffIdx = totalSteps - 2; // second-to-last beat = Brett/TD, last beat = Landung!

    const schedulePass = () => {
      if (!metroPlaying) return;
      let accMs = 600; // 0.6s ready lead-in
      updateMetroHighlight(0, '🎯 Bereit... (Start in 0,6 s)');
      playClickSound(440, 80, 0.16, 'sine');

      preset.intervalsMs.forEach((iv, i) => {
        accMs += iv * scale;
        const stepNo = i + 1;
        const tId = setTimeout(() => {
          if (!metroPlaying) return;
          if (i === takeoffIdx) {
            playClickSound(1480, 110, 0.55, 'triangle'); // Crisp high TAKEOFF accent!
          } else if (i === totalSteps - 1) {
            playClickSound(520, 180, 0.40, 'sine'); // Deep LANDING gong!
          } else if (i === takeoffIdx - 1) {
            playClickSound(1120, 55, 0.42, 'triangle'); // 1L penultimate cue!
          } else {
            playClickSound(760 + i * 14, 42, 0.30, 'triangle');
          }
          const cue = preset.cues?.[stepNo] || (i === takeoffIdx ? '📌 ABSPRUNG AM BRETT!' : i === totalSteps - 1 ? '🏖️ LANDUNG!' : `Schritt ${stepNo} (${Math.round(iv * scale)} ms)`);
          updateMetroHighlight(stepNo, cue);
        }, accMs);
        metroTimers.push(tId);
      });

      const endId = setTimeout(() => {
        if (!metroPlaying) return;
        if (metroLoop) {
          updateMetroHighlight(0, '🔄 2,5 s Pause → nächster Visualisierungs-Durchgang...');
          const nextId = setTimeout(schedulePass, 2500);
          metroTimers.push(nextId);
        } else {
          stopMetronome();
        }
      }, accMs + 900);
      metroTimers.push(endId);
    };
    schedulePass();
  }

  function loadTapVideo(input) {
    const file = input?.files?.[0];
    if (!file) return;
    if (tapVideoUrl) URL.revokeObjectURL(tapVideoUrl);
    tapVideoUrl = URL.createObjectURL(file);
    tapRawTimesSec = [];
    const vid = document.getElementById('metroTapVideo');
    if (vid) {
      vid.src = tapVideoUrl;
      vid.style.display = 'block';
      vid.playbackRate = tapVideoRate;
    }
    const cnt = document.getElementById('metroTapCountBadge');
    if (cnt) cnt.textContent = '0 Kontakte getippt';
  }

  function setTapVideoSpeed(rate) {
    tapVideoRate = Number(rate) || 1.0;
    const vid = document.getElementById('metroTapVideo');
    if (vid) vid.playbackRate = tapVideoRate;
  }

  function recordVideoStepTap() {
    const vid = document.getElementById('metroTapVideo');
    const t = vid && vid.readyState >= 1 ? vid.currentTime : (performance.now() / 1000);
    if (tapRawTimesSec.length && t <= tapRawTimesSec[tapRawTimesSec.length - 1] + 0.03) return;
    tapRawTimesSec.push(t);
    playClickSound(980, 35, 0.25, 'triangle');
    const cnt = document.getElementById('metroTapCountBadge');
    if (cnt) cnt.textContent = `${tapRawTimesSec.length} Kontakte getippt`;
  }

  function clearVideoStepTaps() {
    tapRawTimesSec = [];
    const cnt = document.getElementById('metroTapCountBadge');
    if (cnt) cnt.textContent = '0 Kontakte getippt';
  }

  function saveTappedPreset() {
    if (tapRawTimesSec.length < 4) {
      alert('Bitte mindestens 4 Bodenkontakte (+ Absprung / Landung) im Video antippen!');
      return;
    }
    const nameInput = document.getElementById('metroTapNameInput');
    const name = (nameInput?.value || '').trim() || `🎥 Mein Video-Anlauf (${tapRawTimesSec.length - 1} Schritte)`;
    const intervalsMs = [0];
    for (let i = 1; i < tapRawTimesSec.length; i++) {
      // video.currentTime is ALREADY in real video seconds regardless of playbackRate!
      intervalsMs.push(Math.max(80, Math.round((tapRawTimesSec[i] - tapRawTimesSec[i - 1]) * 1000)));
    }
    const newPreset = {
      id: 'custom-' + Date.now(),
      name,
      description: `Live aus deinem Sprung-Video kalibriert (${intervalsMs.length - 1} Kontakte + Landung).`,
      intervalsMs,
      cues: {
        1: 'Start / Auftakt',
        [intervalsMs.length - 2]: '1L: aktiv absenken',
        [intervalsMs.length - 1]: '📌 BRETT! Absprung',
        [intervalsMs.length]: '🏖️ LANDUNG!'
      }
    };
    let custom = [];
    try { custom = JSON.parse(localStorage.getItem(METRONOME_KEY) || '[]'); } catch {}
    custom.unshift(newPreset);
    localStorage.setItem(METRONOME_KEY, JSON.stringify(custom.slice(0, 12)));
    if (window.CloudSync && CloudSync.isSignedIn()) {
      CloudSync.push(METRONOME_CLOUD_KEY, custom.slice(0, 12)).catch(() => {});
    }
    activePresetId = newPreset.id;
    tapRawTimesSec = [];
    renderMental();
  }

  // ==================== 3. BASIC MEDITATION (MERLIN-STYLE BREATH PACER) ====================
  const MEDITATION_MODES = {
    box: { name: 'Box Breathing (Fokus & Ruhe)', phases: [['Einatmen', 4, 1.28], ['Halten', 4, 1.28], ['Ausatmen', 4, 0.82], ['Halten', 4, 0.82]], desc: 'Ideal vor dem Wettkampf oder zum Fokussieren vor Visualisierungen.' },
    down478: { name: '4-7-8 Down-Regulation (Schlaf)', phases: [['Einatmen (Nase)', 4, 1.30], ['Sanft halten', 7, 1.30], ['Lang ausatmen', 8, 0.78]], desc: 'Aktiviert den Parasympathikus abends & nach intensiven Einheiten.' },
    activate: { name: 'Pre-Comp Activation (Wachheit)', phases: [['Kraftvoll ein', 2, 1.26], ['Kurz halten', 1, 1.26], ['Aktiv aus', 2, 0.88]], desc: '60 Sekunden vor dem Warm-up oder 1. Versuch für optimale Spannung.' },
    silent: { name: 'Stille Basic-Meditation (Gong)', phases: [['Ruhig atmen & beobachten', 6, 1.15], ['Gedanken loslassen', 6, 0.90]], desc: 'Klassische Achtsamkeits-Meditation mit sanftem Anfangs- & End-Gong.' }
  };

  let activeMedMode = 'box';
  let medDurationMin = 5;
  let medRunning = false;
  let medIntervalId = null;
  let medRemainingSec = 300;
  let medPhaseIdx = 0;
  let medPhaseSecLeft = 4;

  function stopMeditation() {
    medRunning = false;
    if (medIntervalId) clearInterval(medIntervalId);
    medIntervalId = null;
    renderMental();
  }

  function toggleMeditation() {
    if (medRunning) {
      stopMeditation();
      return;
    }
    ensureAudioCtx();
    playClickSound(396, 450, 0.28, 'sine');
    medRunning = true;
    medRemainingSec = medDurationMin * 60;
    medPhaseIdx = 0;
    const mode = MEDITATION_MODES[activeMedMode] || MEDITATION_MODES.box;
    medPhaseSecLeft = mode.phases[0][1];
    renderMental();

    medIntervalId = setInterval(() => {
      if (!medRunning) return;
      medRemainingSec--;
      medPhaseSecLeft--;
      const m = MEDITATION_MODES[activeMedMode] || MEDITATION_MODES.box;
      if (medPhaseSecLeft <= 0) {
        medPhaseIdx = (medPhaseIdx + 1) % m.phases.length;
        medPhaseSecLeft = m.phases[medPhaseIdx][1];
        playClickSound(medPhaseIdx === 0 ? 528 : 432, 120, 0.12, 'sine');
      }
      if (medRemainingSec <= 0) {
        playClickSound(396, 700, 0.35, 'sine');
        stopMeditation();
        return;
      }
      const p = m.phases[medPhaseIdx];
      const lbl = document.getElementById('medPhaseLabel');
      const tm = document.getElementById('medTimerReadout');
      const orb = document.getElementById('medBreathOrb');
      if (lbl) lbl.textContent = `${p[0]} (${medPhaseSecLeft}s)`;
      if (tm) tm.textContent = `${String(Math.floor(medRemainingSec / 60)).padStart(2, '0')}:${String(medRemainingSec % 60).padStart(2, '0')}`;
      if (orb) orb.style.transform = `scale(${p[2]})`;
    }, 1000);
  }

  // ==================== 4. YOGA & REGENERATIVE MOBILITY (CURATED YOUTUBE) ====================
  const YOGA_LIBRARY = [
    { id: 'f9LLX6RmeKs', cat: 'evening', mins: 10, creator: 'Julia Reppel', title: '10 Min. Gentle Evening Stretch (Full Body, No Talking)', focus: 'Hüfte · Wirbelsäule · Schultern · Schlaf' },
    { id: 'GW0VA1uBOOT', cat: 'evening', mins: 10, creator: 'Julia Reppel', title: '10 Min. Slow Bedtime Mobility Routine (No Talking)', focus: 'Langsames Runterfahren vorm Schlafen' },
    { id: '2eA2Koq6pTI', cat: 'back', mins: 10, creator: 'Mady Morrison', title: 'Back Pain Relief Stretches · 10 Min. Yoga Recovery', focus: 'Unterer Rücken · LWS Entlastung' },
    { id: '_9JZuOO9E_w', cat: 'evening', mins: 10, creator: 'Mady Morrison', title: '10 Minute Evening Stretch · Better Sleep & Relaxation', focus: 'Ganzkörper-Regeneration am Abend' }
  ];
  let activeYogaFilter = 'all';
  let activeYoutubeId = 'f9LLX6RmeKs';

  function renderMental() {
    const host = document.getElementById('tabContentMental');
    if (!host) return;
    const presets = getAllMetroPresets();
    const activeP = getActiveMetroPreset();
    const totalMs = (activeP.intervalsMs || []).reduce((a, b) => a + b, 0);
    const totalScaledSec = ((totalMs * (100 / metroSpeedPct)) / 1000).toFixed(2);
    const takeoffIdx = (activeP.intervalsMs || []).length - 2;

    const medMode = MEDITATION_MODES[activeMedMode] || MEDITATION_MODES.box;
    const curP = medMode.phases[medPhaseIdx] || medMode.phases[0];
    const filteredYoga = activeYogaFilter === 'all' ? YOGA_LIBRARY : YOGA_LIBRARY.filter(y => y.cat === activeYogaFilter);

    host.innerHTML = `
      <div class="max-w-6xl mx-auto px-3 sm:px-4 py-4 space-y-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-lg space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800">
            <div>
              <h2 class="text-sm sm:text-base font-black text-white font-mono uppercase">🧠 MENTALTRAINING, 8,18m ANLAUF-METRONOM &amp; YOGA</h2>
              <p class="text-[11px] text-slate-400 font-mono mt-0.5">Visualisierungs-Metronom auf deine echten Schritte geeicht · Basic-Meditation · Regenerative Yoga-Videos</p>
            </div>
            <div class="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 text-xs font-mono flex-wrap">
              <button onclick="MindBioClockModule.setMentalSubTab('metronome')" class="px-2.5 py-1.5 rounded font-bold ${mentalSubTab === 'metronome' ? 'bg-cyan-500 text-slate-950 font-black' : 'text-slate-400 hover:text-white'}">🥁 Anlauf-Metronom</button>
              <button onclick="MindBioClockModule.setMentalSubTab('meditation')" class="px-2.5 py-1.5 rounded font-bold ${mentalSubTab === 'meditation' ? 'bg-purple-500 text-slate-950 font-black' : 'text-slate-400 hover:text-white'}">🫧 Meditation &amp; Atem</button>
              <button onclick="MindBioClockModule.setMentalSubTab('yoga')" class="px-2.5 py-1.5 rounded font-bold ${mentalSubTab === 'yoga' ? 'bg-emerald-500 text-slate-950 font-black' : 'text-slate-400 hover:text-white'}">🧘 Yoga &amp; Mobility</button>
            </div>
          </div>

          ${mentalSubTab === 'metronome' ? `
            <div class="space-y-4 font-mono">
              <!-- Preset & Speed Controls -->
              <div class="grid grid-cols-1 lg:grid-cols-3 gap-3">
                <div class="lg:col-span-2 bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-2">
                  <label class="text-[10px] text-slate-400 uppercase block">Anlauf-Rhythmus Preset wählen</label>
                  <select onchange="MindBioClockModule.selectMetroPreset(this.value)" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-bold">
                    ${presets.map(p => `<option value="${p.id}" ${p.id === activeP.id ? 'selected' : ''}>${p.name}</option>`).join('')}
                  </select>
                  <div class="text-[11px] text-slate-400 font-sans">${activeP.description || ''}</div>
                </div>
                <div class="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-2">
                  <div class="flex justify-between text-xs"><span class="text-slate-400">Tempo (Visualisierung)</span><strong class="text-cyan-300">${metroSpeedPct}% (${totalScaledSec}s)</strong></div>
                  <input type="range" min="50" max="115" step="5" value="${metroSpeedPct}" oninput="MindBioClockModule.setMetroSpeed(this.value)" class="w-full accent-cyan-400" />
                  <div class="flex items-center justify-between text-[10px] text-slate-400">
                    <span>50% Zeitlupe</span><span>100% Live</span><span>115%</span>
                  </div>
                </div>
              </div>

              <!-- Live Cue Banner + Play/Loop Controls -->
              <div class="bg-slate-950 border border-cyan-500/40 rounded-xl p-4 text-center space-y-3">
                <div id="metroLiveCueBox" class="text-sm sm:text-base font-black text-cyan-300 min-h-[24px]">
                  Bereit — Kopfhörer aufsetzen, Augen schließen &amp; Start drücken.
                </div>
                <div class="flex flex-wrap items-center justify-center gap-2">
                  <button id="metroPlayBtn" onclick="MindBioClockModule.toggleMetronome()" class="px-5 py-2.5 rounded-full bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-black text-xs shadow-lg">
                    ${metroPlaying ? '⏹ Stoppen' : '▶ Anlauf-Metronom starten'}
                  </button>
                  <button onclick="MindBioClockModule.toggleMetroLoop()" class="px-3.5 py-2 rounded-full border text-xs font-bold ${metroLoop ? 'bg-emerald-950 border-emerald-500 text-emerald-300' : 'bg-slate-900 border-slate-700 text-slate-300'}">
                    🔁 Loop: ${metroLoop ? 'AN' : 'AUS'}
                  </button>
                </div>

                <!-- Step Visual Pads -->
                <div class="flex flex-wrap justify-center gap-1.5 pt-2">
                  ${(activeP.intervalsMs || []).map((iv, i) => {
                    const stepNo = i + 1;
                    const isTo = i === takeoffIdx;
                    const isLand = i === activeP.intervalsMs.length - 1;
                    const badgeCol = isTo ? 'border-emerald-500 text-emerald-300' : isLand ? 'border-purple-500 text-purple-300' : 'border-slate-700 text-slate-300';
                    const lbl = isTo ? 'TD' : isLand ? '🏖' : stepNo;
                    return `<div data-step="${stepNo}" class="metro-step-pad w-9 h-9 rounded-lg bg-slate-900 border ${badgeCol} flex flex-col items-center justify-center transition-all text-[11px] font-black"><span>${lbl}</span><span class="text-[8px] font-normal opacity-75">${iv ? iv : '0'}</span></div>`;
                  }).join('')}
                </div>
              </div>

              <!-- Video-Tap Calibrator (Calibrate exact beats directly from Luka's 8,18m Gorzow video!) -->
              <details class="bg-slate-950/85 border border-amber-500/35 rounded-xl p-3">
                <summary class="cursor-pointer text-xs font-black text-amber-300 flex items-center justify-between">
                  <span>🎥 Eigenes Video (z.B. 8,18 m Gorzów) direkt als Metronom eintippen</span>
                  <span class="text-[10px] text-slate-400">Aufklappen ▾</span>
                </summary>
                <div class="mt-3 space-y-3">
                  <p class="text-[11px] text-slate-300 font-sans">Lade dein 8,18 m Video, spiele es in <b>0,5× oder 1,0×</b> ab und tippe bei jedem Bodenkontakt (bis Absprung + Landung) auf <b>„👟 Kontakt tippen“</b> — die App rechnet automatisch auf exakte 100 %-Live-Millisekunden um!</p>
                  <div class="flex flex-wrap items-center gap-2">
                    <input type="file" accept="video/*" onchange="MindBioClockModule.loadTapVideo(this)" class="text-xs text-slate-300" />
                    <select onchange="MindBioClockModule.setTapVideoSpeed(this.value)" class="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white">
                      <option value="1">1.0× Live</option>
                      <option value="0.5">0.5× Zeitlupe</option>
                      <option value="0.25">0.25× Super-Slow</option>
                    </select>
                    <span id="metroTapCountBadge" class="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-cyan-300 text-xs font-bold">${tapRawTimesSec.length} Kontakte getippt</span>
                  </div>
                  <video id="metroTapVideo" controls playsinline muted style="width:100%;max-height:300px;display:${tapVideoUrl ? 'block' : 'none'};background:#000;border-radius:12px" ${tapVideoUrl ? `src="${tapVideoUrl}"` : ''}></video>
                  <div class="flex flex-wrap items-center gap-2">
                    <button onclick="MindBioClockModule.recordVideoStepTap()" class="px-4 py-2 rounded-full bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs">👟 Kontakt tippen</button>
                    <input id="metroTapNameInput" type="text" placeholder="Name (z.B. Gorzów 8,18m Original)" class="flex-1 min-w-[180px] bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white" />
                    <button onclick="MindBioClockModule.saveTappedPreset()" class="px-3.5 py-2 rounded-full bg-emerald-500 text-slate-950 font-black text-xs">💾 Als Preset speichern</button>
                    <button onclick="MindBioClockModule.clearVideoStepTaps()" class="px-3 py-2 rounded-full bg-slate-900 border border-slate-700 text-slate-300 text-xs">↺ Reset</button>
                  </div>
                </div>
              </details>
            </div>
          ` : ''}

          ${mentalSubTab === 'meditation' ? `
            <div class="space-y-4 font-mono">
              <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                ${Object.entries(MEDITATION_MODES).map(([k, m]) => `
                  <button onclick="MindBioClockModule.setMedMode('${k}')" class="p-3 rounded-xl border text-left transition-all ${activeMedMode === k ? 'bg-purple-950/50 border-purple-400 text-white' : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-600'}">
                    <div class="text-xs font-black">${m.name}</div>
                    <div class="text-[10px] text-slate-400 font-sans mt-1">${m.desc}</div>
                  </button>
                `).join('')}
              </div>

              <div class="bg-slate-950 border border-purple-500/40 rounded-xl p-6 flex flex-col items-center justify-center gap-4">
                <div class="flex items-center gap-2 text-xs">
                  <span class="text-slate-400">Dauer:</span>
                  ${[3, 5, 10, 15].map(m => `<button onclick="MindBioClockModule.setMedDuration(${m})" class="px-2.5 py-1 rounded-full font-bold ${medDurationMin === m ? 'bg-purple-500 text-slate-950' : 'bg-slate-900 border border-slate-700 text-slate-300'}">${m} Min</button>`).join('')}
                </div>
                <div id="medBreathOrb" style="width:140px;height:140px;border-radius:50%;background:radial-gradient(circle, rgba(168,85,247,0.45), rgba(56,189,248,0.18));border:2px solid rgba(168,85,247,0.75);display:flex;flex-direction:column;align-items:center;justify-content:center;transition:transform 1.8s ease-in-out">
                  <div id="medTimerReadout" class="text-2xl font-black text-white">${String(Math.floor(medRemainingSec / 60)).padStart(2, '0')}:${String(medRemainingSec % 60).padStart(2, '0')}</div>
                  <div id="medPhaseLabel" class="text-[11px] text-purple-200 font-bold mt-1">${medRunning ? `${curP[0]} (${medPhaseSecLeft}s)` : 'Bereit'}</div>
                </div>
                <button onclick="MindBioClockModule.toggleMeditation()" class="px-6 py-2.5 rounded-full bg-purple-500 hover:bg-purple-400 text-slate-950 font-black text-xs">
                  ${medRunning ? '⏹ Beenden' : '▶ Meditation starten (mit Gong)'}
                </button>
              </div>
            </div>
          ` : ''}

          ${mentalSubTab === 'yoga' ? `
            <div class="space-y-4 font-mono">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap gap-1.5 text-xs">
                  <button onclick="MindBioClockModule.setYogaFilter('all')" class="px-2.5 py-1 rounded-full font-bold ${activeYogaFilter === 'all' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 border border-slate-800 text-slate-300'}">Alle (10 Min)</button>
                  <button onclick="MindBioClockModule.setYogaFilter('evening')" class="px-2.5 py-1 rounded-full font-bold ${activeYogaFilter === 'evening' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 border border-slate-800 text-slate-300'}">🌙 Abend &amp; Schlaf</button>
                  <button onclick="MindBioClockModule.setYogaFilter('back')" class="px-2.5 py-1 rounded-full font-bold ${activeYogaFilter === 'back' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-950 border border-slate-800 text-slate-300'}">🦴 Unterer Rücken</button>
                </div>
                <a href="https://www.youtube.com/results?search_query=10+min+regenerative+yoga+mobility+hips+lower+back" target="_blank" rel="noopener" class="px-3 py-1 rounded-full bg-rose-950/60 border border-rose-500/50 text-rose-200 text-xs font-bold">▶ Weitere auf YouTube suchen ↗</a>
              </div>

              <!-- Embedded YouTube Player -->
              <div class="w-full rounded-xl overflow-hidden border border-slate-800 bg-black" style="aspect-ratio:16/9;max-height:380px">
                <iframe width="100%" height="100%" src="https://www.youtube-nocookie.com/embed/${activeYoutubeId}" title="Yoga & Regenerative Mobility" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>
              </div>

              <!-- Curated Video Cards -->
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                ${filteredYoga.map(y => `
                  <button onclick="MindBioClockModule.playYogaVideo('${y.id}')" class="p-3 rounded-xl border text-left transition-all ${activeYoutubeId === y.id ? 'bg-emerald-950/40 border-emerald-400' : 'bg-slate-950 border-slate-800 hover:border-slate-600'}">
                    <div class="flex items-center justify-between text-[10px] text-emerald-300 font-bold">
                      <span>${y.creator}</span><span>${y.mins} Min</span>
                    </div>
                    <div class="text-xs font-black text-white mt-0.5">${y.title}</div>
                    <div class="text-[10.5px] text-slate-400 font-sans mt-1">${y.focus}</div>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  return {
    renderBioClock,
    saveBioCfg,
    renderMental,
    setMentalSubTab: (t) => { stopMetronome(); mentalSubTab = t; renderMental(); },
    selectMetroPreset: (id) => { stopMetronome(); activePresetId = id; renderMental(); },
    setMetroSpeed: (v) => { metroSpeedPct = Number(v) || 100; renderMental(); },
    toggleMetroLoop: () => { metroLoop = !metroLoop; renderMental(); },
    toggleMetronome,
    loadTapVideo,
    setTapVideoSpeed,
    recordVideoStepTap,
    clearVideoStepTaps,
    saveTappedPreset,
    setMedMode: (k) => { stopMeditation(); activeMedMode = k; renderMental(); },
    setMedDuration: (m) => { stopMeditation(); medDurationMin = m; medRemainingSec = m * 60; renderMental(); },
    toggleMeditation,
    setYogaFilter: (f) => { activeYogaFilter = f; renderMental(); },
    playYogaVideo: (id) => { activeYoutubeId = id; renderMental(); }
  };
})();

window.MindBioClockModule = MindBioClockModule;
