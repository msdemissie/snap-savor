"use strict";

/* ----------------------------- storage ----------------------------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* quota */ } },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

const DEFAULT_PROFILE = { goal: "Eat with more awareness", dietaryPattern: "No preference", allergens: "", healthContext: "", dailyCalorieTarget: 2000 };
const DEFAULT_BACKEND = "https://snap-savor-backend-0ap3.onrender.com";

// FDA Daily Values for a 2,000 kcal diet, scaled to the user's target.
function dailyTargets(cal) {
  const f = (cal || 2000) / 2000;
  return { calories: cal || 2000, protein: 50 * f, carbs: 275 * f, fat: 78 * f, fiber: 28 * f };
}
function pctDaily(range, target) {
  if (!range || !target || target <= 0) return 0;
  return Math.round(((range.low + range.high) / 2 / target) * 100);
}
// Micronutrient Daily Values are fixed (not calorie-scaled).
const MICRO_DV = { calcium: 1300, vitaminA: 900, vitaminC: 90, vitaminD: 20 };
function hasMicros(a) {
  const m = a.micros;
  return !!m && [m.calcium, m.vitaminA, m.vitaminC, m.vitaminD].some((x) => x && x.high > 0);
}
// Repair a mistyped backend URL (missing slashes or scheme) so it is always valid.
function normalizeBackendUrl(raw) {
  let url = (raw || "").trim().replace(/\/+$/, "");
  if (!url) return "";
  url = url.replace(/^(https?):\/{0,2}/i, (_, s) => s.toLowerCase() + "://");
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  return url;
}

const state = {
  screen: "home",
  imageDataUrl: null,
  imageBase64: null,
  mealNote: "",
  guess: null,
  confirmedDish: "",
  questions: [],
  answers: {},
  analysis: null,
  notice: "",
  error: null,
  backendUrl: LS.get("ss_backendUrl", DEFAULT_BACKEND),
  appKey: LS.get("ss_appKey", ""),
  profile: Object.assign({}, DEFAULT_PROFILE, LS.get("ss_profile", {})),
  history: LS.get("ss_history", []),
  learning: LS.get("ss_learning", []),
  summaryDay: "today",
  missingMeals: [],
  // Per-meal include/exclude and portion multiplier, keyed by meal id:
  // { [id]: { included: bool, factor: number } }
  mealAdjust: {},
  editingMealId: null,
  dailySummary: null,
  dailyPromptOptIn: LS.get("ss_dailyPrompt", null), // null = never asked
};

/* --------------------------- daily summary ------------------------- */
function dayIndex(ms) { const d = new Date(ms); return Math.floor((ms - d.getTimezoneOffset() * 60000) / 86400000); }
// Include/exclude + portion multiplier for one scanned meal.
function adjustFor(id) {
  const a = state.mealAdjust[id];
  return { included: a ? a.included !== false : true, factor: a && a.factor > 0 ? a.factor : 1 };
}
function setAdjust(id, patch) {
  state.mealAdjust[id] = Object.assign({ included: true, factor: 1 }, state.mealAdjust[id], patch);
}
function scaleRange(r, f) {
  if (!r) return r;
  return { low: Math.round(r.low * f), high: Math.round(r.high * f), unit: r.unit };
}
function scaleAnalysis(a, f) {
  if (f === 1) return a;
  const out = Object.assign({}, a);
  out.calories = scaleRange(a.calories, f);
  if (a.macros) {
    out.macros = {};
    ["protein", "carbs", "fat", "fiber"].forEach((k) => { out.macros[k] = scaleRange(a.macros[k], f); });
  }
  if (a.micros) {
    out.micros = {};
    ["calcium", "vitaminA", "vitaminC", "vitaminD"].forEach((k) => { out.micros[k] = scaleRange(a.micros[k], f); });
  }
  return out;
}
// Formats a multiplier the way a person would say it: 0.5×, 1×, 2×.
function factorLabel(f) {
  if (Math.abs(f - 1) < 0.001) return "1×";
  return (Math.round(f * 100) / 100).toString().replace(/\.00$/, "") + "×";
}
// Meals for the day, after include/exclude and portion scaling.
function adjustedMealsForDay(day) {
  return mealsForDay(day)
    .filter((m) => adjustFor(m.id).included)
    .map((m) => Object.assign({}, m, { analysis: scaleAnalysis(m.analysis, adjustFor(m.id).factor), _factor: adjustFor(m.id).factor }));
}
function mealsForDay(day) {
  const today = dayIndex(Date.now());
  const want = day === "yesterday" ? today - 1 : today;
  return state.history.filter((h) => dayIndex(h.createdAt) === want);
}
function summaryHistoryHints() {
  return state.history.slice(0, 10).map((h) => `${h.analysis.dishName}, ${rangeText(h.analysis.calories)}`);
}

/* ----------------------------- helpers ----------------------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const rangeText = (r) => (!r ? "" : r.low === r.high ? `${r.low} ${r.unit}` : `${r.low}–${r.high} ${r.unit}`);
const isLive = () => !!state.backendUrl;

function priorCases() {
  if (!state.learning.length) return [];
  const corrections = state.learning
    .filter((c) => c.wasCorrected && c.guess && c.confirmed)
    .slice(0, 6)
    .map((c) => `When the photo looked like "${c.guess}", the user confirmed it was actually "${c.confirmed}".`);
  const counts = {};
  state.learning.forEach((c) => { if (c.confirmed) { const k = c.confirmed.toLowerCase(); counts[k] = (counts[k] || 0) + 1; } });
  const frequent = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6).map((e) => e[0]);
  const freqLine = frequent.length ? [`Dishes this user has confirmed before: ${frequent.join(", ")}.`] : [];
  return corrections.concat(freqLine).slice(0, 8);
}

/* ----------------------------- images ------------------------------ */
function loadImage(file) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}
async function scaleToJpeg(img, maxSide, quality) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  canvas.getContext("2d").drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", quality);
}

