import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

/**
 * Keeps the Supabase project from being auto-paused.
 *
 * Supabase pauses a free project after ~7 days with no activity, and a paused project
 * stops resolving in DNS entirely — the ATS then looks "down" even though Vercel is
 * fine, and sign-in breaks too because Auth lives in the same project. That is exactly
 * what happened between 2026-09-08 and 2026-10-06.
 *
 * This runs DAILY rather than weekly on purpose. A weekly ping sits exactly on the
 * pause threshold, so a single missed or failed run is enough to get paused — which is
 * the likely reason the existing Monday gtm-monitor cron did not prevent it.
 *
 * It must issue a REAL query. Returning 200 from a route that never touches Postgres
 * would keep Vercel happy while the database went idle anyway, which is the failure
 * this endpoint exists to prevent.
 */
export const maxDuration = 30;
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = request.headers.get("authorization");
  if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  try {
    // Cheapest possible round-trip that still proves Postgres answered.
    const rows = await prisma.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok`;
    const ms = Date.now() - startedAt;
    const ok = rows?.[0]?.ok === 1;
    if (!ok) throw new Error("SELECT 1 returned an unexpected shape");

    console.log(`keepalive: database responded in ${ms}ms`);
    return NextResponse.json({ ok: true, ms, checkedAt: new Date().toISOString() });
  } catch (err) {
    // A 500 makes the run show up as failed in Vercel's cron log, which is the signal
    // that the project needs attention — a silent success would hide the outage.
    const message = err instanceof Error ? err.message : String(err);
    console.error("keepalive: DATABASE UNREACHABLE —", message);
    return NextResponse.json(
      { ok: false, error: message, ms: Date.now() - startedAt },
      { status: 500 }
    );
  }
}
