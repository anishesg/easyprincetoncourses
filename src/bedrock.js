const DEFAULT_REGION = process.env.BEDROCK_REGION || "us-east-1";

// Nova Lite — fills all schema fields correctly, fast, no 429s at concurrency=15
export const DEFAULT_MODEL_ID = process.env.BEDROCK_MODEL_ID || "us.amazon.nova-lite-v1:0";

export function resolveBedrockApiKey(explicitApiKey) {
  const apiKey = explicitApiKey || process.env.AWS_BEARER_TOKEN_BEDROCK;
  if (!apiKey) {
    throw new Error("Missing Bedrock API key. Set AWS_BEARER_TOKEN_BEDROCK in the environment.");
  }
  return apiKey;
}

export function extractBedrockText(response) {
  const blocks = response?.output?.message?.content ?? [];
  return blocks.map((b) => b.text).filter(Boolean).join("\n").trim();
}

// Extract tool_use result from Converse response (used for forced-tool JSON output)
export function extractToolUseInput(response) {
  const blocks = response?.output?.message?.content ?? [];
  const toolBlock = blocks.find((b) => b.toolUse);
  if (toolBlock) return toolBlock.toolUse.input;
  return null;
}

// The JSON schema for course tags — used as a tool input schema to force strict output
const COURSE_TAG_TOOL_SCHEMA = {
  type: "object",
  properties: {
    confidence: {
      type: "number",
      description: "0.0-1.0 confidence in the overall tagging based on available evidence"
    },
    tags: {
      type: "object",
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
        writing_heavy:        { type: "boolean" },
        reading_heavy:        { type: "boolean" },
        problem_set_heavy:    { type: "boolean" },
        project_heavy:        { type: "boolean" },
        exam_heavy:           { type: "boolean" },
        lab_heavy:            { type: "boolean" },
        discussion_heavy:     { type: "boolean" },
        participation_heavy:  { type: "boolean" },
        quantitative:         { type: "boolean" },
        memorization_heavy:   { type: "boolean" },
        group_work:           { type: "boolean" },
        presentation_required:{ type: "boolean" },
        take_home_exams:      { type: "boolean" },
        open_book_exams:      { type: "boolean" },
        in_person_exams:      { type: "boolean" },
        no_exams:             { type: "boolean" },
        precept_important:    { type: "boolean" },
        poorly_taught:        { type: "boolean" },
        interesting_material: { type: "boolean" },
        practical_skills:     { type: "boolean" },
        theoretical:          { type: "boolean" },
        creative:             { type: "boolean" },
        interdisciplinary:    { type: "boolean" },
        real_world_applications: { type: "boolean" },
        research_component:   { type: "boolean" },
        guest_speakers:       { type: "boolean" },
        good_for_non_majors:  { type: "boolean" },
        requires_prior_knowledge: { type: "boolean" },
        steep_learning_curve: { type: "boolean" },
        highly_recommended:   { type: "boolean" },
        avoid:                { type: "boolean" },
        grade_inflation:      { type: "boolean" },
        curve_exists:         { type: "boolean" },
        brutal_grading:       { type: "boolean" },
        small_class:          { type: "boolean" },
        large_lecture:        { type: "boolean" },
        seminar_style:        { type: "boolean" }
      },
      required: [
        "ease","overall_quality","attendance","workload","grading_leniency",
        "writing_heavy","reading_heavy","problem_set_heavy","project_heavy",
        "exam_heavy","no_exams","take_home_exams","in_person_exams",
        "discussion_heavy","quantitative","lab_heavy",
        "poorly_taught","interesting_material","practical_skills","theoretical",
        "highly_recommended","avoid","grade_inflation","steep_learning_curve",
        "good_for_non_majors","small_class","large_lecture","seminar_style"
      ]
    },
    score_summary: {
      type: "object",
      properties: {
        quality_of_course:   { type: ["number","null"] },
        quality_of_lectures: { type: ["number","null"] },
        quality_of_precepts: { type: ["number","null"] },
        recommend_to_others: { type: ["number","null"] }
      },
      required: ["quality_of_course","quality_of_lectures","quality_of_precepts","recommend_to_others"]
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
  },
  required: ["confidence","tags","score_summary","highlights","warnings","evidence"]
};

// converseWithBedrock: standard text converse (used as fallback)
export async function converseWithBedrock({
  apiKey,
  region = DEFAULT_REGION,
  modelId = DEFAULT_MODEL_ID,
  systemPrompt = "",
  userPrompt,
  maxTokens = 1200,
  temperature = 0
}) {
  if (!userPrompt) throw new Error("userPrompt is required.");
  const bearerToken = resolveBedrockApiKey(apiKey);
  const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelId)}/converse`;

  const payload = {
    messages: [{ role: "user", content: [{ text: userPrompt }] }],
    inferenceConfig: { maxTokens, temperature }
  };
  if (systemPrompt) payload.system = [{ text: systemPrompt }];

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearerToken}` },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Bedrock request failed (${res.status}): ${body.slice(0, 500)}`);
  }
  const json = await res.json();
  return { raw: json, text: extractBedrockText(json) };
}

// converseWithToolForcing: forces Claude to call a specific tool, guaranteeing structured JSON output.
// This is the most reliable way to get strict JSON from Claude on Bedrock.
export async function converseWithToolForcing({
  apiKey,
  region = DEFAULT_REGION,
  modelId = DEFAULT_MODEL_ID,
  systemPrompt = "",
  userPrompt,
  maxTokens = 2048,
  temperature = 0
}) {
  if (!userPrompt) throw new Error("userPrompt is required.");
  const bearerToken = resolveBedrockApiKey(apiKey);
  const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelId)}/converse`;

  const payload = {
    messages: [{ role: "user", content: [{ text: userPrompt }] }],
    inferenceConfig: { maxTokens, temperature },
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: "tag_course",
            description: "Analyze a Princeton course and produce structured tags covering ease, workload, teaching quality, exam format, and student experience.",
            inputSchema: { json: COURSE_TAG_TOOL_SCHEMA }
          }
        }
      ],
      // Force Claude to always call this tool — guarantees structured JSON output
      toolChoice: { any: {} }
    }
  };
  if (systemPrompt) payload.system = [{ text: systemPrompt }];

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearerToken}` },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Bedrock tool-forcing request failed (${res.status}): ${body.slice(0, 500)}`);
  }

  const json = await res.json();
  const toolInput = extractToolUseInput(json);
  if (!toolInput) {
    // Fallback: try to extract text if tool use wasn't returned
    const text = extractBedrockText(json);
    throw new Error(`No tool_use block in response. Text: ${text.slice(0, 200)}`);
  }
  return { raw: json, parsed: toolInput };
}
