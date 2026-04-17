let allCourses = [], filteredCourses = [], selectedId = null, chipFilter = "all", query = "", rendered = 0;
let aiDebounce = null, aiActive = false, aiEnabled = false, aiAbort = null;
const BATCH = 60, $ = id => document.getElementById(id);
const isMobile = () => window.innerWidth <= 720;

/* ═══ ANALYTICS ═══ */
const _trackBuf = [];
let _trackTimer = null;
function track(event, data) {
  _trackBuf.push({ event, data, path: location.pathname, t: Date.now() });
  if (!_trackTimer) _trackTimer = setTimeout(_flushTrack, 2000);
}
function _flushTrack() {
  _trackTimer = null;
  if (!_trackBuf.length) return;
  const batch = _trackBuf.splice(0, 20);
  try { navigator.sendBeacon("/api/track", JSON.stringify(batch)); } catch {}
}
window.addEventListener("beforeunload", _flushTrack);
track("pageview", { referrer: document.referrer, screen: `${screen.width}x${screen.height}` });
const el = {
  list: $("course-list"), count: $("result-count"), search: $("search-input"),
  detail: $("detail"), empty: $("detail-empty"), filterBtn: $("filter-btn"),
  drawer: $("filter-drawer"), sort: $("sort-select"),
  chips: $("quick-chips"), tags: $("active-filters"), pane: $("detail-pane"),
  ragResults: $("rag-results"), ragInd: $("rag-indicator"), back: $("detail-back"),
  aiToggle: $("ai-toggle")
};

/* ═══ COMBOBOX ═══ */
class Combobox {
  constructor(rootEl, options, onChange) {
    this.root = rootEl;
    this.allOptions = options;
    this.value = "";
    this.onChange = onChange;
    this.highlightIdx = -1;
    this.input = rootEl.querySelector(".combo-input");
    this.menu = rootEl.querySelector(".combo-menu");
    this.open = false;
    this.render(options);
    this.bind();
  }
  render(opts) {
    if (!opts.length) { this.menu.innerHTML = `<div class="combo-empty">No matches</div>`; return; }
    this.menu.innerHTML = opts.map((o, i) =>
      `<div class="combo-opt${o.value === this.value ? " selected" : ""}${i === this.highlightIdx ? " highlighted" : ""}" data-value="${esc(o.value)}" data-idx="${i}"><span class="combo-check"></span>${esc(o.label)}</div>`
    ).join("");
  }
  bind() {
    this.input.addEventListener("focus", () => this.show());
    this.input.addEventListener("input", () => {
      const q = this.input.value.toLowerCase();
      const filtered = this.allOptions.filter(o => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
      this.highlightIdx = 0;
      this.render(filtered);
      if (!this.open) this.show();
    });
    this.input.addEventListener("keydown", e => {
      const items = this.menu.querySelectorAll(".combo-opt");
      if (e.key === "ArrowDown") { e.preventDefault(); this.highlightIdx = Math.min(this.highlightIdx + 1, items.length - 1); this.updateHL(items); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.highlightIdx = Math.max(this.highlightIdx - 1, 0); this.updateHL(items); }
      else if (e.key === "Enter") { e.preventDefault(); if (items[this.highlightIdx]) this.select(items[this.highlightIdx].dataset.value); }
      else if (e.key === "Escape") { this.hide(); this.input.blur(); }
    });
    this.menu.addEventListener("click", e => { const opt = e.target.closest(".combo-opt"); if (opt) this.select(opt.dataset.value); });
    document.addEventListener("click", e => { if (!this.root.contains(e.target)) this.hide(); });
  }
  updateHL(items) {
    items.forEach((el, i) => el.classList.toggle("highlighted", i === this.highlightIdx));
    if (items[this.highlightIdx]) items[this.highlightIdx].scrollIntoView({ block: "nearest" });
  }
  select(val) {
    if (this.value === val) { this.value = ""; this.input.value = ""; }
    else { this.value = val; const opt = this.allOptions.find(o => o.value === val); this.input.value = opt ? opt.label : val; }
    this.input.classList.toggle("has-value", !!this.value);
    this.hide(); this.onChange(this.value);
  }
  show() {
    this.open = true; this.root.classList.add("open");
    this.highlightIdx = this.allOptions.findIndex(o => o.value === this.value);
    const q = this.input.value.toLowerCase();
    const filtered = q && !this.value ? this.allOptions.filter(o => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q)) : this.allOptions;
    this.render(filtered);
  }
  hide() {
    this.open = false; this.root.classList.remove("open");
    if (this.value) { const opt = this.allOptions.find(o => o.value === this.value); this.input.value = opt ? opt.label : this.value; }
    else this.input.value = "";
  }
  setOptions(options) { this.allOptions = options; if (this.open) this.render(options); }
  reset() { this.value = ""; this.input.value = ""; this.input.classList.remove("has-value"); }
}