/* ----------------------------- flow -------------------------------- */
async function onPhoto(file) {
  if (!file) return;
  try {
    const img = await loadImage(file);
    const dataUrl = await scaleToJpeg(img, 1600, 0.84);
    URL.revokeObjectURL(img.src);
    Object.assign(state, {
      imageDataUrl: dataUrl, imageBase64: dataUrl.split(",")[1], mealNote: "",
      guess: null, confirmedDish: "", questions: [], answers: {}, analysis: null, notice: "", error: null,
    });
    render();
    await runAnalysis();
  } catch (e) {
    toast("Could not read that photo.");
  }
}

async function runAnalysis() {
  const identifying = !state.confirmedDish;
  showOverlay(identifying ? "Looking at your plate…" : "Crunching the numbers…");
  try {
    const resp = isLive() ? await callBackend() : demoAnalyze();
    handleResponse(resp);
  } catch (e) {
    hideOverlay();
    toast(e.message || "Analysis failed. Check the server URL and try again.");
  }
}

async function callBackend() {
  const url = state.backendUrl.replace(/\/+$/, "") + "/analyze";
  const headers = { "Content-Type": "application/json" };
  if (state.appKey) headers["x-app-key"] = state.appKey;
  const res = await fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({
      imageBase64: state.imageBase64, mimeType: "image/jpeg", mealNote: state.mealNote,
      confirmedDish: state.confirmedDish, clarificationAnswers: state.answers,
      profile: state.profile, priorCases: priorCases(),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Server error ${res.status}`);
  return {
    needsClarification: data.status === "needs_clarification",
    guess: data.guess || null, questions: data.questions || [],
    analysis: data.analysis || null, notice: data.notice || "",
  };
}

async function handleResponse(resp) {
  if (resp.needsClarification) {
    const prefill = state.confirmedDish || (resp.guess && resp.guess.dishName) || "";
    Object.assign(state, {
      screen: "confirm", guess: resp.guess || state.guess, confirmedDish: prefill,
      questions: resp.questions || [], notice: resp.notice, error: null,
    });
    hideOverlay(); render(); return;
  }
  const a = resp.analysis;
  if (!a) { hideOverlay(); toast("The server returned no analysis."); return; }

  let thumb = state.imageDataUrl;
  try { if (state.imageDataUrl) { const img = await loadImage(await (await fetch(state.imageDataUrl)).blob()); thumb = await scaleToJpeg(img, 360, 0.6); } } catch {}
  const entry = { id: Date.now(), createdAt: Date.now(), imageDataUrl: thumb, analysis: a };
  state.history = [entry].concat(state.history).slice(0, 30);

  const guessed = (state.guess && state.guess.dishName) || "";
  const confirmed = a.dishName || "";
  if (confirmed) {
    const c = { guess: guessed, confirmed, wasCorrected: !!guessed && guessed.toLowerCase() !== confirmed.toLowerCase(), createdAt: Date.now() };
    state.learning = [c].concat(state.learning).slice(0, 50);
    LS.set("ss_learning", state.learning);
  }
  LS.set("ss_history", state.history);
  Object.assign(state, { screen: "result", analysis: a, notice: resp.notice, error: null });
  hideOverlay(); render();
}

async function buildDailySummary() {
  const meals = adjustedMealsForDay(state.summaryDay);
  if (!meals.length && !state.missingMeals.length) {
    toast("Include at least one meal, or describe what you ate.");
    return;
  }
  showOverlay("Adding up your day…");
  try {
    const summary = isLive() ? await callDailySummary(meals) : demoDailySummary(meals);
    state.dailySummary = summary;
    state.screen = "daySummary";
    hideOverlay();
    render();
  } catch (e) {
    hideOverlay();
    toast(e.message || "Could not build the summary. Try again.");
  }
}

async function callDailySummary(meals) {
  const url = state.backendUrl.replace(/\/+$/, "") + "/daily-summary";
  const headers = { "Content-Type": "application/json" };
  if (state.appKey) headers["x-app-key"] = state.appKey;
  const res = await fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({
      date: state.summaryDay,
      meals: meals.map((m) => ({
        dishName: m.analysis.dishName, calories: m.analysis.calories,
        macros: m.analysis.macros, micros: m.analysis.micros,
        // Values above are already scaled; servings tells the model why.
        servings: m._factor || 1,
      })),
      missingItems: state.missingMeals,
      historyHints: summaryHistoryHints(),
      profile: state.profile,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Server error ${res.status}`);
  data.mealCount = meals.length;
  return data;
}

function demoDailySummary(meals) {
  const r = (l, h, u) => ({ low: l, high: h, unit: u });
  const sum = (pick, unit) => {
    let lo = 0, hi = 0;
    meals.forEach((m) => { const v = pick(m.analysis); if (v) { lo += v.low; hi += v.high; } });
    return r(lo, hi, unit);
  };
  const per = 150, perHi = 320, n = state.missingMeals.length;
  const cal = sum((a) => a.calories, "kcal");
  return {
    headline: "Your day in demo mode",
    narrative: "This demo totals the meals saved on this device and adds a flat placeholder for anything you described. Connect a server for a real estimate of un-photographed items.",
    totals: {
      calories: r(cal.low + per * n, cal.high + perHi * n, "kcal"),
      protein: sum((a) => a.macros && a.macros.protein, "g"),
      carbs: sum((a) => a.macros && a.macros.carbs, "g"),
      fat: sum((a) => a.macros && a.macros.fat, "g"),
      fiber: sum((a) => a.macros && a.macros.fiber, "g"),
      calcium: sum((a) => a.micros && a.micros.calcium, "mg"),
      vitaminA: sum((a) => a.micros && a.micros.vitaminA, "mcg"),
      vitaminC: sum((a) => a.micros && a.micros.vitaminC, "mg"),
      vitaminD: sum((a) => a.micros && a.micros.vitaminD, "mcg"),
    },
    estimatedItems: state.missingMeals.map((d) => ({ description: d, calories: r(per, perHi, "kcal"), basis: "Demo placeholder, not a real estimate", confidence: "Low" })),
    wentWell: [
      `You logged ${meals.length} meal${meals.length === 1 ? "" : "s"} — tracking itself builds awareness.`,
      "Describing what you didn't photograph keeps the day's picture honest.",
    ],
    worthWatching: [
      "Demo mode cannot judge your actual food, so treat these numbers as illustration only.",
      "Un-photographed items are the biggest source of error in any daily total.",
    ],
    uncertainty: "Very high. This is a demonstration, not an estimate of what you actually ate.",
    mealCount: meals.length,
  };
}

function startNewMeal() {
  Object.assign(state, { screen: "home", imageDataUrl: null, imageBase64: null, mealNote: "", guess: null, confirmedDish: "", questions: [], answers: {}, analysis: null, notice: "", error: null });
  render();
}

/* --------------------------- demo mode ----------------------------- */
function demoAnalyze() {
  if (!state.confirmedDish) {
    const learned = priorCases().map((l) => { const m = /confirmed before: ([^,.]+)/i.exec(l); return m ? m[1].trim() : null; }).find(Boolean);
    return {
      needsClarification: true,
      guess: { dishName: cap(learned || state.mealNote || "Colorful grain bowl"), emoji: "🥗", confidence: learned ? "High" : "Medium", alternatives: ["Poke bowl", "Burrito bowl", "Veggie Buddha bowl"] },
      questions: [
        { id: "portion", question: "How big is the portion?", options: ["Small", "Medium", "Large"], allowFreeText: false },
        { id: "extras", question: "Any oil, butter, dressing, or sauce?", options: ["None", "A little", "A generous amount"], allowFreeText: false },
      ],
      analysis: null,
      notice: "Demo mode shows the confirm-and-estimate experience without inspecting the photo. Add a server URL in Settings for live analysis.",
    };
  }
  const dish = cap(state.confirmedDish || state.mealNote || "Mixed meal");
  const portion = (state.answers.portion || "").toLowerCase();
  const extras = (state.answers.extras || "").toLowerCase();
  const adj = (portion.includes("large") ? 170 : portion.includes("small") ? -100 : 0) + (extras.includes("generous") ? 160 : extras.includes("little") ? 70 : 0);
  const r = (l, h, u) => ({ low: l, high: h, unit: u });
  const analysis = {
    dishName: dish, emoji: "🥗",
    summary: "A demonstration estimate based on the dish you confirmed and your answers, not visual recognition of the photo.",
    calories: r(430 + adj, 610 + adj, "kcal"),
    macros: { protein: r(18, 27, "g"), carbs: r(52, 74, "g"), fat: r(16, 27, "g"), fiber: r(8, 13, "g") },
    micros: { calcium: r(120, 220, "mg"), vitaminA: r(180, 420, "mcg"), vitaminC: r(15, 45, "mg"), vitaminD: r(1, 4, "mcg") },
    ingredients: [
      { name: "Grain or starch base", amount: "1–1½ cups", confidence: "Low", evidence: "Assumed from demo dish type" },
      { name: "Vegetables", amount: "1–2 cups", confidence: "Low", evidence: "Typical recipe pattern" },
      { name: "Protein", amount: "3–5 oz", confidence: "Low", evidence: "Typical balanced serving" },
      { name: "Dressing or cooking fat", amount: state.answers.extras || "Some", confidence: "Medium", evidence: "Provided by you" },
    ],
    positives: ["Potentially fiber-rich if the base is whole grain", "Protein and vegetables can improve fullness"],
    watchouts: ["Sauces and oils can shift calories substantially", "Restaurant portions may contain more sodium than a home recipe"],
    possibleAllergens: ["Exact allergens are unknown in demo mode", "Check sauces for sesame, soy, dairy, or gluten"],
    sodiumNote: "Cannot be estimated reliably without the recipe or brand details.",
    glucoseNote: "A larger starch portion may raise blood glucose more quickly; protein, fiber, and fat can slow the meal's absorption.",
    personalizedNote: `Goal: ${state.profile.goal}. Dietary pattern: ${state.profile.dietaryPattern}. ${state.profile.allergens ? "Avoid your saved allergens: " + state.profile.allergens + "." : "No allergens saved."}`,
    uncertainty: "High. This demo is intentionally not claiming to recognize the image. Live mode grounds the estimate in visual evidence and web sources.",
    sources: [], demo: true,
  };
  return { needsClarification: false, guess: null, questions: [], analysis, notice: "Demo result — connect the server for live photo analysis." };
}

/* --------------------------- rendering ----------------------------- */
function modePill() {
  const live = isLive();
  return `<span class="pill"><span class="dot" style="background:${live ? "var(--basil)" : "var(--citrus)"}"></span>${live ? "LIVE" : "DEMO"}</span>`;
}
const LOGO = `<svg viewBox="0 0 108 108" aria-hidden="true"><path d="M24,58 A30,30 0 0 0 84,58 L74,58 A20,20 0 0 1 34,58 Z" fill="#fff"/><path d="M52,54 L52,42 Q52,39 54,39 Q56,39 56,42 L56,54 Z" fill="#FFC24D"/><path d="M54,52 C43,52 37,44 39,34 C50,34 56,42 54,52 Z" fill="#FFC24D"/><path d="M54,50 C65,50 71,42 69,32 C58,32 52,40 54,50 Z" fill="#FFB020"/></svg>`;

function render() {
  const app = $("#app");
  app.innerHTML = ({ home: homeView, confirm: confirmView, result: resultView, history: historyView, settings: settingsView, daySetup: daySetupView, daySummary: daySummaryView }[state.screen] || homeView)();
  wire();
  window.scrollTo(0, 0);
}

function homeView() {
  const p = state.profile;
  const standalone = window.matchMedia("(display-mode: standalone)").matches;
  return `
  <div class="topbar">
    <div class="mark">${LOGO}</div>
    <div class="wordmark grow">Snap <span class="amp">&amp;</span> Savor</div>
    ${modePill()}
  </div>
  <section class="hero hero-home">
    <img src="img/hero_meal.jpg" alt="A healthy bowl of food" />
    <div class="scrim"></div>
    <div class="content">
      <p class="eyebrow">AI nutrition, honestly</p>
      <h1>Know what's<br/>on your plate.</h1>
      <p class="sub">Snap a meal. We identify the dish, you confirm, and get calories, macros, and honest health tips in seconds.</p>
      <div style="height:18px"></div>
      <button class="btn btn-white" data-act="camera">Scan a meal</button>
      <button class="btn-link" data-act="gallery">Upload from library</button>
    </div>
  </section>
  <div class="screen stack">
    <div>
      <div class="label">How it works</div>
      <div class="steps" style="margin-top:12px">
        <div class="step"><div class="num">01</div><div><b>Scan</b><span>One clear photo of your meal.</span></div></div>
        <div class="step"><div class="num">02</div><div><b>Confirm</b><span>We guess the dish — you tap to confirm or fix it.</span></div></div>
        <div class="step"><div class="num">03</div><div><b>Savor</b><span>Calorie &amp; macro ranges, health tips, and sources.</span></div></div>
      </div>
    </div>
    <div class="rowcard" data-act="daySetup">
      <div class="grow"><b style="color:var(--kale)">Summarize your day</b><div class="muted small">Totals, highlights, and anything you didn't photograph.</div></div>
      <div class="edit">→</div>
    </div>
    <div>
      <div class="label">Why Snap &amp; Savor</div>
      <div class="feature" style="margin-top:12px">
        <img src="img/feature_bowl.jpg" alt="" />
        <div class="body"><h3>Honest by design</h3><p class="muted small" style="margin:0">Real ranges, ingredient confidence, and cited sources — never fake precision.</p></div>
      </div>
    </div>
    <div class="rowcard" data-act="settings">
      <div class="accent"></div>
      <div class="grow"><b style="color:var(--kale)">Tuned to your goals</b><div class="muted small">${esc(p.goal)} · ${esc(p.dietaryPattern)}</div></div>
      <div class="edit">Edit</div>
    </div>
    <div class="btnrow">
      <button class="btn-ghost" data-act="history">History (${state.history.length})</button>
      <button class="btn-ghost" data-act="settings">Settings</button>
    </div>
    ${standalone ? "" : `<div class="install-hint">Tip: add Snap &amp; Savor to your home screen — on iPhone tap the Share icon → “Add to Home Screen”; on Android use the browser menu → “Install app”.</div>`}
    <p class="disclaimer">Estimates are educational, not medical advice. Ingredients and portions can be hidden or misidentified.</p>
  </div>`;
}

function confirmView() {
  const g = state.guess;
  const answered = state.questions.every((q) => (state.answers[q.id] || "").trim());
  const ready = state.confirmedDish.trim() && answered;
  const seenBefore = state.learning.some((c) => c.confirmed && (c.confirmed.toLowerCase() === ((g && g.dishName) || "").toLowerCase() || c.confirmed.toLowerCase() === state.confirmedDish.toLowerCase()));
  const confClass = g ? ({ high: "high", low: "low" }[(g.confidence || "").toLowerCase()] || "") : "";
  return `
  <div class="screen stack">
    <div class="backhead"><button class="backbtn" data-act="home">‹</button><div><h2>Is this your meal?</h2><p>Confirm the dish so we estimate the right thing.</p></div></div>
    <div class="hero hero-photo" style="margin:0;height:300px;border-radius:26px">
      <img src="${esc(state.imageDataUrl)}" alt="Your meal" />
      <div class="scrim"></div>
      <div class="content">
        <div><span class="eyebrow" style="margin:0">We think this is</span> ${g ? `<span class="confpill ${confClass}">${esc(g.confidence)} match</span>` : ""}</div>
        <div class="dish">${esc(state.confirmedDish || (g && g.dishName) || "This dish")}</div>
        ${seenBefore ? `<div class="confbadge"><span class="dot"></span>Recognized from your history</div>` : ""}
      </div>
    </div>
    <div class="card">
      <h3>Not quite right?</h3>
      ${g && g.alternatives && g.alternatives.length ? `<div class="chips" style="margin:10px 0">${g.alternatives.map((o) => `<button class="chip ${state.confirmedDish === o ? "sel" : ""}" data-alt="${esc(o)}">${esc(o)}</button>`).join("")}</div>` : ""}
      <label class="field"><span>Dish name</span><input type="text" id="dishInput" value="${esc(state.confirmedDish)}" placeholder="Type the real dish" /></label>
    </div>
    ${state.questions.map((q) => `
      <div class="card">
        <h3 style="font-size:16px">${esc(q.question)}</h3>
        <div class="chips" style="margin-top:10px">${(q.options || []).map((o) => `<button class="chip ${state.answers[q.id] === o ? "sel" : ""}" data-q="${esc(q.id)}" data-opt="${esc(o)}">${esc(o)}</button>`).join("")}</div>
      </div>`).join("")}
    <label class="field"><span>Add a detail (optional)</span><textarea id="noteInput" placeholder="e.g. cooked in olive oil; large plate">${esc(state.mealNote)}</textarea></label>
    ${state.notice ? `<div class="note">${esc(state.notice)}</div>` : ""}
    <button class="btn btn-primary" data-act="reveal" ${ready ? "" : "disabled"}>Reveal nutrition</button>
    ${ready ? "" : `<p class="disclaimer">Confirm the dish and answer the quick checks to continue.</p>`}
  </div>`;
}

function bullets(title, items, cls) {
  if (!items || !items.length) return "";
  return `<div class="bullets ${cls}"><h3>${esc(title)}</h3><ul>${items.map((b) => `<li>${esc(b)}</li>`).join("")}</ul></div>`;
}

function resultView() {
  const a = state.analysis; if (!a) return homeView();
  const m = a.macros;
  const target = Number(state.profile.dailyCalorieTarget) || 2000;
  const daily = dailyTargets(target);
  const tl = target.toLocaleString();
  return `
  <div class="screen flush">
    <section class="hero hero-photo full">
      <img src="${esc(state.imageDataUrl)}" alt="Your meal" />
      <div class="scrim"></div>
      <div class="topright">${modePill()}</div>
      <div class="content">
        <p class="eyebrow" style="margin:0">Your meal</p>
        <div class="dish">${esc(a.dishName)}</div>
        <div class="kcal">${esc(rangeText(a.calories))}</div>
        <div class="kcal-label">estimated calories · ≈${pctDaily(a.calories, daily.calories)}% of a ${tl} kcal day</div>
      </div>
    </section>
    <div class="screen stack">
      ${state.notice ? `<div class="note">${esc(state.notice)}</div>` : ""}
      <div class="card">
        <p style="margin:0 0 16px;line-height:1.4;font-size:14px">${esc(a.summary)}</p>
        <div class="macros">
          <div class="m"><b>${esc(rangeText(m.protein))}</b><span>Protein</span><span class="pct">≈${pctDaily(m.protein, daily.protein)}%</span></div>
          <div class="m"><b>${esc(rangeText(m.carbs))}</b><span>Carbs</span><span class="pct">≈${pctDaily(m.carbs, daily.carbs)}%</span></div>
          <div class="m"><b>${esc(rangeText(m.fat))}</b><span>Fat</span><span class="pct">≈${pctDaily(m.fat, daily.fat)}%</span></div>
          <div class="m"><b>${esc(rangeText(m.fiber))}</b><span>Fiber</span><span class="pct">≈${pctDaily(m.fiber, daily.fiber)}%</span></div>
        </div>
        ${hasMicros(a) ? `<div class="macros" style="margin-top:14px">
          <div class="m"><b>${esc(rangeText(a.micros.calcium))}</b><span>Calcium</span><span class="pct">≈${pctDaily(a.micros.calcium, MICRO_DV.calcium)}%</span></div>
          <div class="m"><b>${esc(rangeText(a.micros.vitaminA))}</b><span>Vit A</span><span class="pct">≈${pctDaily(a.micros.vitaminA, MICRO_DV.vitaminA)}%</span></div>
          <div class="m"><b>${esc(rangeText(a.micros.vitaminC))}</b><span>Vit C</span><span class="pct">≈${pctDaily(a.micros.vitaminC, MICRO_DV.vitaminC)}%</span></div>
          <div class="m"><b>${esc(rangeText(a.micros.vitaminD))}</b><span>Vit D</span><span class="pct">≈${pctDaily(a.micros.vitaminD, MICRO_DV.vitaminD)}%</span></div>
        </div>` : ""}
        <div class="dvnote">
          <span>≈ % of daily values for a ${tl} kcal target.</span>
          <a data-act="settings">Adjust</a>
        </div>
      </div>
      ${bullets("What's great", a.positives, "good")}
      ${bullets("Worth watching", a.watchouts, "watch")}
      <div class="card">
        <h3>Likely ingredients</h3>
        ${(a.ingredients || []).map((i) => `<div class="ing"><div class="top"><div class="name">${esc(i.name)}</div>${i.amount ? `<div class="amt">${esc(i.amount)}</div>` : ""}</div><div class="ev">${esc(i.confidence)} confidence · ${esc(i.evidence)}</div></div>`).join("")}
      </div>
      <div class="card">
        <h3>Health context</h3>
        ${kv("Sodium", a.sodiumNote)}${kv("Blood glucose", a.glucoseNote)}${kv("For your profile", a.personalizedNote)}${a.possibleAllergens && a.possibleAllergens.length ? kv("Possible allergens", a.possibleAllergens.join(" · ")) : ""}
      </div>
      ${bullets("How certain is this?", [a.uncertainty], "neutral")}
      ${a.sources && a.sources.length ? `<div class="card"><h3>Sources consulted</h3>${a.sources.map((s) => `<a class="source" href="${esc(s.url)}" target="_blank" rel="noopener"><div class="t">${esc(s.title)}</div>${s.note ? `<div class="n">${esc(s.note)}</div>` : ""}<div class="u">${esc(s.url)}</div></a>`).join("")}</div>` : ""}
      <div class="note">This is an estimate, not a diagnosis or a substitute for professional care. If you have a severe allergy or medically prescribed diet, verify ingredients with the cook or package label.</div>
      <button class="btn btn-kale" data-act="home">Scan another meal</button>
    </div>
  </div>`;
}
function kv(k, v) { return v ? `<div class="kv"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>` : ""; }

function daySetupView() {
  const meals = mealsForDay(state.summaryDay);
  const includedCount = meals.filter((m) => adjustFor(m.id).included).length;
  const ready = includedCount || state.missingMeals.length;
  return `
  ${state.editingMealId != null ? mealDialog(meals.find((m) => String(m.id) === String(state.editingMealId))) : ""}
  <div class="screen stack">
    <div class="backhead"><button class="backbtn" data-act="home">‹</button><div><h2>Summarize your day</h2><p>Add up everything you ate, including what you didn't photograph.</p></div></div>
    <div class="chips">
      <button class="chip ${state.summaryDay === "today" ? "sel" : ""}" data-day="today">Today</button>
      <button class="chip ${state.summaryDay === "yesterday" ? "sel" : ""}" data-day="yesterday">Yesterday</button>
    </div>
    <div class="card">
      <h3>Photographed meals (${includedCount}/${meals.length})</h3>
      ${meals.length === 0
        ? `<p class="muted small" style="margin:6px 0 0">No meals were scanned on this day. You can still describe what you ate below.</p>`
        : meals.map((m) => {
            const adj = adjustFor(m.id);
            const scaled = scaleAnalysis(m.analysis, adj.factor);
            return `<div class="mealrow ${adj.included ? "" : "off"}">
              <button class="tick ${adj.included ? "on" : ""}" data-toggle="${m.id}" aria-label="${adj.included ? "Exclude" : "Include"} ${esc(m.analysis.dishName)}">${adj.included ? "✓" : ""}</button>
              <div class="mealinfo">
                <div class="name">${esc(m.analysis.dishName)}</div>
                <div class="sub">${esc(rangeText(scaled.calories))}${adj.factor !== 1 ? ` · ${factorLabel(adj.factor)} portion` : ""}${adj.included ? "" : " · excluded"}</div>
              </div>
              <a class="adjustlink" data-edit="${m.id}">Adjust</a>
            </div>`;
          }).join("")}
    </div>
    <div class="card">
      <h3>Anything you didn't photograph?</h3>
      <p class="muted small" style="margin:6px 0 10px">Describe each missed meal, snack, or drink. We'll estimate it using your past meals as a guide.</p>
      ${state.missingMeals.map((m, i) => `<div class="dvnote" style="border:0;padding:6px 0;margin:0"><span style="color:var(--ink)">• ${esc(m)}</span><a data-rm="${i}" style="color:var(--tangerine)">Remove</a></div>`).join("")}
      <label class="field"><span>e.g. large oat latte; two slices of toast</span><input type="text" id="missingInput" placeholder="Describe an item" /></label>
      <button class="btn-ghost" data-act="addMissing" style="width:100%;margin-top:10px">Add item</button>
    </div>
    <div class="note">This summary is optional and runs only when you ask for it.</div>
    <button class="btn btn-primary" data-act="buildSummary" ${ready ? "" : "disabled"}>Summarize my day</button>
  </div>`;
}

// Per-meal adjustment dialog: include/exclude and portion multiplier.
function mealDialog(meal) {
  if (!meal) return "";
  const adj = adjustFor(meal.id);
  const scaled = scaleAnalysis(meal.analysis, adj.factor);
  const presets = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];
  return `
  <div class="modal-wrap" data-act="closeDialog">
    <div class="modal" data-stop="1">
      <h3>${esc(meal.analysis.dishName)}</h3>
      <p class="muted small" style="margin:2px 0 14px">Scanned ${new Date(meal.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · originally ${esc(rangeText(meal.analysis.calories))}</p>

      <div class="dlgrow">
        <div><b>Include in summary</b><div class="muted small">Turn off to leave this meal out.</div></div>
        <button class="switch ${adj.included ? "on" : ""}" data-dlg-toggle="${meal.id}" role="switch" aria-checked="${adj.included}"><span></span></button>
      </div>

      <div class="${adj.included ? "" : "dimmed"}">
        <div style="margin-top:16px"><b>Portion eaten</b><div class="muted small">Use a fraction if you ate less, or a multiple if you repeated it.</div></div>
        <div class="chips" style="margin-top:10px">
          ${presets.map((p) => `<button class="chip ${Math.abs(adj.factor - p) < 0.001 ? "sel" : ""}" data-factor="${p}">${factorLabel(p)}</button>`).join("")}
        </div>
        <label class="field"><span>Or enter your own (e.g. 0.5 or 2.5)</span><input type="number" step="0.25" min="0.1" max="10" id="factorInput" value="${adj.factor}" /></label>
        <div class="dvnote" style="margin-top:10px">
          <span>Counts as <b style="color:var(--kale)">${esc(rangeText(scaled.calories))}</b> toward your day.</span>
        </div>
      </div>

      <button class="btn btn-primary" data-act="closeDialog" style="margin-top:16px">Done</button>
    </div>
  </div>`;
}

