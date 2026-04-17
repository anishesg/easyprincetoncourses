import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { chromium, firefox, webkit } from "playwright";

import { SITE_FILTERS } from "./site-filters.js";

const DEFAULTS = {
  baseUrl: "https://www.princetoncourses.com",
  browserName: "chromium",
  profileDir: path.resolve(process.cwd(), "profile-playwright-chromium"),
  outputDir: path.resolve(process.cwd(), "output"),
  inspectionsDir: path.resolve(process.cwd(), "inspections"),
  searchConcurrency: 4,
  courseConcurrency: 8,
  minDelayMs: 125,
  maxDelayMs: 450,
  navigationTimeoutMs: 60_000,
  headless: false,
  maxCourses: null,
  inspectCurrent: false,
  // Target semester name to discover courses from. All historical reviews are
  // still fetched for each discovered course.
  targetSemester: "Fall 2026"
};

const SEARCH_LIMIT = 150;
const PREFIXES = Array.from({ length: 100 }, (_, index) => index.toString().padStart(2, "0"));
const DISTRIBUTION_ALIASES = new Map([
  ["QR", "QCR"],
  ["STL", "SEL"],
  ["STN", "SEN"]
]);

function parseArgs(argv) {
  const config = { ...DEFAULTS };

  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) continue;
    const [flag, rawValue] = rawArg.includes("=") ? rawArg.split(/=(.+)/, 2) : [rawArg, "true"];
    const value = rawValue === undefined ? "true" : rawValue;

    switch (flag) {
      case "--base-url": config.baseUrl = value.replace(/\/+$/, ""); break;
      case "--profile-dir": config.profileDir = path.resolve(value); break;
      case "--browser": config.browserName = value; break;
      case "--output-dir": config.outputDir = path.resolve(value); break;
      case "--search-concurrency": config.searchConcurrency = Number.parseInt(value, 10) || DEFAULTS.searchConcurrency; break;
      case "--course-concurrency": config.courseConcurrency = Number.parseInt(value, 10) || DEFAULTS.courseConcurrency; break;
      case "--min-delay-ms": config.minDelayMs = Number.parseInt(value, 10) || DEFAULTS.minDelayMs; break;
      case "--max-delay-ms": config.maxDelayMs = Number.parseInt(value, 10) || DEFAULTS.maxDelayMs; break;
      case "--navigation-timeout-ms": config.navigationTimeoutMs = Number.parseInt(value, 10) || DEFAULTS.navigationTimeoutMs; break;
      case "--headless": config.headless = value === "true"; break;
      case "--max-courses": config.maxCourses = Number.parseInt(value, 10) || null; break;
      case "--inspect-current": config.inspectCurrent = value === "true"; break;
      case "--target-semester": config.targetSemester = value; break;
      default: break;
    }
  }

  if (config.maxDelayMs < config.minDelayMs) {
    [config.minDelayMs, config.maxDelayMs] = [config.maxDelayMs, config.minDelayMs];
  }

  config.runId = new Date().toISOString().replaceAll(":", "-");
  return config;
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  if (min >= max) return min;
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

async function jitter(config, multiplier = 1) {
  await sleep(randomBetween(config.minDelayMs, config.maxDelayMs) * multiplier);
}

function normalizeWhitespace(value) {
  return (value ?? "").toString().replace(/\s+/g, " ").trim();
}

function sha1(value) {
  return crypto.createHash("sha1").update(value).digest("hex");
}

function uniqueBy(items, getKey) {
  const seen = new Set();
  const output = [];
  for (const item of items) {
    const key = getKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(item);
  }
  return output;
}

function numericCatalog(catalogNumber) {
  const match = normalizeWhitespace(catalogNumber).match(/\d+/);
  return match ? Number.parseInt(match[0], 10) : null;
}

function findSemesterId(semester) {
  if (semester && typeof semester === "object") {
    return semester._id ?? semester.id ?? null;
  }
  return semester ?? null;
}

function findSemesterName(semester, semesterIndex) {
  const semesterId = findSemesterId(semester);
  if (semester && typeof semester === "object" && semester.name) return semester.name;
  return semesterIndex.get(semesterId)?.name ?? null;
}

