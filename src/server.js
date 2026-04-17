import Database from "better-sqlite3";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";

import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DB_PATH = path.join(ROOT, "output", "princetoncourses.sqlite");
const STATIC_DIR = path.join(ROOT, "site");
const EMBED_PATH = path.join(ROOT, "output", "course-embeddings.json");
const ANALYTICS_DB_PATH = path.join(ROOT, "output", "analytics.sqlite");
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const ANALYTICS_KEY = process.env.ANALYTICS_KEY || "princeton-analytics-2026";

const db = new Database(DB_PATH, { readonly: true });
db.pragma("journal_mode = WAL");
db.pragma("cache_size = -64000");

// ── Analytics database (writable) ──
const adb = new Database(ANALYTICS_DB_PATH);
adb.pragma("journal_mode = WAL");
adb.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ip TEXT,
    ua TEXT,
    event TEXT NOT NULL,
    path TEXT,
    data TEXT,
    duration_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
  CREATE INDEX IF NOT EXISTS idx_events_event ON events(event);
  CREATE INDEX IF NOT EXISTS idx_events_ip ON events(ip);
`);
const insertEvent = adb.prepare(
  `INSERT INTO events (ip, ua, event, path, data, duration_ms) VALUES (?, ?, ?, ?, ?, ?)`
);
function logEvent(ip, ua, event, urlPath, data, durationMs) {
  try { insertEvent.run(ip || null, ua || null, event, urlPath || null, data ? JSON.stringify(data) : null, durationMs || null); } catch {}
}

const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION || "us-east-1" });
const EMBED_MODEL = "amazon.titan-embed-text-v2:0";
const HAIKU_MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

// ── Rate limiting: 100 AI searches per IP per day ──
const rateLimits = new Map();
const RATE_LIMIT = 100;
function checkRateLimit(ip) {
  const now = Date.now();
  const day = 86400000;
  let entry = rateLimits.get(ip);
  if (!entry || now - entry.start > day) {
    entry = { start: now, count: 0 };
    rateLimits.set(ip, entry);
  }
  entry.count++;
  return entry.count <= RATE_LIMIT;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimits) {
    if (now - entry.start > 86400000) rateLimits.delete(ip);
  }
}, 3600000);

// ── Pre-load AI tags ──
const AI_TAGS = new Map();
const aiPath = path.join(ROOT, "output", "princetoncourses-ai-tags.jsonl");
for (const line of fs.readFileSync(aiPath, "utf-8").split("\n")) {
  if (!line.trim()) continue;
  try { const obj = JSON.parse(line); AI_TAGS.set(obj.courseId, obj); } catch {}
}
console.log(`Loaded ${AI_TAGS.size} AI tag records into memory`);

// ── Load embeddings if available ──
let embeddings = [];
function loadEmbeddings() {
  try {
    if (fs.existsSync(EMBED_PATH)) {
      embeddings = JSON.parse(fs.readFileSync(EMBED_PATH, "utf-8"));
      console.log(`Loaded ${embeddings.length} course embeddings`);
    } else {
      console.log("No embeddings file found — RAG search disabled");
    }
  } catch (err) {
    console.error("Failed to load embeddings:", err.message);
  }
}
loadEmbeddings();

// ── Build full in-memory tag index for fast filtering ──
const TAG_INDEX = new Map();
for (const [courseId, ai] of AI_TAGS) {
  TAG_INDEX.set(courseId, {
    tags: ai.tags || {},
    scores: ai.score_summary || {},
    highlights: ai.highlights || [],
    warnings: ai.warnings || [],
    confidence: ai.confidence
  });
}

// ── SQL statements ──
const stmtAllCourses = db.prepare(`
  SELECT ci.course_id, ci.common_name, ci.title, ci.department, ci.catalog_number,
         ci.semester_name, ci.raw_json
  FROM course_instances ci
  WHERE ci.semester_name = 'Fall 2026'
  ORDER BY ci.common_name