const filters = { dept: "", dist: "", level: "", pdf: "" };
let combos = {};

/* ═══ INIT ═══ */
async function init() {
  skeletons(); initCombos();
  try { const r = await fetch("/api/courses"); allCourses = await r.json(); populateDepts(); applyFilters(); }
  catch { el.list.innerHTML = `<div style="padding:24px;color:var(--red);font-size:.84rem">Could not load courses.</div>`; }
}

function initCombos() {
  const distOpts = [
    { value: "", label: "Any" },
    { value: "EC", label: "EC — Epistemology & Cognition" },
    { value: "EM", label: "EM — Ethical Thought & Moral Values" },
    { value: "HA", label: "HA — Historical Analysis" },
    { value: "LA", label: "LA — Literature & the Arts" },
    { value: "QCR", label: "QCR — Quantitative & Comp. Reasoning" },
    { value: "SA", label: "SA — Social Analysis" },
    { value: "SEL", label: "SEL — Science & Engineering Lab" },
    { value: "SEN", label: "SEN — Science & Engineering Non-lab" }
  ];
  const levelOpts = [{ value: "", label: "Any" }, { value: "1", label: "100-level" }, { value: "2", label: "200-level" }, { value: "3", label: "300-level" }, { value: "4", label: "400-level" }, { value: "5", label: "500+" }];
  const pdfOpts = [{ value: "", label: "Any" }, { value: "pdf", label: "P/D/F allowed" }, { value: "nopdf", label: "No P/D/F" }];
  combos.dept = new Combobox($("combo-dept"), [{ value: "", label: "All departments" }], v => { filters.dept = v; applyFilters(); });
  combos.dist = new Combobox($("combo-dist"), distOpts, v => { filters.dist = v; applyFilters(); });
  combos.level = new Combobox($("combo-level"), levelOpts, v => { filters.level = v; applyFilters(); });
  combos.pdf = new Combobox($("combo-pdf"), pdfOpts, v => { filters.pdf = v; applyFilters(); });
}

function skeletons() {
  let h = ""; for (let i = 0; i < 14; i++) h += `<div class="sk-c"><div class="sk sk-l"></div><div class="sk sk-l"></div><div class="sk sk-l"></div></div>`;
  el.list.innerHTML = h;
}

function populateDepts() {
  const depts = [...new Set(allCourses.map(c => c.dept))].sort();
  combos.dept.setOptions([{ value: "", label: "All departments" }, ...depts.map(d => ({ value: d, label: d }))]);
}

/* ═══ CHIP FILTERS ═══ */
const CHIP_FN = {
  highly_recommended: c => c.tags.highly_recommended,
  easy: c => c.tags.stress_level === "low" || c.tags.ease === "easy" || c.tags.ease === "medium",
  no_exams: c => c.tags.no_exams,
  take_home: c => c.tags.take_home_exams,
  discussion: c => c.tags.discussion_heavy,
  project: c => c.tags.project_heavy,
  seminar: c => c.tags.seminar_style,
  writing: c => c.tags.writing_heavy,
  quantitative: c => c.tags.quantitative,
  interesting: c => c.tags.interesting_material,
  good_for_non_majors: c => c.tags.good_for_non_majors,
  creative: c => c.tags.creative
};

