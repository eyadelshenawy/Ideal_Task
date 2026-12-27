import { NextRequest, NextResponse } from "next/server";
import { recordedWork } from "@/lib/deleteGuard";
import { closeReasonUpdate } from "@/lib/closeReason";
import { checkTaskLists } from "@/lib/lists";
import { splitModules } from "@/lib/taskHelpers";
import { priorityFromMatrix } from "@/lib/ticketMeta";
import { prisma } from "@/lib/prisma";
import { pauseUpdate } from "@/lib/pauseUpdate";
import { requireSession, getUserAccess } from "@/lib/permissions";
import { taskBulkUpdateSchema, taskBulkDeleteSchema } from "@/lib/validation/task";
import { notifyAssignment } from "@/lib/notifications";
import { logActivity, describeTaskChanges, loadNameLookups } from "@/lib/activity";
import { checkCategoryPair } from "@/lib/categories";
import { createNextOccurrence } from "@/lib/recurrence";
import { maybeSendSurvey } from "@/lib/csat";
import { notifyCustomerTest } from "@/lib/customerTest";
import { getDescendantIds, syncAncestorChain, childDateSpan, uncoveredSpanError } from "@/lib/taskHierarchy";
import { resolveTags } from "@/lib/tags";
import { dateStrToUTC } from "@/lib/serverDates";
import { loadSchedulingCalendar, resolveTaskDates, toDateOnly } from "@/lib/scheduling";
import { withSlaDuration } from "@/lib/slaDuration";

// Bulk edit: same patch (status / assignees / project) applied to every task
// id the requester is allowed to manage. Ids they can't manage are silently
// skipped and reported back as `skipped`, so a partial selection still goes
// through for the tasks that are actually theirs to touch.
// Applies a bulk module change to one task's comma-separated modules.
function bulkModule(current: string | null, picked: string | null, mode: "add" | "replace" | "remove" | undefined): string | null {
  const chosen = splitModules(picked);
  const existing = splitModules(current);
  const next =
    mode === "add" ? [...existing, ...chosen.filter((m) => !existing.includes(m))]
    : mode === "remove" ? existing.filter((m) => !chosen.includes(m))
    : chosen;
  return next.length ? next.join(", ") : null;
}

