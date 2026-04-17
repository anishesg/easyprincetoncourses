import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import { tagCourseWithOpenAI, OPENAI_MODEL } from "./openai.js";

const DEFAULT_INPUT  = path.resolve(process.cwd(), "output", "princetoncourses-data.json");
const DEFAULT_DB     = path.resolve(process.cwd(), "output", "princetoncourses.sqlite");
const DEFAULT_OUTPUT = path.resolve(process.cwd(), "output", "princetoncourses-ai-tags.jsonl");

function parseArgs(argv) {
  const config = { inputPath: DEFAULT_INPUT, dbPath: DEFAULT_DB, outputPath: DEFAULT_OUTPUT, maxCourses: null };
  for (const raw of argv) {
    if (!raw.startsWith("--")) continue;
    const [flag, val] = raw.split(/=(.+)/, 2);
    switch (flag) {
      case "--input":       config.inputPath  = path.resolve(val); break;
      case "--db":          config.dbPath     = path.resolve(val); break;
      case "--output":      config.outputPath = path.resolve(val); break;
      case "--max-courses": config.maxCourses = Number.parseInt(val, 10) || null; break;
    }
  }
  return config;
}

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function summarizeCourse(course) {
  const instance = course.semesterInstances?.[0] ?? {};
  const fall2026Instructors = (instance.instructors ?? []).map(i => i.name).filter(Boolean);

  const allReviews = [];
  for (const r of course.reviews ?? []) {
    allReviews.push({ text: r.body, votes: r.votes ?? 0, semester: r.semesterName, sameProf: true });
  }
  for (const h of course.historicalSemesterReviews ?? []) {
    const sameProf = fall2026Instructors.some(n => h.instructor_names?.includes(n));
    allReviews.push({ text: h.body, votes: h.votes ?? 0, semester: h.semester_name, sameProf });
  }
  allReviews.sort((a, b) => (b.sameProf - a.sameProf) || (b.votes - a.votes));

  const scoreAccum = {};
  for (const inst of course.semesterInstances ?? []) {
    for (const [k, v] of Object.entries(inst.evaluations?.scores ?? {})) {
      (scoreAccum[k] = scoreAccum[k] ?? []).push(v);
    }
  }
  const avgScores = {};
  for (const [k, vals] of Object.entries(scoreAccum)) {
    avgScores[k] = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10;
  }

  return {
    name: course.commonNames?.[0] ?? course.courseId,
    title: course.titles?.[0] ?? "",
    departments: course.departments,
    fall2026Instructors,
    description: (instance.description ?? "").slice(0, 500),
    websiteTags: (course.websiteTags ?? []).map(t => t.code).filter(Boolean),
    avgScores,
    totalReviews: allReviews.length,
    topReviews: allReviews.slice(0, 10).map(r => ({
      s: r.semester, v: r.votes, sp: r.sameProf, t: r.text.slice(0, 200)
    }))
  };
}

const SYSTEM_PROMPT = `You are an expert Princeton course analyst. You will receive course data including description, evaluation scores, and student reviews.

Analyze the data carefully and call the tag_course tool with accurate tags. Base every tag on evidence from the data. Use "unknown" only when you truly lack evidence.

Key rules:
- "highly_recommended": true if avg quality >= 4.0 OR reviews are strongly positive
- "avoid": true only if multiple reviews explicitly warn against taking the course
- "no_exams": true only if reviews/description explicitly state there are no exams
- "take_home_exams": true if reviews mention take-home exams
- "grade_inflation": true if reviews mention easy grading or high grades despite little work
- "small_class": true if seminar/precept is primary format, or class size < ~25 mentioned
- "large_lecture": true if course is primarily a large lecture (100+ students)
- Prioritize reviews from the same professor teaching in Fall 2026 (marked sp:true)`;

function upsertAiTags(db, courseId, payload) {
  const insert = db.prepare(`
    INSERT OR REPLACE INTO ai_course_tags
    (course_id, tag_name, tag_value, confidence, provider, model_id, raw_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const createdAt = new Date().toISOString();
  for (const [name, value] of Object.entries(payload.tags ?? {})) {
    insert.run(
      courseId, name,
      typeof value === "string" ? value : JSON.stringify(value),
      payload.confidence ?? null,
      "openai", OPENAI_MODEL, JSON.stringify(payload), createdAt
    );
  }
}

// Tag one course, retrying on 429 by pausing exactly as long as retry-after says.
async function tagCourse(course, retries = 10) {
  const summary = summarizeCourse(course);
  const userPrompt = `Tag this Princeton course for Fall 2026:\n\n${JSON.stringify(summary, null, 2)}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await tagCourseWithOpenAI({ systemPrompt: SYSTEM_PROMPT, userPrompt, maxTokens: 2048 });
      if (!result.parsed?.tags) throw new Error("Tool response missing tags object");
      return result.parsed;
    } catch (err) {
      const is429 = err.status === 429 || err.message.includes("429") || err.message.includes("rate_limit");
      if (attempt < retries) {
        if (is429) {
          // Use exact retry-after from OpenAI, add 500ms buffer, fallback 15s
          const waitMs = (err.retryAfter ?? 15000) + 500;
          log(`Rate limited — pausing ${(waitMs/1000).toFixed(1)}s then retrying (attempt ${attempt+1}/${retries})`);
          await sleep(waitMs);
        } else {
          await sleep(2000 * (attempt + 1));
        }
        continue;
      }
      throw err;
    }
  }
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  log(`Loading dataset from ${config.inputPath}`);
  const raw = await fs.readFile(config.inputPath, "utf8");
  const dataset = JSON.parse(raw);
  const allCourses = Array.isArray(dataset) ? dataset : (dataset.courses ?? []);
  const courses = config.maxCourses ? allCourses.slice(0, config.maxCourses) : allCourses;

  const db = new DatabaseSync(config.dbPath);

  // Resume: skip already-tagged courses
  const alreadyTagged = new Set(
    db.prepare("SELECT DISTINCT course_id FROM ai_course_tags").all().map(r => r.course_id)
  );
  const toTag = courses.filter(c => !alreadyTagged.has(c.courseId));
  log(`Model: ${OPENAI_MODEL} | Total: ${courses.length} | Already done: ${alreadyTagged.size} | Tagging: ${toTag.length}`);

  let done = 0, failed = 0;

  try {
    for (const course of toTag) {
      try {
        const parsed = await tagCourse(course);
        upsertAiTags(db, course.courseId, parsed);
        await fs.appendFile(
          config.outputPath,
          JSON.stringify({ courseId: course.courseId, commonNames: course.commonNames, modelId: OPENAI_MODEL, ...parsed }) + "\n",
          "utf8"
        );
        done++;
        // Log every course for first 10, then every 50
        if (done <= 10 || done % 50 === 0) {
          const total = alreadyTagged.size + done;
          log(`[${total}/${courses.length}] ${course.commonNames?.[0]} — ease:${parsed.tags?.ease} workload:${parsed.tags?.workload} quality:${parsed.tags?.overall_quality}`);
        }
      } catch (err) {
        failed++;
        log(`[FAIL] ${course.commonNames?.[0] ?? course.courseId}: ${err.message.slice(0, 150)}`);
      }
    }
  } finally {
    db.close();
  }

  log(`Done. Tagged ${done}, failed ${failed}. Total in DB: ${alreadyTagged.size + done}/${courses.length}`);
}

main().catch(err => { console.error(err); process.exitCode = 1; });
