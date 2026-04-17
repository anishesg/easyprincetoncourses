import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DB_PATH = path.join(ROOT, "output", "princetoncourses.sqlite");
const AI_PATH = path.join(ROOT, "output", "princetoncourses-ai-tags.jsonl");
const OUT_PATH = path.join(ROOT, "output", "course-embeddings.json");

const EMBED_MODEL = "amazon.titan-embed-text-v2:0";
const BATCH_SIZE = 3;
const CONCURRENCY = 1;
const DELAY_MS = 200;

const bedrock = new BedrockRuntimeClient({ region: "us-east-1" });
const db = new Database(DB_PATH, { readonly: true });

const aiTags = new Map();
for (const line of fs.readFileSync(AI_PATH, "utf-8").split("\n")) {
  if (!line.trim()) continue;
  try { const o = JSON.parse(line); aiTags.set(o.courseId, o); } catch {}
}

const rows = db.prepare(`
  SELECT ci.course_id, ci.common_name, ci.title, ci.department, ci.catalog_number, ci.raw_json
  FROM course_instances ci WHERE ci.semester_name = 'Fall 2026' ORDER BY ci.common_name
`).all();

const reviews = db.prepare(`SELECT course_id, body FROM reviews ORDER BY course_id, votes DESC`).all();
const reviewMap = new Map();
for (const r of reviews) {
  if (!reviewMap.has(r.course_id)) reviewMap.set(r.course_id, []);
  const arr = reviewMap.get(r.course_id);
  if (arr.length < 3) arr.push(r.body);
}

function buildText(row) {
  const raw = JSON.parse(row.raw_json);
  const ai = aiTags.get(row.course_id);
  const parts = [];

  parts.push(`${row.common_name}: ${row.title}`);
  parts.push(`Department: ${row.department}`);

  const instr = (raw.instructors || []).map(i => `${i.firstName || ""} ${i.lastName || ""}`.trim()).join(", ");
  if (instr) parts.push(`Instructors: ${instr}`);
  if (raw.distribution) parts.push(`Distribution: ${raw.distribution}`);
  if (raw.description) parts.push(raw.description.slice(0, 500));

  if (ai) {
    if (ai.highlights?.length) parts.push("Highlights: " + ai.highlights.join(". "));
    if (ai.warnings?.length) parts.push("Warnings: " + ai.warnings.join(". "));
    const tags = ai.tags || {};
    const traitParts = [];
    if (tags.highly_recommended) traitParts.push("highly recommended");
    if (tags.interesting_material) traitParts.push("interesting material");
    if (tags.no_exams) traitParts.push("no exams");
    if (tags.take_home_exams) traitParts.push("take-home exams");
    if (tags.writing_heavy) traitParts.push("writing heavy");
    if (tags.reading_heavy) traitParts.push("reading heavy");
    if (tags.project_heavy) traitParts.push("project heavy");
    if (tags.discussion_heavy) traitParts.push("discussion based");
    if (tags.seminar_style) traitParts.push("seminar style");
    if (tags.quantitative) traitParts.push("quantitative");
    if (tags.creative) traitParts.push("creative");
    if (tags.good_for_non_majors) traitParts.push("good for non-majors");
    if (tags.stress_level) traitParts.push(`stress: ${tags.stress_level}`);
    if (tags.ease) traitParts.push(`difficulty: ${tags.ease}`);
    if (traitParts.length) parts.push("Traits: " + traitParts.join(", "));
  }

  const revs = reviewMap.get(row.course_id);
  if (revs?.length) parts.push("Student reviews: " + revs.map(r => r.slice(0, 200)).join(" | "));

  return parts.join("\n").slice(0, 2000);
}

async function embed(text, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const cmd = new InvokeModelCommand({
        modelId: EMBED_MODEL,
        contentType: "application/json",
        accept: "application/json",
        body: JSON.stringify({ inputText: text, dimensions: 512, normalize: true })
      });
      const resp = await bedrock.send(cmd);
      const result = JSON.parse(new TextDecoder().decode(resp.body));
      return result.embedding;
    } catch (err) {
      if (attempt < retries - 1 && (err.message?.includes("Too many") || err.name === "ThrottlingException")) {
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function processChunk(chunk) {
  const results = [];
  for (const row of chunk) {
    const text = buildText(row);
    try {
      const emb = await embed(text);
      results.push({ courseId: row.course_id, code: row.common_name, embedding: emb });
      await sleep(DELAY_MS);
    } catch (err) {
      console.error(`\n  Failed ${row.common_name}: ${err.message}`);
    }
  }
  return results;
}

async function main() {
  console.log(`Building embeddings for ${rows.length} courses...`);

  const all = [];
  const existing = new Set();
  if (fs.existsSync(OUT_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_PATH, "utf-8"));
      for (const e of prev) { all.push(e); existing.add(e.courseId); }
      console.log(`  Resuming: ${existing.size} already embedded`);
    } catch {}
  }

  const remaining = rows.filter(r => !existing.has(r.course_id));
  console.log(`  ${remaining.length} courses remaining`);

  for (let i = 0; i < remaining.length; i += BATCH_SIZE * CONCURRENCY) {
    const promises = [];
    for (let j = 0; j < CONCURRENCY && i + j * BATCH_SIZE < remaining.length; j++) {
      const start = i + j * BATCH_SIZE;
      const chunk = remaining.slice(start, start + BATCH_SIZE);
      promises.push(processChunk(chunk));
    }
    const results = await Promise.all(promises);
    for (const batch of results) all.push(...batch);
    const done = Math.min(i + BATCH_SIZE * CONCURRENCY, remaining.length);
    process.stdout.write(`\r  ${existing.size + done}/${rows.length} courses embedded`);
    if (all.length % 50 === 0) fs.writeFileSync(OUT_PATH, JSON.stringify(all));
  }

  console.log(`\nWriting ${all.length} embeddings to ${OUT_PATH}`);
  fs.writeFileSync(OUT_PATH, JSON.stringify(all));
  console.log("Done.");
}

main().catch(console.error);