let _lastFilterStr = "";
function applyFilters() {
  const { dept, dist, level, pdf } = filters;
  const fstr = `${dept}|${dist}|${level}|${pdf}|${chipFilter}`;
  if (fstr !== _lastFilterStr && fstr !== "||||all") {
    track("filter", { dept, dist, level, pdf, chip: chipFilter });
    _lastFilterStr = fstr;
  }
  const q = query.toLowerCase().trim();
  filteredCourses = allCourses.filter(c => {
    if (chipFilter !== "all") { const fn = CHIP_FN[chipFilter]; if (fn && !fn(c)) return false; }
    if (dept && c.dept !== dept) return false;
    if (dist && !c.distribution.includes(dist)) return false;
    if (level) { const n = parseInt(c.catNum), l = parseInt(level); if (l === 5 ? n < 500 : Math.floor(n / 100) !== l) return false; }
    if (pdf === "pdf" && !c.pdf?.permitted) return false;
    if (pdf === "nopdf" && c.pdf?.permitted) return false;
    if (q) { const hay = `${c.code} ${c.title} ${c.dept} ${c.instructors.join(" ")} ${c.description} ${c.distribution}`.toLowerCase(); for (const w of q.split(/\s+/)) if (!hay.includes(w)) return false; }
    return true;
  });
  const s = el.sort.value;
  filteredCourses.sort((a, b) => s === "rating" ? (b.overall||0)-(a.overall||0) : s === "recommend" ? (b.recommend||0)-(a.recommend||0) : s === "title" ? a.title.localeCompare(b.title) : a.code.localeCompare(b.code));
  rendered = 0; renderList();
  el.count.textContent = `${filteredCourses.length} courses`;
  renderActiveTags();
}

function renderActiveTags() {
  const t = [];
  if (chipFilter !== "all") t.push(chipFilter.replace(/_/g, " "));
  if (filters.dept) t.push(filters.dept);
  if (filters.dist) t.push(filters.dist);
  if (filters.level) t.push(filters.level + "00s");
  if (filters.pdf) t.push(filters.pdf === "pdf" ? "P/D/F" : "No P/D/F");
  if (query) t.push(`"${query}"`);
  el.tags.innerHTML = t.map(v => `<span class="ftag">${esc(v)}<button onclick="clearTag('${esc(v)}')">&times;</button></span>`).join("");
}

window.clearTag = function(t) {
  if (t.startsWith('"')) { query = ""; el.search.value = ""; }
  if (t === filters.dept) { filters.dept = ""; combos.dept.reset(); }
  if (t === filters.dist) { filters.dist = ""; combos.dist.reset(); }
  if (t.includes("00s")) { filters.level = ""; combos.level.reset(); }
  if (t === "P/D/F" || t === "No P/D/F") { filters.pdf = ""; combos.pdf.reset(); }
  if (CHIP_FN[t.replace(/ /g, "_")]) { chipFilter = "all"; syncChips(); }
  applyFilters();
};

/* ═══ COURSE LIST ═══ */
function renderList() {
  const start = rendered, end = Math.min(start + BATCH, filteredCourses.length);
  if (start === 0) el.list.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) frag.appendChild(makeRow(filteredCourses[i]));
  el.list.appendChild(frag);
  rendered = end;
}