`);

const stmtCourseById = db.prepare(`
  SELECT ci.course_id, ci.instance_key, ci.common_name, ci.title, ci.department,
         ci.catalog_number, ci.semester_name, ci.raw_json
  FROM course_instances ci
  WHERE ci.course_id = ?
  ORDER BY ci.semester_id DESC
  LIMIT 1
`);

const stmtHistoricalReviews = db.prepare(`
  SELECT review_key, semester_name, instructor_names, votes, body, scores_json
  FROM historical_reviews
  WHERE course_id = ?
  ORDER BY semester_id DESC, votes DESC
  LIMIT 50
`);

const stmtReviews = db.prepare(`
  SELECT review_key, votes, body
  FROM reviews
  WHERE course_id = ?
  ORDER BY votes DESC
  LIMIT 30
`);

// ── Course list (cached) ──
let cachedCourseList = null;
let cachedCourseJson = null;

function buildCourseList() {
  if (cachedCourseList) return cachedCourseList;
  const rows = stmtAllCourses.all();
  const courses = rows.map(r => {
    const raw = JSON.parse(r.raw_json);
    const ai = AI_TAGS.get(r.course_id) || null;
    const instructors = (raw.instructors || []).map(i => `${i.firstName || ""} ${i.lastName || ""}`.trim());
    const scheduleSet = new Set();
    const schedule = [];
    for (const cls of (raw.classes || [])) {
      for (const m of (cls.schedule?.meetings || [])) {
        if (!m.days?.length || m.start_time === "01:00 AM") continue;
        const key = `${cls.type_name}|${m.days?.join("")}|${m.start_time}|${m.end_time}`;
        if (scheduleSet.has(key)) continue;
        scheduleSet.add(key);
        schedule.push({ days: m.days, start: m.start_time, end: m.end_time, type: cls.type_name });
      }
    }
    const scores = ai?.score_summary || raw.evaluations?.scores || {};
    const overall = scores.quality_of_course ?? scores["Quality of Course"] ?? null;
    const recommend = scores.recommend_to_others ?? scores["Recommend to Other Students"] ?? null;
    return {
      id: r.course_id, code: r.common_name, title: r.title, dept: r.department,
      catNum: r.catalog_number, instructors, schedule,
      distribution: raw.distribution || "", track: raw.track || "",
      open: raw.open !== false, pdf: raw.pdf || {},
      overall, recommend,
      highlights: ai?.highlights || [], warnings: ai?.warnings || [],
      confidence: ai?.confidence ?? null, tags: ai?.tags || {},
      description: (raw.description || "").slice(0, 200),
    };
  });
  cachedCourseList = courses;
  return courses;
}

// ── Course detail ──
function getCourseDetail(courseId) {
  const row = stmtCourseById.get(courseId);
  if (!row) return null;
  const raw = JSON.parse(row.raw_json);
  const ai = AI_TAGS.get(courseId) || null;
  const instructors = (raw.instructors || []).map(i => `${i.firstName || ""} ${i.lastName || ""}`.trim());
  const reviews = stmtReviews.all(courseId);
  const historicalReviews = stmtHistoricalReviews.all(courseId);
  const crosslistings = (raw.crosslistings || []).map(c => `${c.department || c.subject || ""} ${c.catalogNumber || ""}`.trim()).filter(s => s && !s.includes("undefined"));

  return {
    id: courseId, code: raw.commonName, title: raw.title, dept: raw.department,
    catNum: raw.catalogNumber, instructors,
    description: raw.description || "", distribution: raw.distribution || "",
    track: raw.track || "", open: raw.open !== false, pdf: raw.pdf || {},
    audit: raw.audit || false, prerequisites: raw.prerequisites || "",
    equivalentCourses: raw.equivalentCourses || "", otherInformation: raw.otherInformation || "",
    otherRequirements: raw.otherRequirements || "", website: raw.website || "",
    readings: raw.readings || [], assignments: raw.assignments || [],
    grading: raw.grading || [], crosslistings,
    classes: (raw.classes || []).map(c => ({
      section: c.section, type: c.type_name,
      status: c.seat_status || c.pu_calc_status,
      capacity: c.capacity, enrollment: c.enrollment, schedule: c.schedule
    })),
    semesters: (raw.semesters || []).map(s => ({
      name: s.semesterName,
      instructors: (s.instructors || []).map(i => `${i.firstName || ""} ${i.lastName || ""}`.trim()),
      scores: s.scores || {}
    })),
    evaluations: raw.evaluations || {},
    ai: ai ? {
      confidence: ai.confidence, tags: ai.tags, scores: ai.score_summary,
      highlights: ai.highlights, warnings: ai.warnings,
      evidence: ai.evidence, commonNames: ai.commonNames
    } : null,
    reviews: reviews.map(r => ({ body: r.body, votes: r.votes })),
    historicalReviews: historicalReviews.map(r => ({
      body: r.body, votes: r.votes, semester: r.semester_name,
      instructor: r.instructor_names,
      scores: r.scores_json ? JSON.parse(r.scores_json) : {}
    }))
  };
}

// ═══════════════════════════════════════════════════════════════
// AI SEARCH — Hybrid: Haiku structured filter + RAG + keyword
// ═══════════════════════════════════════════════════════════════

function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

async function embedQuery(text, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const cmd = new InvokeModelCommand({
        modelId: EMBED_MODEL,
        contentType: "application/json",
        accept: "application/json",
        body: JSON.stringify({ inputText: text, dimensions: 512, normalize: true })
      });
      const resp = await bedrock.send(cmd);
      return JSON.parse(new TextDecoder().decode(resp.body)).embedding;
    } catch (err) {
      if (attempt < retries - 1 && (err.message?.includes("Too many") || err.name === "ThrottlingException")) {
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function callHaiku(messages, maxTokens = 1024, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const cmd = new InvokeModelCommand({
        modelId: HAIKU_MODEL,
        contentType: "application/json",
        accept: "application/json",
        body: JSON.stringify({
          anthropic_version: "bedrock-2023-05-31",
          max_tokens: maxTokens,
          messages
        })
      });
      const resp = await bedrock.send(cmd);
      return JSON.parse(new TextDecoder().decode(resp.body)).content?.[0]?.text || "";
    } catch (err) {
      if (attempt < retries - 1 && (err.message?.includes("Too many") || err.name === "ThrottlingException")) {
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

// Step 1: Have Haiku generate a structured filter from the natural language query
async function generateStructuredFilter(query) {
  const prompt = `You are a course search engine. Given a student's natural language query, output a JSON object that describes the best database filter to find matching courses.