function buildUrl(baseUrl, pathname, query = {}) {
  const url = new URL(pathname, baseUrl);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function toIsoDate(value) {
  return value ? new Date(value).toISOString() : null;
}

function formatCommonName(course) {
  if (course.commonName) return normalizeWhitespace(course.commonName);
  return normalizeWhitespace(`${course.department ?? ""} ${course.catalogNumber ?? ""}`);
}

function indexFilterItems(items) {
  const index = new Map();
  for (const item of items) index.set(item.code, item.label);
  return index;
}

const filterLabelIndexes = {
  departments: indexFilterItems(SITE_FILTERS.departments),
  distributions: indexFilterItems(SITE_FILTERS.distributions),
  gradingOptions: indexFilterItems(SITE_FILTERS.gradingOptions),
  courseLevels: indexFilterItems(SITE_FILTERS.courseLevels),
  special: indexFilterItems(SITE_FILTERS.special)
};

function deriveWebsiteTags(course) {
  const tags = [];

  if (course.department) {
    tags.push({
      type: "department",
      code: course.department,
      label: filterLabelIndexes.departments.get(course.department) ?? course.department
    });
  }

  for (const crosslisting of course.crosslistings ?? []) {
    if (!crosslisting.department) continue;
    tags.push({
      type: "department",
      code: crosslisting.department,
      label: filterLabelIndexes.departments.get(crosslisting.department) ?? crosslisting.department
    });
  }

  const distributionCode = DISTRIBUTION_ALIASES.get(course.distribution) ?? course.distribution;
  if (distributionCode) {
    tags.push({
      type: "distribution",
      code: distributionCode,
      label: filterLabelIndexes.distributions.get(distributionCode) ?? distributionCode
    });
  }

  if (course.new === true) {
    tags.push({ type: "special", code: "NEW", label: filterLabelIndexes.special.get("NEW") ?? "New course" });
  }

  if (course.pdf?.required === true) {
    tags.push({ type: "grading-option", code: "PDFO", label: filterLabelIndexes.gradingOptions.get("PDFO") });
  } else if (course.pdf?.permitted === true) {
    tags.push({ type: "grading-option", code: "PDF", label: filterLabelIndexes.gradingOptions.get("PDF") });
  } else if (course.pdf?.permitted === false) {
    tags.push({ type: "grading-option", code: "NPDF", label: filterLabelIndexes.gradingOptions.get("NPDF") });
  }

  if (course.audit === true) {
    tags.push({ type: "grading-option", code: "AUDIT", label: filterLabelIndexes.gradingOptions.get("AUDIT") });
  } else if (course.audit === false) {
    tags.push({ type: "grading-option", code: "NAUDIT", label: filterLabelIndexes.gradingOptions.get("NAUDIT") });
  }

  if (course.track === "UGRD" || course.track === "GRAD") {
    tags.push({
      type: "course-level",
      code: course.track,
      label: filterLabelIndexes.courseLevels.get(course.track) ?? course.track
    });
  }

  const numeric = numericCatalog(course.catalogNumber);
  if (numeric !== null) {
    const levelCode = `${Math.floor(numeric / 100)}XX`;
    if (filterLabelIndexes.courseLevels.has(levelCode)) {
      tags.push({ type: "course-level", code: levelCode, label: filterLabelIndexes.courseLevels.get(levelCode) });
    }
  }

  return uniqueBy(
    tags.filter((tag) => tag.code || tag.label),
    (tag) => `${tag.type}|${tag.code}|${tag.label}`
  );
}

function matchDepartmentListing(course, departmentCode) {
  if (course.department === departmentCode) return true;
  return (course.crosslistings ?? []).some((c) => c.department === departmentCode);
}

function matchPrefixListing(course, departmentCode, prefix) {
  const prefixText = normalizeWhitespace(prefix);
  const possibleListings = [
    { department: course.department, catalogNumber: course.catalogNumber },
    ...((course.crosslistings ?? []).map((c) => ({ department: c.department, catalogNumber: c.catalogNumber })))
  ];
  return possibleListings.some((listing) => {
    if (listing.department !== departmentCode) return false;
    return normalizeWhitespace(listing.catalogNumber).startsWith(prefixText);
  });
}

async function ensureDirectories(config) {
  await fs.mkdir(config.outputDir, { recursive: true });
  await fs.mkdir(config.inspectionsDir, { recursive: true });
}

async function launchBrowser(config) {
  const browserLaunchers = { chromium, firefox, webkit };
  const launcher = browserLaunchers[config.browserName] ?? chromium;
  const launchOptions = {
    headless: config.headless,
    viewport: { width: 1500, height: 980 },
    acceptDownloads: false
  };

  if (config.browserName === "chromium") {
    launchOptions.ignoreDefaultArgs = ["--enable-automation"];
    launchOptions.args = ["--disable-blink-features=AutomationControlled"];
  }

  return launcher.launchPersistentContext(config.profileDir, launchOptions);
}

async function getActivePage(context) {
  const page = context.pages().find((candidate) => !candidate.isClosed());
  return page ?? context.newPage();
}

async function safeGoto(page, url, config) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: config.navigationTimeoutMs });
    return true;
  } catch (error) {
    log(`Navigation warning for ${url}: ${error.message}`);
    return false;
  }
}

async function apiGet(context, url) {
  const cookies = await context.cookies(url);
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      ...(cookieHeader ? { Cookie: cookieHeader } : {})
    }
  });
  return { status: response.status, bodyText: await response.text() };
}