function makeRow(c) {
  const d = document.createElement("div");
  d.className = "row" + (c.id === selectedId ? " on" : "");
  d.dataset.id = c.id;
  d.onclick = () => selectCourse(c.id);

  const prof = c.instructors.length ? c.instructors.join(", ") : "";
  const sched = c.schedule.slice(0, 1).map(s => `${(s.days || []).join("")} ${s.start || ""}`).join("");
  const meta = [prof, sched].filter(Boolean).join(" · ");
  const snippet = c.highlights.length ? c.highlights[0] : "";
  const signals = pickSignals(c.tags).slice(0, 3);
  const scol = c.overall >= 4.0 ? "var(--green)" : c.overall >= 3.0 ? "var(--amber)" : "var(--t3)";

  d.innerHTML =
    `<div class="row-top">${c.overall != null ? `<span class="row-score" style="color:${scol}">${c.overall.toFixed(1)}</span>` : ""}<span class="row-title">${esc(c.title)}</span><span class="row-code">${esc(c.code)}</span></div>` +
    (meta ? `<div class="row-meta">${esc(meta)}</div>` : "") +
    (snippet ? `<div class="row-snip">${esc(snippet)}</div>` : "") +
    (signals.length ? `<div class="row-tags">${signals.map(([t, cl]) => `<span class="pill pill-${cl}">${t}</span>`).join("")}</div>` : "");
  return d;
}

function pickSignals(t) {
  if (!t || typeof t !== "object") return [];
  const o = [];
  if (t.highly_recommended) o.push(["Highly recommended", "g"]);
  else if (t.interesting_material) o.push(["Interesting", "g"]);
  if (t.seminar_style) o.push(["Seminar", "b"]);
  else if (t.discussion_heavy) o.push(["Discussion", "b"]);
  if (t.no_exams) o.push(["No exams", "b"]);
  else if (t.writing_heavy) o.push(["Writing", "n"]);
  else if (t.reading_heavy) o.push(["Reading", "n"]);
  else if (t.project_heavy) o.push(["Project", "n"]);
  return o;
}

/* ═══ AI SEARCH ═══ */
function cancelAiSearch() {
  if (aiAbort) { aiAbort.abort(); aiAbort = null; }
  aiActive = false;
  el.ragInd.style.display = "none";
}

