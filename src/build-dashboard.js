import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB = path.resolve(process.cwd(), "output", "princetoncourses.sqlite");
const DEFAULT_DATA = path.resolve(process.cwd(), "output", "princetoncourses-data.json");
const DEFAULT_OUTPUT = path.resolve(process.cwd(), "output", "dashboard.html");
const DEFAULT_DATA_JS = path.resolve(process.cwd(), "output", "courses-data.js");

function parseArgs(argv) {
  const config = { dbPath: DEFAULT_DB, dataPath: DEFAULT_DATA, outputPath: DEFAULT_OUTPUT };
  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) continue;
    const [flag, value] = rawArg.split(/=(.+)/, 2);
    switch (flag) {
      case "--db": config.dbPath = path.resolve(value); break;
      case "--data": config.dataPath = path.resolve(value); break;
      case "--output": config.outputPath = path.resolve(value); break;
    }
  }
  return config;
}

function loadAiTags(db) {
  const rows = db.prepare(
    "SELECT course_id, tag_name, tag_value, confidence, model_id, raw_json FROM ai_course_tags ORDER BY course_id, tag_name"
  ).all();
  const byId = {};
  for (const row of rows) {
    if (!byId[row.course_id]) {
      byId[row.course_id] = { confidence: null, tags: {}, highlights: [], warnings: [], scoreSummary: {}, _parsed: false };
    }
    const entry = byId[row.course_id];
    if (row.confidence !== null) entry.confidence = row.confidence;
    if (!entry._parsed) {
      try {
        const full = JSON.parse(row.raw_json);
        entry.highlights = full.highlights ?? [];
        entry.warnings = full.warnings ?? [];
        entry.scoreSummary = full.score_summary ?? {};
        entry._parsed = true;
      } catch (_) {}
    }
    let val = row.tag_value;
    try { val = JSON.parse(row.tag_value); } catch (_) {}
    entry.tags[row.tag_name] = val;
  }
  return byId;
}

function buildCourseData(courses, aiTagsById) {
  return courses.map((course) => {
    const instance = course.semesterInstances?.[0] ?? {};
    const ai = aiTagsById[course.courseId] ?? {};
    const scoreAccum = {};
    for (const inst of course.semesterInstances ?? []) {
      for (const [k, v] of Object.entries(inst.evaluations?.scores ?? {})) {
        if (!scoreAccum[k]) scoreAccum[k] = [];
        scoreAccum[k].push(v);
      }
    }
    const avgScores = {};
    for (const [k, vals] of Object.entries(scoreAccum)) {
      avgScores[k] = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
    }
    return {
      courseId: course.courseId,
      commonName: course.commonNames?.[0] ?? course.courseId,
      title: course.titles?.[0] ?? "",
      departments: course.departments ?? [],
      description: instance.description ?? "",
      instructors: (instance.instructors ?? []).map((i) => i.name).filter(Boolean),
      semesterName: instance.semesterName ?? "",
      websiteTags: course.websiteTags ?? [],
      avgScores,
      reviewCount: (course.reviews?.length ?? 0) + (course.historicalSemesterReviews?.length ?? 0),
      currentReviewCount: course.reviews?.length ?? 0,
      topReviews: (course.reviews ?? []).slice(0, 5).map((r) => ({ body: r.body, votes: r.votes, semester: r.semesterName })),
      sourceUrl: instance.sourceUrl ?? "",
      aiConfidence: ai.confidence ?? null,
      aiTags: ai.tags ?? {},
      aiHighlights: ai.highlights ?? [],
      aiWarnings: ai.warnings ?? [],
      aiScores: ai.scoreSummary ?? {}
    };
  });
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  console.log("Building dashboard from", config.dataPath);

  const raw = await fs.readFile(config.dataPath, "utf8");
  const dataset = JSON.parse(raw);

  let aiTagsById = {};
  try {
    const db = new DatabaseSync(config.dbPath);
    aiTagsById = loadAiTags(db);
    db.close();
    console.log("Loaded AI tags for", Object.keys(aiTagsById).length, "courses");
  } catch (e) {
    console.log("No AI tags found (run npm run tag first):", e.message);
  }

  const courseData = buildCourseData(dataset.courses ?? [], aiTagsById);
  const generatedAt = dataset.generatedAt ?? new Date().toISOString();
  const targetSemester = dataset.targetSemester ?? "Fall 2026";

  // Write course data as a separate JS file so the HTML isn't one giant 4MB blob
  const safeJson = JSON.stringify(courseData).replace(/<\/script>/gi, "<\\/script>");
  await fs.writeFile(DEFAULT_DATA_JS, "var COURSES=" + safeJson + ";\n", "utf8");
  console.log("Course data JS written to", DEFAULT_DATA_JS);

  const html = generateHtml(generatedAt, targetSemester);
  await fs.writeFile(config.outputPath, html, "utf8");
  console.log("Dashboard written to", config.outputPath, "(" + courseData.length + " courses)");
}

