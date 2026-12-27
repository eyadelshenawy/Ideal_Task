"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, LayoutGrid, List as ListIcon, CalendarDays, Download, Upload, Loader2, ListChecks, BarChart3, FileDown, Bookmark, X, AlertTriangle, BookOpen, ChevronDown, ChevronRight, Lock, MoreHorizontal, Sparkles, SlidersHorizontal, LayoutList, ArrowUpDown, Shield, Settings, LogOut } from "lucide-react";
import useSWR from "swr";
import type { Task, Project, TeamMember, Contact, Status, AssigneeDisplay, Category, ListConfig } from "@/types/models";
import type { ImportPreview } from "@/types/import";
import {
  colorForIndex, projectColourOf, STATUSES, PRIORITIES, todayStr, sortTasks, toTreeRows, splitModules, isDueThisWeek, initials,
  groupTaskRows, countGroupUnits, GROUP_FIELD_LABELS, type SortBy, type SortDir, type GroupField, type GroupNode, type TaskTreeRow,
} from "@/lib/taskHelpers";
import { countedTasks } from "@/lib/taskCount";
import { computeDependencyWarnings, describeDependencyWarning } from "@/lib/dependencyWarnings";
import { api } from "@/lib/apiClient";
import TaskCard from "./TaskCard";
import TaskListRow from "./TaskListRow";
import GanttView from "./GanttView";
import TaskModal, { blankDraft, draftFromTask, type TaskDraft } from "./TaskModal";
import EmptyState from "./ui/EmptyState";
import UndoToast, { type ToastState } from "./ui/UndoToast";
import TeamModal from "./TeamModal";
import ProjectsModal from "./ProjectsModal";
import ContactsModal from "./ContactsModal";
import WhatsNewModal from "./WhatsNewModal";
import OnHoldModal from "./OnHoldModal";
import McpAccessModal from "./McpAccessModal";
import TrashModal from "./TrashModal";
import ImportPreviewModal from "./ImportPreviewModal";
import BulkActionBar from "./BulkActionBar";
import ReportsView from "./ReportsView";
import NeedsAttentionView, { needsAttention } from "./NeedsAttentionView";
import { isOverdue } from "@/lib/workdays";
import { useWorkDays } from "@/lib/useWorkDays";
import PersonalTasksView from "./PersonalTasksView";
import NotificationBell from "./NotificationBell";
import AuditLogModal from "./AuditLogModal";
import MfaSettingsModal from "./MfaSettingsModal";
import SecurityPolicyModal from "./SecurityPolicyModal";
import IdleTimeoutWatcher from "./IdleTimeoutWatcher";
import CategoriesModal from "./CategoriesModal";
import ListsModal from "./ListsModal";
import { applyListConfig } from "@/lib/listConfig";
import { readSpreadsheetRows } from "@/lib/excelRead";
import { computeTaskSla, type SlaAll, type TaskSla } from "@/lib/taskSla";
import { TICKET_TYPES } from "@/lib/ticketMeta";
import ChecklistTemplatesModal from "./ChecklistTemplatesModal";
import WorkCalendarModal from "./WorkCalendarModal";
import SettingsModal, { type SettingsSection, type SettingsItem } from "./SettingsModal";
import { signOut } from "next-auth/react";
import GlobalSearchModal from "./GlobalSearchModal";
import PushAutoSubscribe from "./PushAutoSubscribe";
import PushPermissionBanner from "./PushPermissionBanner";
import StatCard from "./ui/StatCard";
import MultiSelectFilter from "./ui/MultiSelectFilter";

const fetcher = (url: string) =>
  fetch(url).then((r) => {
    if (!r.ok) throw new Error("Failed to load");
    return r.json();
  });

interface DashboardProps {
  userId: string;
  userName: string;
  userEmail: string;
  isSuperAdmin: boolean;
  /** Project ids this user holds a per-project admin grant on. */
  administeredProjectIds: string[];
  /** Whether this user has MFA enabled right now — used as the initial state for the Two-factor modal. */
  mfaInitiallyEnabled: boolean;
  /** Session idle timeout in minutes (SecurityConfig.sessionIdleTimeoutMinutes). */
  idleTimeoutMinutes: number;
}

interface Filters {
  search: string;
  /** Every list filter below: empty = no filter; otherwise a task matches any selected value. */
  assigneeIds: string[];
  priorities: string[];
  projectIds: string[];
  types: string[];
  /** Top-level category ids. */
  categoryIds: string[];
  /** Empty = every status (subject to Hide Done). Picking statuses overrides Hide Done. */
  statusIds: string[];
  /** Empty = all modules. A task matches if ANY of its own (comma-separated) modules is in this list. */
  moduleIds: string[];
  overdueOnly: boolean;
  milestonesOnly: boolean;
  dueThisWeek: boolean;
  /** Set from the greeting strip's "due today" chip. */
  dueToday?: boolean;
}

const defaultFilters: Filters = {
  search: "", assigneeIds: [], priorities: [], projectIds: [], types: [], categoryIds: [], statusIds: [], moduleIds: [],
  overdueOnly: false, milestonesOnly: false, dueThisWeek: false,
};

// Saved filters from before these were multi-select stored a single value
// ("all" or an id) per field; turn those into the list form.
/** How many of the filters folded under "More filters" are in use. */
function moreFilterCount(f: Filters): number {
  return [f.priorities, f.types, f.categoryIds, f.moduleIds].filter((v) => v.length > 0).length;
}

function normalizeSavedFilters(saved: Record<string, unknown>): Filters {
  const legacy = (key: string): string[] => {
    const v = saved[key];
    return typeof v === "string" && v !== "all" ? [v] : [];
  };
  const list = (key: string, legacyKey: string): string[] =>
    Array.isArray(saved[key]) ? (saved[key] as string[]) : legacy(legacyKey);
  return {
    ...defaultFilters,
    ...(saved as Partial<Filters>),
    assigneeIds: list("assigneeIds", "assigneeId"),
    priorities: list("priorities", "priority"),
    projectIds: list("projectIds", "projectId"),
    types: list("types", "type"),
    categoryIds: list("categoryIds", "categoryId"),
    statusIds: Array.isArray(saved.statusIds) ? (saved.statusIds as string[]) : [],
    moduleIds: Array.isArray(saved.moduleIds) ? (saved.moduleIds as string[]) : [],
  };
}

const GROUP_PAGE_SIZE = 30;