Available boolean tag fields (true/false):
writing_heavy, reading_heavy, problem_set_heavy, project_heavy, exam_heavy, lab_heavy, discussion_heavy, participation_heavy, quantitative, memorization_heavy, group_work, presentation_required, take_home_exams, open_book_exams, in_person_exams, no_exams, precept_important, poorly_taught, interesting_material, practical_skills, theoretical, creative, interdisciplinary, real_world_applications, research_component, guest_speakers, good_for_non_majors, requires_prior_knowledge, steep_learning_curve, highly_recommended, avoid, grade_inflation, curve_exists, brutal_grading, small_class, large_lecture, seminar_style

Available enum fields:
- ease: "easy", "medium", "hard" (or null if not relevant)
- stress_level: "low", "medium", "high" (or null)
- workload: "light", "medium", "heavy" (or null)
- overall_quality: "excellent", "good", "average", "poor" (or null)

Available numeric score fields (1.0-5.0 scale, set min thresholds):
- quality_of_course, quality_of_lectures, quality_of_precepts, recommend_to_others

Other filter fields:
- department: string or null (e.g. "COS", "ENG", "PHI")
- level: number or null (1 for 100-level, 2 for 200-level, etc.)
- keywords: array of keyword strings to match against title/description/instructor names

Output ONLY valid JSON. No explanation. Structure:
{
  "tags_true": ["list of boolean tags that MUST be true"],
  "tags_false": ["list of boolean tags that MUST be false"],
  "ease": null or "easy"/"medium"/"hard",
  "stress_level": null or "low"/"medium"/"high",
  "workload": null or "light"/"medium"/"heavy",
  "overall_quality": null or "excellent"/"good"/"average"/"poor",
  "min_rating": null or number (1.0-5.0),
  "department": null or "DEPT_CODE",
  "level": null or 1/2/3/4/5,
  "keywords": [],
  "sort_by": "rating" or "relevance"
}