function daySummaryView() {
  const s = state.dailySummary; if (!s) return homeView();
  const t = s.totals || {};
  const target = Number(state.profile.dailyCalorieTarget) || 2000;
  const daily = dailyTargets(target);
  const tl = target.toLocaleString();
  const macro = (v, label, dv) => `<div class="m"><b>${esc(rangeText(v))}</b><span>${label}</span><span class="pct">≈${pctDaily(v, dv)}%</span></div>`;
  return `
  <div class="screen stack">
    <div class="backhead"><button class="backbtn" data-act="daySetup">‹</button><div><h2>${state.summaryDay === "today" ? "Today's summary" : "Yesterday's summary"}</h2><p>${esc(s.headline || "")}</p></div></div>
    <div class="card" style="background:linear-gradient(135deg,#0E5C3B,#1E9E5E);color:#fff">
      <div style="font-size:11px;font-weight:800;letter-spacing:1.1px;opacity:.85">DAY TOTAL</div>
      <div style="font-size:38px;font-weight:900">${esc(rangeText(t.calories))}</div>
      <div style="font-size:13px;opacity:.85">≈${pctDaily(t.calories, daily.calories)}% of a ${tl} kcal target · ${s.mealCount || 0} meal${(s.mealCount || 0) === 1 ? "" : "s"} scanned</div>
    </div>
    <div class="card">
      <p style="margin:0 0 16px;line-height:1.4;font-size:14px">${esc(s.narrative || "")}</p>
      <div class="macros">
        ${macro(t.protein, "Protein", daily.protein)}${macro(t.carbs, "Carbs", daily.carbs)}${macro(t.fat, "Fat", daily.fat)}${macro(t.fiber, "Fiber", daily.fiber)}
      </div>
      <div class="macros" style="margin-top:14px">
        ${macro(t.calcium, "Calcium", MICRO_DV.calcium)}${macro(t.vitaminA, "Vit A", MICRO_DV.vitaminA)}${macro(t.vitaminC, "Vit C", MICRO_DV.vitaminC)}${macro(t.vitaminD, "Vit D", MICRO_DV.vitaminD)}
      </div>
      <div class="dvnote"><span>≈ % of daily values for a ${tl} kcal target.</span></div>
    </div>
    ${(s.estimatedItems || []).length ? `<div class="card"><h3>Estimated from your description</h3>${s.estimatedItems.map((i) => `<div class="ing"><div class="top"><div class="name">${esc(i.description)}</div><div class="amt">${esc(rangeText(i.calories))}</div></div><div class="ev">${esc(i.confidence)} confidence · ${esc(i.basis)}</div></div>`).join("")}</div>` : ""}
    ${bullets("What went well", s.wentWell, "good")}
    ${bullets("Worth watching", s.worthWatching, "watch")}
    ${bullets("How certain is this?", [s.uncertainty], "neutral")}
    <div class="note">Daily totals are educational estimates, not medical advice. Un-photographed items and hidden oils, sauces, and portions are the biggest sources of error.</div>
    <button class="btn btn-kale" data-act="home">Done</button>
  </div>`;
}

