import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const SMART = process.env.CLAUDE_MODEL_SMART || "claude-sonnet-5";
const CHEAP = process.env.CLAUDE_MODEL_CHEAP || "claude-haiku-4-5";

export type TagKind =
  | "skill" | "seniority" | "status" | "location" | "comp" | "vertical" | "funding" | "other";
export interface ExtractedTag { label: string; kind: TagKind; }

/** Strip markdown fences and parse the first JSON object in a model response. */
function parseJson<T>(text: string): T {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON in model response");
  return JSON.parse(cleaned.slice(start, end + 1)) as T;
}

function textOf(msg: Anthropic.Message): string {
  return msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export interface ResumeParse {
  name: string | null;
  currentTitle: string | null;
  currentCompany: string | null;
  location: string | null;
  compExpect: string | null;
  summary: string;
  skills: string[];
}

/** Parse a resume. Pass either extracted text or a PDF buffer (Claude reads PDFs natively). */
export async function parseResume(
  input: { text: string } | { pdfBase64: string }
): Promise<ResumeParse> {
  const instruction =
    'You are parsing a resume for a recruiter\'s ATS. Return JSON only: { "name": string|null (the person\'s full name from the top of the resume; null if unclear), "currentTitle": string, "currentCompany": string|null (the company they currently work at, exactly as named on the resume; null if unclear), "location": string|null, "compExpect": string|null, "summary": string (<=25 words), "skills": string[] }.';

  const content: Anthropic.ContentBlockParam[] =
    "pdfBase64" in input
      ? [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: input.pdfBase64 },
          },
          { type: "text", text: instruction },
        ]
      : [{ type: "text", text: `${instruction} Resume text: ${input.text}` }];

  const msg = await anthropic.messages.create({
    model: CHEAP,
    max_tokens: 1024,
    messages: [{ role: "user", content }],
  });
  return parseJson<ResumeParse>(textOf(msg));
}

export type FundingStage =
  | "pre-seed" | "seed" | "series-a" | "series-b" | "series-c" | "series-d-plus"
  | "public" | "bootstrapped" | "pe-owned" | "acquired" | "unknown";

export interface FundingResearch {
  stage: FundingStage;
  confidence: "high" | "low";
  basis: string;
}

const FUNDING_TOOL: Anthropic.Tool = {
  name: "submit_funding",
  description: "Submit the verified funding-stage classification.",
  input_schema: {
    type: "object",
    properties: {
      stage: {
        type: "string",
        enum: [
          "pre-seed", "seed", "series-a", "series-b", "series-c", "series-d-plus",
          "public", "bootstrapped", "pe-owned", "acquired", "unknown",
        ],
      },
      confidence: { type: "string", enum: ["high", "low"] },
      basis: { type: "string", description: "One line citing what the search found." },
    },
    required: ["stage", "confidence", "basis"],
  },
};

/**
 * Verify a company's current funding stage via live web search — never guess from memory alone.
 * Pass the candidate's role/location as context so the RIGHT company is identified when a name
 * is shared (e.g. a small employer vs a famous namesake); a context conflict forces `unknown`.
 */
