import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { CopyButton } from "../_components/CopyButton";
import { ErrorBanner } from "../../_components/ErrorBanner";

export default async function JobPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { id } = await props.params;
  const { error } = await props.searchParams;

  const job = await prisma.job.findUnique({
    where: { id },
    include: {
      company: true,
      outreach: { orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  if (!job) notFound();

  return (
    <div className="max-w-3xl">
      <ErrorBanner error={error} clearHref={`/jobs/${id}`} />
      <div className="mb-6 rounded-xl border border-stone-200 bg-white p-6">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-semibold text-stone-900">{job.title}</h1>
          {job.isGtmOpportunity && (
            <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs text-amber-700">
              GTM opportunity
            </span>
          )}
          {job.isLeadershipRole && (
            <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs text-amber-700">
              Leadership hire
            </span>
          )}
        </div>
        <p className="mt-1 text-sm text-stone-600">
          {job.company ? (
            <Link href={`/companies/${job.company.id}`} className="hover:underline">
              {job.company.name}
            </Link>
          ) : (
            "No company"
          )}
          {[job.department, job.location].filter(Boolean).length > 0 &&
            ` · ${[job.department, job.location].filter(Boolean).join(" · ")}`}
        </p>
        {job.sourceUrl && (
          <a
            href={job.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-block text-xs text-blue-700 hover:underline"
          >
            View posting ↗
          </a>
        )}

        {job.requirements && (
          <div className="mt-3 border-t border-stone-100 pt-3">
            <p className="mb-1 text-xs font-medium uppercase tracking-wide text-stone-500">Requirements</p>
            <p className="whitespace-pre-wrap text-sm text-stone-700">{job.requirements}</p>
          </div>
        )}

        <details className="mt-3">
          <summary className="cursor-pointer text-xs text-stone-500">Show full job description</summary>
          <p className="mt-2 whitespace-pre-wrap rounded-lg bg-stone-50 p-3 text-xs text-stone-600">
            {job.rawText}
          </p>
        </details>
      </div>

      {/* A previously saved outreach draft stays readable. */}
      {job.outreach[0] && (
        <div className="rounded-xl border border-stone-200 bg-white p-5">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-wide text-stone-500">Saved outreach draft</p>
            <CopyButton text={`${job.outreach[0].subject}\n\n${job.outreach[0].body}`} />
          </div>
          <div className="rounded-lg border border-stone-200 bg-stone-50 p-3">
            <p className="mb-1 text-sm font-medium text-stone-900">{job.outreach[0].subject}</p>
            <p className="whitespace-pre-wrap text-sm text-stone-700">{job.outreach[0].body}</p>
          </div>
        </div>
      )}
    </div>
  );
}
