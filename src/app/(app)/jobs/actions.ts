"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireOwner } from "@/lib/supabase/server";
import { runGtmMonitor } from "@/lib/gtm/monitor";
import { extractJobFromJD } from "@/lib/ai";
import { failTo } from "@/lib/formError";
import { findOrCreateCompany } from "@/lib/companies";

export async function runMonitor(): Promise<void> {
  await requireOwner();
  // Never let a flaky job board or partial monitor failure crash the page — always fall
  // through to a fresh render of whatever the run managed to commit.
  try {
    await runGtmMonitor();
  } catch (e) {
    console.error("runMonitor: monitor run failed (showing current data)", e);
  }
  revalidatePath("/jobs");
  redirect("/jobs");
}

/** Win an opportunity: create an empty Project linked to this Job. */
export async function winOpportunity(jobId: string) {
  await requireOwner();

  const job = await prisma.job.findUniqueOrThrow({
    where: { id: jobId },
    include: { company: true },
  });

  // Idempotent win: Project.jobId is unique, so re-clicking Win on an already-won
  // opportunity must not attempt a second create (that throws a P2002 constraint error).
  const existingProject = await prisma.project.findUnique({ where: { jobId } });
  if (existingProject) {
    redirect(`/projects/${existingProject.id}`);
  }

  // The project is created EMPTY — the owner adds candidates manually.
  const project = await prisma.project.create({
    data: {
      title: job.company ? `${job.company.name} — ${job.title}` : job.title,
      companyId: job.companyId,
      jobId: job.id,
    },
  });

  revalidatePath("/jobs");
  revalidatePath("/projects");
  redirect(`/projects/${project.id}`);
}

export async function dismissOpportunity(jobId: string) {
  await requireOwner();
  await prisma.job.update({
    where: { id: jobId },
    data: { isGtmOpportunity: false, dismissedAt: new Date() },
  });
  revalidatePath("/jobs");
}

/** Paste any job description (not from a monitored GTM company) and save it as a Job. */
export async function createManualJob(formData: FormData) {
  await requireOwner();
  const rawText = String(formData.get("rawText") ?? "").trim();
  if (rawText.length < 40) failTo("/jobs/new", "Paste the full job description");

  const companyName = String(formData.get("companyName") ?? "").trim();
  let companyId: string | undefined;
  if (companyName) {
    const company = await findOrCreateCompany(companyName);
    companyId = company.id;
  }

  let extract;
  try {
    extract = await extractJobFromJD(rawText);
  } catch (e) {
    failTo("/jobs/new", e instanceof Error ? e.message : "Could not extract job details");
  }

  const job = await prisma.job.create({
    data: {
      title: extract.title,
      requirements: extract.requirements,
      rawText,
      companyId,
      sourceUrl: String(formData.get("sourceUrl") ?? "").trim() || null,
      isGtmOpportunity: false,
      externalId: null,
    },
  });

  revalidatePath("/jobs");
  redirect(`/jobs/${job.id}`);
}