function historyView() {
  return `
  <div class="screen stack">
    <div class="backhead"><button class="backbtn" data-act="home">‹</button><div><h2>Meal history</h2><p>Your last ${state.history.length} estimates are stored on this device.</p></div></div>
    ${state.history.length === 0 ? `<div class="note">No meals yet. Scan your first photo to begin.</div>` : state.history.map((h, i) => `
      <div class="rowcard histrow" data-hist="${i}">
        <img class="thumb" src="${esc(h.imageDataUrl || "")}" alt="" />
        <div class="h grow"><b>${esc(h.analysis.dishName)}</b><div class="k">${esc(rangeText(h.analysis.calories))}</div><div class="d">${new Date(h.createdAt).toLocaleString()}</div></div>
      </div>`).join("")}
    ${state.history.length ? `<button class="btn-ghost" data-act="clear" style="color:var(--berry)">Clear history</button>` : ""}
  </div>`;
}

function settingsView() {
  const p = state.profile;
  return `
  <div class="screen stack">
    <div class="backhead"><button class="backbtn" data-act="home">‹</button><div><h2>Settings &amp; profile</h2><p>Personalize context and connect live analysis.</p></div></div>
    <div class="card">
      <h3>Analysis server</h3>
      <label class="field"><span>Backend URL (leave blank for demo mode)</span><input type="url" id="setBackend" value="${esc(state.backendUrl)}" placeholder="https://your-backend.example.com" /></label>
      <label class="field"><span>Access key (optional, if your server requires one)</span><input type="text" id="setKey" value="${esc(state.appKey)}" placeholder="x-app-key" /></label>
      <p class="muted small" style="margin-top:8px">Never paste an OpenAI API key here — the key stays on your server only.</p>
    </div>
    <div class="card">
      <h3>Daily calorie target</h3>
      <label class="field"><span>Calories per day — optional, used to show each meal's % of your day (defaults to 2,000)</span><input type="number" inputmode="numeric" id="setCalorieTarget" value="${esc(p.dailyCalorieTarget || 2000)}" placeholder="2000" /></label>
    </div>
    <div class="card">
      <h3>Your food context</h3>
      <label class="field"><span>Goal</span><input type="text" id="setGoal" value="${esc(p.goal)}" /></label>
      <label class="field"><span>Dietary pattern</span><input type="text" id="setPattern" value="${esc(p.dietaryPattern)}" /></label>
      <label class="field"><span>Allergens to flag</span><input type="text" id="setAllergens" value="${esc(p.allergens)}" /></label>
      <label class="field"><span>Optional health context</span><textarea id="setHealth">${esc(p.healthContext)}</textarea></label>
    </div>
    <div class="note">Your profile and history stay on this device. For live analysis, the current photo, note, answers, and profile are sent to the server you configure.</div>
    <button class="btn btn-primary" data-act="saveSettings">Save settings</button>
  </div>`;
}