async function apiGetJson(context, url) {
  const response = await apiGet(context, url);
  if (response.status !== 200) {
    throw new Error(`GET ${url} returned ${response.status}: ${response.bodyText.slice(0, 300)}`);
  }
  return JSON.parse(response.bodyText);
}

async function clearPrincetonCoursesCookies(context, config) {
  const allCookies = await context.cookies(config.baseUrl);
  const toDelete = allCookies.filter((c) => c.name === "session" || c.name === "session.sig");
  for (const cookie of toDelete) {
    await context.clearCookies({ name: cookie.name, domain: cookie.domain });
  }
  if (toDelete.length > 0) {
    log(`Cleared ${toDelete.length} stale PrincetonCourses session cookie(s).`);
  }
}

async function waitForAuthenticatedApi(context, page, config) {
  await clearPrincetonCoursesCookies(context, config);
  log("Opening PrincetonCourses login flow.");
  await safeGoto(page, buildUrl(config.baseUrl, "/auth/login", { redirect: "/app" }), config);

  let prompted = false;
  let lastUrl = "";
  while (true) {
    if (!prompted) {
      prompted = true;
      log("Login is required. Use the opened browser window to complete Princeton CAS login and Duo 2FA. The scraper will continue automatically once you land on PrincetonCourses.");
    }

    if (page.isClosed()) throw new Error("Browser window closed before login completed.");

    const currentUrl = page.url();
    if (currentUrl && currentUrl !== lastUrl) {
      lastUrl = currentUrl;
      log(`Auth browser is currently at ${currentUrl}`);
    }

    const isKnownAuthDomain = /fed\.princeton\.edu|duosecurity\.com|duofed\.princeton\.edu|duo\.com|princetoncourses\.com/i.test(currentUrl);
    if (!isKnownAuthDomain && currentUrl !== "about:blank" && currentUrl !== "") {
      log(`Auth: on intermediate domain at ${currentUrl} — waiting.`);
      await sleep(2_000);
      continue;
    }
    if (currentUrl === "about:blank" || currentUrl === "") {
      await safeGoto(page, buildUrl(config.baseUrl, "/auth/login", { redirect: "/app" }), config);
      await sleep(2_000);
      continue;
    }

    const onPrincetonCourses = page.url().startsWith(config.baseUrl);
    if (onPrincetonCourses && !/\/auth\/login\b/i.test(page.url())) {
      const response = await apiGet(context, buildUrl(config.baseUrl, "/api/semesters")).catch((error) => {
        log(`Auth probe failed: ${error.message}`);
        return null;
      });

      if (response && response.status === 200) {
        const semesters = JSON.parse(response.bodyText);
        log(`Authenticated PrincetonCourses API session detected. Found ${semesters.length} semesters.`);
        return semesters;
      }

      if (response && response.status !== 200) {
        log(`API probe returned ${response.status} — clearing cookies and re-initiating login.`);
        await clearPrincetonCoursesCookies(context, config);
        await safeGoto(page, buildUrl(config.baseUrl, "/auth/login", { redirect: "/app" }), config);
        await sleep(2_000);
        continue;
      }
    }

    await sleep(2_000);
  }
}

async function searchCourses(context, query, semesterId, config) {
  await jitter(config, 1);
  const url = buildUrl(config.baseUrl, `/api/search/${encodeURIComponent(query)}`, {
    semester: semesterId,
    sort: "title",
    detectClashes: "false"
  });
  const response = await apiGet(context, url);
  if (response.status === 401) throw new Error(`Search API returned 401 for query "${query}" in semester ${semesterId}.`);
  if (response.status !== 200) throw new Error(`Search API returned ${response.status} for "${query}" (semester ${semesterId}): ${response.bodyText.slice(0, 300)}`);
  const payload = JSON.parse(response.bodyText);
  return payload.filter((item) => item.type === "course");
}

async function mapPool(items, concurrency, workerFactory) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async (_, workerIndex) => {
      const worker = await workerFactory(workerIndex);
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) break;
        results[index] = await worker(items[index], index);
      }
    })
  );
  return results;
}

