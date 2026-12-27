import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { sendEmail } from "@/lib/email";
import { escapeHtml } from "@/lib/notifications";
import { logActivity } from "@/lib/activity";

const APP_URL = process.env.NEXTAUTH_URL ?? "http://localhost:3000";

function readyForTestingHtml(p: { code: string | null; title: string; projectName: string; trackingUrl: string }): string {
  return `
    <div style="font-family: -apple-system, Arial, sans-serif; max-width: 520px; margin: 0 auto;">
      <div style="background:#0A5A46;color:#fff;padding:14px 18px;border-radius:10px 10px 0 0;font-weight:bold;">${escapeHtml(p.projectName)}</div>
      <div style="border:1px solid #E5E7E3;border-top:4px solid #82B478;padding:18px;border-radius:0 0 10px 10px;">
        <p style="font-size:15px;color:#111;margin-top:0;">Your request is ready for you to test:</p>
        <p style="font-size:15px;"><strong>${p.code ? `${escapeHtml(p.code)} — ` : ""}${escapeHtml(p.title)}</strong></p>
        <p style="color:#444;">Please test it and let us know whether it works as expected, or what still needs changing.</p>
        <p style="margin:20px 0;"><a href="${p.trackingUrl}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#0A5A46;color:#fff;text-decoration:none;font-weight:bold;">View status &amp; reply</a></p>
        <p style="font-size:12px;color:#777;">Please reply using the button above, not by replying to this email — replies to this email don't reach the ticket.</p>
      </div>
    </div>
  `;
}

/**
 * Emails the ticket's contacts that it is ready for them to test. Called when
 * a ticket moves into Customer Test (not when it is already there). Skipped
 * for private tasks, tasks in Trash or on hold, and tickets with no contact
 * email. Logged on the ticket's activity.
 */
export async function notifyCustomerTest(taskId: string, actorId: string | null): Promise<void> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      code: true, title: true, status: true, deletedAt: true, isPrivate: true, onHoldAt: true, trackingToken: true,
      project: { select: { name: true } },
      contactAssignees: { select: { email: true } },
    },
  });
  if (!task || task.status !== "CUSTOMER_TEST" || task.deletedAt || task.isPrivate || task.onHoldAt) return;
  const to = [...new Set(task.contactAssignees.map((c) => c.email?.trim().toLowerCase()).filter((e): e is string => !!e))];
  if (to.length === 0) return;

  const trackingToken = task.trackingToken ?? randomBytes(9).toString("base64url");
  if (!task.trackingToken) await prisma.task.update({ where: { id: taskId }, data: { trackingToken } });

  const sent = await sendEmail({
    to,
    subject: `Ready for testing: ${task.code ? `${task.code} — ` : ""}${task.title}`,
    html: readyForTestingHtml({
      code: task.code,
      title: task.title,
      projectName: task.project?.name ?? "IDT Desk",
      trackingUrl: `${APP_URL}/track/${trackingToken}`,
    }),
  });
  if (sent) {
    await logActivity(taskId, actorId, `Emailed the customer that it's ready for testing (${to.length} recipient${to.length === 1 ? "" : "s"})`);
  }
}
