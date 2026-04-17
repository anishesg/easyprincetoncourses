// OpenAI provider using structured outputs (strict:true function calling)
// Model: gpt-5.4-nano — supports strict tool calling, 500 RPM Tier 1 ($0.20/$1.25 per MTok)
// Note: gpt-5-nano does NOT support tool calling (hits length limit). gpt-5.4-nano is the minimum viable model.

export const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5.4-nano";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// OpenAI strict mode requires ALL properties listed in required + additionalProperties:false at every object level
const COURSE_TAG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["confidence", "tags", "score_summary", "highlights", "warnings", "evidence"],
  properties: {
    confidence: {
      type: "number",
      description: "0.0-1.0 confidence in the overall tagging based on available evidence"
    },
    tags: {
      type: "object",
      additionalProperties: false,
      required: [
        "ease", "overall_quality", "attendance", "workload", "grading_leniency",
        "stress_level", "time_commitment_hours_per_week", "lecture_quality", "precept_quality",
        "professor_accessibility", "professor_enthusiasm", "course_organization",
        "writing_heavy", "reading_heavy", "problem_set_heavy", "project_heavy",
        "exam_heavy", "lab_heavy", "discussion_heavy", "participation_heavy",
        "quantitative", "memorization_heavy", "group_work", "presentation_required",
        "take_home_exams", "open_book_exams", "in_person_exams", "no_exams",
        "precept_important", "poorly_taught", "interesting_material", "practical_skills",
        "theoretical", "creative", "interdisciplinary", "real_world_applications",
        "research_component", "guest_speakers", "good_for_non_majors",
        "requires_prior_knowledge", "steep_learning_curve", "highly_recommended",
        "avoid", "grade_inflation", "curve_exists", "brutal_grading",
        "small_class", "large_lecture", "seminar_style"
      ],
      properties: {
        ease:                           { type: "string", enum: ["very_easy","easy","medium","hard","very_hard","unknown"] },
        overall_quality:                { type: "string", enum: ["excellent","good","average","poor","unknown"] },
        attendance:                     { type: "string", enum: ["mandatory","often_expected","lightly_expected","not_needed","unknown"] },
        workload:                       { type: "string", enum: ["very_light","light","medium","heavy","very_heavy","unknown"] },
        grading_leniency:               { type: "string", enum: ["very_lenient","lenient","fair","strict","very_strict","unknown"] },
        stress_level:                   { type: "string", enum: ["very_low","low","medium","high","very_high","unknown"] },
        time_commitment_hours_per_week: { type: "string", enum: ["under_3","3_to_6","6_to_9","9_to_12","over_12","unknown"] },
        lecture_quality:                { type: "string", enum: ["excellent","good","average","poor","unknown"] },
        precept_quality:                { type: "string", enum: ["excellent","good","average","poor","unknown"] },
        professor_accessibility:        { type: "string", enum: ["very_accessible","accessible","average","inaccessible","unknown"] },
        professor_enthusiasm:           { type: "string", enum: ["very_enthusiastic","enthusiastic","neutral","unenthusiastic","unknown"] },
        course_organization:            { type: "string", enum: ["very_organized","organized","disorganized","chaotic","unknown"] },
        writing_heavy:            { type: "boolean" },
        reading_heavy:            { type: "boolean" },
        problem_set_heavy:        { type: "boolean" },
        project_heavy:            { type: "boolean" },
        exam_heavy:               { type: "boolean" },
        lab_heavy:                { type: "boolean" },
        discussion_heavy:         { type: "boolean" },
        participation_heavy:      { type: "boolean" },
        quantitative:             { type: "boolean" },
        memorization_heavy:       { type: "boolean" },
        group_work:               { type: "boolean" },
        presentation_required:    { type: "boolean" },
        take_home_exams:          { type: "boolean" },
        open_book_exams:          { type: "boolean" },
        in_person_exams:          { type: "boolean" },
        no_exams:                 { type: "boolean" },
        precept_important:        { type: "boolean" },
        poorly_taught:            { type: "boolean" },
        interesting_material:     { type: "boolean" },
        practical_skills:         { type: "boolean" },
        theoretical:              { type: "boolean" },
        creative:                 { type: "boolean" },
        interdisciplinary:        { type: "boolean" },
        real_world_applications:  { type: "boolean" },
        research_component:       { type: "boolean" },
        guest_speakers:           { type: "boolean" },
        good_for_non_majors:      { type: "boolean" },
        requires_prior_knowledge: { type: "boolean" },
        steep_learning_curve:     { type: "boolean" },
        highly_recommended:       { type: "boolean" },
        avoid:                    { type: "boolean" },
        grade_inflation:          { type: "boolean" },
        curve_exists:             { type: "boolean" },
        brutal_grading:           { type: "boolean" },
        small_class:              { type: "boolean" },
        large_lecture:            { type: "boolean" },
        seminar_style:            { type: "boolean" }
      }
    },
    score_summary: {
      type: "object",
      additionalProperties: false,
      required: ["quality_of_course", "quality_of_lectures", "quality_of_precepts", "recommend_to_others"],
      properties: {
        quality_of_course:   { anyOf: [{ type: "number" }, { type: "null" }] },
        quality_of_lectures: { anyOf: [{ type: "number" }, { type: "null" }] },
        quality_of_precepts: { anyOf: [{ type: "number" }, { type: "null" }] },
        recommend_to_others: { anyOf: [{ type: "number" }, { type: "null" }] }
      }
    },
    highlights: {
      type: "array",
      items: { type: "string" },
      description: "2-5 short phrases students would care about (e.g. 'no final exam', 'professor is amazing')"
    },
    warnings: {
      type: "array",
      items: { type: "string" },
      description: "0-3 warnings (e.g. 'brutal midterm', 'readings never discussed')"
    },
    evidence: {
      type: "array",
      items: { type: "string" },
      description: "2-4 specific quotes or observations from reviews justifying key tags"
    }
  }
};