// Escape a value for embedding inside a JS string literal (double-quoted)
function jsStr(val) {
  return String(val ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
}

function generateHtml(generatedAt, targetSemester) {
  const dateStr = new Date(generatedAt).toLocaleDateString();

  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="UTF-8"/>',
    '<meta name="viewport" content="width=device-width,initial-scale=1"/>',
    "<title>Princeton Courses &mdash; " + targetSemester + "</title>",
    "<style>",
    ":root{--orange:#e77500;--dark:#1a1a2e;--bg:#f4f4f8;--card:#fff;--border:#e0e0e8;--text:#222;--muted:#666;--tag-bg:#eef2ff;--tag-color:#3730a3;--ai-bg:#fefce8;--ai-color:#854d0e;--green:#16a34a;--red:#dc2626;--radius:10px}",
    "*{box-sizing:border-box;margin:0;padding:0}",
    "body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);font-size:14px}",
    ".header{background:var(--dark);color:#fff;padding:16px 24px;display:flex;align-items:center;gap:12px}",
    ".header h1{font-size:20px;font-weight:700}",
    ".header .sub{font-size:12px;color:#aaa;margin-top:2px}",
    ".badge{background:var(--orange);color:#fff;border-radius:20px;padding:3px 12px;font-size:12px;font-weight:700;margin-left:auto;white-space:nowrap}",
    ".layout{display:flex;height:calc(100vh - 56px)}",
    ".sidebar{width:270px;min-width:250px;background:#fff;border-right:1px solid var(--border);overflow-y:auto;padding:14px}",
    ".main{flex:1;overflow-y:auto;padding:14px}",
    ".search-box{width:100%;padding:8px 12px;border:1px solid var(--border);border-radius:var(--radius);font-size:14px;margin-bottom:14px;outline:none}",
    ".search-box:focus{border-color:var(--orange)}",
    ".filter-section{margin-bottom:16px}",
    ".filter-section h3{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin-bottom:7px}",
    ".filter-option{display:flex;align-items:center;gap:6px;cursor:pointer;padding:2px 0;font-size:13px}",
    ".filter-option input{cursor:pointer}",
    ".filter-option label{cursor:pointer;flex:1}",
    ".filter-select{width:100%;padding:6px 10px;border:1px solid var(--border);border-radius:7px;font-size:13px;margin-bottom:8px;background:#fff}",
    ".clear-btn{width:100%;padding:7px;border:1px solid var(--border);border-radius:8px;background:#fff;cursor:pointer;font-size:13px;color:var(--muted)}",
    ".results-bar{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}",
    ".results-bar .cnt{font-size:13px;color:var(--muted)}",
    ".sort-select{padding:6px 10px;border:1px solid var(--border);border-radius:7px;font-size:13px;background:#fff}",
    ".grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:12px}",
    ".card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:14px;cursor:pointer;transition:box-shadow .15s,border-color .15s}",
    ".card:hover{box-shadow:0 4px 16px rgba(0,0,0,.1);border-color:var(--orange)}",
    ".card-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:6px}",
    ".card-name{font-weight:700;font-size:15px;color:var(--dark)}",
    ".card-title{font-size:12px;color:var(--muted);margin-top:2px}",
    ".card-score{font-size:22px;font-weight:800;white-space:nowrap;text-align:right}",
    ".score-label{font-size:10px;font-weight:400;color:var(--muted);display:block}",
    ".card-prof{font-size:12px;color:var(--muted);margin-bottom:6px}",
    ".card-desc{font-size:12px;color:#444;line-height:1.5;margin-bottom:8px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}",
    ".tag-row{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px}",
    ".tag{display:inline-block;padding:2px 7px;border-radius:20px;font-size:11px;font-weight:600}",
    ".t-dept{background:#ede9fe;color:#5b21b6}",
    ".t-dist{background:var(--tag-bg);color:var(--tag-color)}",
    ".t-ai{background:var(--ai-bg);color:var(--ai-color)}",
    ".t-warn{background:#fee2e2;color:#991b1b}",
    ".t-good{background:#dcfce7;color:#166534}",
    ".chips{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px}",
    ".chip{font-size:11px;border-radius:20px;padding:2px 8px}",
    ".chip-green{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}",
    ".chip-orange{background:#fff7ed;color:#9a3412;border:1px solid #fed7aa}",
    ".rev-count{font-size:11px;color:var(--muted)}",
    ".no-results{text-align:center;padding:60px 20px;color:var(--muted);font-size:15px}",
    // Modal
    ".overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:1000;align-items:flex-start;justify-content:center;padding:32px 16px;overflow-y:auto}",
    ".overlay.open{display:flex}",
    ".modal{background:#fff;border-radius:14px;max-width:820px;width:100%;padding:26px;position:relative;margin:auto}",
    ".modal-close{position:absolute;top:14px;right:16px;background:none;border:none;font-size:22px;cursor:pointer;color:var(--muted);line-height:1}",
    ".modal h2{font-size:22px;font-weight:800;color:var(--dark);margin-bottom:3px}",
    ".modal .sub{font-size:13px;color:var(--muted);margin-bottom:16px}",
    ".section{margin-bottom:18px}",
    ".section-title{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);border-bottom:1px solid var(--border);padding-bottom:5px;margin-bottom:10px}",
    ".score-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:8px}",
    ".score-box{background:var(--bg);border-radius:8px;padding:10px 13px}",
    ".score-box .v{font-size:26px;font-weight:800}",
    ".score-box .l{font-size:11px;color:var(--muted);margin-top:1px}",
    ".ai-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:7px}",
    ".ai-item{background:var(--ai-bg);border-radius:8px;padding:7px 11px}",
    ".ai-item .n{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}",
    ".ai-item .v{font-size:13px;font-weight:600;color:var(--ai-color);margin-top:1px}",
    ".ai-item.pos .v{color:var(--green)}",
    ".ai-item.neg .v{color:var(--red)}",
    ".reviews-list{display:flex;flex-direction:column;gap:9px}",
    ".rev{background:var(--bg);border-radius:8px;padding:11px 13px}",
    ".rev-meta{font-size:11px;color:var(--muted);margin-bottom:3px}",
    ".rev-body{font-size:13px;line-height:1.6}",
    ".link-btn{display:inline-block;padding:8px 16px;background:var(--orange);color:#fff;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none;margin-top:10px}",
    "@media(max-width:680px){.layout{flex-direction:column;height:auto}.sidebar{width:100%;border-right:none;border-bottom:1px solid var(--border)}.grid{grid-template-columns:1fr}}",
    "</style>",
    "</head>",
    "<body>",
    "<div class=\"header\">",
    "  <div><h1>Princeton Courses</h1><div class=\"sub\">Generated " + dateStr + " &middot; " + targetSemester + "</div></div>",
    "  <div class=\"badge\" id=\"hdr-count\">Loading&hellip;</div>",
    "</div>",
    "<div class=\"layout\">",
    "  <div class=\"sidebar\" id=\"sidebar\">",
    "    <input class=\"search-box\" id=\"search\" placeholder=\"Search courses, instructors&hellip;\" type=\"text\" autocomplete=\"off\"/>",
    "    <div class=\"filter-section\"><h3>Department</h3><select class=\"filter-select\" id=\"f-dept\"><option value=\"\">All Departments</option></select></div>",
    "    <div class=\"filter-section\"><h3>Distribution</h3><div id=\"f-dist\"></div></div>",
    "    <div class=\"filter-section\"><h3>Course Level</h3><div id=\"f-level\"></div></div>",
    "    <div class=\"filter-section\"><h3>Grading Option</h3><div id=\"f-grading\"></div></div>",
    "    <div class=\"filter-section\"><h3>Ease (AI)</h3><div id=\"f-ease\"></div></div>",
    "    <div class=\"filter-section\"><h3>Workload (AI)</h3><div id=\"f-workload\"></div></div>",
    "    <div class=\"filter-section\"><h3>Attendance (AI)</h3><div id=\"f-attendance\"></div></div>",
    "    <div class=\"filter-section\"><h3>AI Tags</h3><div id=\"f-aitags\"></div></div>",
    "    <div class=\"filter-section\"><h3>Min Quality Score</h3><select class=\"filter-select\" id=\"f-score\"><option value=\"0\">Any</option><option value=\"3\">3.0+</option><option value=\"3.5\">3.5+</option><option value=\"4\">4.0+</option><option value=\"4.5\">4.5+</option></select></div>",
    "    <button class=\"clear-btn\" onclick=\"clearAll()\">Clear All Filters</button>",
    "  </div>",
    "  <div class=\"main\">",
    "    <div class=\"results-bar\"><div class=\"cnt\" id=\"res-count\"></div><select class=\"sort-select\" id=\"sort\"><option value=\"name\">Sort: Name</option><option value=\"qd\">Quality (High&rarr;Low)</option><option value=\"qa\">Quality (Low&rarr;High)</option><option value=\"ease\">Easiest First</option><option value=\"reviews\">Most Reviews</option><option value=\"rec\">Most Recommended</option></select></div>",
    "    <div class=\"grid\" id=\"grid\"></div>",
    "    <div class=\"no-results\" id=\"no-res\" style=\"display:none\">No courses match your filters.</div>",
    "  </div>",
    "</div>",
    "<div class=\"overlay\" id=\"overlay\" onclick=\"closeModal(event)\">",
    "  <div class=\"modal\" id=\"modal\"><button class=\"modal-close\" onclick=\"closeModal()\">&#x2715;</button><div id=\"modal-body\"></div></div>",
    "</div>",
    // Load course data from a separate file to avoid huge inline blobs
    '<script src="courses-data.js"></script>',
    "<script>",
    clientScript(),
    "</script>",
    "</body>",
    "</html>"
  ].join("\n");
}