async function discoverDepartmentSemester(context, semester, department, config, discoveryLog) {
  const discovered = new Map();

  const registerCourses = (courses) => {
    for (const course of courses) discovered.set(String(course._id), course);
  };

  const queryBase = department._id;
  const baseResults = (await searchCourses(context, queryBase, semester._id, config))
    .filter((course) => matchDepartmentListing(course, department._id));

  discoveryLog.push({
    semesterId: semester._id,
    semesterName: semester.name,
    department: department._id,
    query: queryBase,
    resultCount: baseResults.length
  });

  if (baseResults.length < SEARCH_LIMIT) {
    registerCourses(baseResults);
    return Array.from(discovered.values());
  }

  const prefixBuckets = await mapPool(
    PREFIXES.map((prefix) => ({ prefix, query: `${department._id}${prefix}` })),
    config.searchConcurrency,
    async () => async ({ prefix, query }) => {
      const results = (await searchCourses(context, query, semester._id, config))
        .filter((course) => matchPrefixListing(course, department._id, prefix));

      discoveryLog.push({
        semesterId: semester._id,
        semesterName: semester.name,
        department: department._id,
        query,
        prefix,
        resultCount: results.length
      });

      if (results.length < SEARCH_LIMIT) return results;

      const exactQueries = Array.from({ length: 10 }, (_, index) => `${prefix}${index}`);
      const exactBuckets = await mapPool(
        exactQueries.map((catalog) => ({ catalog, query: `${department._id}${catalog}` })),
        config.searchConcurrency,
        async () => async ({ catalog, query: exactQuery }) => {
          const exactResults = (await searchCourses(context, exactQuery, semester._id, config))
            .filter((course) => matchPrefixListing(course, department._id, catalog));

          discoveryLog.push({
            semesterId: semester._id,
            semesterName: semester.name,
            department: department._id,
            query: exactQuery,
            prefix,
            exactCatalog: catalog,
            resultCount: exactResults.length,
            warning: exactResults.length >= SEARCH_LIMIT ? "exact-query-hit-limit" : null
          });

          return exactResults;
        }
      );

      return exactBuckets.flat();
    }
  );

  registerCourses(prefixBuckets.flat());
  return Array.from(discovered.values());
}

// Discover ONLY courses offered in the target semester (e.g. Fall 2026).
async function discoverTargetSemesterCourses(context, semesters, departments, config) {
  const discoveryLog = [];
  const discovered = new Map();

  const targetSemester = semesters.find(
    (s) => s.name.trim().toLowerCase() === config.targetSemester.trim().toLowerCase()
  );

  if (!targetSemester) {
    const names = semesters.map((s) => s.name).join(", ");
    throw new Error(`Target semester "${config.targetSemester}" not found. Available: ${names}`);
  }

  log(`Discovering courses for target semester: ${targetSemester.name} (id=${targetSemester._id})`);

  const tasks = departments.map((department) => ({ semester: targetSemester, department }));

  await mapPool(tasks, config.searchConcurrency, async () => async ({ semester, department }) => {
    const courses = await discoverDepartmentSemester(context, semester, department, config, discoveryLog);
    for (const course of courses) discovered.set(String(course._id), course);
    log(`Discovery ${semester.name} / ${department._id}: ${courses.length} courses (${discovered.size} total so far)`);
  });

  let courseSummaries = Array.from(discovered.values());
  if (config.maxCourses) courseSummaries = courseSummaries.slice(0, config.maxCourses);

  log(`Discovered ${courseSummaries.length} unique courses in ${targetSemester.name}.`);
  return { courseSummaries, targetSemester, discoveryLog };
}

function normalizePerson(entry) {
  if (!entry) return null;
  if (typeof entry === "number" || typeof entry === "string") return { id: entry, name: null };
  return {
    id: entry._id ?? entry.id ?? null,
    name: normalizeWhitespace([entry.firstName, entry.lastName].filter(Boolean).join(" ") || entry.name || (entry.name ? `${entry.name.first ?? ""} ${entry.name.last ?? ""}`.trim() : "")),
    firstName: normalizeWhitespace(entry.firstName ?? entry.name?.first),
    lastName: normalizeWhitespace(entry.lastName ?? entry.name?.last)
  };
}

function normalizeComment(comment, instanceKey, courseId, semesterId, sourceUrl) {
  const body = normalizeWhitespace(comment.comment);
  return {
    reviewKey: String(comment._id ?? sha1(`${instanceKey}|${body}|${comment.votes ?? 0}`)),
    instanceKey,
    courseId,
    semesterId,
    votes: Number(comment.votes ?? 0),
    body,
    voted: Boolean(comment.voted),
    sourceUrl,
    createdAt: null
  };
}

function normalizeScores(scores) {
  if (!scores || typeof scores !== "object") return {};
  // Accept any score field the API returns
  const result = {};
  for (const [key, value] of Object.entries(scores)) {
    if (value !== null && value !== undefined) result[key] = Number(value);
  }
  return result;
}