/* ----------------------------- events ------------------------------ */
function wire() {
  document.querySelectorAll("[data-act]").forEach((el) => {
    el.onclick = () => act(el.getAttribute("data-act"));
  });
  document.querySelectorAll("[data-alt]").forEach((el) => { el.onclick = () => { state.confirmedDish = el.getAttribute("data-alt"); render(); }; });
  document.querySelectorAll("[data-q]").forEach((el) => { el.onclick = () => { state.answers[el.getAttribute("data-q")] = el.getAttribute("data-opt"); render(); }; });
  document.querySelectorAll("[data-hist]").forEach((el) => { el.onclick = () => openHistory(parseInt(el.getAttribute("data-hist"), 10)); });
  document.querySelectorAll("[data-day]").forEach((el) => { el.onclick = () => { state.summaryDay = el.getAttribute("data-day"); state.dailySummary = null; render(); }; });
  document.querySelectorAll("[data-rm]").forEach((el) => { el.onclick = () => { state.missingMeals.splice(parseInt(el.getAttribute("data-rm"), 10), 1); render(); }; });

  // Daily-summary meal adjustments.
  document.querySelectorAll("[data-toggle]").forEach((el) => {
    el.onclick = () => { const id = el.getAttribute("data-toggle"); setAdjust(id, { included: !adjustFor(id).included }); render(); };
  });
  document.querySelectorAll("[data-edit]").forEach((el) => {
    el.onclick = () => { state.editingMealId = el.getAttribute("data-edit"); render(); };
  });
  document.querySelectorAll("[data-dlg-toggle]").forEach((el) => {
    el.onclick = (e) => { e.stopPropagation(); const id = el.getAttribute("data-dlg-toggle"); setAdjust(id, { included: !adjustFor(id).included }); render(); };
  });
  document.querySelectorAll("[data-factor]").forEach((el) => {
    el.onclick = (e) => { e.stopPropagation(); setAdjust(state.editingMealId, { factor: parseFloat(el.getAttribute("data-factor")) }); render(); };
  });
  document.querySelectorAll("[data-stop]").forEach((el) => { el.onclick = (e) => e.stopPropagation(); });
  const factorInput = $("#factorInput");
  if (factorInput) {
    factorInput.onchange = (e) => {
      const v = parseFloat(e.target.value);
      if (v > 0 && v <= 10) setAdjust(state.editingMealId, { factor: v });
      render();
    };
  }

  const dish = $("#dishInput"); if (dish) dish.oninput = (e) => { state.confirmedDish = e.target.value; syncReveal(); };
  const note = $("#noteInput"); if (note) note.oninput = (e) => { state.mealNote = e.target.value; };
}