Student query: "${query}"`;

  const text = await callHaiku([{ role: "user", content: prompt }], 400);
  try {
    const jsonStr = text.match(/\{[\s\S]*\}/)?.[0];
    if (!jsonStr) return null;
    return JSON.parse(jsonStr);
  } catch { return null; }
}

// Step 2: Execute the structured filter against in-memory course data
function executeStructuredFilter(filter, courseList) {
  if (!filter) return [];
  return courseList.filter(c => {
    const tags = c.tags || {};
    const ai = TAG_INDEX.get(c.id);
    const scores = ai?.scores || {};

    for (const t of (filter.tags_true || [])) {
      if (!tags[t]) return false;
    }
    for (const t of (filter.tags_false || [])) {
      if (tags[t]) return false;
    }
    if (filter.ease && tags.ease !== filter.ease) return false;
    if (filter.stress_level && tags.stress_level !== filter.stress_level) return false;
    if (filter.workload && tags.workload !== filter.workload) return false;
    if (filter.overall_quality && tags.overall_quality !== filter.overall_quality) return false;
    if (filter.min_rating != null && (c.overall == null || c.overall < filter.min_rating)) return false;
    if (filter.department && c.dept !== filter.department) return false;
    if (filter.level) {
      const n = parseInt(c.catNum);
      const l = filter.level;
      if (l === 5 ? n < 500 : Math.floor(n / 100) !== l) return false;
    }
    if (filter.keywords?.length) {
      const hay = `${c.code} ${c.title} ${c.dept} ${c.instructors.join(" ")} ${c.description} ${c.distribution}`.toLowerCase();
      for (const kw of filter.keywords) {
        if (!hay.includes(kw.toLowerCase())) return false;
      }
    }
    return true;
  }).sort((a, b) => {
    if (filter.sort_by === "rating") return (b.overall || 0) - (a.overall || 0);
    return (b.overall || 0) - (a.overall || 0);
  });
}

// Step 3: RAG — semantic embedding search
async function ragEmbeddingSearch(query, topK = 15) {
  if (!embeddings.length) { loadEmbeddings(); if (!embeddings.length) return []; }
  const queryEmb = await embedQuery(query);
  return embeddings.map(e => ({ courseId: e.courseId, code: e.code, score: cosine(queryEmb, e.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

// Step 4: Keyword search
function keywordSearch(query, courseList, limit = 20) {
  const words = query.toLowerCase().split(/\s+/).filter(w => w.length >= 2);
  if (!words.length) return [];
  return courseList.map(c => {
    const hay = `${c.code} ${c.title} ${c.dept} ${c.instructors.join(" ")} ${c.description} ${c.distribution} ${(c.highlights || []).join(" ")} ${(c.warnings || []).join(" ")}`.toLowerCase();
    let score = 0;
    for (const w of words) { if (hay.includes(w)) score++; }
    return { ...c, keyScore: score };
  }).filter(c => c.keyScore > 0)
    .sort((a, b) => b.keyScore - a.keyScore || (b.overall || 0) - (a.overall || 0))
    .slice(0, limit);
}

// Step 4.5: Review-based validation for critical tags
// Cross-checks "no_exams" tag against actual review text
const reviewCache = new Map();
function getReviewText(courseId) {
  if (reviewCache.has(courseId)) return reviewCache.get(courseId);
  const revs = stmtReviews.all(courseId);
  const hist = stmtHistoricalReviews.all(courseId);
  const text = [...revs.map(r => r.body), ...hist.map(r => r.body)].join(" ").toLowerCase();
  reviewCache.set(courseId, text);
  return text;
}

function validateNoExams(courseId) {
  const text = getReviewText(courseId);
  if (!text) return true;
  const examMentions = (text.match(/\b(midterm|final exam|final was|the exam|exams were|exam question|on the exam|studied for|study for the|exam-like|exam is|exams are|take.?home exam)\b/gi) || []).length;
  const noExamMentions = (text.match(/\b(no exam|no midterm|no final|no tests|aren't any exams|no exams)\b/gi) || []).length;
  if (examMentions >= 3 && noExamMentions === 0) return false;
  if (examMentions >= 2 && examMentions > noExamMentions * 3) return false;
  return true;
}

// Applies the hard boolean/enum constraints from a structured filter to a single course
function passesHardConstraints(course, filter) {
  if (!filter) return true;
  const tags = course.tags || {};
  for (const t of (filter.tags_true || [])) {
    if (!tags[t]) return false;
  }
  for (const t of (filter.tags_false || [])) {
    if (tags[t]) return false;
  }
  if (filter.department && course.dept !== filter.department) return false;
  if (filter.level) {
    const n = parseInt(course.catNum);
    const l = filter.level;
    if (l === 5 ? n < 500 : Math.floor(n / 100) !== l) return false;
  }
  return true;
}

// Step 5: Fuse all results and have Haiku pick the best
async function aiSearch(query) {
  const courseList = buildCourseList();

  // Run structured filter + RAG + keyword in parallel
  const [structuredFilter, ragResults] = await Promise.all([
    generateStructuredFilter(query),
    ragEmbeddingSearch(query, 15)
  ]);

  const hasHardConstraints = structuredFilter &&
    ((structuredFilter.tags_true?.length > 0) || (structuredFilter.tags_false?.length > 0) || structuredFilter.department || structuredFilter.level);

  const structuredResults = executeStructuredFilter(structuredFilter, courseList);
  const keywordResults = keywordSearch(query, courseList, 20);

  // Review-validate "no_exams" if that's a key filter
  const checksNoExams = (structuredFilter?.tags_true || []).includes("no_exams");

  // Merge candidates by courseId with scoring
  const candidateMap = new Map();
  function addCandidate(courseId, source, score) {
    if (!candidateMap.has(courseId)) candidateMap.set(courseId, { sources: {}, totalScore: 0 });
    const c = candidateMap.get(courseId);
    c.sources[source] = score;
    c.totalScore += score;
  }

  // Structured filter results: these already passed hard constraints
  structuredResults.slice(0, 30).forEach((c, i) => {
    if (checksNoExams && !validateNoExams(c.id)) return;
    addCandidate(c.id, "filter", 3.0 - (i * 0.08));
  });

  // RAG results: enforce hard constraints if they exist
  for (const r of ragResults) {
    const course = courseList.find(c => c.id === r.courseId);
    if (!course) continue;
    if (hasHardConstraints && !passesHardConstraints(course, structuredFilter)) continue;
    if (checksNoExams && !validateNoExams(r.courseId)) continue;
    addCandidate(r.courseId, "rag", r.score * 2.5);
  }

  // Keyword results: enforce hard constraints if they exist
  for (const c of keywordResults) {
    if (hasHardConstraints && !passesHardConstraints(c, structuredFilter)) continue;
    if (checksNoExams && !validateNoExams(c.id)) continue;
    addCandidate(c.id, "keyword", 1.5 - (keywordResults.indexOf(c) * 0.05));
  }

  // Sort by total score, take top 20 candidates
  const topCandidates = [...candidateMap.entries()]
    .sort((a, b) => b[1].totalScore - a[1].totalScore)
    .slice(0, 20)
    .map(([id, meta]) => ({ id, ...meta, course: courseList.find(c => c.id === id) }))
    .filter(c => c.course);

  if (!topCandidates.length) {
    return { answer: "I couldn't find any courses matching that description. Try broadening your search.", courseIds: [], filter: structuredFilter };
  }

  // Build context for Haiku to rank and explain
  const context = topCandidates.map(c => {
    const course = c.course;
    const ai = TAG_INDEX.get(c.id);
    const tags = ai?.tags || {};
    const tagList = [];
    if (tags.no_exams) tagList.push("no exams");
    if (tags.take_home_exams) tagList.push("take-home exams");
    if (tags.exam_heavy) tagList.push("exam-heavy");
    if (tags.in_person_exams) tagList.push("in-person exams");
    if (tags.highly_recommended) tagList.push("highly recommended");
    if (tags.interesting_material) tagList.push("interesting");
    if (tags.discussion_heavy) tagList.push("discussion-based");
    if (tags.seminar_style) tagList.push("seminar");
    if (tags.writing_heavy) tagList.push("writing-heavy");
    if (tags.reading_heavy) tagList.push("reading-heavy");
    if (tags.project_heavy) tagList.push("project-heavy");
    if (tags.quantitative) tagList.push("quantitative");
    if (tags.creative) tagList.push("creative");
    if (tags.good_for_non_majors) tagList.push("good for non-majors");
    if (tags.practical_skills) tagList.push("practical");
    if (tags.grade_inflation) tagList.push("easy grading");
    if (tags.brutal_grading) tagList.push("tough grading");
    if (tags.poorly_taught) tagList.push("poorly taught");
    if (tags.small_class) tagList.push("small class");
    const ease = tags.ease && tags.ease !== "unknown" ? `ease:${tags.ease}` : "";
    const stress = tags.stress_level && tags.stress_level !== "unknown" ? `stress:${tags.stress_level}` : "";
    const workload = tags.workload && tags.workload !== "unknown" ? `workload:${tags.workload}` : "";
    const meta = [ease, stress, workload].filter(Boolean).join(", ");
    const topReviews = getReviewText(c.id).slice(0, 300);

    return `[ID:${c.id}] ${course.code}: ${course.title} | ${course.instructors.join(", ") || "TBA"} | Rating: ${course.overall?.toFixed(1) || "N/A"} | Dist: ${course.distribution || "none"} | Tags: ${tagList.join(", ") || "none"} | ${meta} | Highlights: ${(course.highlights || []).slice(0, 2).join(". ") || "none"} | Reviews snippet: ${topReviews.slice(0, 150)}`;
  }).join("\n");

  const selectionPrompt = `You are a Princeton course advisor. The student asked: "${query}"