// All client-side JS written without template literals (uses string concatenation)
// to avoid nested backtick issues when embedded in Node.js template literals.
function clientScript() {
  return `
var filters={search:"",dept:"",dists:new Set(),levels:new Set(),grading:new Set(),ease:new Set(),workload:new Set(),attendance:new Set(),aiTags:new Set(),minScore:0};
var sortMode="name";
var courseById={};
for(var _i=0;_i<COURSES.length;_i++){courseById[COURSES[_i].courseId]=COURSES[_i];}

function scoreColor(s){if(s===null||s===undefined)return"#bbb";if(s>=4.3)return"#16a34a";if(s>=3.7)return"#ca8a04";return"#dc2626";}
function getScore(c){return c.avgScores&&c.avgScores["Quality of Course"]!=null?c.avgScores["Quality of Course"]:(c.aiScores&&c.aiScores.quality_of_course!=null?c.aiScores.quality_of_course:null);}
function getEase(c){return c.aiTags&&c.aiTags.ease?c.aiTags.ease:"unknown";}
function getWorkload(c){return c.aiTags&&c.aiTags.workload?c.aiTags.workload:"unknown";}
function getAttendance(c){return c.aiTags&&c.aiTags.attendance?c.aiTags.attendance:"unknown";}
function getRec(c){return c.avgScores&&c.avgScores["Recommend to Other Students"]!=null?c.avgScores["Recommend to Other Students"]:0;}
var EASE_ORD={very_easy:0,easy:1,medium:2,hard:3,very_hard:4,unknown:5};

function esc(s){return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function fmtTag(k){return k.replace(/_/g," ");}

function matches(c){
  var q=filters.search.toLowerCase();
  if(q){var h=(c.commonName+" "+c.title+" "+c.departments.join(" ")+" "+c.instructors.join(" ")).toLowerCase();if(h.indexOf(q)===-1)return false;}
  if(filters.dept&&c.departments.indexOf(filters.dept)===-1)return false;
  if(filters.dists.size>0){var dd=c.websiteTags.filter(function(t){return t.type==="distribution";}).map(function(t){return t.code;});if(!dd.some(function(d){return filters.dists.has(d);}))return false;}
  if(filters.levels.size>0){var ll=c.websiteTags.filter(function(t){return t.type==="course-level";}).map(function(t){return t.code;});if(!ll.some(function(l){return filters.levels.has(l);}))return false;}
  if(filters.grading.size>0){var gg=c.websiteTags.filter(function(t){return t.type==="grading-option";}).map(function(t){return t.code;});if(!gg.some(function(g){return filters.grading.has(g);}))return false;}
  if(filters.ease.size>0&&!filters.ease.has(getEase(c)))return false;
  if(filters.workload.size>0&&!filters.workload.has(getWorkload(c)))return false;
  if(filters.attendance.size>0&&!filters.attendance.has(getAttendance(c)))return false;
  if(filters.aiTags.size>0){var ok=true;filters.aiTags.forEach(function(t){if(!c.aiTags||c.aiTags[t]!==true)ok=false;});if(!ok)return false;}
  if(filters.minScore>0){var s=getScore(c);if(s===null||s<filters.minScore)return false;}
  return true;
}

function sortedFiltered(){
  var arr=COURSES.filter(matches);
  arr.sort(function(a,b){
    if(sortMode==="name")return a.commonName.localeCompare(b.commonName);
    if(sortMode==="qd")return(getScore(b)||0)-(getScore(a)||0);
    if(sortMode==="qa")return(getScore(a)||99)-(getScore(b)||99);
    if(sortMode==="ease")return(EASE_ORD[getEase(a)]||5)-(EASE_ORD[getEase(b)]||5);
    if(sortMode==="reviews")return b.reviewCount-a.reviewCount;
    if(sortMode==="rec")return getRec(b)-getRec(a);
    return 0;
  });
  return arr;
}

function renderCard(c){
  var sc=getScore(c);
  var scStr=sc!==null?('<div class="card-score" style="color:'+scoreColor(sc)+'">'+sc.toFixed(1)+'<span class="score-label">quality</span></div>'):('<div class="card-score" style="color:#ccc">&mdash;<span class="score-label">no data</span></div>');
  var tags=c.websiteTags||[];
  var deptTags=tags.filter(function(t){return t.type==="department";}).map(function(t){return '<span class="tag t-dept">'+esc(t.code)+'</span>';}).join("");
  var distTags=tags.filter(function(t){return t.type==="distribution";}).map(function(t){return '<span class="tag t-dist">'+esc(t.code)+'</span>';}).join("");
  var levelTags=tags.filter(function(t){return t.type==="course-level";}).map(function(t){return '<span class="tag t-dist">'+esc(t.code)+'</span>';}).join("");
  var gradTags=tags.filter(function(t){return t.type==="grading-option";}).map(function(t){return '<span class="tag t-dist">'+esc(t.code)+'</span>';}).join("");
  var ease=getEase(c);
  var easeTag=ease!=="unknown"?('<span class="tag t-ai">'+esc(ease.replace(/_/g," "))+'</span>'):"";
  var wl=getWorkload(c);
  var wlTag=wl!=="unknown"?('<span class="tag t-ai">wl: '+esc(wl.replace(/_/g," "))+'</span>'):"";
  var flags="";
  if(c.aiTags){
    if(c.aiTags.highly_recommended)flags+='<span class="tag t-good">&#9733; recommended</span>';
    if(c.aiTags.avoid)flags+='<span class="tag t-warn">&#9888; avoid</span>';
    if(c.aiTags.no_exams)flags+='<span class="tag t-good">no exams</span>';
    if(c.aiTags.grade_inflation)flags+='<span class="tag t-good">grade inflation</span>';
    if(c.aiTags.poorly_taught)flags+='<span class="tag t-warn">poorly taught</span>';
    if(c.aiTags.take_home_exams)flags+='<span class="tag t-ai">take-home exams</span>';
  }
  var highlights=(c.aiHighlights||[]).slice(0,3).map(function(h){return '<span class="chip chip-green">'+esc(h)+'</span>';}).join("");
  var warnings=(c.aiWarnings||[]).slice(0,2).map(function(w){return '<span class="chip chip-orange">'+esc(w)+'</span>';}).join("");
  var prof=c.instructors&&c.instructors.length>0?c.instructors.join(", "):"TBA";
  return '<div class="card" onclick="openModal(\''+esc(c.courseId)+'\')">'
    +'<div class="card-header"><div><div class="card-name">'+esc(c.commonName)+'</div><div class="card-title">'+esc(c.title)+'</div></div>'+scStr+'</div>'
    +'<div class="card-prof">&#128100; '+esc(prof)+'</div>'
    +'<div class="tag-row">'+deptTags+distTags+levelTags+gradTags+easeTag+wlTag+flags+'</div>'
    +(highlights||warnings?'<div class="chips">'+highlights+warnings+'</div>':"")
    +'<div class="card-desc">'+esc(c.description||"No description available.")+'</div>'
    +'<div class="rev-count">&#128172; '+c.reviewCount+' reviews</div>'
    +'</div>';
}

function render(){
  var arr=sortedFiltered();
  var total=COURSES.length;
  document.getElementById("res-count").textContent=arr.length+" of "+total+" courses";
  document.getElementById("hdr-count").textContent=total+" courses";
  var grid=document.getElementById("grid");
  var noRes=document.getElementById("no-res");
  if(arr.length===0){grid.innerHTML="";noRes.style.display="block";}
  else{noRes.style.display="none";grid.innerHTML=arr.map(renderCard).join("");}
}

// ── Modal ──────────────────────────────────────────────────────────────────────
function openModal(courseId){
  var c=courseById[courseId];
  if(!c)return;
  document.getElementById("modal-body").innerHTML=buildModal(c);
  document.getElementById("overlay").classList.add("open");
  document.body.style.overflow="hidden";
}
function closeModal(e){
  if(e&&e.target!==document.getElementById("overlay")&&!e.target.classList.contains("modal-close"))return;
  document.getElementById("overlay").classList.remove("open");
  document.body.style.overflow="";
}
document.addEventListener("keydown",function(e){if(e.key==="Escape")closeModal();});

function buildModal(c){
  var sc=getScore(c);
  var prof=c.instructors&&c.instructors.length>0?c.instructors.join(", "):"TBA";
  var html='<h2>'+esc(c.commonName)+'</h2>';
  html+='<div class="sub">'+esc(c.title)+' &middot; '+esc(c.semesterName)+' &middot; '+esc(prof)+'</div>';

  // Description
  if(c.description){
    html+='<div class="section"><div class="section-title">Description</div><p style="font-size:14px;line-height:1.7;color:#444">'+esc(c.description)+'</p></div>';
  }

  // Scores
  var scoreEntries=Object.entries(c.avgScores||{});
  if(scoreEntries.length>0){
    html+='<div class="section"><div class="section-title">Evaluation Scores</div><div class="score-grid">';
    scoreEntries.forEach(function(pair){
      var col=scoreColor(pair[1]);
      html+='<div class="score-box"><div class="v" style="color:'+col+'">'+pair[1].toFixed(2)+'</div><div class="l">'+esc(pair[0])+'</div></div>';
    });
    html+='</div></div>';
  }

  // Website tags
  var wtags=c.websiteTags||[];
  if(wtags.length>0){
    html+='<div class="section"><div class="section-title">Course Tags</div><div class="tag-row">';
    wtags.forEach(function(t){html+='<span class="tag t-dist">'+esc((t.code||"")+(t.label?" &mdash; "+t.label:""))+'</span>';});
    html+='</div></div>';
  }

  // AI tags
  var aiTags=c.aiTags||{};
  var enumEntries=Object.entries(aiTags).filter(function(p){return typeof p[1]==="string";});
  var boolEntries=Object.entries(aiTags).filter(function(p){return typeof p[1]==="boolean";});
  if(enumEntries.length+boolEntries.length>0){
    var conf=c.aiConfidence!==null?(' (confidence: '+(Math.round(c.aiConfidence*100))+'%)'):"";
    html+='<div class="section"><div class="section-title">AI Analysis'+esc(conf)+'</div>';
    if(c.aiHighlights&&c.aiHighlights.length>0){
      html+='<div class="chips" style="margin-bottom:10px">';
      c.aiHighlights.forEach(function(h){html+='<span class="chip chip-green">&#10003; '+esc(h)+'</span>';});
      html+='</div>';
    }
    if(c.aiWarnings&&c.aiWarnings.length>0){
      html+='<div class="chips" style="margin-bottom:10px">';
      c.aiWarnings.forEach(function(w){html+='<span class="chip chip-orange">&#9888; '+esc(w)+'</span>';});
      html+='</div>';
    }
    html+='<div class="ai-grid">';
    enumEntries.forEach(function(p){html+='<div class="ai-item"><div class="n">'+esc(fmtTag(p[0]))+'</div><div class="v">'+esc(String(p[1]).replace(/_/g," "))+'</div></div>';});
    boolEntries.forEach(function(p){var cls=p[1]?"pos":"neg";html+='<div class="ai-item '+cls+'"><div class="n">'+esc(fmtTag(p[0]))+'</div><div class="v">'+(p[1]?"Yes":"No")+'</div></div>';});
    html+='</div></div>';
  }

  // Top reviews
  var reviews=c.topReviews||[];
  if(reviews.length>0){
    html+='<div class="section"><div class="section-title">Top Reviews</div><div class="reviews-list">';
    reviews.forEach(function(r){
      html+='<div class="rev"><div class="rev-meta">'+esc(r.semester||"")+' &middot; '+r.votes+' votes</div><div class="rev-body">'+esc(r.body)+'</div></div>';
    });
    html+='</div></div>';
  }

  if(c.sourceUrl){
    html+='<a href="'+esc(c.sourceUrl)+'" target="_blank" rel="noopener" class="link-btn">View on PrincetonCourses &rarr;</a>';
  }
  return html;
}

// ── Filter Setup ───────────────────────────────────────────────────────────────
function makeCheckboxes(containerId,values,filterSet,labelFn){
  var el=document.getElementById(containerId);
  values.forEach(function(val){
    var wrap=document.createElement("label");
    wrap.className="filter-option";
    var cb=document.createElement("input");
    cb.type="checkbox";cb.value=val;
    cb.addEventListener("change",function(){if(cb.checked)filterSet.add(val);else filterSet.delete(val);render();});
    var sp=document.createElement("span");
    sp.textContent=labelFn?labelFn(val):val;
    wrap.appendChild(cb);wrap.appendChild(sp);
    el.appendChild(wrap);
  });
}

function setupFilters(){
  // Dept
  var depts=[...new Set(COURSES.flatMap(function(c){return c.departments;}))].sort();
  var dsel=document.getElementById("f-dept");
  depts.forEach(function(d){var o=document.createElement("option");o.value=d;o.textContent=d;dsel.appendChild(o);});
  dsel.addEventListener("change",function(){filters.dept=dsel.value;render();});

  // Distribution
  var dists=[...new Set(COURSES.flatMap(function(c){return c.websiteTags.filter(function(t){return t.type==="distribution";}).map(function(t){return t.code;});}))].sort();
  makeCheckboxes("f-dist",dists,filters.dists);

  // Level
  var levels=[...new Set(COURSES.flatMap(function(c){return c.websiteTags.filter(function(t){return t.type==="course-level";}).map(function(t){return t.code;});}))].sort();
  makeCheckboxes("f-level",levels,filters.levels);

  // Grading
  var grading=[...new Set(COURSES.flatMap(function(c){return c.websiteTags.filter(function(t){return t.type==="grading-option";}).map(function(t){return t.code;});}))].sort();
  makeCheckboxes("f-grading",grading,filters.grading);

  // AI enums
  makeCheckboxes("f-ease",["very_easy","easy","medium","hard","very_hard"],filters.ease,function(v){return v.replace(/_/g," ");});
  makeCheckboxes("f-workload",["very_light","light","medium","heavy","very_heavy"],filters.workload,function(v){return v.replace(/_/g," ");});
  makeCheckboxes("f-attendance",["not_needed","lightly_expected","often_expected","mandatory"],filters.attendance,function(v){return v.replace(/_/g," ");});

  // Boolean AI tags
  var boolTags=["no_exams","take_home_exams","grade_inflation","highly_recommended","avoid","poorly_taught",
    "writing_heavy","reading_heavy","problem_set_heavy","project_heavy","exam_heavy","lab_heavy",
    "discussion_heavy","practical_skills","quantitative","good_for_non_majors","research_component",
    "group_work","guest_speakers","interesting_material","steep_learning_curve","small_class","seminar_style"];
  makeCheckboxes("f-aitags",boolTags,filters.aiTags,function(v){return v.replace(/_/g," ");});

  // Min score
  document.getElementById("f-score").addEventListener("change",function(e){filters.minScore=parseFloat(e.target.value)||0;render();});

  // Search
  document.getElementById("search").addEventListener("input",function(e){filters.search=e.target.value;render();});

  // Sort
  document.getElementById("sort").addEventListener("change",function(e){sortMode=e.target.value;render();});
}

function clearAll(){
  filters.search="";filters.dept="";filters.minScore=0;
  filters.dists.clear();filters.levels.clear();filters.grading.clear();
  filters.ease.clear();filters.workload.clear();filters.attendance.clear();filters.aiTags.clear();
  document.getElementById("search").value="";
  document.getElementById("f-dept").value="";
  document.getElementById("f-score").value="0";
  document.querySelectorAll("#sidebar input[type=checkbox]").forEach(function(cb){cb.checked=false;});
  render();
}

setupFilters();
render();
`;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