function syncReveal() {
  const answered = state.questions.every((q) => (state.answers[q.id] || "").trim());
  const btn = document.querySelector('[data-act="reveal"]');
  if (btn) btn.disabled = !(state.confirmedDish.trim() && answered);
}

function act(a) {
  switch (a) {
    case "camera": $("#cameraInput").click(); break;
    case "gallery": $("#galleryInput").click(); break;
    case "home": startNewMeal(); break;
    case "history": state.screen = "history"; render(); break;
    case "settings": state.screen = "settings"; render(); break;
    case "reveal": runAnalysis(); break;
    case "clear": state.history = []; state.learning = []; LS.del("ss_history"); LS.del("ss_learning"); render(); break;
    case "saveSettings": saveSettings(); break;
    case "daySetup": state.screen = "daySetup"; state.dailySummary = null; state.editingMealId = null; render(); break;
    case "closeDialog": state.editingMealId = null; render(); break;
    case "addMissing": {
      const input = $("#missingInput");
      const v = (input && input.value || "").trim();
      if (v) { state.missingMeals.push(v); render(); }
      break;
    }
    case "buildSummary": buildDailySummary(); break;
  }
}

function openHistory(i) {
  const h = state.history[i]; if (!h) return;
  Object.assign(state, { screen: "result", analysis: h.analysis, imageDataUrl: h.imageDataUrl, notice: h.analysis.demo ? "Saved demo result" : "Saved analysis" });
  render();
}