All candidates below have ALREADY been filtered to match the student's constraints (e.g. if they asked for "no exams", every course below genuinely has no exams).

Candidates:
${context}

Instructions:
1. Rank and select the 3-8 BEST courses for this specific query. Prefer courses with higher ratings and more positive reviews.
2. Write a brief 2-3 sentence explanation. Be specific about course codes. No markdown.
3. Return course IDs (the ID: values), not course codes.

Output ONLY valid JSON:
{
  "answer": "Your explanation...",
  "selected": ["id1", "id2", ...]
}`;

  const responseText = await callHaiku([{ role: "user", content: selectionPrompt }], 500);

  try {
    const jsonStr = responseText.match(/\{[\s\S]*\}/)?.[0];
    if (!jsonStr) throw new Error("No JSON");
    const parsed = JSON.parse(jsonStr);
    let courseIds = (parsed.selected || parsed.courseIds || []).map(ref => {
      if (topCandidates.find(c => c.id === ref)) return ref;
      const byCode = topCandidates.find(c => c.course.code === ref);
      return byCode ? byCode.id : ref;
    }).filter(id => topCandidates.find(c => c.id === id));
    if (!courseIds.length) courseIds = topCandidates.slice(0, 5).map(c => c.id);
    return { answer: parsed.answer || "", courseIds, filter: structuredFilter };
  } catch {
    return {
      answer: "",
      courseIds: topCandidates.slice(0, 6).map(c => c.id),
      filter: structuredFilter
    };
  }
}

// ── Static serving ──
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf"
};

function serveStatic(urlPath, res) {
  if (urlPath === "/" || urlPath === "") urlPath = "/index.html";
  const filePath = path.join(STATIC_DIR, urlPath);
  if (!filePath.startsWith(STATIC_DIR)) { res.writeHead(403); res.end("Forbidden"); return; }
  try {
    const data = fs.readFileSync(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache, no-store, must-revalidate" });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", c => data += c);
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function getClientIp(req) {
  return req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.headers["x-real-ip"] || req.socket.remoteAddress;
}

// ── Analytics query helpers ──
function analyticsQuery(key, res, url) {
  if (key !== ANALYTICS_KEY) { res.writeHead(403); res.end("Forbidden"); return; }

  const range = url.searchParams.get("range") || "7d";
  const rangeMap = { "1h": 1/24, "6h": 6/24, "24h": 1, "7d": 7, "30d": 30, "90d": 90, "all": 3650 };
  const days = rangeMap[range] || 7;
  const since = new Date(Date.now() - days * 86400000).toISOString();

  const overview = adb.prepare(`
    SELECT
      COUNT(*) AS total_events,
      COUNT(DISTINCT ip) AS unique_visitors,
      SUM(CASE WHEN event = 'pageview' THEN 1 ELSE 0 END) AS pageviews,
      SUM(CASE WHEN event = 'search' THEN 1 ELSE 0 END) AS searches,
      SUM(CASE WHEN event = 'ai_search' THEN 1 ELSE 0 END) AS ai_searches,
      SUM(CASE WHEN event = 'course_view' THEN 1 ELSE 0 END) AS course_views,
      SUM(CASE WHEN event = 'filter' THEN 1 ELSE 0 END) AS filter_uses,
      SUM(CASE WHEN event = 'chip' THEN 1 ELSE 0 END) AS chip_clicks
    FROM events WHERE ts >= ?
  `).get(since);

  const hourly = adb.prepare(`
    SELECT strftime('%Y-%m-%dT%H:00:00Z', ts) AS hour,
      COUNT(*) AS events,
      COUNT(DISTINCT ip) AS visitors
    FROM events WHERE ts >= ?
    GROUP BY hour ORDER BY hour
  `).all(since);

  const topCourses = adb.prepare(`
    SELECT json_extract(data, '$.courseId') AS course_id,
      json_extract(data, '$.code') AS code,
      json_extract(data, '$.title') AS title,
      COUNT(*) AS views
    FROM events WHERE event = 'course_view' AND ts >= ? AND data IS NOT NULL
    GROUP BY course_id ORDER BY views DESC LIMIT 30
  `).all(since);

  const topSearches = adb.prepare(`
    SELECT json_extract(data, '$.query') AS q, COUNT(*) AS cnt
    FROM events WHERE event IN ('search', 'ai_search') AND ts >= ? AND data IS NOT NULL
    GROUP BY q ORDER BY cnt DESC LIMIT 30
  `).all(since);

  const topAiSearches = adb.prepare(`
    SELECT json_extract(data, '$.query') AS q, COUNT(*) AS cnt,
      AVG(duration_ms) AS avg_ms
    FROM events WHERE event = 'ai_search' AND ts >= ? AND data IS NOT NULL
    GROUP BY q ORDER BY cnt DESC LIMIT 20
  `).all(since);

  const recentEvents = adb.prepare(`
    SELECT ts, ip, event, path, data, duration_ms
    FROM events WHERE ts >= ?
    ORDER BY ts DESC LIMIT 100
  `).all(since);

  const browsers = adb.prepare(`
    SELECT
      CASE
        WHEN ua LIKE '%Chrome%' AND ua NOT LIKE '%Edg%' THEN 'Chrome'
        WHEN ua LIKE '%Safari%' AND ua NOT LIKE '%Chrome%' THEN 'Safari'
        WHEN ua LIKE '%Firefox%' THEN 'Firefox'
        WHEN ua LIKE '%Edg%' THEN 'Edge'
        ELSE 'Other'
      END AS browser,
      COUNT(DISTINCT ip) AS users
    FROM events WHERE ts >= ? AND ua IS NOT NULL
    GROUP BY browser ORDER BY users DESC
  `).all(since);

  const deviceTypes = adb.prepare(`
    SELECT
      CASE
        WHEN ua LIKE '%Mobile%' OR ua LIKE '%Android%' OR ua LIKE '%iPhone%' THEN 'Mobile'
        WHEN ua LIKE '%iPad%' OR ua LIKE '%Tablet%' THEN 'Tablet'
        ELSE 'Desktop'
      END AS device,
      COUNT(DISTINCT ip) AS users
    FROM events WHERE ts >= ? AND ua IS NOT NULL
    GROUP BY device ORDER BY users DESC
  `).all(since);

  const dailyBreakdown = adb.prepare(`
    SELECT strftime('%Y-%m-%d', ts) AS day,
      COUNT(DISTINCT ip) AS visitors,
      COUNT(*) AS events,
      SUM(CASE WHEN event = 'pageview' THEN 1 ELSE 0 END) AS pageviews,
      SUM(CASE WHEN event = 'ai_search' THEN 1 ELSE 0 END) AS ai_searches
    FROM events WHERE ts >= ?
    GROUP BY day ORDER BY day
  `).all(since);

  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify({
    range, since, overview, hourly, topCourses, topSearches,
    topAiSearches, recentEvents, browsers, deviceTypes, dailyBreakdown
  }));
}

// ── HTTP Server ──
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  const ip = getClientIp(req);
  const ua = req.headers["user-agent"] || "";
  const t0 = Date.now();

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Analytics-Key");

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // Analytics read endpoint
  if (pathname === "/api/analytics" && req.method === "GET") {
    const key = url.searchParams.get("key") || req.headers["x-analytics-key"];
    analyticsQuery(key, res, url);
    return;
  }

  // Frontend event tracking
  if (pathname === "/api/track" && req.method === "POST") {
    try {
      const body = JSON.parse(await readBody(req));
      const events = Array.isArray(body) ? body : [body];
      for (const ev of events.slice(0, 20)) {
        logEvent(ip, ua, ev.event || "unknown", ev.path || null, ev.data || null, ev.duration_ms || null);
      }
    } catch {}
    res.writeHead(204); res.end();
    return;
  }

  if (pathname === "/api/courses") {
    if (!cachedCourseJson) cachedCourseJson = JSON.stringify(buildCourseList());
    logEvent(ip, ua, "api", "/api/courses", null, null);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" });
    res.end(cachedCourseJson);
    return;
  }

  if (pathname.startsWith("/api/course/")) {
    const courseId = pathname.split("/")[3];
    if (!courseId) { res.writeHead(400); res.end("Missing course ID"); return; }
    const detail = getCourseDetail(courseId);
    if (!detail) { res.writeHead(404); res.end("Course not found"); return; }
    logEvent(ip, ua, "api_course_detail", pathname, { courseId }, null);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" });
    res.end(JSON.stringify(detail));
    return;
  }

  if (pathname === "/api/ai-search" && req.method === "POST") {
    if (!checkRateLimit(ip)) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ answer: "You've reached the daily AI search limit (100 searches). Try again tomorrow.", courseIds: [], limited: true }));
      return;
    }
    try {
      const body = JSON.parse(await readBody(req));
      const q = (body.query || "").trim();
      if (!q || q.length < 3) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ answer: null, courseIds: [] }));
        return;
      }
      console.log(`[AI Search] ip=${ip} q="${q}"`);
      const result = await aiSearch(q);
      const elapsed = Date.now() - t0;
      logEvent(ip, ua, "ai_search", "/api/ai-search", { query: q, resultCount: result.courseIds?.length || 0 }, elapsed);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error("AI Search error:", err.message, err.stack?.split("\n")[1]);
      logEvent(ip, ua, "ai_search_error", "/api/ai-search", { error: err.message }, Date.now() - t0);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ answer: null, courseIds: [], error: err.message }));
    }
    return;
  }

  // Legacy endpoint redirect
  if (pathname === "/api/rag-search" && req.method === "POST") {
    if (!checkRateLimit(ip)) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ answer: "Rate limited.", courseIds: [] }));
      return;
    }
    try {
      const body = JSON.parse(await readBody(req));
      const result = await aiSearch(body.query || "");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error("RAG error:", err.message);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ answer: null, courseIds: [], error: err.message }));
    }
    return;
  }

  // Log page views (only HTML/root requests, not assets)
  if (pathname === "/" || pathname === "/index.html") {
    logEvent(ip, ua, "pageview", pathname, null, null);
  }

  serveStatic(pathname, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n  Princeton Courses → http://localhost:${PORT}/\n`);
});