export async function PATCH(req: NextRequest) {
  const { session, error } = await requireSession();
  if (error) return error;

  const parsed = taskBulkUpdateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  }
  const { taskIds, status, closeReason, assignees, assigneeMode, projectId, priority, type, categoryId, subcategoryId, impact, urgency, startDate, dueDate, durationDays, progress, addTag, removeTag } = parsed.data;
  const lists = await checkTaskLists(type, parsed.data.module);
  if (lists.error) return NextResponse.json({ error: lists.error }, { status: 400 });
  const moduleValue = lists.module;
  if (subcategoryId && categoryId === undefined) {
    return NextResponse.json({ error: "Pick a category with the subcategory" }, { status: 400 });
  }
  if (categoryId) {
    const categoryError = await checkCategoryPair(categoryId, subcategoryId ?? null);
    if (categoryError) return NextResponse.json({ error: categoryError }, { status: 400 });
  }
  const access = await getUserAccess(session);

  // Loaded once per batch so every row reconciles Start/Due/Duration against
  // the same calendar snapshot — matches the single-task PATCH's behavior.
  const cal = (startDate !== undefined || dueDate !== undefined || durationDays !== undefined)
    ? await loadSchedulingCalendar()
    : null;

  // Resolve tag names once for the whole batch — same helper the import path
  // uses. Missing addTag creates the tag automatically; removeTag simply
  // no-ops on tasks that don't have that tag connected.
  const addTagRecord = addTag ? (await resolveTags([addTag]))[0] : null;
  const removeTagRecord = removeTag
    ? (await prisma.tag.findFirst({ where: { name: { equals: removeTag, mode: "insensitive" } }, select: { id: true } }))
    : null;

  // Never read a task the caller can't see: a private task belongs to its
  // creator only, and the id-guess pattern was leaking its projectId /
  // assignees back to non-owners before the per-task canManage check ran.
  const tasks = await prisma.task.findMany({
    where: {
      id: { in: taskIds },
      deletedAt: null,
      OR: [
        { isPrivate: false },
        { isPrivate: true, createdById: session.user.id },
      ],
    },
    include: { assignees: { select: { id: true } }, contactAssignees: { select: { id: true } } },
  });

  // Bulk assignee changes touch consultants only; customer contacts stay as they are.
  // Ticked contacts are only ever added (never used to remove anyone).
  // Consultants change only when at least one is ticked, so Replace can never
  // leave a task with nobody on it.
  const pickedUserIds = assignees?.filter((a) => a.type === "user").map((a) => a.id) ?? [];
  const bulkUserIds = pickedUserIds.length > 0 ? pickedUserIds : undefined;
  const bulkContactIds = assignees?.filter((a) => a.type === "contact").map((a) => a.id) ?? [];

  const updated: string[] = [];
  const skipped: string[] = [];
  // A status-or-progress-only bulk change follows the same rule as a
  // single-task status/progress update: any assignee may do it, not just
  // Super Admin / a project-admin grant holder. Any of the other fields
  // being touched requires manage rights on the task's project.
  const touchesOnlyStatusOrProgress =
    assignees === undefined && projectId === undefined && priority === undefined && type === undefined && categoryId === undefined &&
    impact === undefined && urgency === undefined &&
    startDate === undefined && dueDate === undefined && durationDays === undefined &&
    moduleValue === undefined && addTag === undefined && removeTag === undefined;

  for (const task of tasks) {
    const canManage = access.isSuperAdmin || (task.projectId !== null && access.administeredProjectIds.includes(task.projectId));
    const isAssignee = task.assignees.some((a) => a.id === session.user.id);
    if (!canManage && !(touchesOnlyStatusOrProgress && isAssignee)) {
      skipped.push(task.id);
      continue;
    }
    if (!access.isSuperAdmin && projectId !== undefined && projectId !== task.projectId) {
      if (!projectId || !access.administeredProjectIds.includes(projectId)) {
        skipped.push(task.id);
        continue;
      }
    }
    // Moving a task with subtasks to a different project would strand them —
    // same guard as the single-task PATCH endpoint.
    if (projectId !== undefined && projectId !== task.projectId) {
      const childCount = await prisma.task.count({ where: { parentId: task.id, deletedAt: null } });
      if (childCount > 0) {
        skipped.push(task.id);
        continue;
      }
    }

    // Same auto-track rule as the single-task PATCH endpoint: stamp
    // completedAt the moment a task first becomes DONE, clear it if reopened.
    const completedAtUpdate =
      status === "DONE" && task.status !== "DONE"
        ? new Date()
        : status !== undefined && status !== "DONE" && task.status === "DONE"
          ? null
          : undefined;

    // A standalone bulk progress change becomes the new progress (unless
    // combined with status=DONE, which forces 100 above).
    // A main task's progress comes from its subtasks, so it's left alone here.
    const hasSubtasks = progress !== undefined && (await prisma.task.count({ where: { parentId: task.id, deletedAt: null } })) > 0;
    const progressUpdate =
      status === "DONE" || hasSubtasks
        ? undefined
        : progress !== undefined
          ? progress
          : undefined;

    // Same reconciliation as the single-task PATCH: whenever Start / Due /
    // Duration are touched in a bulk edit, the missing piece is computed
    // from the org's Work Calendar so every row stays coherent per-row.
    // An explicit dueDate in the bulk payload wins over Duration.
    let bulkDateData: { startDate?: Date | null; dueDate?: Date | null; durationDays?: number | null } = {};
    if (cal && (startDate !== undefined || dueDate !== undefined || durationDays !== undefined)) {
      const existingStartStr = task.startDate ? toDateOnly(task.startDate) : null;
      const existingDueStr = task.dueDate ? toDateOnly(task.dueDate) : null;
      const resolved = resolveTaskDates(
        // SLA projects: a start date alone takes its Duration from the SLA.
        await withSlaDuration(
          {
            // A milestone is a single date: no Start, no Duration.
            startDate: task.isMilestone ? null : startDate !== undefined ? startDate : existingStartStr,
            dueDate: dueDate !== undefined ? dueDate : existingDueStr,
            durationDays: task.isMilestone ? null : durationDays !== undefined ? durationDays : task.durationDays,
          },
          projectId !== undefined ? projectId || null : task.projectId,
          priority ?? task.priority,
        ),
        cal,
        dueDate !== undefined,
      );
      // A main task's dates must keep covering its subtasks — skip it otherwise.
      if (!task.isMilestone && uncoveredSpanError(await childDateSpan(prisma, task.id), resolved.startDate, resolved.dueDate)) {
        skipped.push(task.id);
        continue;
      }
      bulkDateData = {
        startDate: dateStrToUTC(resolved.startDate),
        dueDate: dateStrToUTC(resolved.dueDate),
        durationDays: resolved.durationDays,
      };
    }

    // Waiting on the customer: start / stop the SLA pause (may push the Due Date).
    const pauseData = status !== undefined ? await pauseUpdate(task, status, dueDate !== undefined) : {};

    const updatedTask = await prisma.task.update({
      where: { id: task.id },
      data: {
        ...(status !== undefined ? { status, progress: status === "DONE" ? 100 : undefined } : {}),
        ...(progressUpdate !== undefined ? { progress: progressUpdate } : {}),
        ...(completedAtUpdate !== undefined ? { completedAt: completedAtUpdate } : {}),
        ...(() => {
          const cr = status !== undefined || closeReason !== undefined ? closeReasonUpdate(task.status, status ?? task.status, closeReason) : undefined;
          return cr !== undefined ? { closeReason: cr } : {};
        })(),
        ...(bulkContactIds.length > 0
          ? { contactAssignees: assigneeMode === "remove" ? { disconnect: bulkContactIds.map((id) => ({ id })) } : { connect: bulkContactIds.map((id) => ({ id })) } }
          : {}),
        ...(bulkUserIds
          ? { assignees: assigneeMode === "add" ? { connect: bulkUserIds.map((id) => ({ id })) }
              : assigneeMode === "remove" ? { disconnect: bulkUserIds.map((id) => ({ id })) }
              : { set: bulkUserIds.map((id) => ({ id })) } }
          : {}),
        ...(projectId !== undefined ? { projectId: projectId || null } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(type !== undefined ? { type } : {}),
        // A new category replaces the subcategory too (none unless one was picked).
        ...(categoryId !== undefined ? { categoryId, subcategoryId: categoryId ? subcategoryId ?? null : null } : {}),
        ...(impact !== undefined ? { impact } : {}),
        ...(urgency !== undefined ? { urgency } : {}),
        // Same rule as the task form: Impact × Urgency sets the priority.
        ...((impact !== undefined || urgency !== undefined) && priority === undefined
          ? (() => {
              const p = priorityFromMatrix(impact !== undefined ? impact : task.impact, urgency !== undefined ? urgency : task.urgency);
              return p ? { priority: p } : {};
            })()
          : {}),
        ...bulkDateData,
        ...pauseData,
        ...(moduleValue !== undefined ? { module: bulkModule(task.module, moduleValue, parsed.data.moduleMode) } : {}),
        ...(addTagRecord ? { tags: { connect: [{ id: addTagRecord.id }] } } : {}),
        ...(removeTagRecord ? { tags: { disconnect: [{ id: removeTagRecord.id }] } } : {}),
      },
      include: { assignees: { select: { id: true } }, contactAssignees: { select: { id: true } } },
    });
    updated.push(task.id);

    if (status === "DONE" && task.status !== "DONE" && updatedTask.recurrenceFreq) {
      createNextOccurrence(updatedTask).catch((err) => console.error("createNextOccurrence failed:", err));
    }
    if (status === "DONE" && task.status !== "DONE") {
      maybeSendSurvey(updatedTask.id).catch((err) => console.error("maybeSendSurvey failed:", err));
    }
    if (status === "CUSTOMER_TEST" && task.status !== "CUSTOMER_TEST") {
      notifyCustomerTest(updatedTask.id, session.user.id).catch((err) => console.error("notifyCustomerTest failed:", err));
    }

    // Roll up to the parent whenever status OR any date-related field
    // changes — a child's shifted deadline propagates the span to the
    // parent the same way the single-task PATCH does.
    const parentAffected = updatedTask.parentId && (
      (status !== undefined && status !== task.status) ||
      (progressUpdate !== undefined && progressUpdate !== task.progress) ||
      Object.keys(bulkDateData).length > 0
    );
    if (parentAffected && updatedTask.parentId) {
      await syncAncestorChain(prisma, updatedTask.parentId);
    }
    // A milestone with subtasks takes its date from them, whatever was set.
    if (updatedTask.isMilestone && Object.keys(bulkDateData).length > 0) {
      await syncAncestorChain(prisma, updatedTask.id);
    }

    if (assignees !== undefined && assigneeMode !== "remove") {
      const existingUserIds = new Set(task.assignees.map((a) => a.id));
      const newlyAssignedUserIds = assignees.filter((a) => a.type === "user" && !existingUserIds.has(a.id)).map((a) => a.id);
      notifyAssignment(updatedTask, newlyAssignedUserIds).catch((err) => console.error("notifyAssignment failed:", err));
    }

    (async () => {
      const beforeSnapshot = {
        title: task.title, status: task.status, priority: task.priority, type: task.type, projectId: task.projectId,
        dueDate: task.dueDate, startDate: task.startDate, isMilestone: task.isMilestone,
        assigneeIds: task.assignees.map((a) => a.id), contactAssigneeIds: task.contactAssignees.map((c) => c.id),
      };
      const afterSnapshot = {
        title: updatedTask.title, status: updatedTask.status, priority: updatedTask.priority, type: updatedTask.type, projectId: updatedTask.projectId,
        dueDate: updatedTask.dueDate, startDate: updatedTask.startDate, isMilestone: updatedTask.isMilestone,
        assigneeIds: updatedTask.assignees.map((a) => a.id), contactAssigneeIds: updatedTask.contactAssignees.map((c) => c.id),
      };
      const lookups = await loadNameLookups({
        userIds: [...beforeSnapshot.assigneeIds, ...afterSnapshot.assigneeIds],
        contactIds: [...beforeSnapshot.contactAssigneeIds, ...afterSnapshot.contactAssigneeIds],
        projectIds: [task.projectId, updatedTask.projectId].filter((id): id is string => !!id),
      });
      const lines = describeTaskChanges(beforeSnapshot, afterSnapshot, lookups);
      if (lines.length > 0) await logActivity(task.id, session.user.id, lines.join("\n"));
    })().catch((err) => console.error("activity logging failed:", err));
  }

  return NextResponse.json({ updated, skipped });
}