export async function researchCompanyFunding(
  companyName: string,
  context?: { title?: string | null; location?: string | null }
): Promise<FundingResearch> {
  const contextLine =
    context && (context.title || context.location)
      ? `Disambiguation context — the candidate works there as "${context.title ?? "unknown role"}"${
          context.location ? ` and is based in/near ${context.location}` : ""
        }. Use this ONLY to pick the correct company when the name is shared by several; if the company you find clearly does not match this context, or you cannot tell which company is meant, return unknown/low.`
      : "If multiple companies share this name and you cannot tell which is meant, return unknown/low.";

  const msg = await anthropic.messages.create({
    model: CHEAP,
    max_tokens: 600,
    tools: [
      {
        type: "web_search_20260318",
        name: "web_search",
        max_uses: 2,
        allowed_callers: ["direct"],
      } as unknown as Anthropic.Tool,
      FUNDING_TOOL,
    ],
    messages: [
      {
        role: "user",
        content:
          `What is the current funding stage of the company "${companyName}"? Use web search to verify — do not answer from memory alone. ` +
          "Classify into EXACTLY one of: pre-seed, seed, series-a, series-b, series-c, series-d-plus, public, bootstrapped, pe-owned, acquired, unknown. " +
          "Rules: series-d-plus covers Series D and later private rounds. public = listed on a stock exchange. acquired = bought by another company (use the ACQUIRER's status only if wholly absorbed — otherwise acquired). " +
          contextLine +
          " If you genuinely cannot verify, use unknown with low confidence. " +
          "When finished searching, call submit_funding with your classification.",
      },
    ],
  });

  const toolUse = msg.content.find(
    (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === "submit_funding"
  );
  if (toolUse) return toolUse.input as FundingResearch;
  // Fallback: model answered in prose instead of calling the tool.
  return parseJson<FundingResearch>(textOf(msg));
}

const COMPANIES_TOOL: Anthropic.Tool = {
  name: "submit_companies",
  description: "Submit the list of suggested company names.",
  input_schema: {
    type: "object",
    properties: {
      names: {
        type: "array",
        items: { type: "string" },
        description: "Company names only, no descriptions.",
      },
    },
    required: ["names"],
  },
};

/**
 * Suggest US growth-stage companies actively hiring GTM leadership, for the weekly monitor
 * expansion. Called AT MOST once per week. Suggestions are only candidates — the free
 * job-board probe (discoverAts) is the real gate, so a wrong or hallucinated name simply
 * fails to resolve and never enters the monitor.
 */
export async function suggestGtmCompanies(exclude: string[]): Promise<string[]> {
  const excludeList = exclude.slice(0, 120).join(", ");
  const msg = await anthropic.messages.create({
    model: CHEAP,
    max_tokens: 600,
    tools: [
      {
        type: "web_search_20260318",
        name: "web_search",
        max_uses: 2,
        allowed_callers: ["direct"],
      } as unknown as Anthropic.Tool,
      COMPANIES_TOOL,
    ],
    messages: [
      {
        role: "user",
        content:
          "Name up to 10 US-based, growth-stage technology companies (roughly seed through Series C) " +
          "that are actively hiring sales or marketing leadership right now. Prefer companies that " +
          "post roles on Greenhouse, Lever, or Ashby. Use web search to ground your answer in current hiring activity. " +
          `Exclude these companies (already tracked): ${excludeList || "(none)"}. ` +
          "Return company names ONLY — no descriptions, no URLs. Call submit_companies with the list.",
      },
    ],
  });

  const toolUse = msg.content.find(
    (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === "submit_companies"
  );
  if (!toolUse) return [];
  const input = toolUse.input as { names?: unknown };
  if (!Array.isArray(input.names)) return [];
  return input.names.filter((n): n is string => typeof n === "string" && n.trim().length > 0);
}

export interface LinkedInParse {
  currentTitle: string | null;
  location: string | null;
  summary: string | null;
  skills: string[];
}

export async function parseLinkedIn(
  rawText: string,
  existingSummary: string | null,
  existingSkills: string[]
): Promise<LinkedInParse> {
  const msg = await anthropic.messages.create({
    model: CHEAP,
    max_tokens: 1024,
    messages: [
      {
        role: "user",
        content:
          'You are extracting profile details from pasted LinkedIn text for a recruiter\'s ATS. This candidate may already have some fields filled from a resume — treat this as an ADDITIONAL, possibly more current source, not a replacement. Return JSON only: { "currentTitle": string|null, "location": string|null, "summary": string|null (<=25 words, only if you can improve on the existing one), "skills": string[] }. ' +
          `Existing candidate summary: ${existingSummary ?? "(none)"}. Existing skills: ${existingSkills.join(", ") || "(none)"}. Pasted LinkedIn text: ${rawText}`,
      },
    ],
  });
  return parseJson<LinkedInParse>(textOf(msg));
}

export async function tagNote(body: string): Promise<ExtractedTag[]> {
  const msg = await anthropic.messages.create({
    model: CHEAP,
    max_tokens: 512,
    messages: [
      {
        role: "user",
        content:
          'Extract recruiter tags from this note. Return JSON only: { "tags": [{ "label": string (lowercase, short), "kind": "skill"|"seniority"|"status"|"location"|"comp"|"vertical"|"other" }] }. Note: ' +
          body,
      },
    ],
  });
  return parseJson<{ tags: ExtractedTag[] }>(textOf(msg)).tags ?? [];
}

export interface TranscriptParse { summary: string; tags: ExtractedTag[]; }

export async function summarizeTranscript(
  input: { text: string } | { pdfBase64: string }
): Promise<TranscriptParse> {
  const instruction =
    'You are reviewing a recruiter\'s call transcript with a candidate. Return JSON only: { "summary": string (<=60 words, key facts: motivation, comp expectations, availability, concerns, standout skills), "tags": [{ "label": string (lowercase, short), "kind": "skill"|"seniority"|"status"|"location"|"comp"|"vertical"|"other" }] }. Ignore filler/small talk.';

  const content: Anthropic.ContentBlockParam[] =
    "pdfBase64" in input
      ? [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: input.pdfBase64 },
          },
          { type: "text", text: instruction },
        ]
      : [{ type: "text", text: `${instruction} Transcript: ${input.text}` }];

  const msg = await anthropic.messages.create({
    model: CHEAP,
    max_tokens: 1024,
    messages: [{ role: "user", content }],
  });
  const parsed = parseJson<TranscriptParse>(textOf(msg));
  return { summary: parsed.summary ?? "", tags: parsed.tags ?? [] };
}