function normalizeCourseDetail(detail, semesterIndex, config) {
  const instanceKey = String(detail._id);
  const courseId = String(detail.courseID ?? instanceKey);
  const semesterId = findSemesterId(detail.semester);
  const semesterName = findSemesterName(detail.semester, semesterIndex);
  const sourceUrl = buildUrl(config.baseUrl, `/course/${detail._id}`);
  const apiUrl = buildUrl(config.baseUrl, `/api/course/${detail._id}`);

  const normalized = {
    instanceKey,
    courseId,
    commonName: formatCommonName(detail),
    title: normalizeWhitespace(detail.title),
    description: normalizeWhitespace(detail.description),
    department: normalizeWhitespace(detail.department),
    catalogNumber: normalizeWhitespace(detail.catalogNumber),
    semesterId,
    semesterName,
    sourceUrl,
    apiUrl,
    semester: semesterId
      ? {
          id: semesterId,
          name: semesterName,
          startDate: detail.semester?.start_date ?? semesterIndex.get(semesterId)?.start_date ?? null,
          endDate: detail.semester?.end_date ?? semesterIndex.get(semesterId)?.end_date ?? null
        }
      : null,
    instructors: (detail.instructors ?? []).map(normalizePerson).filter(Boolean),
    crosslistings: (detail.crosslistings ?? []).map((c) => ({
      department: normalizeWhitespace(c.department),
      catalogNumber: normalizeWhitespace(c.catalogNumber)
    })),
    classes: detail.classes ?? [],
    readings: detail.readings ?? [],
    assignments: detail.assignments ?? [],
    readingAmount: detail.readingAmount ?? null,
    grading: detail.grading ?? [],
    reservedSeats: detail.reservedSeats ?? [],
    prerequisites: normalizeWhitespace(detail.prerequisites),
    open: detail.open ?? null,
    equivalentCourses: normalizeWhitespace(detail.equivalentcourses),
    otherInformation: normalizeWhitespace(detail.otherinformation),
    otherRequirements: normalizeWhitespace(detail.otherrequirements),
    website: normalizeWhitespace(detail.website),
    track: normalizeWhitespace(detail.track),
    distribution: normalizeWhitespace(detail.distribution),
    pdf: detail.pdf ?? {},
    audit: detail.audit ?? null,
    new: Boolean(detail.new),
    favoritesCount: Number(detail.favoritesCount ?? 0),
    scoresFromPreviousSemester: Boolean(detail.scoresFromPreviousSemester),
    scoresFromPreviousSemesterSemester: detail.scoresFromPreviousSemesterSemester ?? null,
    evaluations: {
      semesterId: findSemesterId(detail.evaluations?.semester),
      semesterName: findSemesterName(detail.evaluations?.semester, semesterIndex),
      scores: normalizeScores(detail.evaluations?.scores),
      comments: (detail.evaluations?.comments ?? []).map((comment) =>
        normalizeComment(comment, instanceKey, courseId, semesterId, sourceUrl)
      )
    },
    // All historical semester offerings with per-semester instructor and scores
    semesters: (detail.semesters ?? []).map((entry) => ({
      instanceKey: String(entry._id),
      semesterId: findSemesterId(entry.semester),
      semesterName: findSemesterName(entry.semester, semesterIndex),
      instructors: (entry.instructors ?? []).map(normalizePerson).filter(Boolean),
      scores: normalizeScores(entry.scores),
      scoresFromPreviousSemester: Boolean(entry.scoresFromPreviousSemester),
      scoresFromPreviousSemesterSemester: entry.scoresFromPreviousSemesterSemester ?? null
    })),
    websiteTags: [],
    aiTags: [],
    scrapedAt: new Date().toISOString()
  };

  normalized.websiteTags = deriveWebsiteTags(normalized);
  return normalized;
}

async function fetchCourseDetail(context, instanceId, semesterIndex, config) {
  await jitter(config, 1);
  const url = buildUrl(config.baseUrl, `/api/course/${instanceId}`);
  const response = await apiGet(context, url);
  if (response.status === 401) throw new Error(`Course API returned 401 for course ${instanceId}.`);
  if (response.status !== 200) throw new Error(`Course API returned ${response.status} for course ${instanceId}: ${response.bodyText.slice(0, 300)}`);
  const detail = JSON.parse(response.bodyText);
  return normalizeCourseDetail(detail, semesterIndex, config);
}

// For a given Fall 2026 course instance, fetch details for every past semester
// offering listed in the `semesters` array, collecting reviews per past professor.
async function fetchAllSemesterReviews(context, mainInstance, semesterIndex, config) {
  const historicalReviews = [];

  // The `semesters` array from the API lists all past offerings with their instance IDs
  const pastSemesters = (mainInstance.semesters ?? []).filter(
    (s) => s.instanceKey && s.instanceKey !== mainInstance.instanceKey
  );

  if (pastSemesters.length === 0) return historicalReviews;

  await mapPool(pastSemesters, Math.min(4, config.courseConcurrency), async () => async (pastSem) => {
    try {
      await jitter(config, 0.5);
      const url = buildUrl(config.baseUrl, `/api/course/${pastSem.instanceKey}`);
      const response = await apiGet(context, url);
      if (response.status !== 200) return;

      const detail = JSON.parse(response.bodyText);
      const comments = (detail.evaluations?.comments ?? []).map((comment) =>
        normalizeComment(comment, pastSem.instanceKey, mainInstance.courseId, pastSem.semesterId,
          buildUrl(config.baseUrl, `/course/${pastSem.instanceKey}`))
      );

      if (comments.length > 0) {
        historicalReviews.push({
          instanceKey: pastSem.instanceKey,
          semesterId: pastSem.semesterId,
          semesterName: pastSem.semesterName,
          instructors: pastSem.instructors,
          scores: normalizeScores(detail.evaluations?.scores),
          comments
        });
      }
    } catch (error) {
      log(`  Skipped historical semester ${pastSem.instanceKey} for ${mainInstance.commonName}: ${error.message}`);
    }
  });

  return historicalReviews;
}