export async function DELETE(req: NextRequest) {
  const { session, error } = await requireSession();
  if (error) return error;

  const parsed = taskBulkDeleteSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  }
  const { taskIds, force } = parsed.data;
  const access = await getUserAccess(session);

  const tasks = await prisma.task.findMany({
    where: { id: { in: taskIds }, deletedAt: null },
    select: { id: true, projectId: true, parentId: true },
  });

  const deleted: string[] = [];
  const skipped: string[] = [];
  // Tickets with comments or logged hours are kept (close them instead); a
  // Super Admin can override with force after confirming.
  const blocked: string[] = [];
  const parentIdsToSync = new Set<string>();
  for (const task of tasks) {
    const canManage = access.isSuperAdmin || (task.projectId !== null && access.administeredProjectIds.includes(task.projectId));
    if (!canManage) {
      skipped.push(task.id);
      continue;
    }
    const descendantIds = await getDescendantIds(prisma, task.id);
    const work = await recordedWork(prisma, [task.id, ...descendantIds]);
    if ((work.comments > 0 || work.hours > 0) && !(force && access.isSuperAdmin)) {
      blocked.push(task.id);
      continue;
    }
    await prisma.task.updateMany({ where: { id: { in: [task.id, ...descendantIds] } }, data: { deletedAt: new Date() } });
    deleted.push(task.id);
    if (task.parentId) parentIdsToSync.add(task.parentId);
  }

  for (const parentId of parentIdsToSync) {
    await syncAncestorChain(prisma, parentId);
  }

  return NextResponse.json({ deleted, skipped, blocked, canForce: access.isSuperAdmin });
}
