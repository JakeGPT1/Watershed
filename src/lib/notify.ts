// Owner notification for website submissions, sent through Resend's HTTP API (no SDK).
// Deliberately fail-soft: a submission must never be lost or errored because the
// notification could not be sent. With no RESEND_API_KEY set this logs and returns.

// Lowercased: Resend matches the test-mode recipient against the account email case-sensitively.
const NOTIFY_TO = (process.env.NOTIFY_EMAIL ?? "jake@watershedgtm.com").trim().toLowerCase();
// Resend's shared sender works without domain setup, but only delivers to the address the
// Resend account was created with. Set NOTIFY_FROM once watershedgtm.com is verified there.
const NOTIFY_FROM = process.env.NOTIFY_FROM ?? "Watershed Intake <onboarding@resend.dev>";

export function appUrl(path: string): string {
  const base = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://watershed-ten.vercel.app").replace(/\/$/, "");
  return `${base}${path}`;
}

export async function notifyOwner(input: {
  subject: string;
  lines: string[];
  replyTo?: string;
}): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.warn("notifyOwner: RESEND_API_KEY not set — skipping email:", input.subject);
    return;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: NOTIFY_FROM,
        to: [NOTIFY_TO],
        subject: input.subject,
        text: input.lines.join("\n"),
        ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      }),
    });
    if (!res.ok) {
      console.error("notifyOwner: Resend rejected the email", res.status, await res.text());
    }
  } catch (e) {
    console.error("notifyOwner: send failed", e);
  }
}