class Store {
  constructor(config) {
    this.config = config;
    this.dbPath = path.join(config.outputDir, "princetoncourses.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this._migrate();
    this._prepareStatements();
  }

  _migrate() {
    // Drop old schema if columns are missing
    const runCols = this.db.prepare(`PRAGMA table_info(runs)`).all();
    if (runCols.length > 0 && !runCols.some((c) => c.name === "search_concurrency")) {
      this.db.exec(`
        DROP TABLE IF EXISTS runs;
        DROP TABLE IF EXISTS courses;
        DROP TABLE IF EXISTS course_instances;
        DROP TABLE IF EXISTS course_tags;
        DROP TABLE IF EXISTS reviews;
        DROP TABLE IF EXISTS historical_semester_reviews;
        DROP TABLE IF EXISTS ai_course_tags;
      `);
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        base_url TEXT NOT NULL,
        search_concurrency INTEGER NOT NULL,
        course_concurrency INTEGER NOT NULL,
        metadata_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS course_instances (
        instance_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        semester_id INTEGER,
        semester_name TEXT,
        common_name TEXT,
        title TEXT,
        department TEXT,
        catalog_number TEXT,
        source_url TEXT NOT NULL,
        api_url TEXT NOT NULL,
        scraped_at TEXT NOT NULL,
        raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS course_instances_course_id_idx ON course_instances (course_id);

      CREATE TABLE IF NOT EXISTS course_tags (
        instance_key TEXT NOT NULL,
        tag_type TEXT NOT NULL,
        tag_code TEXT,
        tag_label TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'website',
        PRIMARY KEY (instance_key, tag_type, tag_code, tag_label, source)
      );

      -- Reviews from the main (Fall 2026) course instance (current evaluations)
      CREATE TABLE IF NOT EXISTS reviews (
        review_key TEXT PRIMARY KEY,
        instance_key TEXT NOT NULL,
        course_id TEXT NOT NULL,
        semester_id INTEGER,
        votes INTEGER NOT NULL,
        body TEXT NOT NULL,
        source_url TEXT NOT NULL,
        raw_json TEXT NOT NULL
      );

      -- Reviews from historical semester offerings (all past semesters)
      CREATE TABLE IF NOT EXISTS historical_reviews (
        review_key TEXT PRIMARY KEY,
        course_id TEXT NOT NULL,
        instance_key TEXT NOT NULL,
        semester_id INTEGER,
        semester_name TEXT,
        instructor_names TEXT,
        votes INTEGER NOT NULL,
        body TEXT NOT NULL,
        source_url TEXT NOT NULL,
        scores_json TEXT,
        raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS historical_reviews_course_id_idx ON historical_reviews (course_id);

      CREATE TABLE IF NOT EXISTS ai_course_tags (
        course_id TEXT NOT NULL,
        tag_name TEXT NOT NULL,
        tag_value TEXT NOT NULL,
        confidence REAL,
        provider TEXT NOT NULL,
        model_id TEXT,
        raw_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (course_id, tag_name, provider, model_id)
      );
    `);
  }

  _prepareStatements() {
    this.insertRunStatement = this.db.prepare(`
      INSERT OR REPLACE INTO runs (run_id, started_at, finished_at, base_url, search_concurrency, course_concurrency, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.insertCourseInstanceStatement = this.db.prepare(`
      INSERT OR REPLACE INTO course_instances
      (instance_key, run_id, course_id, semester_id, semester_name, common_name, title, department, catalog_number, source_url, api_url, scraped_at, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.deleteTagsStatement = this.db.prepare(`DELETE FROM course_tags WHERE instance_key = ?`);
    this.insertTagStatement = this.db.prepare(`
      INSERT OR REPLACE INTO course_tags (instance_key, tag_type, tag_code, tag_label, source)
      VALUES (?, ?, ?, ?, ?)
    `);
    this.deleteReviewsStatement = this.db.prepare(`DELETE FROM reviews WHERE instance_key = ?`);
    this.insertReviewStatement = this.db.prepare(`
      INSERT OR REPLACE INTO reviews (review_key, instance_key, course_id, semester_id, votes, body, source_url, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.deleteHistoricalReviewsStatement = this.db.prepare(`DELETE FROM historical_reviews WHERE course_id = ?`);
    this.insertHistoricalReviewStatement = this.db.prepare(`
      INSERT OR REPLACE INTO historical_reviews
      (review_key, course_id, instance_key, semester_id, semester_name, instructor_names, votes, body, source_url, scores_json, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  upsertRun({ startedAt, finishedAt = null, metadata }) {
    this.insertRunStatement.run(
      this.config.runId, startedAt, finishedAt, this.config.baseUrl,
      this.config.searchConcurrency, this.config.courseConcurrency, JSON.stringify(metadata)
    );
  }

  upsertCourseInstance(instance) {
    this.insertCourseInstanceStatement.run(
      instance.instanceKey, this.config.runId, instance.courseId,
      instance.semesterId, instance.semesterName, instance.commonName,
      instance.title, instance.department, instance.catalogNumber,
      instance.sourceUrl, instance.apiUrl, instance.scrapedAt, JSON.stringify(instance)
    );

    this.deleteTagsStatement.run(instance.instanceKey);
    for (const tag of instance.websiteTags ?? []) {
      this.insertTagStatement.run(instance.instanceKey, tag.type, tag.code ?? null, tag.label, "website");
    }

    this.deleteReviewsStatement.run(instance.instanceKey);
    for (const review of instance.evaluations?.comments ?? []) {
      this.insertReviewStatement.run(
        review.reviewKey, instance.instanceKey, instance.courseId,
        instance.semesterId, review.votes, review.body, review.sourceUrl, JSON.stringify(review)
      );
    }
  }

  upsertHistoricalReviews(courseId, historicalSemesters) {
    this.deleteHistoricalReviewsStatement.run(courseId);
    for (const semData of historicalSemesters) {
      const instructorNames = (semData.instructors ?? [])
        .map((i) => i.name).filter(Boolean).join(", ");
      for (const review of semData.comments ?? []) {
        this.insertHistoricalReviewStatement.run(
          review.reviewKey, courseId, semData.instanceKey,
          semData.semesterId, semData.semesterName ?? null,
          instructorNames || null, review.votes, review.body,
          review.sourceUrl, JSON.stringify(semData.scores ?? {}), JSON.stringify(review)
        );
      }
    }
  }

  getAllCourseInstances() {
    return this.db.prepare(`
      SELECT raw_json FROM course_instances
      ORDER BY department, catalog_number, semester_id DESC, instance_key
    `).all().map((row) => JSON.parse(row.raw_json));
  }

  getHistoricalReviewsByCourseId(courseId) {
    return this.db.prepare(`
      SELECT * FROM historical_reviews WHERE course_id = ? ORDER BY semester_id DESC, votes DESC
    `).all(courseId);
  }

  close() { this.db.close(); }
}

function groupCourseInstances(instances, store) {
  const groups = new Map();

  for (const instance of instances) {
    if (!groups.has(instance.courseId)) {
      groups.set(instance.courseId, {
        courseId: instance.courseId,
        commonNames: new Set(),
        titles: new Set(),
        departments: new Set(),
        websiteTags: new Map(),
        semesterInstances: [],
        reviews: [],
        historicalSemesterReviews: []
      });
    }

    const group = groups.get(instance.courseId);
    group.commonNames.add(instance.commonName);
    group.titles.add(instance.title);
    group.departments.add(instance.department);
    for (const tag of instance.websiteTags ?? []) {
      group.websiteTags.set(`${tag.type}|${tag.code}|${tag.label}`, tag);
    }
    group.semesterInstances.push(instance);
    for (const review of instance.evaluations?.comments ?? []) {
      group.reviews.push({ ...review, semesterName: instance.semesterName, isCurrentSemester: true });
    }

    // Attach historical reviews from DB
    const historical = store.getHistoricalReviewsByCourseId(instance.courseId);
    group.historicalSemesterReviews = historical;
  }

  return Array.from(groups.values())
    .map((group) => ({
      courseId: group.courseId,
      commonNames: Array.from(group.commonNames).sort(),
      titles: Array.from(group.titles).sort(),
      departments: Array.from(group.departments).sort(),
      websiteTags: Array.from(group.websiteTags.values()).sort((a, b) =>
        `${a.type}|${a.code}|${a.label}`.localeCompare(`${b.type}|${b.code}|${b.label}`)
      ),
      semesterInstances: group.semesterInstances.sort((a, b) => (b.semesterId ?? 0) - (a.semesterId ?? 0)),
      reviews: group.reviews.sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0)),
      historicalSemesterReviews: group.historicalSemesterReviews
    }))
    .sort((a, b) => {
      const an = a.commonNames[0] ?? a.titles[0] ?? a.courseId;
      const bn = b.commonNames[0] ?? b.titles[0] ?? b.courseId;
      return an.localeCompare(bn);
    });
}

async function writeOutputs(store, config, metadata, discoveryLog) {
  const instances = store.getAllCourseInstances();
  const courses = groupCourseInstances(instances, store);
  const reviewCount = instances.reduce((n, i) => n + (i.evaluations?.comments?.length ?? 0), 0);
  const historicalCount = courses.reduce((n, c) => n + (c.historicalSemesterReviews?.length ?? 0), 0);

  const dataset = {
    generatedAt: new Date().toISOString(),
    runId: config.runId,
    baseUrl: config.baseUrl,
    targetSemester: config.targetSemester,
    metadata: {
      ...metadata,
      counts: { courseInstances: instances.length, groupedCourses: courses.length, reviews: reviewCount, historicalReviews: historicalCount }
    },
    courses
  };

  const jsonPath = path.join(config.outputDir, "princetoncourses-data.json");
  const discoveryPath = path.join(config.outputDir, "princetoncourses-discovery-log.json");

  await fs.writeFile(jsonPath, `${JSON.stringify(dataset, null, 2)}\n`, "utf8");
  await fs.writeFile(discoveryPath, `${JSON.stringify(discoveryLog, null, 2)}\n`, "utf8");

  return { jsonPath, discoveryPath, counts: dataset.metadata.counts };
}

async function scrapeCourseInstances(context, courseSummaries, semesterIndex, store, config) {
  const failures = [];
  let completed = 0;

  await mapPool(courseSummaries, config.courseConcurrency, async () => async (summary) => {
    try {
      // 1. Fetch main (Fall 2026) course detail
      const instance = await fetchCourseDetail(context, summary._id, semesterIndex, config);
      store.upsertCourseInstance(instance);

      // 2. Fetch all historical semester reviews
      const historicalReviews = await fetchAllSemesterReviews(context, instance, semesterIndex, config);
      if (historicalReviews.length > 0) {
        store.upsertHistoricalReviews(instance.courseId, historicalReviews);
      }

      completed += 1;
      const histCount = historicalReviews.reduce((n, s) => n + s.comments.length, 0);
      log(`Scraped ${completed}/${courseSummaries.length}: ${instance.commonName} — ${instance.evaluations?.comments?.length ?? 0} current reviews, ${histCount} historical reviews across ${historicalReviews.length} past semesters`);
    } catch (error) {
      failures.push({ courseInstanceId: summary._id, commonName: formatCommonName(summary), error: error.message });
      log(`Failed ${formatCommonName(summary)} (${summary._id}): ${error.message}`);
    }
  });

  return { completed, failures };
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  await ensureDirectories(config);
  const store = new Store(config);
  store.upsertRun({ startedAt, metadata: { phase: "started", args: process.argv.slice(2) } });

  let context;
  try {
    context = await launchBrowser(config);
    const page = await getActivePage(context);
    page.setDefaultTimeout(config.navigationTimeoutMs);

    const semesters = await waitForAuthenticatedApi(context, page, config);
    await safeGoto(page, buildUrl(config.baseUrl, "/app"), config);
    const departments = await apiGetJson(context, buildUrl(config.baseUrl, "/api/departments"));

    if (config.inspectCurrent) {
      const payload = {
        inspectedAt: new Date().toISOString(),
        pageUrl: page.url(),
        title: await page.title().catch(() => ""),
        semesterCount: semesters.length,
        departmentCount: departments.length,
        semesters: semesters.slice(0, 10),
        departments: departments.slice(0, 10)
      };
      const filePath = path.join(config.inspectionsDir, `auth-inspection-${Date.now()}.json`);
      await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      log(`Wrote authenticated inspection to ${filePath}`);
      return;
    }

    const semesterIndex = new Map(semesters.map((s) => [s._id, s]));

    log(`Discovering courses offered in "${config.targetSemester}" across ${departments.length} departments...`);
    const { courseSummaries, targetSemester, discoveryLog } = await discoverTargetSemesterCourses(
      context, semesters, departments, config
    );

    log(`Fetching full details + all historical reviews for ${courseSummaries.length} courses...`);
    const scrapeResult = await scrapeCourseInstances(context, courseSummaries, semesterIndex, store, config);

    const outputs = await writeOutputs(store, config, {
      targetSemester: { id: targetSemester._id, name: targetSemester.name },
      departmentsUsed: departments.length,
      scrapeResult
    }, discoveryLog);

    log(`JSON dataset written to ${outputs.jsonPath}`);
    log(`Discovery log written to ${outputs.discoveryPath}`);
    log(`SQLite database written to ${store.dbPath}`);
    log(`Counts: ${outputs.counts.groupedCourses} courses, ${outputs.counts.courseInstances} instances, ${outputs.counts.reviews} current reviews, ${outputs.counts.historicalReviews} historical reviews`);

    store.upsertRun({
      startedAt,
      finishedAt: new Date().toISOString(),
      metadata: { phase: "completed", outputs, scrapeResult, targetSemester: targetSemester.name, departmentsUsed: departments.length }
    });
  } finally {
    if (context) await context.close().catch(() => {});
    store.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