async function triggerAiSearch(q) {
  cancelAiSearch();
  if (!q || q.length < 3 || !aiEnabled) {
    el.ragResults.style.display = "none";
    return;
  }
  aiAbort = new AbortController();
  const signal = aiAbort.signal;
  aiActive = true;
  el.ragInd.style.display = "flex";
  el.ragResults.style.display = "block";
  el.ragResults.innerHTML = `<div class="rag-card"><div class="rag-head"><span>✦</span> AI Search</div><div class="rag-loading"><div class="rag-loading-bar"></div><div class="rag-loading-text">Finding courses...</div></div></div>`;
  try {
    const r = await fetch("/api/ai-search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: q }), signal });
    if (signal.aborted) return;
    const data = await r.json();
    if (signal.aborted) return;
    if (data.limited) {
      el.ragResults.innerHTML = `<div class="rag-card fi"><div class="rag-body" style="color:var(--t3);font-size:.78rem">${esc(data.answer)}</div></div>`;
      return;
    }
    if (data.error) {
      el.ragResults.innerHTML = `<div class="rag-card fi"><div class="rag-head"><span>✦</span> AI Search</div><div class="rag-body" style="color:var(--t3)">Something went wrong. Try again.</div></div>`;
      return;
    }
    const ids = data.courseIds || [];
    const answer = data.answer || "";
    if (!ids.length && !answer) { el.ragResults.style.display = "none"; return; }
    const courseBtns = ids.map(id => {
      const c = allCourses.find(c => c.id === id);
      if (!c) return "";
      const scol = c.overall >= 4.0 ? "var(--green)" : c.overall >= 3.0 ? "var(--amber)" : "var(--t3)";
      return `<button class="rag-course-card" data-id="${id}"><span class="rcc-code">${esc(c.code)}</span><span class="rcc-title">${esc(c.title)}</span><span class="rcc-meta">${c.overall != null ? `<span style="color:${scol};font-weight:680">${c.overall.toFixed(1)}</span> · ` : ""}${esc(c.instructors.slice(0, 2).join(", ") || "TBA")}</span></button>`;
    }).filter(Boolean).join("");
    el.ragResults.innerHTML = `<div class="rag-card fi"><div class="rag-head"><span>✦</span> AI Picks</div>${answer ? `<div class="rag-body">${esc(answer)}</div>` : ""}${courseBtns ? `<div class="rag-course-grid">${courseBtns}</div>` : ""}</div>`;
    el.ragResults.querySelectorAll(".rag-course-card").forEach(btn => btn.onclick = () => selectCourse(btn.dataset.id));
  } catch (err) {
    if (err.name === "AbortError") return;
    el.ragResults.innerHTML = `<div class="rag-card fi"><div class="rag-head"><span>✦</span> AI Search</div><div class="rag-body" style="color:var(--t3)">Search failed. Try again.</div></div>`;
  } finally {
    el.ragInd.style.display = "none";
    aiActive = false;
  }
}

/* ═══ DETAIL PANEL ═══ */
async function selectCourse(id) {
  selectedId = id;
  const c = allCourses.find(c => c.id === id);
  track("course_view", { courseId: id, code: c?.code, title: c?.title });
  el.list.querySelectorAll(".row").forEach(r => r.classList.toggle("on", r.dataset.id === id));
  el.empty.style.display = "none";
  el.detail.style.display = "block";
  if (isMobile()) el.pane.classList.add("open");
  el.detail.innerHTML = `<div style="padding:48px 0"><div class="sk sk-l" style="width:25%;height:14px;margin-bottom:16px"></div><div class="sk sk-l" style="width:55%;height:22px;margin-bottom:20px"></div><div class="sk sk-l" style="width:75%;height:12px"></div></div>`;
  try { const r = await fetch(`/api/course/${id}`); renderDetail(await r.json()); }
  catch { el.detail.innerHTML = `<div style="padding:48px;color:var(--red)">Failed to load.</div>`; }
}

function closeDetail() {
  el.pane.classList.remove("open");
}

function renderDetail(c) {
  const prof = c.instructors.join(", ");
  const cross = c.crosslistings.filter(x => x && !x.includes("undefined")).map(x => `<span class="cross">${esc(x)}</span>`).join("");
  let h = "";

  h += `<div class="dh fi">`;
  h += `<div class="dh-eyebrow"><span>${esc(c.code)}</span>${cross}</div>`;
  h += `<h1 class="dh-title">${esc(c.title)}</h1>`;
  h += `<div class="dh-meta">`;
  if (prof) h += `<span class="dh-meta-i"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>${esc(prof)}</span>`;
  if (c.distribution) h += `<span class="dot"></span><span class="dh-meta-i">${esc(c.distribution)}</span>`;
  h += `<span class="dot"></span><span class="badge ${c.open ? "badge-o" : "badge-c"}">${c.open ? "Open" : "Closed"}</span>`;
  if (c.pdf?.permitted) h += `<span class="badge" style="background:var(--blue-bg);color:var(--blue)">P/D/F</span>`;
  h += `</div></div>`;

  if (c.ai) h += renderAI(c.ai);
  if (c.description) h += sect("", `<p class="sect-desc">${esc(c.description)}</p>`);

  const scores = c.ai?.scores || c.evaluations?.scores || {};
  const metrics = gatherMetrics(scores);
  if (metrics.length) {
    let m = "";
    for (const [lbl, val] of metrics) {
      const pct = (val / 5) * 100, col = val >= 4.0 ? "var(--green)" : val >= 3.0 ? "var(--amber)" : "var(--red)";
      m += `<div class="met"><span class="met-l">${esc(lbl)}</span><div class="met-bar"><div class="met-fill" style="width:${pct}%;background:${col}"></div></div><span class="met-v" style="color:${col}">${val.toFixed(1)}</span></div>`;
    }
    h += sect("Evaluations", m);
  }

  const validClasses = (c.classes || []).filter(cls => (cls.schedule?.meetings || []).some(m => m.days?.length && m.start_time !== "01:00 AM"));
  if (validClasses.length) {
    const seen = new Set(); let s = "";
    for (const cls of validClasses) {
      for (const m of (cls.schedule?.meetings || [])) {
        if (!m.days?.length || m.start_time === "01:00 AM") continue;
        const key = `${cls.type_name||cls.type}|${m.days.join("")}|${m.start_time}|${m.end_time}`;
        if (seen.has(key)) continue; seen.add(key);
        const st = cls.status || "", sc = st.toLowerCase().includes("open") ? "badge-o" : "badge-c";
        s += `<div class="sch"><span class="sch-t">${esc(cls.type||"")}</span><span class="sch-d">${esc(m.days.join(""))}</span><span class="sch-time">${esc(m.start_time||"")} – ${esc(m.end_time||"")}</span>${st ? `<span class="badge sch-s ${sc}">${esc(st)}</span>` : ""}</div>`;
      }
    }
    if (s) h += sect("Schedule", s);
  }

  if (c.grading?.length) { let g = ""; for (const gr of c.grading) g += `<div class="drow"><span class="drow-l">${esc(gr.component)}</span><span class="drow-r">${gr.weight}%</span></div>`; h += sect("Grading", g); }
  if (c.assignments?.length) h += sect("Assignments", c.assignments.map(a => `<p class="sect-desc" style="margin-bottom:6px">${esc(a)}</p>`).join(""));
  if (c.readings?.length) { let r = ""; for (const rd of c.readings) r += `<div class="rdg"><span class="rdg-t">${esc(rd.title || "")}</span><span class="rdg-a">${esc(rd.author || "")}</span></div>`; h += sect("Readings", r); }
  if (c.prerequisites) h += sect("Prerequisites", `<p class="sect-desc">${esc(c.prerequisites)}</p>`);
  if (c.otherRequirements) h += sect("Requirements", `<p class="sect-desc">${esc(c.otherRequirements)}</p>`);
  if (c.semesters?.length > 1) { let s = ""; for (const sm of c.semesters.slice(0, 5)) s += `<div class="sem"><span class="sem-n">${esc(sm.name)}</span><span class="sem-p">${esc(sm.instructors.join(", "))}</span></div>`; h += sect("Past semesters", s); }

  if (c.reviews?.length) {
    let r = "";
    for (const rv of c.reviews.slice(0, 3)) r += `<div class="rev"><div class="rev-body">${esc(rv.body)}</div></div>`;
    if (c.reviews.length > 3) r += `<button class="more-btn" data-action="ex-r">Show all ${c.reviews.length} reviews</button>`;
    h += sect("Student reviews", r);
  }

  if (c.historicalReviews?.length) {
    let r = "";
    for (const rv of c.historicalReviews.slice(0, 2)) {
      const inst = typeof rv.instructor === "string" ? rv.instructor.replace(/\[object Object\]/g, "").trim() : "";
      r += `<div class="rev"><div class="rev-hd"><span class="rev-sem">${esc(rv.semester || "")}</span>${inst ? `<span class="rev-prof">· ${esc(inst)}</span>` : ""}</div><div class="rev-body">${esc(rv.body)}</div></div>`;
    }
    if (c.historicalReviews.length > 2) r += `<button class="more-btn" data-action="ex-h">Show all ${c.historicalReviews.length} reviews</button>`;
    h += sect("Past reviews", r);
  }

  el.detail.innerHTML = h;

  const exR = el.detail.querySelector('[data-action="ex-r"]');
  if (exR) exR.onclick = () => { let m = ""; for (const rv of c.reviews.slice(3)) m += `<div class="rev fi"><div class="rev-body">${esc(rv.body)}</div></div>`; exR.insertAdjacentHTML("beforebegin", m); exR.remove(); };
  const exH = el.detail.querySelector('[data-action="ex-h"]');
  if (exH) exH.onclick = () => { let m = ""; for (const rv of c.historicalReviews.slice(2)) { const inst = typeof rv.instructor === "string" ? rv.instructor.replace(/\[object Object\]/g, "").trim() : ""; m += `<div class="rev fi"><div class="rev-hd"><span class="rev-sem">${esc(rv.semester || "")}</span>${inst ? `<span class="rev-prof">· ${esc(inst)}</span>` : ""}</div><div class="rev-body">${esc(rv.body)}</div></div>`; } exH.insertAdjacentHTML("beforebegin", m); exH.remove(); };

  el.detail.scrollTop = 0;
  el.pane.scrollTop = 0;
}

function sect(title, content) {
  return `<div class="sect fi">${title ? `<div class="sect-title">${title}</div>` : ""}${content}</div>`;
}

/* ═══ AI CARD ═══ */
function renderAI(ai) {
  let h = `<div class="ai fi"><div class="ai-top"><span style="font-size:.84rem">✦</span><span class="ai-label">AI Snapshot</span>${ai.confidence != null ? `<span class="ai-conf">${Math.round(ai.confidence * 100)}% confidence</span>` : ""}</div>`;
  const sc = ai.scores || {};
  const stats = [["Course", sc.quality_of_course], ["Lectures", sc.quality_of_lectures], ["Precepts", sc.quality_of_precepts], ["Recommend", sc.recommend_to_others]].filter(([, v]) => v != null);
  if (stats.length) {
    h += `<div class="ai-scores">`;
    for (const [lbl, val] of stats) { const col = val >= 4.0 ? "var(--green)" : val >= 3.0 ? "var(--amber)" : "var(--red)"; h += `<div class="ai-sc"><div class="ai-sc-v" style="color:${col}">${val.toFixed(1)}</div><div class="ai-sc-l">${lbl}</div></div>`; }
    h += `</div>`;
  }
  if (ai.highlights?.length) { for (const t of ai.highlights.slice(0, 3)) h += `<div class="ai-hl"><span class="ai-hl-i g">●</span><span>${esc(t)}</span></div>`; }
  if (ai.warnings?.length) { h += `<div class="ai-bullets"></div>`; for (const t of ai.warnings.slice(0, 2)) h += `<div class="ai-hl"><span class="ai-hl-i a">▲</span><span>${esc(t)}</span></div>`; }
  const traits = pickTraits(ai.tags);
  if (traits.length) { h += `<div class="ai-traits">`; for (const [label, cls] of traits) h += `<span class="pill pill-${cls}">${label}</span>`; h += `</div>`; }
  if (ai.evidence?.length) { h += `<details class="ai-ev"><summary>Supporting evidence (${ai.evidence.length})</summary><div class="ai-ev-list">`; for (const e of ai.evidence) h += `<div class="ai-ev-item">${esc(e)}</div>`; h += `</div></details>`; }
  h += `</div>`;
  return h;
}

function pickTraits(t) {
  if (!t || typeof t !== "object") return [];
  const o = [];
  if (t.highly_recommended) o.push(["Highly recommended", "g"]);
  if (t.interesting_material) o.push(["Interesting", "g"]);
  if (t.great_professor && o.length < 4) o.push(["Great professor", "g"]);
  if (t.seminar_style) o.push(["Seminar", "b"]);
  else if (t.discussion_heavy) o.push(["Discussion", "b"]);
  if (t.no_exams && o.length < 4) o.push(["No exams", "b"]);
  if (t.project_heavy && o.length < 4) o.push(["Project", "n"]);
  if (t.writing_heavy && o.length < 4) o.push(["Writing", "n"]);
  if (t.stress_level === "high" && o.length < 4) o.push(["High workload", "a"]);
  else if (t.stress_level === "low" && o.length < 4) o.push(["Low stress", "g"]);
  if (t.good_for_non_majors && o.length < 4) o.push(["Non-majors friendly", "b"]);
  return o.slice(0, 4);
}

/* ═══ HELPERS ═══ */
function gatherMetrics(s) {
  const o = [], add = (l, ...ks) => { for (const k of ks) if (s[k] != null) { o.push([l, s[k]]); return; } };
  add("Course quality", "quality_of_course", "Quality of Course");
  add("Lectures", "quality_of_lectures", "Quality of Lectures");
  add("Precepts", "quality_of_precepts", "Quality of Precepts");
  add("Readings", "Quality of Readings");
  add("Written work", "Quality of Written Assignments");
  add("Recommend", "recommend_to_others", "Recommend to Other Students");
  return o;
}

function esc(s) { if (s == null) return ""; const d = document.createElement("div"); d.textContent = String(s); return d.innerHTML; }

/* ═══ EVENTS ═══ */
let st;
el.search.addEventListener("input", () => {
  clearTimeout(st);
  st = setTimeout(() => {
    query = el.search.value;
    if (query.trim()) track("search", { query: query.trim() });
    applyFilters();
    clearTimeout(aiDebounce);
    if (aiEnabled && el.search.value.trim().length >= 3) {
      aiDebounce = setTimeout(() => triggerAiSearch(el.search.value.trim()), 700);
    } else if (!aiEnabled || !el.search.value.trim()) {
      el.ragResults.style.display = "none";
      el.ragInd.style.display = "none";
    }
  }, 180);
});

el.search.addEventListener("keydown", e => {
  if (e.key === "Enter" && aiEnabled && el.search.value.trim().length >= 3) {
    clearTimeout(aiDebounce);
    triggerAiSearch(el.search.value.trim());
  }
});

el.aiToggle.addEventListener("click", () => {
  aiEnabled = !aiEnabled;
  track("ai_toggle", { enabled: aiEnabled });
  el.aiToggle.classList.toggle("active", aiEnabled);
  el.search.placeholder = aiEnabled ? "Ask anything... \"easy courses with no exams\"" : "Search courses, professors, vibes...";
  if (!aiEnabled) {
    cancelAiSearch();
    el.ragResults.style.display = "none";
    clearTimeout(aiDebounce);
  } else if (el.search.value.trim().length >= 3) {
    triggerAiSearch(el.search.value.trim());
  }
  el.search.focus();
});

document.addEventListener("keydown", e => {
  if (e.key === "/" && document.activeElement !== el.search && !document.activeElement.closest(".combo")) { e.preventDefault(); el.search.focus(); }
  if (e.key === "Escape") {
    if (isMobile() && el.pane.classList.contains("open")) { closeDetail(); return; }
    el.search.blur(); Object.values(combos).forEach(c => c.hide());
  }
  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (document.activeElement === el.search || document.activeElement === document.body) && filteredCourses.length) {
    e.preventDefault();
    const ci = filteredCourses.findIndex(c => c.id === selectedId);
    const ni = e.key === "ArrowDown" ? (ci < filteredCourses.length - 1 ? ci + 1 : 0) : (ci > 0 ? ci - 1 : filteredCourses.length - 1);
    selectCourse(filteredCourses[ni].id);
    const row = el.list.querySelector(`[data-id="${filteredCourses[ni].id}"]`);
    if (row) row.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
});

el.filterBtn.addEventListener("click", () => {
  const open = el.drawer.style.display !== "none";
  el.drawer.style.display = open ? "none" : "";
  el.filterBtn.classList.toggle("active", !open);
});

el.sort.addEventListener("change", () => { track("sort", { value: el.sort.value }); applyFilters(); });
el.back.addEventListener("click", closeDetail);

el.chips.addEventListener("click", e => {
  const c = e.target.closest(".chip"); if (!c) return;
  chipFilter = c.dataset.filter;
  track("chip", { filter: chipFilter });
  syncChips(); applyFilters();
});

function syncChips() {
  el.chips.querySelectorAll(".chip").forEach(c => c.classList.toggle("chip-on", c.dataset.filter === chipFilter));
}

new IntersectionObserver(entries => {
  if (entries[0].isIntersecting && rendered < filteredCourses.length) renderList();
}, { rootMargin: "200px" }).observe($("sentinel"));

init();