export interface JobExtract {
  title: string;
  requirements: string;
  matchText: string;
}

const JOB_EXTRACT_TOOL: Anthropic.Tool = {
  name: "submit_job_extract",
  description: "Submit the extracted job fields.",
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string", description: "The role title" },
      requirements: { type: "string", description: "Bulleted must-haves, <=120 words" },
      matchText: {
        type: "string",
        description: "Dense, keyword-rich paragraph optimized for semantic similarity matching against candidate profiles",
      },
    },
    required: ["title", "requirements", "matchText"],
  },
};

async function extractJobFromJDOnce(rawText: string): Promise<JobExtract> {
  const msg = await anthropic.messages.create({
    model: SMART,
    max_tokens: 1024,
    tools: [JOB_EXTRACT_TOOL],
    tool_choice: { type: "tool", name: "submit_job_extract" },
    messages: [
      {
        role: "user",
        content:
          "Extract from this job description for a recruiter's matching system. title = the role title. " +
          "requirements = bulleted must-haves, <=120 words. matchText = a dense, keyword-rich paragraph " +
          "optimized for semantic similarity matching against candidate profiles.\n\n" +
          `JD: ${rawText}\n\nCall submit_job_extract with the extracted fields.`,
      },
    ],
  });

  if (msg.stop_reason === "max_tokens") {
    throw new Error("Job extract truncated — retry");
  }
  const toolUse = msg.content.find(
    (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === "submit_job_extract"
  );
  if (!toolUse) throw new Error("Model did not call submit_job_extract");
  return toolUse.input as JobExtract;
}

/** Extract title/requirements/matchText from a pasted job description (manual JD flow). */
export async function extractJobFromJD(rawText: string): Promise<JobExtract> {
  try {
    return await extractJobFromJDOnce(rawText);
  } catch (firstErr) {
    try {
      return await extractJobFromJDOnce(rawText);
    } catch {
      const detail = firstErr instanceof Error ? firstErr.message : String(firstErr);
      throw new Error(`Could not extract job: ${detail.slice(0, 200)}`);
    }
  }
}

/**
 * Analyze a job-description document into a concise recruiter-facing brief for the
 * project notes. Returns plain text (not JSON) — a readable summary the recruiter scans.
 */
export async function analyzeJobDescription(
  input: { text: string } | { pdfBase64: string }
): Promise<string> {
  const instruction =
    "You are a recruiter's assistant analyzing a job description for an engaged search. " +
    "Write a concise brief (plain text, no markdown headers, <=180 words) with short labeled lines covering: " +
    "Role, Seniority, Location/Remote, Comp (if stated), Must-have skills, Nice-to-have skills, and a one-line 'What they're really after' read-between-the-lines note. " +
    "Only state facts from the document; write 'not specified' where the JD is silent. Do not invent details.";

  const content: Anthropic.ContentBlockParam[] =
    "pdfBase64" in input
      ? [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: input.pdfBase64 },
          },
          { type: "text", text: instruction },
        ]
      : [{ type: "text", text: `${instruction}\n\nJob description:\n${input.text}` }];

  const msg = await anthropic.messages.create({
    model: SMART,
    max_tokens: 1024,
    messages: [{ role: "user", content }],
  });
  return textOf(msg).trim();
}