function saveSettings() {
  state.backendUrl = normalizeBackendUrl($("#setBackend").value || "");
  state.appKey = ($("#setKey").value || "").trim();
  const targetRaw = parseInt($("#setCalorieTarget").value, 10);
  const target = targetRaw >= 800 && targetRaw <= 8000 ? targetRaw : 2000;
  state.profile = {
    goal: $("#setGoal").value || DEFAULT_PROFILE.goal,
    dietaryPattern: $("#setPattern").value || DEFAULT_PROFILE.dietaryPattern,
    allergens: $("#setAllergens").value || "",
    healthContext: $("#setHealth").value || "",
    dailyCalorieTarget: target,
  };
  LS.set("ss_backendUrl", state.backendUrl);
  LS.set("ss_appKey", state.appKey);
  LS.set("ss_profile", state.profile);
  state.screen = "home"; render();
  toast(isLive() ? "Live analysis is configured." : "Demo mode is active.");
}

/* --------------------------- overlay/toast ------------------------- */
function showOverlay(msg) { $("#overlayMsg").textContent = msg; $("#overlay").hidden = false; }
function hideOverlay() { $("#overlay").hidden = true; }
let toastTimer;
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3200); }

/* ------------------------------ boot ------------------------------- */
$("#cameraInput").addEventListener("change", (e) => onPhoto(e.target.files[0]));
$("#galleryInput").addEventListener("change", (e) => onPhoto(e.target.files[0]));
render();