export default function Dashboard({ userId, userName, userEmail, isSuperAdmin, administeredProjectIds, mfaInitiallyEnabled, idleTimeoutMinutes }: DashboardProps) {
  // Refreshes every minute so colleagues' changes show up without reloading.
  const { data: tasks, mutate: mutateTasks } = useSWR<Task[]>("/api/tasks", fetcher, { refreshInterval: 60000 });
  const { data: team, mutate: mutateTeam } = useSWR<TeamMember[]>("/api/team", fetcher);
  const { data: projects, mutate: mutateProjects } = useSWR<Project[]>("/api/projects", fetcher);
  const { data: contacts, mutate: mutateContacts } = useSWR<Contact[]>("/api/contacts", fetcher);
  const { data: categories, mutate: mutateCategories } = useSWR<Category[]>("/api/categories", fetcher);
  const { data: listConfig, mutate: mutateListConfig } = useSWR<ListConfig>("/api/settings/lists", fetcher);
  // Push the configured names/colours into the shared lists before children render.
  if (listConfig) applyListConfig(listConfig);
  const { data: slaAll } = useSWR<SlaAll>("/api/settings/sla/all", fetcher);
  const { data: firstCommentAt } = useSWR<Record<string, string>>("/api/reports/sla", fetcher, { refreshInterval: 120000 });
  // Re-render SLA countdowns once a minute.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);

  // List is the default landing view — it's the one with Group by, pagination,
  // and Compact view, so it scales to a large project better than Board,
  // which still renders every card in a column unbounded.
  const [view, setView] = useState<"board" | "list" | "timeline" | "reports" | "personal">("list");
  // List's "Needs attention" button swaps the list for the overdue / due-soon lists.
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState<TaskDraft>(blankDraft());
  const [editingCanFullyEdit, setEditingCanFullyEdit] = useState(true);
  const [formError, setFormError] = useState("");
  const [filters, setFilters] = useState<Filters>(defaultFilters);
  const [sortBy, setSortBy] = useState<SortBy>("dueDate");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const savedFiltersKey = `idealtasks:savedFilters:${userId}`;
  const [savedFilters, setSavedFilters] = useState<{ id: string; name: string; filters: Filters }[]>([]);
  const [savingFilterName, setSavingFilterName] = useState<string | null>(null);
  // Admin screens open inside one Settings window; null = closed.
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [mfaModalOpen, setMfaModalOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [adminMenuOpen, setAdminMenuOpen] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setGlobalSearchOpen(true);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [pendingDuplicate, setPendingDuplicate] = useState<{ id: string; projectId?: string } | null>(null);
  const [duplicating, setDuplicating] = useState(false);
  const [importError, setImportError] = useState("");
  const [importSubmitting, setImportSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Which parent tasks have their subtasks collapsed in List view — purely
  // client-side display state, not persisted.
  const [collapsedParentIds, setCollapsedParentIds] = useState<Set<string>>(new Set());
  function toggleCollapse(taskId: string) {
    setCollapsedParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
      return next;
    });
  }
  // Board is split into status columns, so a subtask can't literally nest
  // under its parent there the way it does in List — this just declutters
  // a project with a lot of subtasks by hiding them as separate cards
  // (their parent still shows its "N/M subtasks" progress either way).
  const [hideSubtasksInBoard, setHideSubtasksInBoard] = useState(false);
  // Hides Done tasks everywhere (Board/List/Timeline) — separate from the
  // per-view "Hide subtasks" toggle above.
  // On every time the dashboard opens; turning it off lasts for this visit only.
  const [hideDone, setHideDone] = useState(true);
  // Mobile only: everything after Search in the filter bar collapses behind
  // this toggle so the dashboard doesn't eat half the phone with filters.
  // sm+ layouts ignore this state entirely.
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  // Less-used filters (Priorities, Types, Categories, Modules) live behind one button.
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const moreFiltersRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreFiltersOpen) return;
    function onDown(e: MouseEvent) {
      if (moreFiltersRef.current && !moreFiltersRef.current.contains(e.target as Node)) setMoreFiltersOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [moreFiltersOpen]);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  // List-view only: which fields to nest tasks under, in order. Empty = the
  // existing flat behavior, unchanged.
  const [groupByLevels, setGroupByLevels] = useState<GroupField[]>([]);
  // Group keys the user has toggled away from their default open/closed
  // state (the very first top-level group defaults open, every other group
  // defaults closed) — same toggle-relative-to-default idea as elsewhere.
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<Set<string>>(new Set());
  function toggleGroupCollapse(key: string) {
    setCollapsedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }
  // How many units (top-level tasks, each with its full subtree) are shown
  // per group before a "Show more" button is needed — keyed by group key.
  const [groupVisibleCounts, setGroupVisibleCounts] = useState<Record<string, number>>({});
  const [density, setDensity] = useState<"comfortable" | "compact">("comfortable");
  // Board drag-and-drop: the id of the card currently being dragged, so a
  // column's onDrop knows which task to move without threading the native
  // DataTransfer payload through every handler.
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);

  const taskList = tasks ?? [];
  // Compute dependency warnings across the entire visible task set once per
  // render — used to decorate rows/cards and to surface a banner in the
  // TaskModal. Direct = my own predecessor finishes after I start; cascaded
  // = someone upstream of me has a direct conflict that will slip forward.
  const dependencyWarnings = useMemo(() => computeDependencyWarnings(taskList), [taskList]);
  const teamList = team ?? [];
  const projectList = projects ?? [];
  const contactList = contacts ?? [];

  const colorMap = Object.fromEntries(teamList.map((m, i) => [m.id, colorForIndex(i)]));

  const categoryList = categories ?? [];
  function categoryLabel(task: Task): string | null {
    if (!task.categoryId) return null;
    const cat = categoryList.find((c) => c.id === task.categoryId);
    if (!cat) return null;
    const sub = task.subcategoryId ? categoryList.find((c) => c.id === task.subcategoryId) : undefined;
    return sub ? `${cat.name} › ${sub.name}` : cat.name;
  }

  const slaByTaskId = useMemo(() => {
    const map = new Map<string, TaskSla>();
    if (!slaAll || !firstCommentAt) return map;
    const now = new Date(nowTick);
    const projectById = new Map(projectList.map((p) => [p.id, p]));
    for (const t of taskList) {
      if (!t.projectId) continue;
      const r = computeTaskSla(t, projectById.get(t.projectId), slaAll, firstCommentAt[t.id] ?? null, now);
      if (r) map.set(t.id, r);
    }
    return map;
  }, [taskList, projectList, slaAll, firstCommentAt, nowTick]);

  function canManage(task: Task): boolean {
    return isSuperAdmin || (task.projectId !== null && administeredProjectIds.includes(task.projectId));
  }
  const canCreateAnywhere = isSuperAdmin || administeredProjectIds.length > 0;
  const closeSettings = () => setSettingsSection(null);

  // Phone Back button: every open window (and any view other than List) gets a
  // history entry, so Back closes the top one instead of leaving the app.
  const backDepth = [view !== "list", attentionOnly, modalOpen, !!settingsSection, mfaModalOpen, whatsNewOpen, globalSearchOpen, !!importPreview, !!pendingDuplicate].filter(Boolean).length;
  const closeTopRef = useRef(() => {});
  closeTopRef.current = () => {
    if (pendingDuplicate) setPendingDuplicate(null);
    else if (importPreview) setImportPreview(null);
    else if (globalSearchOpen) setGlobalSearchOpen(false);
    else if (whatsNewOpen) setWhatsNewOpen(false);
    else if (mfaModalOpen) setMfaModalOpen(false);
    else if (settingsSection) setSettingsSection(null);
    else if (modalOpen) setModalOpen(false);
    else if (attentionOnly) setAttentionOnly(false);
    else if (view !== "list") setView("list");
  };
  const pushedRef = useRef(0);
  const skipPopRef = useRef(0);
  useEffect(() => {
    if (backDepth > pushedRef.current) {
      for (let i = pushedRef.current; i < backDepth; i++) history.pushState({ idealBack: true }, "");
    } else if (backDepth < pushedRef.current) {
      // Closed with X / Cancel: drop the entries it left behind.
      skipPopRef.current++;
      history.go(backDepth - pushedRef.current);
    }
    pushedRef.current = backDepth;
  }, [backDepth]);
  useEffect(() => {
    const onPop = () => {
      if (skipPopRef.current > 0) { skipPopRef.current--; return; }
      pushedRef.current = Math.max(0, pushedRef.current - 1);
      closeTopRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Desktop: the search + filter row sticks under the header while scrolling.
  const headerRef = useRef<HTMLDivElement>(null);
  const [headerHeight, setHeaderHeight] = useState(0);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeaderHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [tasks, team, projects, contacts]);
  const workDays = useWorkDays();
  // Same visibility rules the ⋯ menu used for each screen.
  const settingsItems: SettingsItem[] = [
    ...(isSuperAdmin ? [{ id: "team", label: "Team", group: "People" } as const] : []),
    ...(canCreateAnywhere ? [{ id: "contacts", label: "Contacts", group: "People" } as const] : []),
    ...(isSuperAdmin ? [{ id: "projects", label: "Projects", group: "Work" } as const] : []),
    ...(isSuperAdmin ? [{ id: "categories", label: "Ticket Categories", group: "Work" } as const] : []),
    ...(isSuperAdmin ? [{ id: "lists", label: "Lists", group: "Work" } as const] : []),
    ...(isSuperAdmin ? [{ id: "checklists", label: "Checklist Templates", group: "Work" } as const] : []),
    { id: "calendar", label: "Work Calendar", group: "Work" } as const,
    ...(canCreateAnywhere ? [{ id: "onhold", label: "On hold", group: "Work" } as const] : []),
    ...(isSuperAdmin ? [{ id: "security", label: "Security Policy", group: "Security" } as const] : []),
    ...(isSuperAdmin ? [{ id: "mcp", label: "MCP access", group: "Security" } as const] : []),
    ...(isSuperAdmin ? [{ id: "audit", label: "Audit Log", group: "Security" } as const] : []),
    ...(canCreateAnywhere ? [{ id: "trash", label: "Trash", group: "Security" } as const] : []),
  ];
  const modalProjects = isSuperAdmin ? projectList : projectList.filter((p) => administeredProjectIds.includes(p.id));

  function getAssigneeDisplays(task: Task): AssigneeDisplay[] {
    const users: AssigneeDisplay[] = task.assigneeIds
      .map((id) => teamList.find((m) => m.id === id))
      .filter((m): m is TeamMember => !!m)
      .map((m) => ({ name: m.name, color: colorMap[m.id], active: m.active, kind: "user" }));
    const contactDisplays: AssigneeDisplay[] = task.contactAssigneeIds
      .map((id) => contactList.find((c) => c.id === id))
      .filter((c): c is Contact => !!c)
      .map((c) => ({ name: c.name, kind: "contact" }));
    return [...users, ...contactDisplays];
  }

  const today = todayStr();

  // Everything except the three view-toggles (hideDone, overdueOnly,
  // milestonesOnly) — those live on the stat cards themselves, so basing the
  // cards' own counts on them would make a card's number change depending on
  // whether it's toggled on. The stat cards reflect this; the toggles then
  // narrow it further for the actual task list below.
  const statsBase = useMemo(() => taskList.filter((t) => {
    if (filters.dueThisWeek && !isDueThisWeek(t)) return false;
    if (filters.assigneeIds.length > 0 && !t.assigneeIds.some((id) => filters.assigneeIds.includes(id))) return false;
    if (filters.priorities.length > 0 && !filters.priorities.includes(t.priority)) return false;
    if (filters.projectIds.length > 0 && !(t.projectId && filters.projectIds.includes(t.projectId))) return false;
    if (filters.types.length > 0 && !filters.types.includes(t.type)) return false;
    if (filters.categoryIds.length > 0 && !(t.categoryId && filters.categoryIds.includes(t.categoryId))) return false;
    if (filters.moduleIds.length > 0 && !splitModules(t.module).some((m) => filters.moduleIds.includes(m))) return false;
    if (filters.search) {
      const q = filters.search.trim().toLowerCase();
      const projectName = projectList.find((p) => p.id === t.projectId)?.name || "";
      if (
        !t.title.toLowerCase().includes(q) &&
        !projectName.toLowerCase().includes(q) &&
        !(t.module || "").toLowerCase().includes(q)
      ) return false;
    }
    return true;
  }), [taskList, filters, projectList]);

  // Counts are of actual work: a task with subtasks is left out and its
  // subtasks are counted instead (see countedTasks). Milestones are markers,
  // so that card still counts every milestone.
  const countedStats = countedTasks(statsBase, taskList);
  const stats = {
    total: countedStats.length,
    inProgress: countedStats.filter((t) => t.status === "INPROGRESS").length,
    overdue: countedStats.filter((t) => isOverdue(t, today, workDays)).length,
    done: countedStats.filter((t) => t.status === "DONE").length,
    milestones: statsBase.filter((t) => t.isMilestone).length,
  };

  const filteredTasks = useMemo(() => statsBase.filter((t) => {
    if (filters.statusIds.length > 0) {
      if (!filters.statusIds.includes(t.status)) return false;
    } else if (hideDone && t.status === "DONE") return false;
    if (filters.overdueOnly && !isOverdue(t, today, workDays)) return false;
    if (filters.dueToday && !(t.dueDate === today && t.status !== "DONE")) return false;
    if (filters.milestonesOnly && !t.isMilestone) return false;
    return true;
  }), [statsBase, filters.overdueOnly, filters.dueToday, filters.milestonesOnly, filters.statusIds, hideDone, today, workDays]);

  // Greeting strip: the signed-in person's own open work.
  const mine = countedTasks(taskList.filter((t) => t.assigneeIds.includes(userId) && t.status !== "DONE"), taskList);
  const myDay = {
    overdue: mine.filter((t) => isOverdue(t, today, workDays)).length,
    dueToday: mine.filter((t) => t.dueDate === today).length,
    inProgress: mine.filter((t) => t.status === "INPROGRESS").length,
  };
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const onlyMe = (f: Filters): Filters => ({ ...f, assigneeIds: [userId], statusIds: [], overdueOnly: false, dueToday: false, milestonesOnly: false });

  // Needs attention follows the same filters as the list (project, assignee, search…).
  const attention = needsAttention(filteredTasks, today, workDays);
  const attentionCount = attention.overdue.length + attention.dueSoonHighPriority.length;

  // Modules from Lists, plus hidden ones still used on a task so old tickets
  // can still be filtered.
  const moduleList = useMemo(() => {
    const used = new Set(taskList.flatMap((t) => splitModules(t.module)));
    return (listConfig?.modules ?? []).filter((m) => m.active || used.has(m.name)).map((m) => m.name);
  }, [taskList, listConfig]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(savedFiltersKey);
      if (raw) setSavedFilters(JSON.parse(raw));
    } catch {
      // ignore malformed/unavailable localStorage
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  function persistSavedFilters(next: { id: string; name: string; filters: Filters }[]) {
    setSavedFilters(next);
    try {
      window.localStorage.setItem(savedFiltersKey, JSON.stringify(next));
    } catch {
      // ignore — worst case the saved filter just doesn't persist
    }
  }

  function confirmSaveCurrentFilter() {
    if (!savingFilterName || !savingFilterName.trim()) return;
    persistSavedFilters([...savedFilters, { id: `${Date.now()}`, name: savingFilterName.trim(), filters }]);
    setSavingFilterName(null);
  }

  function deleteSavedFilter(id: string) {
    persistSavedFilters(savedFilters.filter((f) => f.id !== id));
  }

  function openNew() {
    const d = blankDraft();
    if (filters.projectIds.length === 1) {
      // Working inside one project (filtered to it) — start the new task there.
      d.projectId = filters.projectIds[0];
    } else if (!isSuperAdmin && administeredProjectIds.length > 0) {
      d.projectId = administeredProjectIds[0];
    }
    setDraft(d);
    setEditingCanFullyEdit(true);
    setFormError("");
    setModalOpen(true);
  }

  function openTaskById(taskId: string) {
    const task = taskList.find((t) => t.id === taskId);
    if (task) openEdit(task);
  }

  function openEdit(task: Task) {
    setDraft(draftFromTask(task));
    setEditingCanFullyEdit(canManage(task));
    setFormError("");
    setModalOpen(true);
  }

  // Quick shortcut from inside a task's own modal: opens a blank draft
  // already scoped to that task's project and parented under it, with a
  // suggested hierarchical code — same "New Task" form, just pre-filled.
  function addSubtask(parent: Task) {
    const d = blankDraft();
    d.projectId = parent.projectId ?? "";
    d.parentId = parent.id;
    // Starts with the main task's dates; narrow them as needed.
    d.startDate = parent.startDate ?? "";
    d.dueDate = parent.dueDate ?? "";
    d.durationDays = parent.durationDays !== null ? String(parent.durationDays) : "";
    if (parent.code) {
      d.code = `${parent.code}-${String(parent.childCodeSeq + 1).padStart(2, "0")}`;
    }
    setDraft(d);
    setEditingCanFullyEdit(true);
    setFormError("");
    setModalOpen(true);
  }

  async function saveDraft() {
    const fullEdit = draft.id ? editingCanFullyEdit : true;
    if (fullEdit && !draft.title.trim()) {
      setFormError("Title is required");
      return;
    }
    if (!draft.id) {
      if (!draft.description.trim()) return setFormError("Description is required");
      if (!draft.projectId) return setFormError("Project is required");
      if (draft.assignees.length === 0) return setFormError("At least one assignee is required");
      // Start + Duration is enough: Due is computed on save.
      const dueFromDuration = !draft.isMilestone && !!draft.startDate && !!draft.durationDays.trim();
      if (!draft.dueDate && !dueFromDuration) return setFormError(draft.isMilestone ? "Date is required" : "Due date or Duration is required");
      if (!draft.isMilestone && !draft.startDate) return setFormError("Start date is required");
    }
    if (fullEdit && isSuperAdmin && draft.projectId && draft.code.trim()) {
      const project = projectList.find((p) => p.id === draft.projectId);
      const prefix = `${project?.code ?? ""}-`;
      if (project?.code && !draft.code.trim().toUpperCase().startsWith(prefix.toUpperCase())) {
        setFormError(`Code must start with "${prefix}" for this project`);
        return;
      }
    }
    const ticketFields = {
      type: draft.type,
      impact: draft.impact || null,
      urgency: draft.urgency || null,
      categoryId: draft.categoryId || null,
      subcategoryId: draft.subcategoryId || null,
    };
    try {
      if (draft.id) {
        const payload = fullEdit
          ? {
              code: draft.code, title: draft.title, description: draft.description, module: draft.module,
              projectId: draft.projectId || null, assignees: draft.assignees,
              priority: draft.priority, status: draft.status, ...ticketFields,
              startDate: draft.startDate || null, dueDate: draft.dueDate || null,
              durationDays: draft.durationDays.trim() ? Number(draft.durationDays) : null,
              // Only sent when the task is actually Done and the field holds a
              // value — otherwise omitted so the server's own auto-set (on
              // completion) / auto-clear (on reopen) logic takes over.
              ...(draft.status === "DONE" && draft.completedAt ? { completedAt: draft.completedAt } : {}),
              ...(draft.status === "DONE" ? { closeReason: draft.closeReason } : {}),
              progress: draft.progress, isMilestone: draft.isMilestone, dependsOn: draft.dependsOn,
              recurrenceFreq: draft.recurrenceFreq || null, recurrenceEndDate: draft.recurrenceEndDate || null,
              tags: draft.tags, parentId: draft.parentId || null,
            }
          : { status: draft.status, progress: draft.progress, ...(draft.status === "DONE" ? { closeReason: draft.closeReason } : {}) };
        await api.updateTask(draft.id, payload);
      } else {
        await api.createTask({
          code: draft.code, title: draft.title, description: draft.description, module: draft.module,
          projectId: draft.projectId || null, assignees: draft.assignees,
          priority: draft.priority, status: draft.status, ...ticketFields,
          startDate: draft.startDate || null, dueDate: draft.dueDate || null,
          durationDays: draft.durationDays.trim() ? Number(draft.durationDays) : null,
          ...(draft.status === "DONE" && draft.completedAt ? { completedAt: draft.completedAt } : {}),
          ...(draft.status === "DONE" ? { closeReason: draft.closeReason } : {}),
          progress: draft.progress, isMilestone: draft.isMilestone, dependsOn: draft.dependsOn,
          recurrenceFreq: draft.recurrenceFreq || null, recurrenceEndDate: draft.recurrenceEndDate || null,
          tags: draft.tags, parentId: draft.parentId || null,
        });
      }
      await mutateTasks();
      setModalOpen(false);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Couldn't save task");
    }
  }

  async function deleteTask(id: string) {
    // A ticket with comments or logged hours is closed, not deleted; a Super Admin may override after confirming.
    let res = await fetch(`/api/tasks/${id}`, { method: "DELETE" });
    if (res.status === 409) {
      const body = await res.json().catch(() => ({}));
      if (!body.canForce) {
        showToast({ text: body.error ?? "This ticket has comments or logged time — close it as Done instead" });
        return;
      }
      const ok = window.confirm(`${body.error}\n\nAs a Super Admin you can still move it to Trash. Move it anyway?`);
      if (!ok) return;
      res = await fetch(`/api/tasks/${id}?force=1`, { method: "DELETE" });
    }
    if (!res.ok) {
      showToast({ text: "Couldn't move it to Trash — please try again" });
      return;
    }
    await mutateTasks();
    showToast({
      text: "Moved to Trash",
      onUndo: async () => { await fetch(`/api/tasks/${id}/restore`, { method: "POST" }); await mutateTasks(); },
    });
  }

  // Bottom-of-screen note after a status change or delete, with Undo for 5 seconds.
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showToast(t: Omit<ToastState, "id">) {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ ...t, id: Date.now() });
    toastTimer.current = setTimeout(() => setToast(null), 5000);
  }

  async function changeStatus(task: Task, next: Status) {
    const before = { status: task.status, progress: task.progress };
    await api.updateTask(task.id, { status: next, progress: next === "DONE" ? 100 : task.progress });
    await mutateTasks();
    showToast({
      text: `${task.code ?? task.title} moved to ${STATUSES.find((s) => s.id === next)?.label ?? next}`,
      done: next === "DONE",
      onUndo: async () => { await api.updateTask(task.id, before); await mutateTasks(); },
    });
  }

  // Duplicating always asks first, so a stray tap never creates a copy (and uses up a code number).
  function duplicateTask(id: string, projectId?: string) {
    setPendingDuplicate({ id, projectId });
  }
  async function confirmDuplicate() {
    if (!pendingDuplicate || duplicating) return;
    setDuplicating(true);
    try {
      await api.duplicateTask(pendingDuplicate.id, pendingDuplicate.projectId);
      await mutateTasks();
      setPendingDuplicate(null);
      setModalOpen(false);
    } finally {
      setDuplicating(false);
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds(new Set());
  }

  async function bulkPatch(patch: Record<string, unknown>) {
    await api.bulkUpdateTasks({ taskIds: Array.from(selectedIds), ...patch });
    await mutateTasks();
  }

  // On hold: parked tasks (and their subtasks) disappear everywhere until brought back.
  async function holdTasks(ids: string[]) {
    await api.holdTasks({ hold: true, taskIds: ids });
    await mutateTasks();
    showToast({
      text: ids.length === 1 ? "Put on hold — find it in Settings → On hold" : `${ids.length} tasks put on hold — find them in Settings → On hold`,
      onUndo: async () => { await api.holdTasks({ hold: false, taskIds: ids }); await mutateTasks(); },
    });
  }
  async function bulkHold() {
    await holdTasks(Array.from(selectedIds));
    exitSelectMode();
  }

  async function bulkDelete() {
    const result = await api.bulkDeleteTasks(Array.from(selectedIds));
    let kept = result.blocked.length;
    if (kept > 0 && result.canForce) {
      const ok = window.confirm(
        `${kept} of the selected ticket${kept === 1 ? " has" : "s have"} comments or logged hours, so ${kept === 1 ? "it was" : "they were"} kept. ` +
        "Normally these are closed as Done (e.g. Not applicable) instead.\n\nAs a Super Admin you can still move them to Trash. Move them anyway?",
      );
      if (ok) {
        await api.bulkDeleteTasks(result.blocked, true);
        kept = 0;
      }
    }
    await mutateTasks();
    exitSelectMode();
    if (kept > 0) {
      showToast({ text: `${kept} ticket${kept === 1 ? "" : "s"} kept: comments or logged hours — close as Done instead` });
    }
  }

  async function moveTask(task: Task, dir: 1 | -1) {
    const order: Status[] = STATUSES.map((s) => s.id);
    const idx = order.indexOf(task.status);
    const next = order[idx + dir];
    if (!next) return;
    await changeStatus(task, next);
  }

  async function moveTaskToStatus(taskId: string, statusId: Status) {
    const task = taskList.find((t) => t.id === taskId);
    if (!task || task.status === statusId) return;
    await changeStatus(task, statusId);
  }

  async function createContact(name: string, projectId?: string | null): Promise<Contact | null> {
    try {
      const res = await fetch("/api/contacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, projectId: projectId ?? null }),
      });
      if (!res.ok) return null;
      const contact: Contact = await res.json();
      await mutateContacts();
      return contact;
    } catch {
      return null;
    }
  }

  async function downloadTemplate() {
    const sampleRows = [
      { Code: "IDT-001", Title: "Kickoff meeting", Description: "Align on scope and timeline", Module: "", Tags: "onboarding", Comment: "", Project: "Fayendra", Assignee: "Eyad Badran", Type: "Task", Category: "", Subcategory: "", Priority: "High", Status: "To Do", "Start Date": "2026-08-02", Duration: 3, "Due Date": "", Progress: 0, Milestone: "No", "Depends On": "", "Parent Code": "" },
      { Code: "IDT-002", Title: "Go-live", Description: "", Module: "", Tags: "", Comment: "", Project: "Fayendra", Assignee: "", Type: "Task", Category: "", Subcategory: "", Priority: "High", Status: "To Do", "Start Date": "", Duration: "", "Due Date": "2026-09-15", Progress: 0, Milestone: "Yes", "Depends On": "IDT-001", "Parent Code": "" },
      { Code: "", Title: "Draft launch announcement", Description: "", Module: "", Tags: "", Comment: "", Project: "Fayendra", Assignee: "", Type: "Service Request", Category: "Configuration", Subcategory: "", Priority: "Medium", Status: "To Do", "Start Date": "2026-09-06", Duration: 5, "Due Date": "", Progress: 0, Milestone: "No", "Depends On": "", "Parent Code": "IDT-002" },
    ];
    const ExcelJS = (await import("exceljs")).default;
    const wbOut = new ExcelJS.Workbook();
    const ws = wbOut.addWorksheet("Tasks");
    const headers = Object.keys(sampleRows[0]);
    ws.columns = headers.map((h) => ({ header: h, key: h, width: h === "Description" ? 32 : 16 }));
    ws.addRows(sampleRows);
    ws.getRow(1).font = { bold: true };
    const blob = new Blob([await wbOut.xlsx.writeBuffer()], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "IDT-Desk-Template.xlsx";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  async function exportToExcel() {
    setExportBusy(true);
    try {
      const detail: Record<string, { comments: string; attachments: string; checklist: string }> = await api
        .fetchExportDetail(filteredTasks.map((t) => t.id))
        .catch(() => ({}));

      const rows = filteredTasks.map((t) => ({
        Code: t.code ?? "",
        Title: t.title,
        Description: t.description ?? "",
        Module: t.module ?? "",
        Tags: t.tags.join(", "),
        Project: projectList.find((p) => p.id === t.projectId)?.name ?? "",
        Assignees: getAssigneeDisplays(t).map((a) => a.name).join(", "),
        Type: TICKET_TYPES.find((x) => x.value === t.type)?.label ?? t.type,
        Impact: t.impact ? t.impact.charAt(0) + t.impact.slice(1).toLowerCase() : "",
        Urgency: t.urgency ? t.urgency.charAt(0) + t.urgency.slice(1).toLowerCase() : "",
        Priority: PRIORITIES.find((p) => p.id === t.priority)?.label ?? t.priority,
        Category: (t.categoryId && categoryList.find((c) => c.id === t.categoryId)?.name) || "",
        Subcategory: (t.subcategoryId && categoryList.find((c) => c.id === t.subcategoryId)?.name) || "",
        Status: STATUSES.find((s) => s.id === t.status)?.label ?? t.status,
        "Start Date": t.startDate ?? "",
        Duration: t.durationDays ?? "",
        "Due Date": t.dueDate ?? "",
        Progress: t.progress,
        Milestone: t.isMilestone ? "Yes" : "No",
        "Depends On": t.dependsOn
          .map((id) => taskList.find((dt) => dt.id === id))
          .filter((dt): dt is Task => !!dt)
          .map((dt) => dt.code || dt.title)
          .join(", "),
        "Parent Code": (t.parentId && taskList.find((pt) => pt.id === t.parentId)?.code) || "",
        Comments: detail[t.id]?.comments ?? "",
        Attachments: detail[t.id]?.attachments ?? "",
        Checklist: detail[t.id]?.checklist ?? "",
      }));
      await downloadExcelRows(rows);
    } finally {
      setExportBusy(false);
    }
  }

  // Uses exceljs (not the xlsx package used elsewhere in this file) because
  // multi-line cells — comments and checklist items, one per line within a
  // single cell — need "wrap text" formatting to actually display as
  // multiple lines. The xlsx package here can't write cell styles at all
  // (verified: styles are silently dropped on write), so this export is the
  // one place that needs a styling-capable writer.
  async function downloadExcelRows(rows: Record<string, string | number>[]) {
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Tasks");
    if (rows.length === 0) return;

    const headers = Object.keys(rows[0]);
    sheet.columns = headers.map((h) => ({ header: h, key: h, width: h === "Description" || h === "Comments" || h === "Checklist" ? 40 : 16 }));
    sheet.addRows(rows);

    const wrapColumns = ["Description", "Comments", "Checklist"];
    for (const col of wrapColumns) {
      if (headers.includes(col)) {
        sheet.getColumn(col).alignment = { wrapText: true, vertical: "top" };
      }
    }
    sheet.getRow(1).font = { bold: true };

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `IDT-Desk-Export-${todayStr()}.xlsx`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError("");
    try {
      const rows = await readSpreadsheetRows(file);
      const res = await fetch("/api/import/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows }),
      });
      if (!res.ok) throw new Error("bad response");
      const preview: ImportPreview = await res.json();
      setImportPreview(preview);
    } catch (err) {
      setImportError(err instanceof Error && err.message.startsWith("Unsupported") ? err.message : "Couldn't read this file — please use the downloaded template format.");
    }
    e.target.value = "";
  }

  async function confirmImport(fallbackProjectId: string | null) {
    if (!importPreview) return;
    setImportSubmitting(true);
    try {
      // Rows whose Project column was blank get assigned to the fallback the
      // user picked in the preview modal — a nullable choice, so "keep them
      // without a project" is still allowed explicitly.
      const tasksToAdd = fallbackProjectId
        ? importPreview.tasksToAdd.map((t) =>
            !t.projectId && !t.newProjectName ? { ...t, projectId: fallbackProjectId } : t,
          )
        : importPreview.tasksToAdd;
      const res = await fetch("/api/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tasksToAdd, newProjectNames: importPreview.newProjectNames }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Import failed");
      }
      await Promise.all([mutateTasks(), mutateProjects()]);
      setImportPreview(null);
    } catch (e) {
      setImportError(e instanceof Error ? e.message : "Import failed — please try again.");
    } finally {
      setImportSubmitting(false);
    }
  }

  const sortedBoard = (statusId: Status) => sortTasks(
    filteredTasks.filter((t) => t.status === statusId && !(hideSubtasksInBoard && t.parentId)),
    sortBy, teamList, sortDir
  );
  const sortedList = sortTasks(filteredTasks, sortBy, teamList, sortDir);
  const sortedGantt = sortTasks(filteredTasks, sortBy, teamList, sortDir);

  function renderTaskListRow({ task, depth, hasChildren, doneChildCount, totalChildCount }: TaskTreeRow) {
    return (
      <TaskListRow
        key={task.id}
        task={task}
        assignees={getAssigneeDisplays(task)}
        project={projectList.find((p) => p.id === task.projectId)}
        projectColour={projectColourOf(projectList, task.projectId)}
        allTasks={taskList}
        canManage={canManage(task)}
        onEdit={openEdit}
        onDelete={deleteTask}
        onDuplicate={duplicateTask}
        onChangeStatus={(t, status) => moveTaskToStatus(t.id, status)}
        selectMode={selectMode}
        selected={selectedIds.has(task.id)}
        onToggleSelect={toggleSelect}
        depth={depth}
        hasChildren={hasChildren}
        collapsed={collapsedParentIds.has(task.id)}
        onToggleCollapse={toggleCollapse}
        doneChildCount={doneChildCount}
        totalChildCount={totalChildCount}
        density={density}
        dependencyWarning={describeDependencyWarning(task.id, taskList, dependencyWarnings)}
        sla={slaByTaskId.get(task.id) ?? null}
        categoryName={categoryLabel(task)}
      />
    );
  }

  // "Show N more" pagination is per group, counted in units (a root task +
  // its whole subtree) rather than rows, so a page break never splits a
  // parent from its own subtasks.
  function renderGroupUnits(units: TaskTreeRow[][], groupKey: string) {
    const visible = groupVisibleCounts[groupKey] ?? GROUP_PAGE_SIZE;
    const shown = units.slice(0, visible);
    const remaining = units.length - shown.length;
    return (
      <>
        {shown.flat().map((row) => renderTaskListRow(row))}
        {remaining > 0 && (
          <button
            onClick={() => setGroupVisibleCounts((prev) => ({ ...prev, [groupKey]: visible + GROUP_PAGE_SIZE }))}
            className="w-full text-center text-[11.5px] text-brand-dark py-1.5 border border-dashed border-brand-border rounded-lg mt-1 mb-2"
          >
            Show {Math.min(GROUP_PAGE_SIZE, remaining)} more
          </button>
        )}
      </>
    );
  }

  // The very first top-level group defaults open; every other group
  // defaults closed. `collapsedGroupKeys` only tracks deviations from that
  // per-group default.
  function renderGroupNode(node: GroupNode, groupDepth: number, indexInSiblings: number) {
    const isFlat = node.key === "__flat__";
    const defaultCollapsed = !(groupDepth === 0 && indexInSiblings === 0);
    const collapsed = !isFlat && (collapsedGroupKeys.has(node.key) ? !defaultCollapsed : defaultCollapsed);
    return (
      <div key={node.key} style={{ marginLeft: groupDepth * 16 }}>
        {!isFlat && (
          <div
            onClick={() => toggleGroupCollapse(node.key)}
            className="flex items-center gap-1.5 py-1.5 px-1 cursor-pointer font-semibold text-[12.5px] text-brand-text border-b border-brand-border"
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            <span>{node.label}</span>
            <span className="text-brand-sub text-[11px] font-normal">{countGroupUnits(node)}</span>
          </div>
        )}
        {!collapsed && (
          node.children
            ? node.children.map((child, i) => renderGroupNode(child, groupDepth + 1, i))
            : renderGroupUnits(node.units, node.key)
        )}
      </div>
    );
  }

  if (!tasks || !team || !projects || !contacts) {
    return (
      <div className="min-h-screen bg-brand-bg flex items-center justify-center">
        <Loader2 className="animate-spin text-brand-dark" size={28} />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-brand-bg">
      <div ref={headerRef} className="bg-brand-dark px-3 sm:px-4 py-2 sm:py-3 sticky top-0 z-30">
        <div className="flex items-center justify-between flex-wrap gap-2 sm:gap-3">
          <div className="flex items-center gap-2.5">
            <div className="relative w-[30px] h-[30px]">
              <div className="absolute top-0 left-0 w-5 h-5 rounded-md bg-white" />
              <div className="absolute bottom-0 right-0 w-5 h-5 rounded-md bg-brand-light" />
            </div>
            <div>
              <div className="text-white font-bold text-[14px] sm:text-[15px] leading-tight">IDT Desk</div>
              <div className="hidden sm:block text-[#CFE3D8] text-[11px]">Team Task Manager</div>
            </div>
          </div>

          <div className="flex items-center gap-1 sm:gap-2 flex-wrap">
            <div className="flex rounded-lg p-0.5" style={{ background: "rgba(255,255,255,0.12)" }}>
              <button
                onClick={() => setView("board")}
                title="Board"
                className="flex items-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-md text-xs font-semibold"
                style={{ background: view === "board" ? "#fff" : "transparent", color: view === "board" ? "#0A5A46" : "#fff" }}
              >
                <LayoutGrid size={13} /> <span className="hidden sm:inline">Board</span>
              </button>
              <button
                onClick={() => setView("list")}
                title="List"
                className="flex items-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-md text-xs font-semibold"
                style={{ background: view === "list" ? "#fff" : "transparent", color: view === "list" ? "#0A5A46" : "#fff" }}
              >
                <ListIcon size={13} /> <span className="hidden sm:inline">List</span>
              </button>
              <button
                onClick={() => setView("timeline")}
                title="Timeline"
                className="flex items-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-md text-xs font-semibold"
                style={{ background: view === "timeline" ? "#fff" : "transparent", color: view === "timeline" ? "#0A5A46" : "#fff" }}
              >
                <CalendarDays size={13} /> <span className="hidden sm:inline">Timeline</span>
              </button>
              <button
                onClick={() => setView("reports")}
                title="Reports"
                className="flex items-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-md text-xs font-semibold"
                style={{ background: view === "reports" ? "#fff" : "transparent", color: view === "reports" ? "#0A5A46" : "#fff" }}
              >
                <BarChart3 size={13} /> <span className="hidden sm:inline">Reports</span>
              </button>
              <button
                onClick={() => setView("personal")}
                title="My Tasks"
                className="flex items-center gap-1 px-1.5 sm:px-2.5 py-1.5 rounded-md text-xs font-semibold"
                style={{ background: view === "personal" ? "#fff" : "transparent", color: view === "personal" ? "#0A5A46" : "#fff" }}
              >
                <Lock size={13} /> <span className="hidden sm:inline">My Tasks</span>
              </button>
            </div>
            <button
              onClick={() => setGlobalSearchOpen(true)}
              title="Search"
              className="p-1.5 sm:p-2 rounded-lg text-white"
              style={{ background: "rgba(255,255,255,0.12)" }}
            >
              <Search size={15} />
            </button>
            <PushAutoSubscribe />
            <IdleTimeoutWatcher idleMinutes={idleTimeoutMinutes} />
            <NotificationBell onOpenTask={openTaskById} />
            <div className="relative">
              <button
                onClick={() => setAdminMenuOpen((v) => !v)}
                title="More"
                className="flex items-center gap-1 p-1.5 sm:p-2 rounded-lg text-white"
                style={{ background: adminMenuOpen ? "#fff" : "rgba(255,255,255,0.12)", color: adminMenuOpen ? "#0A5A46" : "#fff" }}
              >
                <MoreHorizontal size={15} />
              </button>
              {adminMenuOpen && (
                <div className="absolute right-0 top-[calc(100%+4px)] z-20 w-[190px] rounded-lg bg-white border border-brand-border shadow-lg p-1">
                  <a
                    href="/guide.html"
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setAdminMenuOpen(false)}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left"
                  >
                    <BookOpen size={14} /> User Guide
                  </a>
                  <button
                    onClick={() => { setWhatsNewOpen(true); setAdminMenuOpen(false); }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left"
                  >
                    <Sparkles size={14} /> What&apos;s New
                  </button>
                  <div className="my-1 border-t border-brand-border" />
                  <button
                    onClick={() => { setSettingsSection(settingsItems[0].id); setAdminMenuOpen(false); }}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs font-semibold text-brand-dark hover:bg-brand-bg text-left"
                  >
                    <Settings size={14} /> Settings
                  </button>
                    {isSuperAdmin && (
                      <>
                        <div className="my-1 border-t border-brand-border" />
                        <button
                          onClick={() => { setAdminMenuOpen(false); exportToExcel(); }}
                          disabled={exportBusy}
                          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left disabled:opacity-60"
                        >
                          {exportBusy ? <Loader2 size={14} className="animate-spin" /> : <FileDown size={14} />} Export to Excel
                        </button>
                        <button
                          onClick={() => { downloadTemplate(); setAdminMenuOpen(false); }}
                          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left"
                        >
                          <Download size={14} /> Download Excel Template
                        </button>
                        <button
                          onClick={() => { fileInputRef.current?.click(); setAdminMenuOpen(false); }}
                          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left"
                        >
                          <Upload size={14} /> Import from Excel
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            {isSuperAdmin && (
              <input ref={fileInputRef} type="file" accept=".xlsx,.csv" onChange={handleFile} className="hidden" />
            )}
            {canCreateAnywhere && (
              <button
                onClick={openNew}
                title="New Task"
                className="flex items-center gap-1 px-2 sm:px-3 py-1.5 rounded-lg text-xs font-bold bg-brand-light text-brand-dark"
              >
                <Plus size={14} /> <span className="hidden sm:inline">New Task</span>
              </button>
            )}
            {/* Account menu: the user's initials open their name, two-factor and Log out. */}
            <div className="relative">
              <button
                onClick={() => setAccountMenuOpen((v) => !v)}
                title={userName}
                className="w-7 h-7 sm:w-8 sm:h-8 rounded-full flex items-center justify-center text-[11px] sm:text-[12px] font-extrabold border-2 border-white"
                style={{ background: "#82B478", color: "#0A3F31" }}
              >
                {initials(userName || userEmail || "?")}
              </button>
              {accountMenuOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setAccountMenuOpen(false)} />
                  <div className="absolute right-0 top-[calc(100%+4px)] z-20 w-[220px] rounded-lg bg-white border border-brand-border shadow-lg p-1">
                    <div className="px-2 py-1.5 border-b border-brand-border mb-1">
                      <div className="text-xs font-bold text-brand-text truncate">{userName}</div>
                      <div className="text-[11px] text-brand-sub truncate">{userEmail}</div>
                    </div>
                    <button
                      onClick={() => { setMfaModalOpen(true); setAccountMenuOpen(false); }}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left"
                    >
                      <Shield size={14} /> Two-factor (MFA)
                    </button>
                    <button
                      onClick={() => signOut({ callbackUrl: "/login" })}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-brand-text hover:bg-brand-bg text-left"
                    >
                      <LogOut size={14} /> Log out
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {importError && (
        <div className="px-4 py-1.5 text-xs text-center" style={{ background: "#FBE7E5", color: "#9A3530" }}>
          {importError}
        </div>
      )}

      <div className="px-3 sm:px-4 py-2 sm:py-3">
        <PushPermissionBanner />
        {view === "reports" ? (
          <ReportsView tasks={taskList} projects={projectList} team={teamList} categories={categoryList} isSuperAdmin={isSuperAdmin} currentUserId={userId} onOpenTask={openTaskById} />
        ) : view === "personal" ? (
          <PersonalTasksView currentUserId={userId} />
        ) : (
        <>
        <div className="flex flex-wrap items-center gap-2 mb-2 sm:mb-3 bg-white border border-brand-border rounded-xl px-3 sm:px-4 py-2">
          <span className="font-bold text-[14px] text-brand-text mr-1">{greeting}, {(userName || "").split(" ")[0]}</span>
          {myDay.overdue + myDay.dueToday + myDay.inProgress === 0 ? (
            <span className="text-[12.5px] text-brand-sub">You&apos;re all caught up</span>
          ) : (
            <>
              {myDay.overdue > 0 && (
                <button onClick={() => setFilters((f) => ({ ...onlyMe(f), overdueOnly: true }))} className="rounded-full px-3 py-1 text-[12px] font-semibold" style={{ background: "#FBE7E5", color: "#9A3530" }}>
                  {myDay.overdue} overdue
                </button>
              )}
              {myDay.dueToday > 0 && (
                <button onClick={() => setFilters((f) => ({ ...onlyMe(f), dueToday: true }))} className="rounded-full px-3 py-1 text-[12px] font-semibold" style={{ background: "#FDF3E6", color: "#8A5A1A", outline: filters.dueToday ? "2px solid #8A5A1A" : undefined }}>
                  {myDay.dueToday} due today
                </button>
              )}
              {myDay.inProgress > 0 && (
                <button onClick={() => setFilters((f) => ({ ...onlyMe(f), statusIds: ["INPROGRESS"] }))} className="rounded-full px-3 py-1 text-[12px] font-semibold" style={{ background: "#E8F2EE", color: "#0A5A46" }}>
                  {myDay.inProgress} in progress
                </button>
              )}
            </>
          )}
          <span className="ml-auto text-[11.5px] text-brand-sub hidden sm:inline">{new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short" })}</span>
        </div>
        {/* Phones skip the count cards — the greeting strip above already shows your own numbers. */}
        <div className="hidden sm:flex sm:flex-wrap gap-1.5 mb-2 sm:mb-3">
          <StatCard compact
            label="Total" value={stats.total} color="#0A5A46"
            onClick={() => setFilters((f) => ({ ...f, statusIds: [], overdueOnly: false, dueToday: false, milestonesOnly: false }))}
          />
          <StatCard compact
            label="In Progress" value={stats.inProgress} color="#82B478"
            active={filters.statusIds.length === 1 && filters.statusIds[0] === "INPROGRESS"}
            onClick={() => setFilters((f) => ({ ...f, statusIds: f.statusIds.length === 1 && f.statusIds[0] === "INPROGRESS" ? [] : ["INPROGRESS"] }))}
          />
          <StatCard compact
            label="Overdue" value={stats.overdue} color="#C4443D"
            active={filters.overdueOnly}
            onClick={() => setFilters((f) => ({ ...f, overdueOnly: !f.overdueOnly }))}
          />
          <StatCard compact
            label="Done" value={stats.done} color="#0A5A46"
            active={filters.statusIds.length === 1 && filters.statusIds[0] === "DONE"}
            onClick={() => setFilters((f) => ({ ...f, statusIds: f.statusIds.length === 1 && f.statusIds[0] === "DONE" ? [] : ["DONE"] }))}
          />
          <StatCard compact
            label="Milestones" value={stats.milestones} color="#7A5C9E"
            active={filters.milestonesOnly}
            onClick={() => setFilters((f) => ({ ...f, milestonesOnly: !f.milestonesOnly }))}
          />
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 mb-3 sm:mb-2 sm:py-2 flex-wrap sm:sticky z-20 bg-brand-bg" style={{ top: headerHeight }}>
          <div className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 bg-white border border-brand-border flex-1 min-w-[140px] sm:flex-none">
            <Search size={14} className="text-brand-sub" />
            <input
              value={filters.search}
              onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
              placeholder="Search..."
              className="outline-none text-[12.5px] w-full sm:w-[110px]"
            />
          </div>
          <button
            onClick={() => setMobileFiltersOpen((v) => !v)}
            className="flex sm:hidden items-center gap-1 rounded-lg px-2 py-1.5 text-xs border"
            style={{
              background: mobileFiltersOpen ? "#0A5A46" : "#fff",
              color: mobileFiltersOpen ? "#fff" : "#5B6B64",
              borderColor: mobileFiltersOpen ? "#0A5A46" : "#E1E7E4",
            }}
          >
            <SlidersHorizontal size={13} /> Filters
          </button>
          <div className={`${mobileFiltersOpen ? "flex flex-wrap gap-1.5 w-full" : "hidden"} sm:contents`}>
          <MultiSelectFilter
            allLabel="All Assignees" pluralNoun="people"
            options={teamList.map((m) => ({ value: m.id, label: m.name + (!m.active ? " (Inactive)" : "") }))}
            selected={filters.assigneeIds}
            onChange={(v) => setFilters((f) => ({ ...f, assigneeIds: v }))}
          />
          <MultiSelectFilter
            allLabel="All Projects" pluralNoun="projects" width={260}
            options={projectList.map((p) => ({ value: p.id, label: p.name, color: projectColourOf(projectList, p.id) }))}
            selected={filters.projectIds}
            onChange={(v) => setFilters((f) => ({ ...f, projectIds: v }))}
          />
          <MultiSelectFilter
            allLabel="All Statuses" pluralNoun="statuses"
            options={STATUSES.map((st) => ({ value: st.id, label: st.label, color: st.color }))}
            selected={filters.statusIds}
            onChange={(v) => setFilters((f) => ({ ...f, statusIds: v }))}
          />
          {view === "list" && (
            <button
              onClick={() => setAttentionOnly((v) => !v)}
              title="Overdue tasks, and Critical/High tasks due within 3 days"
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs border"
              style={{
                background: attentionOnly ? "#C4443D" : "#fff",
                color: attentionOnly ? "#fff" : "#9A3530",
                borderColor: "#C4443D",
              }}
            >
              <AlertTriangle size={13} /> Needs attention
              {attentionCount > 0 && (
                <span className="rounded-full text-[10px] px-1.5 leading-[16px]" style={{ background: attentionOnly ? "#fff" : "#C4443D", color: attentionOnly ? "#C4443D" : "#fff" }}>{attentionCount}</span>
              )}
            </button>
          )}
          <div className="relative" ref={moreFiltersRef}>
            <button
              onClick={() => setMoreFiltersOpen((v) => !v)}
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs bg-white border text-brand-text"
              style={{ borderColor: moreFilterCount(filters) ? "#0A5A46" : "#E1E7E4" }}
            >
              <SlidersHorizontal size={13} /> More filters
              {moreFilterCount(filters) > 0 && <span className="rounded-full bg-brand-dark text-white text-[10px] px-1.5 leading-[16px]">{moreFilterCount(filters)}</span>}
            </button>
            {moreFiltersOpen && (
              <div className="absolute left-0 top-[calc(100%+4px)] z-30 flex flex-wrap gap-1.5 w-[300px] rounded-lg bg-white border border-brand-border shadow-lg p-2">
                <MultiSelectFilter
                  allLabel="All Priorities" pluralNoun="priorities"
                  options={PRIORITIES.map((p) => ({ value: p.id, label: p.label, color: p.color }))}
                  selected={filters.priorities}
                  onChange={(v) => setFilters((f) => ({ ...f, priorities: v }))}
                />
                <MultiSelectFilter
                  allLabel="All Types" pluralNoun="types"
                  options={TICKET_TYPES.map((t) => ({ value: t.value, label: t.label, color: t.color }))}
                  selected={filters.types}
                  onChange={(v) => setFilters((f) => ({ ...f, types: v }))}
                />
                {categoryList.some((c) => !c.parentId) && (
                  <MultiSelectFilter
                    allLabel="All Categories" pluralNoun="categories" width={240}
                    options={categoryList.filter((c) => !c.parentId).map((c) => ({ value: c.id, label: c.name }))}
                    selected={filters.categoryIds}
                    onChange={(v) => setFilters((f) => ({ ...f, categoryIds: v }))}
                  />
                )}
                <MultiSelectFilter
                  allLabel="All Modules" pluralNoun="modules"
                  options={moduleList.map((m) => ({ value: m, label: m }))}
                  selected={filters.moduleIds}
                  onChange={(v) => setFilters((f) => ({ ...f, moduleIds: v }))}
                />
              </div>
            )}
          </div>
          <button
            onClick={() => setHideDone(!hideDone)}
            title="Hide Done tasks everywhere"
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs border"
            style={{
              background: hideDone ? "#0A5A46" : "#fff",
              color: hideDone ? "#fff" : "#5B6B64",
              borderColor: hideDone ? "#0A5A46" : "#E1E7E4",
            }}
          >
            Hide Done
          </button>
          <button
            onClick={() => setFilters((f) => ({ ...f, dueThisWeek: !f.dueThisWeek }))}
            title="Show only tasks due within the next 7 days"
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs border"
            style={{
              background: filters.dueThisWeek ? "#0A5A46" : "#fff",
              color: filters.dueThisWeek ? "#fff" : "#5B6B64",
              borderColor: filters.dueThisWeek ? "#0A5A46" : "#E1E7E4",
            }}
          >
            Due this week
          </button>
          {selectMode && (
            <button
              onClick={exitSelectMode}
              title="Exit select mode"
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs border"
              style={{ background: "#0A5A46", color: "#fff", borderColor: "#0A5A46" }}
            >
              <ListChecks size={13} /> Done selecting
            </button>
          )}
          <div className="flex items-center gap-1.5 sm:ml-auto">
          {/* Sort stays visible on its own — it's used every day, so it isn't tucked inside View. */}
          <label
            className="flex items-center gap-1 rounded-lg pl-2 pr-1 py-1 text-xs bg-white border border-brand-border text-brand-sub"
            title="Sort the tasks"
          >
            <ArrowUpDown size={13} /> Sort:
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortBy)}
              className="bg-transparent text-xs font-medium text-brand-text outline-none cursor-pointer"
            >
              <option value="dueDate">Due Date</option>
              <option value="code">Code</option>
              <option value="priority">Priority</option>
              <option value="assignee">Assignee</option>
              <option value="created">Newest</option>
            </select>
            {/* Flips the order of whichever option is picked. */}
            <button
              type="button"
              onClick={(e) => { e.preventDefault(); setSortDir((d) => (d === "asc" ? "desc" : "asc")); }}
              title={sortDir === "asc" ? "Usual order — click to reverse" : "Reversed — click for the usual order"}
              aria-label={sortDir === "asc" ? "Reverse the order" : "Back to the usual order"}
              className={`ml-0.5 rounded px-1 text-[13px] leading-none font-bold ${sortDir === "desc" ? "bg-brand-dark text-white" : "text-brand-dark hover:bg-brand-bg"}`}
            >
              {sortDir === "asc" ? "↑" : "↓"}
            </button>
          </label>
          {/* View: how the tasks are shown — group, row size, multi-select. */}
          <div className="relative">
            <button
              onClick={() => setViewMenuOpen((v) => !v)}
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs bg-white border border-brand-border text-brand-text"
              style={viewMenuOpen ? { borderColor: "#0A5A46", color: "#0A5A46" } : undefined}
            >
              <LayoutList size={13} /> View
            </button>
            {viewMenuOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setViewMenuOpen(false)} />
                <div className="absolute left-0 sm:left-auto sm:right-0 top-[calc(100%+4px)] z-20 w-[240px] rounded-lg bg-white border border-brand-border shadow-lg p-2.5 flex flex-col gap-3">
                  {view === "list" && (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-semibold text-brand-sub">Group by</span>
                      {groupByLevels.length === 0 && <span className="text-[11px] text-brand-sub">No grouping</span>}
                  <div className="flex flex-col gap-1.5">
                        {groupByLevels.map((lv, i) => {
                          const available = (Object.keys(GROUP_FIELD_LABELS) as GroupField[]).filter((f) => f === lv || !groupByLevels.includes(f));
                          return (
                            <div key={i} className="flex items-center gap-1.5">
                              <span className="text-[10px] text-brand-sub w-3">{i + 1}</span>
                              <select
                                value={lv}
                                onChange={(e) => {
                                  const next = [...groupByLevels];
                                  next[i] = e.target.value as GroupField;
                                  setGroupByLevels(next);
                                }}
                                className="flex-1 rounded-lg border border-brand-border px-1.5 py-1 text-xs outline-none"
                              >
                                {available.map((f) => <option key={f} value={f}>{GROUP_FIELD_LABELS[f]}</option>)}
                              </select>
                              <button
                                onClick={() => setGroupByLevels(groupByLevels.filter((_, idx) => idx !== i))}
                                className="p-0.5 text-brand-sub hover:text-brand-text"
                              >
                                <X size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                      {groupByLevels.length < 4 && (
                        <button
                          onClick={() => {
                            const remaining = (Object.keys(GROUP_FIELD_LABELS) as GroupField[]).filter((f) => !groupByLevels.includes(f));
                            if (remaining.length > 0) setGroupByLevels([...groupByLevels, remaining[0]]);
                          }}
                          className="text-[11px] text-brand-dark underline mt-1.5"
                        >
                          + Add level
                        </button>
                      )}
                      {groupByLevels.length > 0 && (
                        <button
                          onClick={() => setGroupByLevels([])}
                          className="text-[11px] text-brand-sub underline mt-1.5 ml-3"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  )}
                  {view === "list" && (
                    <label className="flex items-center gap-2 text-xs text-brand-text cursor-pointer">
                      <input
                        type="checkbox"
                        checked={density === "compact"}
                        onChange={() => setDensity((d) => (d === "comfortable" ? "compact" : "comfortable"))}
                      />
                      Compact rows
                    </label>
                  )}
                  {(view === "list" || view === "board") && !selectMode && (
                    <button
                      onClick={() => { setSelectMode(true); setViewMenuOpen(false); }}
                      className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs border border-brand-border text-brand-text"
                    >
                      <ListChecks size={13} /> Select several tasks
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
          {view === "board" && (
            <button
              onClick={() => setHideSubtasksInBoard((v) => !v)}
              title="Subtasks still count toward their parent's progress — this just hides their own cards"
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs border"
              style={{
                background: hideSubtasksInBoard ? "#0A5A46" : "#fff",
                color: hideSubtasksInBoard ? "#fff" : "#5B6B64",
                borderColor: hideSubtasksInBoard ? "#0A5A46" : "#E1E7E4",
              }}
            >
              Hide subtasks
            </button>
          )}
          <button
            onClick={() => setSavingFilterName("")}
            title="Save current filter combination"
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs bg-white border border-brand-border text-brand-sub"
          >
            <Bookmark size={13} /> Save
          </button>
          </div>
          </div>
        </div>

        {savingFilterName !== null && (
          <div className="flex items-center gap-1.5 mb-3">
            <input
              autoFocus
              value={savingFilterName}
              onChange={(e) => setSavingFilterName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") confirmSaveCurrentFilter(); if (e.key === "Escape") setSavingFilterName(null); }}
              placeholder="Name this filter…"
              className="rounded-lg px-2.5 py-1.5 text-xs bg-white border border-brand-border w-[160px]"
            />
            <button onClick={confirmSaveCurrentFilter} className="rounded-lg px-2.5 py-1.5 text-xs font-semibold bg-brand-dark text-white">
              Save
            </button>
            <button onClick={() => setSavingFilterName(null)} className="text-xs text-brand-sub px-1">
              Cancel
            </button>
          </div>
        )}

        {savedFilters.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap mb-3">
            {savedFilters.map((sf) => (
              <div key={sf.id} className="flex items-center gap-1 rounded-full pl-2.5 pr-1 py-1 bg-white border border-brand-border">
                <button onClick={() => setFilters(normalizeSavedFilters(sf.filters as unknown as Record<string, unknown>))} className="text-[11.5px] font-medium text-brand-text">
                  {sf.name}
                </button>
                <button onClick={() => deleteSavedFilter(sf.id)} className="p-0.5 rounded-full hover:bg-gray-100 text-brand-sub">
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}

        {selectMode && (
          <BulkActionBar
            selectedCount={selectedIds.size}
            totalVisible={filteredTasks.length}
            canManageAny={canCreateAnywhere}
            team={teamList}
            contacts={contactList}
            projects={modalProjects}
            categories={categoryList}
            onClear={() => setSelectedIds(new Set())}
            onSelectAll={() => setSelectedIds(new Set(filteredTasks.map((t) => t.id)))}
            onBulkUpdate={bulkPatch}
            onDelete={bulkDelete}
            onHold={bulkHold}
          />
        )}

        {view === "board" && (
          <div className="flex gap-3 overflow-x-auto pb-2">
            {STATUSES.map((status) => {
              const colTasks = sortedBoard(status.id);
              return (
                <div
                  key={status.id}
                  style={{ minWidth: 250, width: 250, flexShrink: 0 }}
                  onDragOver={(e) => { if (draggedTaskId) e.preventDefault(); }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (draggedTaskId) moveTaskToStatus(draggedTaskId, status.id);
                    setDraggedTaskId(null);
                  }}
                >
                  <div className="flex items-center gap-2 mb-2 px-1">
                    <span className="w-2 h-2 rounded-full" style={{ background: status.color }} />
                    <span className="font-bold text-[12.5px] text-brand-text">{status.label}</span>
                    <span className="text-brand-sub text-[11.5px]">({countedTasks(colTasks, taskList).length})</span>
                  </div>
                  <div style={{ minHeight: 40 }}>
                    {colTasks.length === 0 && (
                      <div className="text-center text-[12px] py-[18px] rounded-[10px] border border-dashed border-brand-border" style={{ color: "#B7C0BB" }}>
                        No tasks
                      </div>
                    )}
                    {colTasks.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        assignees={getAssigneeDisplays(task)}
                        project={projectList.find((p) => p.id === task.projectId)}
                        projectColour={projectColourOf(projectList, task.projectId)}
                        allTasks={taskList}
                        canManage={canManage(task)}
                        onEdit={openEdit}
                        onDelete={deleteTask}
                        onDuplicate={duplicateTask}
                        onMove={moveTask}
                        selectMode={selectMode}
                        selected={selectedIds.has(task.id)}
                        onToggleSelect={toggleSelect}
                        draggable={!selectMode}
                        onDragStart={setDraggedTaskId}
                        dependencyWarning={describeDependencyWarning(task.id, taskList, dependencyWarnings)}
                        sla={slaByTaskId.get(task.id) ?? null}
                        categoryName={categoryLabel(task)}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {view === "list" && attentionOnly && (
          <NeedsAttentionView
            tasks={filteredTasks}
            projectList={projectList}
            allTasks={taskList}
            canManage={canManage}
            getAssigneeDisplays={getAssigneeDisplays}
            onEdit={openEdit}
            onDelete={deleteTask}
            onDuplicate={duplicateTask}
            onChangeStatus={(t, status) => moveTaskToStatus(t.id, status)}
          />
        )}

        {view === "list" && !attentionOnly && (
          <div>
            {sortedList.length === 0 && (
              <EmptyState title="Nothing matches these filters" hint="Try clearing a filter or the search." />
            )}
            {groupTaskRows(toTreeRows(sortedList, collapsedParentIds), groupByLevels, { projectList, teamList })
              .map((node, i) => renderGroupNode(node, 0, i))}
          </div>
        )}

        {view === "timeline" && <GanttView tasks={sortedGantt} onEditTask={openEdit} assigneeLabel={(t) => getAssigneeDisplays(t).map((a) => initials(a.name)).join(", ")} />}
        </>
        )}
      </div>

      <div className="px-3 sm:px-4 py-2 sm:py-4 text-[10px] sm:text-[11px] text-brand-sub text-center">
        © {new Date().getFullYear()} IDEAL for Digital Transformation (ايدل للتحول الرقمي). All rights reserved.
      </div>

      {modalOpen && (
        <TaskModal
          draft={draft}
          setDraft={setDraft}
          onClose={() => setModalOpen(false)}
          onSave={saveDraft}
          error={formError}
          team={teamList}
          projects={modalProjects}
          contacts={contactList}
          allTasks={taskList}
          canFullyEdit={editingCanFullyEdit}
          isSuperAdmin={isSuperAdmin}
          currentUserId={userId}
          onCreateContact={createContact}
          onDuplicate={editingCanFullyEdit ? duplicateTask : undefined}
          onAddSubtask={addSubtask}
          onPutOnHold={editingCanFullyEdit ? async (id) => { setModalOpen(false); await holdTasks([id]); } : undefined}
          categories={categoryList}
          sla={draft.id ? slaByTaskId.get(draft.id) ?? null : null}
        />
      )}

      {pendingDuplicate && (() => {
        const source = taskList.find((t) => t.id === pendingDuplicate.id);
        const target = projectList.find((p) => p.id === (pendingDuplicate.projectId ?? source?.projectId));
        return (
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center p-4"
            style={{ background: "rgba(20,30,26,0.45)" }}
          >
            {/* No close-on-backdrop: a quick double tap must leave the question on screen. */}
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="duplicate-title"
              className="bg-white rounded-xl shadow-xl w-full max-w-[360px] p-5"
            >
              <div id="duplicate-title" className="font-semibold text-[15px] text-brand-text">Duplicate this task?</div>
              <div className="mt-2 text-[13px] text-brand-sub leading-snug">
                <span className="font-medium text-brand-text">{source?.code ? `${source.code} · ` : ""}{source?.title}</span>
                <br />
                A new copy will be created{target ? ` in ${target.name}` : ""}{target ? " with the next task code" : ""}.
              </div>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  autoFocus
                  onClick={() => setPendingDuplicate(null)}
                  disabled={duplicating}
                  className="rounded-lg px-3 py-1.5 text-xs font-semibold border border-brand-border text-brand-text"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmDuplicate}
                  disabled={duplicating}
                  className="rounded-lg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60"
                  style={{ background: "#0A5A46" }}
                >
                  {duplicating ? "Duplicating…" : "Yes, duplicate"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {settingsSection && (
        <SettingsModal items={settingsItems} section={settingsSection} onSelect={setSettingsSection}>
          {settingsSection === "team" && (
            <TeamModal
              key="team"
              team={teamList}
              projects={projectList}
              currentUserId={userId}
              onClose={closeSettings}
              onChanged={() => mutateTeam()}
            />
          )}
          {settingsSection === "projects" && (
            <ProjectsModal key="projects" projects={projectList} onClose={closeSettings} onChanged={() => { mutateProjects(); mutateTasks(); }} />
          )}
          {settingsSection === "contacts" && (
            <ContactsModal key="contacts" contacts={contactList} projects={projectList} onClose={closeSettings} onChanged={() => mutateContacts()} />
          )}
          {settingsSection === "audit" && <AuditLogModal key="audit" onClose={closeSettings} />}
          {settingsSection === "security" && <SecurityPolicyModal key="security" onClose={closeSettings} />}
          {settingsSection === "mcp" && (
            <McpAccessModal key="mcp" projects={projectList.filter((p) => !p.isTemplate)} onClose={closeSettings} />
          )}
          {settingsSection === "categories" && (
            <CategoriesModal
              key="categories"
              categories={categoryList}
              onChanged={() => { mutateCategories(); mutateTasks(); }}
              onClose={closeSettings}
            />
          )}
          {settingsSection === "lists" && (
            <ListsModal key="lists" onChanged={() => { mutateListConfig(); mutateTasks(); }} onClose={closeSettings} />
          )}
          {settingsSection === "checklists" && <ChecklistTemplatesModal key="checklists" onClose={closeSettings} />}
          {settingsSection === "calendar" && <WorkCalendarModal key="calendar" onClose={closeSettings} canEdit={isSuperAdmin} />}
          {settingsSection === "onhold" && (
            <OnHoldModal key="onhold" onClose={closeSettings} onChanged={() => mutateTasks()} />
          )}
          {settingsSection === "trash" && (
            <TrashModal
              key="trash"
              isSuperAdmin={isSuperAdmin}
              onClose={closeSettings}
              onChanged={() => { mutateTasks(); mutateProjects(); }}
            />
          )}
        </SettingsModal>
      )}

      {mfaModalOpen && (
        <MfaSettingsModal
          initialTotpEnabled={mfaInitiallyEnabled}
          onClose={() => setMfaModalOpen(false)}
        />
      )}

      {whatsNewOpen && <WhatsNewModal onClose={() => setWhatsNewOpen(false)} />}

      {toast && (
        <UndoToast toast={toast} onUndo={() => { const undo = toast.onUndo; setToast(null); undo?.(); }} />
      )}

      {globalSearchOpen && (
        <GlobalSearchModal onClose={() => setGlobalSearchOpen(false)} onOpenTask={openTaskById} />
      )}

      {importPreview && (
        <ImportPreviewModal
          preview={importPreview}
          projects={projectList}
          onConfirm={confirmImport}
          onCancel={() => setImportPreview(null)}
          submitting={importSubmitting}
        />
      )}
    </div>
  );
}