export async function tagCourseWithOpenAI({ systemPrompt, userPrompt, maxTokens = 2048 }) {
  const apiKey = OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not set");

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "tag_course",
            description: "Analyze a Princeton course and produce structured tags covering ease, workload, teaching quality, exam format, and student experience.",
            strict: true,
            parameters: COURSE_TAG_SCHEMA
          }
        }
      ],
      tool_choice: { type: "function", function: { name: "tag_course" } },
      max_completion_tokens: maxTokens
    })
  });

  if (!res.ok) {
    const body = await res.text();
    // Pass retry-after header through so caller can wait exactly the right amount
    const retryAfter = res.headers.get("retry-after");
    const err = new Error(`OpenAI request failed (${res.status}): ${body.slice(0, 400)}`);
    err.status = res.status;
    err.retryAfter = retryAfter ? Math.ceil(parseFloat(retryAfter) * 1000) : null;
    throw err;
  }

  const json = await res.json();
  const toolCall = json.choices?.[0]?.message?.tool_calls?.[0];
  if (!toolCall) {
    throw new Error(`No tool call in response: ${JSON.stringify(json).slice(0, 200)}`);
  }

  const parsed = JSON.parse(toolCall.function.arguments);
  // Pass back remaining quota headers for proactive throttling
  return {
    raw: json,
    parsed,
    remainingRequests: res.headers.get("x-ratelimit-remaining-requests"),
    remainingTokens: res.headers.get("x-ratelimit-remaining-tokens"),
    resetRequestsMs: parseResetMs(res.headers.get("x-ratelimit-reset-requests")),
    resetTokensMs: parseResetMs(res.headers.get("x-ratelimit-reset-tokens")),
  };
}

// Parse OpenAI reset header format: "1m30s", "500ms", "2s" → milliseconds
function parseResetMs(val) {
  if (!val) return null;
  let ms = 0;
  const m = val.match(/(\d+)m/); if (m) ms += parseInt(m[1]) * 60000;
  const s = val.match(/(\d+)s/); if (s) ms += parseInt(s[1]) * 1000;
  const ms2 = val.match(/(\d+)ms/); if (ms2) ms += parseInt(ms2[1]);
  return ms || null;
}
