import { converseWithBedrock } from "./bedrock.js";

const MODELS = [
  "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  "us.anthropic.claude-3-haiku-20240307-v1:0",
  "us.amazon.nova-micro-v1:0"
];

const prompt = `Tag this Princeton course:
Course: COS 126 - Introduction to Programming
Description: Fundamental concepts of programming using Java. Topics include conditionals, loops, arrays, functions, recursion, I/O, data types.
Instructors: Maia Ginsburg
Evaluation scores: Quality of Course: 4.2, Quality of Lectures: 4.0, Recommend to Other Students: 4.3
Reviews:
- "Great intro course. Medium workload, no final exam, just a final project. Very lenient grading. Professor is super accessible." (12 votes)
- "Precepts are mandatory attendance. Problem sets weekly but manageable." (8 votes)
- "Good for non-CS majors wanting to learn to code. Not too theoretical." (6 votes)`;

const systemPrompt = "You are a Princeton course analyst. Return ONLY valid JSON, no other text.";

for (const modelId of MODELS) {
  console.log("\n=== Testing:", modelId);
  try {
    const useStructured = modelId.includes("claude-haiku-4-5");
    const r = await converseWithBedrock({
      modelId,
      userPrompt: prompt,
      systemPrompt,
      maxTokens: 1000,
      temperature: 0,
      useStructuredOutput: useStructured
    });
    console.log("Status: OK");
    console.log("Response length:", r.text.length);
    try {
      const parsed = JSON.parse(r.text);
      console.log("Parse: OK");
      console.log("confidence:", parsed.confidence);
      console.log("ease:", parsed.tags?.ease);
      console.log("workload:", parsed.tags?.workload);
      console.log("no_exams:", parsed.tags?.no_exams);
      console.log("highlights:", parsed.highlights);
    } catch (pe) {
      console.log("Parse FAILED:", pe.message);
      console.log("Raw:", r.text.slice(0, 400));
    }
  } catch (e) {
    console.log("FAILED:", e.message.slice(0, 300));
  }
}