// Browsers cannot reliably fire a scheduled 9:30pm notification (especially on
// iOS), so instead we offer the summary when the app is opened after 9:30pm.
// Opt-in, and asked at most once per day.
(function maybeOfferDailySummary() {
  const now = new Date();
  const after930 = now.getHours() > 21 || (now.getHours() === 21 && now.getMinutes() >= 30);
  if (!after930) return;
  const todayKey = now.toDateString();
  if (LS.get("ss_lastPrompt", "") === todayKey) return;
  if (!mealsForDay("today").length) return;
  LS.set("ss_lastPrompt", todayKey);
  setTimeout(() => {
    const bar = document.createElement("div");
    bar.className = "toast";
    bar.style.display = "flex";
    bar.style.gap = "12px";
    bar.style.alignItems = "center";
    bar.innerHTML = `<span>How did today go?</span>`;
    const yes = document.createElement("a");
    yes.textContent = "Summarize";
    yes.style.cssText = "color:var(--citrus);font-weight:700;cursor:pointer";
    yes.onclick = () => { bar.remove(); state.screen = "daySetup"; render(); };
    const no = document.createElement("a");
    no.textContent = "Not now";
    no.style.cssText = "color:#fff;opacity:.7;cursor:pointer";
    no.onclick = () => bar.remove();
    bar.append(yes, no);
    document.body.appendChild(bar);
  }, 1200);
})();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      // Check for a new deploy whenever the app regains focus.
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) reg.update().catch(() => {});
      });
    }).catch(() => {});

    // When a new service worker takes control, reload once so the running
    // app picks up the new version instead of serving a stale screen.
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloading) return;
      reloading = true;
      location.reload();
    });
  });
}
