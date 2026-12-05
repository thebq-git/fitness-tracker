(() => {
  'use strict';

  const STORAGE_KEY = 'gymlog_data_v1';

  // --- Utilities ---
  function localDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function parseLocalDate(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function formatShortDate(key) {
    const today = localDateKey();
    if (key === today) return 'Today';
    const d = parseLocalDate(key);
    const yest = new Date();
    yest.setDate(yest.getDate() - 1);
    if (key === localDateKey(yest)) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function uid() {
    return 'id_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function getMondayOfWeek(date = new Date()) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const day = d.getDay(); // 0=Sun, 1=Mon...
    const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff);
    return d;
  }

  // --- Default Data ---
  function defaultState() {
    return {
      version: 1,
      settings: {
        restSeconds: 90,
        weeklyTarget: 3,
        showWeightCard: true,
        soundEnabled: true
      },
      machines: [
        { id: 'leg-press', name: 'Leg Press', note: '', defaultWeight: 70, step: 5 },
        { id: 'chest-press', name: 'Chest Press', note: '', defaultWeight: 35, step: 2.5 },
        { id: 'seated-row', name: 'Seated Row', note: '', defaultWeight: 40, step: 5 },
        { id: 'back-ext', name: 'Back Extension', note: '', defaultWeight: 35, step: 5 },
        { id: 'shoulder-press', name: 'Shoulder Press', note: '', defaultWeight: 25, step: 2.5 }
      ],
      gymSessions: [],    // { id, date, durationMin, jog: { mode, minutes, speed, done }, exercises: [{ machineId, name, weight, reps: [r1,r2,r3] }] }
      activities: {},     // { 'YYYY-MM-DD': ['climb', 'yoga', 'gym'] }
      weights: [],        // [{ date: 'YYYY-MM-DD', kg: 95.0 }]
      draft: null
    };
  }

  // --- Persistence ---
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        machines: Array.isArray(parsed.machines) && parsed.machines.length ? parsed.machines : base.machines,
        gymSessions: Array.isArray(parsed.gymSessions) ? parsed.gymSessions : [],
        activities: parsed.activities && typeof parsed.activities === 'object' ? parsed.activities : {},
        weights: Array.isArray(parsed.weights) ? parsed.weights : []
      };
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  let activeTab = 'gym';
  let restEndTime = null;
  let restTicker = null;
  let clockTicker = null;
  let weightInputKg = state.weights.length ? state.weights[state.weights.length - 1].kg : 95.0;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      showToast('Storage full — consider exporting a backup.');
    }
  }

  // --- Exercise History Helpers ---
  function getLastExerciseLog(machineId) {
    for (let i = 0; i < state.gymSessions.length; i++) {
      const ex = (state.gymSessions[i].exercises || []).find((e) => e.machineId === machineId);
      if (ex && ex.reps && ex.reps.length) return ex;
    }
    return null;
  }

  function getExerciseHistory(machineId, limit = 8) {
    const pts = [];
    for (let i = state.gymSessions.length - 1; i >= 0; i--) {
      const ex = (state.gymSessions[i].exercises || []).find((e) => e.machineId === machineId);
      if (ex) pts.push({ date: state.gymSessions[i].date, weight: ex.weight, reps: ex.reps });
    }
    return pts.slice(-limit);
  }

  function getLastJog() {
    for (let i = 0; i < state.gymSessions.length; i++) {
      if (state.gymSessions[i].jog && state.gymSessions[i].jog.done) {
        return state.gymSessions[i].jog;
      }
    }
    return null;
  }

  function buildFreshDraft() {
    const lastJog = getLastJog();
    const machineDrafts = {};
    state.machines.forEach((m) => {
      const last = getLastExerciseLog(m.id);
      if (!last) {
        machineDrafts[m.id] = {
          weight: m.defaultWeight,
          sets: [
            { reps: 10, done: false },
            { reps: 10, done: false },
            { reps: 10, done: false }
          ],
          skipped: false,
          readyToBump: false
        };
      } else {
        const hitAll12 = last.reps.length >= 3 && last.reps.every((r) => r >= 12);
        if (hitAll12) {
          machineDrafts[m.id] = {
            weight: round1(last.weight + m.step),
            sets: [
              { reps: 8, done: false },
              { reps: 8, done: false },
              { reps: 8, done: false }
            ],
            skipped: false,
            readyToBump: true
          };
        } else {
          const reps = [0, 1, 2].map((idx) => {
            const prev = last.reps[idx] ?? 10;
            return Math.min(12, prev);
          });
          machineDrafts[m.id] = {
            weight: last.weight,
            sets: reps.map((r) => ({ reps: r, done: false })),
            skipped: false,
            readyToBump: false
          };
        }
      }
    });

    return {
      startedAt: null,
      jog: {
        mode: lastJog ? lastJog.mode : 'jog',
        minutes: lastJog ? lastJog.minutes : 15,
        speed: lastJog ? lastJog.speed : 8.0,
        done: false
      },
      machines: machineDrafts
    };
  }

  function ensureDraft() {
    if (!state.draft || !state.draft.machines) {
      state.draft = buildFreshDraft();
      saveState();
      return;
    }
    // Sync any newly added machines into existing draft
    state.machines.forEach((m) => {
      if (!state.draft.machines[m.id]) {
        const fresh = buildFreshDraft();
        state.draft.machines[m.id] = fresh.machines[m.id];
      }
    });
  }

  function markSessionStarted() {
    if (!state.draft.startedAt) {
      state.draft.startedAt = Date.now();
    }
  }

  // --- Audio Chime (zero external assets) ---
  function playChime() {
    if (!state.settings.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      [587.33, 880].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t0 = ctx.currentTime + idx * 0.14;
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.3);
      });
    } catch {
      // Ignore if audio context blocked
    }
  }

  // --- Lock-Screen-Safe Rest Timer ---
  function startTimer(seconds = state.settings.restSeconds) {
    restEndTime = Date.now() + seconds * 1000;
    document.getElementById('timerBanner').classList.remove('hidden');
    updateTimerUI();
    clearInterval(restTicker);
    restTicker = setInterval(updateTimerUI, 250);
  }

  function adjustTimer(deltaSeconds) {
    if (!restEndTime) return;
    restEndTime = Math.max(Date.now() + 5000, restEndTime + deltaSeconds * 1000);
    updateTimerUI();
  }

  function stopTimer() {
    restEndTime = null;
    clearInterval(restTicker);
    restTicker = null;
    document.getElementById('timerBanner').classList.add('hidden');
  }

  function updateTimerUI() {
    if (!restEndTime) return;
    const remMs = restEndTime - Date.now();
    if (remMs <= 0) {
      stopTimer();
      playChime();
      showToast('Rest finished — ready for your next set!');
      return;
    }
    const totalSec = Math.ceil(remMs / 1000);
    const m = Math.floor(totalSec / 60);
    const s = String(totalSec % 60).padStart(2, '0');
    const el = document.getElementById('timerDisplay');
    if (el) el.textContent = `${m}:${s}`;
  }

  // --- Elapsed Session Clock ---
  function updateSessionClock() {
    const el = document.getElementById('sessionClock');
    if (!el) return;
    if (!state.draft || !state.draft.startedAt) {
      el.textContent = '00:00';
      return;
    }
    const sec = Math.max(0, Math.floor((Date.now() - state.draft.startedAt) / 1000));
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    el.textContent = `${m}:${s}`;
  }

  // --- Toast ---
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 2400);
  }

  // --- Sparkline SVG ---
  function sparklineSvg(values, strokeColor = '#0f766e') {
    if (!values || values.length < 2) {
      return '<span class="muted">Need 2+ logs</span>';
    }
    const w = 96, h = 28, pad = 4;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min || 1;
    const pts = values.map((v, i) => {
      const x = pad + (i / (values.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - min) / range) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <polyline fill="none" stroke="${strokeColor}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />
    </svg>`;
  }

  // --- Rendering ---
  function renderGym() {
    ensureDraft();
    const d = state.draft;
    const activeMachines = state.machines.filter((m) => !d.machines[m.id]?.skipped);
    const completedMachines = activeMachines.filter((m) => d.machines[m.id]?.sets.every((s) => s.done)).length;
    const lastJog = getLastJog();

    let html = `
      <div class="section-row">
        <span>${completedMachines} of ${activeMachines.length} machines done</span>
        <button type="button" class="text-action text-action-primary" onclick="app.openRoutineModal()">Edit routine</button>
      </div>

      <!-- Warmup Jog Card -->
      <section class="card ${d.jog.done ? 'card-done' : ''}">
        <div class="card-header">
          <div>
            <h2 class="card-title">${d.jog.mode === 'jog' ? '🏃 Warmup Jog' : '⛰️ Incline Walk'}</h2>
            <div class="muted">
              ${lastJog
                ? `Last: ${lastJog.minutes} min @ ${lastJog.speed.toFixed(1)} km/h (${lastJog.mode === 'jog' ? 'Jog' : 'Walk'})`
                : 'Easy conversational pace (15–25 min)'}
            </div>
            <div class="mode-toggle" role="group" aria-label="Warmup mode">
              <button type="button" class="mode-btn ${d.jog.mode === 'jog' ? 'active' : ''}" onclick="app.setJogMode('jog')">Jog</button>
              <button type="button" class="mode-btn ${d.jog.mode === 'walk' ? 'active' : ''}" onclick="app.setJogMode('walk')">Incline Walk</button>
            </div>
          </div>
          <button type="button" class="btn-pill ${d.jog.done ? 'done' : ''}" onclick="app.toggleJogDone()">
            ${d.jog.done ? '✓ Done' : 'Mark Done'}
          </button>
        </div>

        <div class="stepper-grid-2">
          <div class="stepper-compact">
            <button type="button" class="step-btn step-btn-sm" onclick="app.stepJog('minutes', -1)" aria-label="Decrease minutes">−</button>
            <span class="step-val-sm">${d.jog.minutes} min</span>
            <button type="button" class="step-btn step-btn-sm" onclick="app.stepJog('minutes', 1)" aria-label="Increase minutes">+</button>
          </div>
          <div class="stepper-compact">
            <button type="button" class="step-btn step-btn-sm" onclick="app.stepJog('speed', -0.5)" aria-label="Decrease speed">−</button>
            <span class="step-val-sm">${d.jog.speed.toFixed(1)} km/h</span>
            <button type="button" class="step-btn step-btn-sm" onclick="app.stepJog('speed', 0.5)" aria-label="Increase speed">+</button>
          </div>
        </div>
      </section>
    `;

    state.machines.forEach((m) => {
      const md = d.machines[m.id];
      const last = getLastExerciseLog(m.id);

      if (md.skipped) {
        html += `
          <div class="card card-skipped">
            <span class="muted" style="text-decoration: line-through;">${escapeHtml(m.name)} (skipped today)</span>
            <button type="button" class="text-action text-action-primary" onclick="app.toggleSkip('${m.id}')">Restore</button>
          </div>
        `;
        return;
      }

      const allDone = md.sets.every((s) => s.done);
      html += `
        <section class="card ${allDone ? 'card-done' : ''}">
          <div class="card-header">
            <div>
              <h2 class="card-title">
                ${escapeHtml(m.name)}
                ${allDone ? '<span style="color: var(--success);">✓</span>' : ''}
              </h2>
              <button type="button" class="note-btn" onclick="app.openNoteModal('${m.id}')">
                ${m.note ? `⚙️ ${escapeHtml(m.note)}` : '+ Add seat / pin note'}
              </button>
            </div>
            <button type="button" class="text-action" onclick="app.toggleSkip('${m.id}')">Skip</button>
          </div>

          ${md.readyToBump && last
            ? `<div class="cue-bump">↑ Hit ${last.weight} kg × 12, 12, 12 last time — bumped to ${md.weight} kg! Aim 8–10 reps.</div>`
            : last
              ? `<div class="cue-line">Last: <strong class="tabular">${last.weight} kg × ${last.reps.join(', ')}</strong> · Goal: 8–12 reps</div>`
              : `<div class="cue-line">First session — pick a comfortable weight for 8–12 reps</div>`
          }

          <div class="stepper-row">
            <button type="button" class="step-btn" onclick="app.stepWeight('${m.id}', ${-m.step})">−${m.step}</button>
            <div class="step-val">${md.weight} kg</div>
            <button type="button" class="step-btn" onclick="app.stepWeight('${m.id}', ${m.step})">+${m.step}</button>
          </div>

          <div class="sets-grid">
            ${md.sets.map((s, idx) => `
              <div class="set-pill ${s.done ? 'done' : ''}" onclick="app.toggleSet('${m.id}', ${idx})" role="button" tabindex="0">
                <div class="set-label">Set ${idx + 1}</div>
                <div class="set-reps-row">
                  <button type="button" class="rep-nudge" onclick="app.stepSetReps('${m.id}', ${idx}, -1, event)" aria-label="Decrease reps">−</button>
                  <span class="rep-num">${s.reps}</span>
                  <button type="button" class="rep-nudge" onclick="app.stepSetReps('${m.id}', ${idx}, 1, event)" aria-label="Increase reps">+</button>
                </div>
                <div class="set-status">${s.done ? '✓ Done' : 'Tap ✓'}</div>
              </div>
            `).join('')}
          </div>
        </section>
      `;
    });

    html += `
      <button type="button" class="btn-primary" onclick="app.finishGymSession()">Finish &amp; Save Gym Session</button>
      <button type="button" class="text-action" style="align-self:center;" onclick="app.resetDraft()">Reset today's draft</button>
    `;

    return html;
  }

  function renderWeek() {
    const monday = getMondayOfWeek();
    const todayKey = localDateKey();
    const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const days = dayLabels.map((label, i) => {
      const dt = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
      const key = localDateKey(dt);
      return { label, key, isToday: key === todayKey, acts: state.activities[key] || [] };
    });

    const trainingDays = days.filter((d) => d.acts.includes('gym') || d.acts.includes('climb')).length;
    const yogaDays = days.filter((d) => d.acts.includes('yoga')).length;
    const pct = Math.min(100, Math.round((trainingDays / state.settings.weeklyTarget) * 100));
    const todayActs = state.activities[todayKey] || [];
    const iconMap = { climb: '🧗', gym: '🏋️', yoga: '🧘' };

    // Weight stats
    const wHist = state.weights.slice(-8);
    const wDelta = wHist.length >= 2 ? round1(wHist[wHist.length - 1].kg - wHist[0].kg) : null;

    let html = `
      <section class="card">
        <div class="card-header">
          <div>
            <div class="muted">This Week's Training Target</div>
            <div style="font-size: 22px; font-weight: 700; margin-top: 2px;" class="tabular">
              ${trainingDays} / ${state.settings.weeklyTarget}
              <span class="muted" style="font-weight: 500;">days (Climb + Gym)</span>
            </div>
          </div>
          <span class="badge">🧘 Yoga: ${yogaDays}</span>
        </div>

        <div class="progress-track">
          <div class="progress-fill" style="width: ${pct}%"></div>
        </div>

        <div class="week-strip">
          ${days.map((d) => `
            <button type="button" class="day-cell ${d.isToday ? 'today' : ''}" onclick="app.openDayModal('${d.key}', '${d.label}')">
              <div class="day-name">${d.label}</div>
              <div class="day-icons">${d.acts.length ? d.acts.map((a) => iconMap[a] || '').join('') : '·'}</div>
            </button>
          `).join('')}
        </div>
        <div class="muted" style="margin-top: 8px; text-align: center;">Tap any day above to log or edit past sessions</div>
      </section>

      <section class="card">
        <div class="header-subtitle">One-Tap Check-In (Today)</div>
        <div class="checkin-grid">
          <button type="button" class="checkin-btn ${todayActs.includes('climb') ? 'active' : ''}" onclick="app.toggleActivity('${todayKey}', 'climb')">
            <div class="checkin-emoji">🧗</div>
            <div class="checkin-title">Climbed</div>
            <div class="checkin-sub">${todayActs.includes('climb') ? 'Logged today ✓' : 'Indoor or outdoor'}</div>
          </button>
          <button type="button" class="checkin-btn ${todayActs.includes('yoga') ? 'active' : ''}" onclick="app.toggleActivity('${todayKey}', 'yoga')">
            <div class="checkin-emoji">🧘</div>
            <div class="checkin-title">Yoga Night</div>
            <div class="checkin-sub">${todayActs.includes('yoga') ? 'Logged today ✓' : 'Bonus mobility'}</div>
          </button>
        </div>
      </section>
    `;

    if (state.settings.showWeightCard) {
      html += `
        <section class="card">
          <div class="card-header">
            <div>
              <div class="muted">Weekly Weigh-In (Optional)</div>
              <div style="font-size: 20px; font-weight: 700; margin-top: 2px;" class="tabular">
                ${weightInputKg.toFixed(1)} kg
                ${wDelta !== null ? `<span class="badge ${wDelta <= 0 ? 'badge-success' : ''}" style="margin-left: 6px;">${wDelta > 0 ? '+' : ''}${wDelta.toFixed(1)} kg</span>` : ''}
              </div>
            </div>
            <div>${sparklineSvg(wHist.map((x) => x.kg), '#0f766e')}</div>
          </div>
          <div class="stepper-row">
            <button type="button" class="step-btn" onclick="app.stepBodyWeight(-0.1)">−0.1</button>
            <button type="button" class="btn-pill" onclick="app.saveBodyWeight()">Save ${weightInputKg.toFixed(1)} kg</button>
            <button type="button" class="step-btn" onclick="app.stepBodyWeight(0.1)">+0.1</button>
          </div>
        </section>
      `;
    }

    return html;
  }

  function renderData() {
    // Build recent timeline combining gym sessions + climb/yoga days
    const timeline = [];
    state.gymSessions.forEach((s) => {
      const exCount = (s.exercises || []).length;
      const jogText = s.jog && s.jog.done ? `${s.jog.minutes}m ${s.jog.mode} · ` : '';
      timeline.push({
        id: s.id,
        kind: 'gymSession',
        date: s.date,
        icon: '🏋️',
        text: `${jogText}${exCount} machines${s.durationMin ? ` (${s.durationMin}m)` : ''}`
      });
    });

    Object.entries(state.activities).forEach(([date, acts]) => {
      (acts || []).forEach((a) => {
        if (a === 'climb') timeline.push({ date, kind: 'activity', act: 'climb', icon: '🧗', text: 'Rock climbing' });
        if (a === 'yoga') timeline.push({ date, kind: 'activity', act: 'yoga', icon: '🧘', text: 'Yoga night' });
      });
    });

    timeline.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    return `
      <section class="card">
        <div class="card-header" style="margin-bottom: 10px;">
          <div class="header-subtitle">Machine Progress</div>
          <button type="button" class="text-action text-action-primary" onclick="app.openRoutineModal()">Customize</button>
        </div>
        ${state.machines.map((m) => {
          const hist = getExerciseHistory(m.id, 8);
          const first = hist.length ? hist[0].weight : null;
          const latest = hist.length ? hist[hist.length - 1] : null;
          const diff = first !== null && latest ? round1(latest.weight - first) : null;
          return `
            <div class="list-item">
              <div>
                <div style="font-weight: 700; font-size: 15px;">${escapeHtml(m.name)}</div>
                <div class="muted tabular">
                  ${latest
                    ? `${latest.weight} kg × ${latest.reps.join(', ')}${hist.length >= 2 ? ` (${diff >= 0 ? '+' : ''}${diff} kg)` : ''}`
                    : 'Not logged yet'}
                </div>
              </div>
              <div>${sparklineSvg(hist.map((h) => h.weight))}</div>
            </div>
          `;
        }).join('')}
      </section>

      <section class="card">
        <div class="header-subtitle" style="margin-bottom: 10px;">Recent Activity</div>
        ${timeline.length === 0
          ? '<div class="muted">No sessions logged yet. Finish a gym workout or tap Climbed on the Week tab!</div>'
          : timeline.slice(0, 10).map((item) => `
              <div class="list-item">
                <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                  <span>${item.icon}</span>
                  <div style="min-width:0;">
                    <div style="font-size:14px; font-weight:600;">${escapeHtml(item.text)}</div>
                    <div class="muted">${formatShortDate(item.date)}</div>
                  </div>
                </div>
                ${item.kind === 'gymSession'
                  ? `<button type="button" class="text-action text-action-danger" onclick="app.deleteGymSession('${item.id}')" aria-label="Delete session">✕</button>`
                  : `<button type="button" class="text-action text-action-danger" onclick="app.toggleActivity('${item.date}', '${item.act}')" aria-label="Remove activity">✕</button>`
                }
              </div>
            `).join('')
        }
      </section>

      <section class="card">
        <div class="header-subtitle" style="margin-bottom: 6px;">Settings</div>
        <div class="toggle-row">
          <div>
            <div style="font-weight:600; font-size:14px;">Default Rest Timer</div>
            <div class="muted">Starts automatically after each set</div>
          </div>
          <div class="mode-toggle" style="margin:0;">
            ${[60, 90, 120].map((sec) => `
              <button type="button" class="mode-btn ${state.settings.restSeconds === sec ? 'active' : ''}" onclick="app.setSetting('restSeconds', ${sec})">${sec}s</button>
            `).join('')}
          </div>
        </div>
        <div class="toggle-row">
          <div>
            <div style="font-weight:600; font-size:14px;">Weekly Target Days</div>
            <div class="muted">Climb + Gym combined</div>
          </div>
          <div class="mode-toggle" style="margin:0;">
            ${[2, 3, 4].map((n) => `
              <button type="button" class="mode-btn ${state.settings.weeklyTarget === n ? 'active' : ''}" onclick="app.setSetting('weeklyTarget', ${n})">${n}</button>
            `).join('')}
          </div>
        </div>
        <div class="toggle-row">
          <div style="font-weight:600; font-size:14px;">Show Weekly Weigh-In Card</div>
          <button type="button" class="btn-pill ${state.settings.showWeightCard ? 'done' : ''}" onclick="app.setSetting('showWeightCard', ${!state.settings.showWeightCard})">
            ${state.settings.showWeightCard ? 'Shown' : 'Hidden'}
          </button>
        </div>
        <div class="toggle-row">
          <div style="font-weight:600; font-size:14px;">Rest Timer Chime</div>
          <button type="button" class="btn-pill ${state.settings.soundEnabled ? 'done' : ''}" onclick="app.setSetting('soundEnabled', ${!state.settings.soundEnabled})">
            ${state.settings.soundEnabled ? 'On' : 'Off'}
          </button>
        </div>
      </section>

      <section class="card">
        <div class="header-subtitle">Your Data Asset (Private on Phone)</div>
        <div class="muted" style="margin-top: 4px;">Everything stays locally on your iPhone. Export a backup occasionally to iCloud Files.</div>
        <div class="btn-row">
          <button type="button" class="btn-secondary" onclick="app.exportJSON()">Export JSON</button>
          <button type="button" class="btn-secondary" onclick="app.exportCSV()">Export CSV</button>
        </div>
        <div class="btn-row">
          <button type="button" class="btn-secondary" onclick="app.triggerImport()">Import Backup</button>
          <button type="button" class="btn-secondary" style="color: var(--danger);" onclick="app.confirmClearAll()">Clear All Data</button>
        </div>
      </section>
    `;
  }

  function render() {
    const main = document.getElementById('mainContent');
    const titleEl = document.getElementById('headerTitle');
    const subEl = document.getElementById('headerSubtitle');
    const clockEl = document.getElementById('sessionClock');

    if (activeTab === 'gym') {
      titleEl.textContent = "Today's Gym";
      subEl.textContent = 'Full-Body Machines';
      clockEl.classList.remove('hidden');
      main.innerHTML = renderGym();
    } else if (activeTab === 'week') {
      titleEl.textContent = 'Weekly Rhythm';
      subEl.textContent = 'Climb · Gym · Yoga';
      clockEl.classList.add('hidden');
      main.innerHTML = renderWeek();
    } else {
      titleEl.textContent = 'Progress & Backup';
      subEl.textContent = 'Trends & Data Asset';
      clockEl.classList.add('hidden');
      main.innerHTML = renderData();
    }

    ['gym', 'week', 'data'].forEach((t) => {
      document.getElementById(`tab-${t}`).classList.toggle('active', t === activeTab);
    });
    updateSessionClock();
  }

  // --- Modals ---
  function openModal(title, bodyHtml) {
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = bodyHtml;
    document.getElementById('modalOverlay').classList.remove('hidden');
  }

  function closeModal() {
    document.getElementById('modalOverlay').classList.add('hidden');
  }

  function openNoteModal(machineId) {
    const m = state.machines.find((x) => x.id === machineId);
    if (!m) return;
    openModal(
      `${m.name} Setup Note`,
      `
        <div class="field">
          <label for="noteInput">Seat height, handle or pin note</label>
          <input id="noteInput" class="input" type="text" placeholder="e.g. Seat 4 · Pin 2 · Wide grip" value="${escapeHtml(m.note)}" />
        </div>
        <button type="button" class="btn-primary" onclick="app.saveNote('${m.id}')">Save Note</button>
      `
    );
    setTimeout(() => document.getElementById('noteInput')?.focus(), 50);
  }

  function openDayModal(dateKey, dayLabel) {
    const acts = state.activities[dateKey] || [];
    openModal(
      `${dayLabel} (${dateKey})`,
      `
        <div class="muted" style="margin-bottom: 12px;">Tap to toggle activities for this day:</div>
        <div style="display:flex; flex-direction:column; gap:8px;">
          ${[
            { id: 'climb', label: '🧗 Rock Climbing' },
            { id: 'gym', label: '🏋️ Gym Session' },
            { id: 'yoga', label: '🧘 Yoga Night' }
          ].map((item) => `
            <button type="button" class="btn-secondary" style="display:flex; justify-content:space-between; align-items:center; ${acts.includes(item.id) ? 'background:var(--primary-soft); border-color:var(--primary); color:var(--primary);' : ''}" onclick="app.toggleActivity('${dateKey}', '${item.id}', true)">
              <span>${item.label}</span>
              <strong>${acts.includes(item.id) ? '✓ Logged' : '+ Add'}</strong>
            </button>
          `).join('')}
        </div>
      `
    );
  }

  function openRoutineModal() {
    const presets = [
      { name: 'Seated Leg Curl', defaultWeight: 35, step: 5 },
      { name: 'Lat Pulldown', defaultWeight: 45, step: 5 },
      { name: 'Machine Crunch', defaultWeight: 30, step: 5 }
    ];
    openModal(
      'Customize Machines',
      `
        <div style="margin-bottom: 14px;">
          ${state.machines.map((m, idx) => `
            <div class="list-item">
              <div style="min-width:0; flex:1;">
                <input class="input" style="padding:7px 10px; font-size:14px;" value="${escapeHtml(m.name)}" onchange="app.renameMachine('${m.id}', this.value)" />
                <div style="display:flex; gap:8px; margin-top:6px; align-items:center;">
                  <span class="muted">Step:</span>
                  <button type="button" class="mode-btn ${m.step === 2.5 ? 'active' : ''}" style="border:1px solid var(--border);" onclick="app.setMachineStep('${m.id}', 2.5)">2.5 kg</button>
                  <button type="button" class="mode-btn ${m.step === 5 ? 'active' : ''}" style="border:1px solid var(--border);" onclick="app.setMachineStep('${m.id}', 5)">5 kg</button>
                </div>
              </div>
              <div style="display:flex; flex-direction:column; gap:4px;">
                ${idx > 0 ? `<button type="button" class="text-action" onclick="app.moveMachine(${idx}, -1)">↑</button>` : ''}
                ${state.machines.length > 1 ? `<button type="button" class="text-action text-action-danger" onclick="app.removeMachine('${m.id}')">Remove</button>` : ''}
              </div>
            </div>
          `).join('')}
        </div>

        <div class="field" style="border-top: 1px solid var(--border); padding-top: 12px;">
          <label for="newMachineName">Add a machine</label>
          <div style="display:flex; gap:8px;">
            <input id="newMachineName" class="input" type="text" placeholder="Machine name..." />
            <button type="button" class="btn-pill done" onclick="app.addCustomMachine()">Add</button>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;">
            ${presets.map((p) => `
              <button type="button" class="btn-pill" onclick="app.addPresetMachine('${escapeHtml(p.name)}', ${p.defaultWeight}, ${p.step})">+ ${escapeHtml(p.name)}</button>
            `).join('')}
          </div>
        </div>
      `
    );
  }

  // --- Download Helper ---
  function triggerDownload(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }

  // --- Public API ---
  window.app = {
    switchTab(tab) {
      activeTab = tab;
      render();
      window.scrollTo(0, 0);
    },

    setJogMode(mode) {
      ensureDraft();
      state.draft.jog.mode = mode;
      saveState();
      render();
    },

    stepJog(field, delta) {
      ensureDraft();
      if (field === 'minutes') {
        state.draft.jog.minutes = Math.max(5, Math.min(90, state.draft.jog.minutes + delta));
      } else {
        state.draft.jog.speed = Math.max(3, Math.min(18, round1(state.draft.jog.speed + delta)));
      }
      saveState();
      render();
    },

    toggleJogDone() {
      ensureDraft();
      markSessionStarted();
      state.draft.jog.done = !state.draft.jog.done;
      if (state.draft.jog.done) {
        showToast(`Warmup done: ${state.draft.jog.minutes} min`);
      }
      saveState();
      render();
    },

    stepWeight(machineId, delta) {
      ensureDraft();
      const md = state.draft.machines[machineId];
      if (!md) return;
      md.weight = Math.max(2.5, round1(md.weight + delta));
      saveState();
      render();
    },

    stepSetReps(machineId, setIdx, delta, evt) {
      evt.stopPropagation();
      ensureDraft();
      const s = state.draft.machines[machineId]?.sets[setIdx];
      if (!s) return;
      s.reps = Math.max(1, Math.min(30, s.reps + delta));
      saveState();
      render();
    },

    toggleSet(machineId, setIdx) {
      ensureDraft();
      markSessionStarted();
      const s = state.draft.machines[machineId]?.sets[setIdx];
      if (!s) return;
      s.done = !s.done;
      if (s.done) startTimer(state.settings.restSeconds);
      saveState();
      render();
    },

    toggleSkip(machineId) {
      ensureDraft();
      const md = state.draft.machines[machineId];
      if (!md) return;
      md.skipped = !md.skipped;
      saveState();
      render();
    },

    finishGymSession() {
      ensureDraft();
      const exercises = [];
      state.machines.forEach((m) => {
        const md = state.draft.machines[m.id];
        if (!md || md.skipped) return;
        const doneSets = md.sets.filter((s) => s.done);
        if (doneSets.length > 0) {
          exercises.push({
            machineId: m.id,
            name: m.name,
            weight: md.weight,
            reps: doneSets.map((s) => s.reps)
          });
        }
      });

      if (exercises.length === 0 && !state.draft.jog.done) {
        showToast('Log at least one set or your warmup first.');
        return;
      }

      const todayKey = localDateKey();
      const durationMin = state.draft.startedAt
        ? Math.max(1, Math.round((Date.now() - state.draft.startedAt) / 60000))
        : null;

      state.gymSessions.unshift({
        id: uid(),
        date: todayKey,
        durationMin,
        jog: { ...state.draft.jog },
        exercises
      });

      // Mark today's gym activity on the weekly calendar
      const dayActs = state.activities[todayKey] || [];
      if (!dayActs.includes('gym')) {
        state.activities[todayKey] = [...dayActs, 'gym'];
      }

      state.draft = buildFreshDraft();
      stopTimer();
      saveState();
      showToast('Gym session saved!');
      activeTab = 'week';
      render();
      window.scrollTo(0, 0);
    },

    resetDraft() {
      if (!confirm("Reset today's unfinished workout?")) return;
      state.draft = buildFreshDraft();
      stopTimer();
      saveState();
      render();
      showToast('Draft reset.');
    },

    toggleActivity(dateKey, act, fromModal = false) {
      const current = state.activities[dateKey] || [];
      const exists = current.includes(act);
      if (exists) {
        state.activities[dateKey] = current.filter((a) => a !== act);
        if (state.activities[dateKey].length === 0) delete state.activities[dateKey];
      } else {
        state.activities[dateKey] = [...current, act];
      }
      saveState();
      if (fromModal) {
        const label = parseLocalDate(dateKey).toLocaleDateString(undefined, { weekday: 'short' });
        openDayModal(dateKey, label);
      } else {
        const names = { climb: 'Climbing', yoga: 'Yoga', gym: 'Gym' };
        showToast(exists ? `Removed ${names[act]}` : `Logged ${names[act]}!`);
      }
      render();
    },

    stepBodyWeight(delta) {
      weightInputKg = Math.max(40, Math.min(200, round1(weightInputKg + delta)));
      render();
    },

    saveBodyWeight() {
      const todayKey = localDateKey();
      const existingIdx = state.weights.findIndex((w) => w.date === todayKey);
      if (existingIdx >= 0) {
        state.weights[existingIdx].kg = weightInputKg;
      } else {
        state.weights.push({ date: todayKey, kg: weightInputKg });
        state.weights.sort((a, b) => (a.date > b.date ? 1 : -1));
      }
      saveState();
      showToast(`Saved weigh-in: ${weightInputKg.toFixed(1)} kg`);
      render();
    },

    deleteGymSession(id) {
      if (!confirm('Delete this logged gym session?')) return;
      state.gymSessions = state.gymSessions.filter((s) => s.id !== id);
      saveState();
      render();
      showToast('Session deleted.');
    },

    setSetting(key, val) {
      state.settings[key] = val;
      saveState();
      render();
    },

    openNoteModal,
    openDayModal,
    openRoutineModal,
    closeModal,

    saveNote(machineId) {
      const m = state.machines.find((x) => x.id === machineId);
      const val = (document.getElementById('noteInput')?.value || '').trim();
      if (m) {
        m.note = val;
        saveState();
        closeModal();
        render();
        showToast('Setup note saved.');
      }
    },

    renameMachine(machineId, newName) {
      const trimmed = (newName || '').trim();
      if (!trimmed) return;
      const m = state.machines.find((x) => x.id === machineId);
      if (m) {
        m.name = trimmed;
        saveState();
        render();
      }
    },

    setMachineStep(machineId, step) {
      const m = state.machines.find((x) => x.id === machineId);
      if (m) {
        m.step = step;
        saveState();
        openRoutineModal();
        render();
      }
    },

    moveMachine(idx, dir) {
      const target = idx + dir;
      if (target < 0 || target >= state.machines.length) return;
      const tmp = state.machines[idx];
      state.machines[idx] = state.machines[target];
      state.machines[target] = tmp;
      saveState();
      openRoutineModal();
      render();
    },

    removeMachine(machineId) {
      if (state.machines.length <= 1) return;
      state.machines = state.machines.filter((m) => m.id !== machineId);
      if (state.draft?.machines) delete state.draft.machines[machineId];
      saveState();
      openRoutineModal();
      render();
    },

    addPresetMachine(name, defaultWeight, step) {
      const id = uid();
      state.machines.push({ id, name, note: '', defaultWeight, step });
      ensureDraft();
      saveState();
      openRoutineModal();
      render();
      showToast(`Added ${name}`);
    },

    addCustomMachine() {
      const input = document.getElementById('newMachineName');
      const name = (input?.value || '').trim();
      if (!name) return;
      this.addPresetMachine(name, 30, 2.5);
    },

    exportJSON() {
      const filename = `gymlog-backup-${localDateKey()}.json`;
      const payload = JSON.stringify({ exportedAt: new Date().toISOString(), ...state }, null, 2);
      triggerDownload(filename, payload, 'application/json');
      showToast('JSON backup downloaded.');
    },

    exportCSV() {
      const rows = ['date,type,item,weight_kg,reps_or_detail'];
      state.gymSessions.forEach((s) => {
        if (s.jog && s.jog.done) {
          rows.push(`"${s.date}","warmup","${s.jog.mode}","","${s.jog.minutes} min @ ${s.jog.speed} km/h"`);
        }
        (s.exercises || []).forEach((ex) => {
          rows.push(`"${s.date}","machine","${ex.name.replace(/"/g, '""')}","${ex.weight}","${ex.reps.join(' / ')}"`);
        });
      });
      Object.entries(state.activities).forEach(([date, acts]) => {
        (acts || []).forEach((a) => {
          if (a !== 'gym') rows.push(`"${date}","activity","${a}","","logged"`);
        });
      });
      state.weights.forEach((w) => {
        rows.push(`"${w.date}","weigh_in","body_weight","${w.kg}",""`);
      });
      triggerDownload(`gymlog-history-${localDateKey()}.csv`, rows.join('\n'), 'text/csv;charset=utf-8');
      showToast('CSV history downloaded.');
    },

    triggerImport() {
      document.getElementById('importFileInput')?.click();
    },

    handleImportFile(evt) {
      const file = evt.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!parsed || !Array.isArray(parsed.machines)) {
            throw new Error('Invalid backup file');
          }
          const base = defaultState();
          state = {
            ...base,
            ...parsed,
            settings: { ...base.settings, ...(parsed.settings || {}) }
          };
          ensureDraft();
          saveState();
          render();
          showToast('Backup restored!');
        } catch {
          showToast('Could not read backup JSON.');
        }
      };
      reader.readAsText(file);
      evt.target.value = '';
    },

    confirmClearAll() {
      if (!confirm('Clear all saved workouts, activities, and settings on this phone? Export a backup first if needed.')) {
        return;
      }
      localStorage.removeItem(STORAGE_KEY);
      state = defaultState();
      weightInputKg = 95.0;
      ensureDraft();
      stopTimer();
      render();
      showToast('All local data cleared.');
    },

    adjustTimer,
    stopTimer
  };

  // --- Boot ---
  ensureDraft();
  render();
  clockTicker = setInterval(updateSessionClock, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      updateTimerUI();
      updateSessionClock();
    }
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
