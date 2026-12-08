import { prisma } from "@/lib/prisma";
import { createAdminClient, RESUMES_BUCKET } from "@/lib/supabase/admin";
import { parseResume } from "@/lib/ai";
import { applyAiTags } from "@/lib/tags";
import { findOrCreateCompany } from "@/lib/companies";

type ResumeFile = { buffer: Buffer; type: string; name: string };

function resumeKind(file: ResumeFile) {
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const isText = file.type.startsWith("text/") || /\.(txt|md)$/i.test(file.name);
  return { isPdf, isText };
}

/** Step 1 (fast): store the file and point the candidate at it. Never loses the upload. */
export async function storeResumeFile(candidateId: string, file: ResumeFile): Promise<string> {
  const { isPdf, isText } = resumeKind(file);
  if (!isPdf && !isText) throw new Error("Upload a PDF or plain-text resume");

  const admin = createAdminClient();
  const path = `${candidateId}/${Date.now()}-${file.name.replace(/[^\w.\-]/g, "_")}`;
  const { error: upErr } = await admin.storage
    .from(RESUMES_BUCKET)
    .upload(path, file.buffer, { contentType: file.type || "application/octet-stream" });
  if (upErr) throw new Error(`Storage upload failed: ${upErr.message}`);
  await prisma.candidate.update({ where: { id: candidateId }, data: { resumeUrl: path } });
  return path;
}

/** Step 2 (slow — AI parse, company lookup): fill the profile from the resume. Owner uploads only. */
export async function enrichCandidateFromResume(candidateId: string, file: ResumeFile): Promise<void> {
  const { isPdf } = resumeKind(file);
  const parsed = await parseResume(
    isPdf ? { pdfBase64: file.buffer.toString("base64") } : { text: file.buffer.toString("utf-8") }
  );

  const existing = await prisma.candidate.findUniqueOrThrow({ where: { id: candidateId } });
  const currentCompany = existing.currentCompany ?? parsed.currentCompany;
  await prisma.candidate.update({
    where: { id: candidateId },
    data: {
      name: existing.name || parsed.name || "Unnamed candidate",
      currentTitle: existing.currentTitle ?? parsed.currentTitle,
      currentCompany,
      location: existing.location ?? parsed.location,
      compExpect: existing.compExpect ?? parsed.compExpect,
      summary: existing.summary ?? parsed.summary,
    },
  });

  if (currentCompany) {
    try {
      // Ensure the company exists (so it shows up for the owner to classify) and tag the
      // candidate from its stored stage — no API call. Unclassified company => no tag yet.
      const company = await findOrCreateCompany(currentCompany);
      if (company.fundingStage && company.fundingStage !== "unknown") {
        await applyAiTags(candidateId, [{ label: company.fundingStage, kind: "funding" }]);
      }
    } catch (e) {
      console.error("company funding tag (non-fatal)", e);
    }
  }

}

// Shared core behind the owner's "Upload resume" action: store, then AI-parse and tag.
// The public website form only stores the file (see intakeCandidate) — no AI parsing.
// Throws plain Errors; callers decide how to surface them.
export async function ingestResumeFile(candidateId: string, file: ResumeFile): Promise<void> {
  await storeResumeFile(candidateId, file);
  await enrichCandidateFromResume(candidateId, file);
}

const LINKEDIN_RE = /^https?:\/\/(www\.)?linkedin\.com\/in\/[^\s]+$/i;

function cleanLinkedInUrl(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  const withProto = v.startsWith("http") ? v : `https://${v}`;
  return LINKEDIN_RE.test(withProto) ? withProto : null; // silently drop malformed input rather than fail the submission
}

/**
 * Public candidate intake: create the Candidate from the form fields, store the resume, add
 * the inbound note. No AI parsing. Returns the new id, or null for a retried duplicate.
 */
export async function intakeCandidate(input: {
  name: string;
  email: string;
  linkedinUrl?: string;
  resumeFile: ResumeFile;
}): Promise<string | null> {
  // Idempotency guard: a retried submit (e.g. after a client-side timeout on the original
  // request) should not create a second Candidate row for the same person.
  const recentDuplicate = await prisma.candidate.findFirst({
    where: {
      email: input.email,
      source: "website",
      createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) },
    },
  });
  if (recentDuplicate) return null;

  const rawLinkedin = input.linkedinUrl?.trim();
  const cleanedLinkedin = rawLinkedin ? cleanLinkedInUrl(rawLinkedin) : null;

  const candidate = await prisma.candidate.create({
    data: {
      name: input.name,
      email: input.email,
      linkedinUrl: cleanedLinkedin,
      source: "website",
    },
  });

  // Keep the lead even if the file store fails — the record and note still land.
  let noteBody = "Inbound: submitted via website candidate form.";
  try {
    await storeResumeFile(candidate.id, input.resumeFile);
  } catch (e) {
    console.error("intakeCandidate: resume storage failed", e);
    noteBody += " Resume upload failed entirely — ask the candidate to resend.";
  }

  if (rawLinkedin && !cleanedLinkedin) {
    noteBody += ` Provided LinkedIn (unparsed): ${rawLinkedin}`;
  }

  await prisma.note.create({ data: { candidateId: candidate.id, body: noteBody } });
  return candidate.id;
}

/**
 * Public client intake: upserts Company + Contact and saves the Job with the client's own
 * role title and raw description. No AI extraction, no candidate ranking.
 */
export async function intakeJob(input: {
  contactName: string;
  email: string;
  companyName: string;
  roleTitle?: string;
  jdText: string;
}): Promise<string> {
  const company = await findOrCreateCompany(input.companyName);

  const existingContact = await prisma.contact.findFirst({
    where: { companyId: company.id, name: { equals: input.contactName, mode: "insensitive" } },
  });
  if (!existingContact) {
    await prisma.contact.create({
      data: { companyId: company.id, name: input.contactName, email: input.email },
    });
  }

  const job = await prisma.job.create({
    data: {
      title: input.roleTitle?.trim() || "Inbound search",
      requirements: null,
      rawText: input.jdText,
      companyId: company.id,
      source: "website",
      isGtmOpportunity: false,
      externalId: null,
    },
  });
  return job.id;
}
