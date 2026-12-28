import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import "./groups.css";

interface AccountItem {
  id: string;
  status: string;
  platformUserId: string;
}

interface GroupMember {
  accountId: string;
  platformUserId: string;
  role: string;
}

interface GroupItem {
  id: string;
  status: string;
  creatorAccountId: string;
  members: GroupMember[];
  agentEnabled: boolean;
  autoKickEnabled: boolean;
  activeSequenceRunId?: string | null;
  activeAgentRunId?: string | null;
}

interface MessageItem {
  msgId?: string | null;
  clientMsgId?: string | null;
  senderPlatformUserId: string;
  isOwn: boolean;
  text: string;
  sentAt: string | number;
  deliveryStatus?: string | null;
  failCode?: string | null;
}

interface AgentRunStep {
  kind?: string | null;
  toolUseId?: string | null;
  name?: string | null;
  input?: unknown;
  resultSummary?: string | null;
  isError?: boolean;
  errorCode?: string | null;
  auditVerdict?: string | null;
  rawResponse?: unknown;
}

interface AgentRunSummary {
  id: string;
  status: string;
  endReason?: string | null;
  summary?: string | null;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
  startedAt?: string | number | null;
  finishedAt?: string | number | null;
  auditVerdict?: string | null;
  blocked?: boolean;
}

interface AgentRunDetail extends AgentRunSummary {
  steps?: AgentRunStep[];
}

interface JobErrorItem {
  step?: string | null;
  code?: string | null;
  message?: string | null;
  accountId?: string | null;
}

interface JobState {
  jobId: string;
  label: string;
  status: string;
  progress?: number | null;
  step?: string | null;
  message?: string | null;
  error?: string | null;
  errorCode?: string | null;
  errors: JobErrorItem[];
  groupId?: string | null;
  selectNewGroup?: boolean;
}

interface GroupsProps {
  accounts: any[];
  viewer: boolean;
  version: number;
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
}

const JOB_POLL_INTERVAL_MS = 1200;

function extractErrorInfo(err: unknown): { code?: string; message: string } {
  if (err && typeof err === "object") {
    const maybe = err as { code?: unknown; message?: unknown };
    const code = typeof maybe.code === "string" && maybe.code.trim() ? maybe.code.trim() : undefined;
    const message =
      typeof maybe.message === "string" && maybe.message.trim()
        ? maybe.message.trim()
        : "请求失败，请稍后重试";
    return { code, message };
  }
  return { message: typeof err === "string" && err.trim() ? err : "请求失败，请稍后重试" };
}

function formatErrorText(err: unknown): string {
  const { code, message } = extractErrorInfo(err);
  return code ? `[${code}] ${message}` : message;
}

function isOnlineStatus(status: unknown): boolean {
  return String(status ?? "").trim().toLowerCase() === "online";
}

function normalizeAccounts(raw: any[]): AccountItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === "object" && item.id != null)
    .map((item) => ({
      id: String(item.id),
      status: String(item.status ?? "offline"),
      platformUserId: String(item.platformUserId ?? item.id),
    }));
}

function normalizeGroups(raw: unknown): GroupItem[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
      ? (raw as { items: unknown[] }).items
      : [];
  return arr
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      id: String(item.id ?? ""),
      status: String(item.status ?? "unknown"),
      creatorAccountId: String(item.creatorAccountId ?? ""),
      members: Array.isArray(item.members)
        ? item.members
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
            .map((m) => ({
              accountId: String(m.accountId ?? ""),
              platformUserId: String(m.platformUserId ?? m.accountId ?? ""),
              role: String(m.role ?? "member"),
            }))
        : [],
      agentEnabled: Boolean(item.agentEnabled),
      autoKickEnabled: Boolean(item.autoKickEnabled),
      activeSequenceRunId:
        item.activeSequenceRunId != null && String(item.activeSequenceRunId).length > 0
          ? String(item.activeSequenceRunId)
          : null,
      activeAgentRunId:
        item.activeAgentRunId != null && String(item.activeAgentRunId).length > 0
          ? String(item.activeAgentRunId)
          : null,
    }))
    .filter((g) => g.id.length > 0);
}

function normalizeMessages(raw: unknown): { items: MessageItem[]; nextCursor: string | null } {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.items)
      ? obj.items
      : [];
  const items: MessageItem[] = list
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
    .map((m) => ({
      msgId: m.msgId != null && String(m.msgId).length > 0 ? String(m.msgId) : null,
      clientMsgId: m.clientMsgId != null && String(m.clientMsgId).length > 0 ? String(m.clientMsgId) : null,
      senderPlatformUserId: String(m.senderPlatformUserId ?? "未知发送者"),
      isOwn: Boolean(m.isOwn),
      text: String(m.text ?? ""),
      sentAt:
        typeof m.sentAt === "number" || typeof m.sentAt === "string"
          ? m.sentAt
          : "",
      deliveryStatus: m.deliveryStatus != null ? String(m.deliveryStatus) : null,
      failCode: m.failCode != null && String(m.failCode).length > 0 ? String(m.failCode) : null,
    }));

  const nextCursor =
    obj.nextCursor != null && String(obj.nextCursor).length > 0 ? String(obj.nextCursor) : null;
  return { items, nextCursor };
}

function normalizeAgentRuns(raw: unknown): AgentRunSummary[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
      ? (raw as { items: unknown[] }).items
      : [];
  return arr
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
    .map((r) => ({
      id: String(r.id ?? ""),
      status: String(r.status ?? "unknown"),
      endReason: r.endReason != null ? String(r.endReason) : null,
      summary: r.summary != null ? String(r.summary) : null,
      createdAt:
        typeof r.createdAt === "string" || typeof r.createdAt === "number" ? r.createdAt : null,
      updatedAt:
        typeof r.updatedAt === "string" || typeof r.updatedAt === "number" ? r.updatedAt : null,
      startedAt:
        typeof r.startedAt === "string" || typeof r.startedAt === "number" ? r.startedAt : null,
      finishedAt:
        typeof r.finishedAt === "string" || typeof r.finishedAt === "number" ? r.finishedAt : null,
      auditVerdict: r.auditVerdict != null ? String(r.auditVerdict) : null,
      blocked: Boolean(r.blocked),
    }))
    .filter((r) => r.id.length > 0);
}

function parseTimestamp(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && value.trim().length >= 10 && /^\d+$/.test(value.trim())) {
      return asNum;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function formatTime(value: string | number | null | undefined): string {
  const ts = parseTimestamp(value);
  if (!ts) return value ? String(value) : "-";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function messageKey(m: MessageItem): string {
  if (m.msgId) return `msg:${m.msgId}`;
  if (m.clientMsgId) return `cli:${m.clientMsgId}`;
  return `fb:${m.senderPlatformUserId}|${String(m.sentAt)}|${m.text}`;
}

function isSameMessage(a: MessageItem, b: MessageItem): boolean {
  if (a.msgId && b.msgId && a.msgId === b.msgId) return true;
  if (a.clientMsgId && b.clientMsgId && a.clientMsgId === b.clientMsgId) return true;
  return !a.msgId && !b.msgId && !a.clientMsgId && !b.clientMsgId && messageKey(a) === messageKey(b);
}

/**
 * 合并倒序接口返回的新消息或更早消息，严格去重并保持聊天正序（旧在上、新在下）。
 */
function mergeChronologicalMessages(
  existingAsc: MessageItem[],
  incomingDesc: MessageItem[],
  mode: "latest" | "older"
): MessageItem[] {
  const incomingAsc = [...incomingDesc].reverse();
  const base: MessageItem[] =
    mode === "older" ? [...incomingAsc, ...existingAsc] : [...existingAsc, ...incomingAsc];

  const deduped: MessageItem[] = [];
  for (const item of base) {
    const idx = deduped.findIndex((prev) => isSameMessage(prev, item));
    if (idx >= 0) {
      deduped[idx] = {
        ...deduped[idx],
        ...item,
        msgId: item.msgId ?? deduped[idx].msgId,
        clientMsgId: item.clientMsgId ?? deduped[idx].clientMsgId,
        deliveryStatus: item.deliveryStatus ?? deduped[idx].deliveryStatus,
        failCode: item.failCode ?? deduped[idx].failCode,
      };
    } else {
      deduped.push(item);
    }
  }

  return deduped
    .map((item, idx) => ({ item, idx, ts: parseTimestamp(item.sentAt) }))
    .sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx))
    .map((entry) => entry.item);
}

function isBlockedRun(run: Pick<AgentRunSummary, "status" | "endReason" | "auditVerdict" | "blocked">): boolean {
  const s = String(run.status ?? "").toLowerCase();
  const er = String(run.endReason ?? "").toLowerCase();
  const av = String(run.auditVerdict ?? "").toLowerCase();
  return Boolean(run.blocked) || s.includes("blocked") || er.includes("blocked") || av.includes("blocked");
}

function isBlockedStep(step: AgentRunStep): boolean {
  const av = String(step.auditVerdict ?? "").toLowerCase();
  const ec = String(step.errorCode ?? "").toLowerCase();
  return av.includes("blocked") || av === "deny" || av === "denied" || ec.includes("blocked");
}

function roleLabel(role: string): string {
  const r = role.trim().toLowerCase();
  if (r === "owner" || r === "creator") return "群主";
  if (r === "admin") return "管理员";
  if (r === "member") return "成员";
  return role || "成员";
}

function groupStatusMeta(status: string): { label: string; tone: "primary" | "warn" | "danger" | "neutral" } {
  const s = status.trim().toLowerCase();
  if (s === "active" || s === "ready" || s === "open") return { label: "运行中", tone: "primary" };
  if (s === "creating" || s === "pending" || s === "leaving") return { label: "处理中", tone: "warn" };
  if (s === "failed" || s === "error") return { label: "异常", tone: "danger" };
  if (s === "left" || s === "closed" || s === "dissolved" || s === "archived") {
    return { label: "已退出", tone: "neutral" };
  }
  return { label: status || "未知", tone: "neutral" };
}

function runStatusMeta(run: Pick<AgentRunSummary, "status" | "endReason" | "auditVerdict" | "blocked">): {
  label: string;
  tone: "blocked" | "primary" | "warn" | "danger" | "neutral";
} {
  if (isBlockedRun(run)) return { label: "BLOCKED 已拦截", tone: "blocked" };
  const s = String(run.status ?? "").trim().toLowerCase();
  if (s === "running" || s === "queued" || s === "pending" || s === "in_progress") {
    return { label: "运行中", tone: "warn" };
  }
  if (s === "finished" || s === "succeeded" || s === "completed" || s === "done") {
    return { label: "已完成", tone: "primary" };
  }
  if (s === "failed" || s === "error") {
    return { label: "失败", tone: "danger" };
  }
  if (s === "cancelled" || s === "canceled" || s === "stopped") {
    return { label: "已停止", tone: "neutral" };
  }
  return { label: run.status || "未知", tone: "neutral" };
}

function deliveryStatusLabel(status: string | null | undefined): string {
  if (!status) return "";
  const s = status.trim().toLowerCase();
  if (s === "sent" || s === "delivered" || s === "ok") return "已送达";
  if (s === "sending" || s === "pending" || s === "queued") return "发送中";
  if (s === "failed" || s === "error") return "发送失败";
  return status;
}

function isTerminalJobStatus(status: string): boolean {
  const s = status.trim().toLowerCase();
  return (
    s === "finished" ||
    s === "succeeded" ||
    s === "completed" ||
    s === "done" ||
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled"
  );
}

function isJobSuccessStatus(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "finished" || s === "succeeded" || s === "completed" || s === "done";
}

function normalizeJobErrors(raw: unknown): JobErrorItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item != null)
    .map((item) => {
      if (typeof item === "object") {
        const obj = item as Record<string, unknown>;
        return {
          step: obj.step != null && String(obj.step).length > 0 ? String(obj.step) : null,
          code:
            obj.code != null && String(obj.code).length > 0
              ? String(obj.code)
              : obj.errorCode != null && String(obj.errorCode).length > 0
                ? String(obj.errorCode)
                : null,
          message:
            obj.message != null && String(obj.message).length > 0
              ? String(obj.message)
              : obj.error != null && String(obj.error).length > 0
                ? String(obj.error)
                : null,
          accountId:
            obj.accountId != null && String(obj.accountId).length > 0
              ? String(obj.accountId)
              : null,
        };
      }
      return { message: String(item) };
    });
}

function extractGroupIdFromPayload(raw: Record<string, unknown>): string | null {
  const pickId = (val: unknown): string | null =>
    val != null && String(val).trim().length > 0 ? String(val).trim() : null;

  const direct = pickId(raw.groupId) ?? pickId(raw.targetId);
  if (direct) return direct;

  const nestedKeys = ["result", "group", "data", "output"];
  for (const key of nestedKeys) {
    const sub = raw[key];
    if (sub && typeof sub === "object") {
      const obj = sub as Record<string, unknown>;
      const found = pickId(obj.groupId) ?? pickId(obj.id);
      if (found) return found;
      if (obj.group && typeof obj.group === "object") {
        const deep = pickId((obj.group as Record<string, unknown>).id);
        if (deep) return deep;
      }
    }
  }
  return null;
}

function formatPayload(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export default function Groups({ accounts, viewer, version, api }: GroupsProps) {
  const normalizedAccounts = useMemo(() => normalizeAccounts(accounts), [accounts]);
  const accountMap = useMemo(() => {
    const map = new Map<string, AccountItem>();
    for (const acc of normalizedAccounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [normalizedAccounts]);

  const onlineAccounts = useMemo(
    () => normalizedAccounts.filter((a) => isOnlineStatus(a.status)),
    [normalizedAccounts]
  );

  // 群组列表与选中态
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [groupsLoading, setGroupsLoading] = useState<boolean>(false);
  const [groupFilter, setGroupFilter] = useState<string>("");
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);

  // 全局反馈横幅
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [infoBanner, setInfoBanner] = useState<string | null>(null);

  // 群消息状态
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [messagesLoading, setMessagesLoading] = useState<boolean>(false);
  const [loadingOlder, setLoadingOlder] = useState<boolean>(false);

  // 发送与模拟来信状态
  const [composerMode, setComposerMode] = useState<"send" | "simulate">("send");
  const [sendAccountId, setSendAccountId] = useState<string>("");
  const [composerText, setComposerText] = useState<string>("");
  const [sendingMsg, setSendingMsg] = useState<boolean>(false);

  // 群开关与退群状态
  const [patchingField, setPatchingField] = useState<"agentEnabled" | "autoKickEnabled" | null>(null);
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState<boolean>(false);
  const [leavingAll, setLeavingAll] = useState<boolean>(false);

  // 建群弹窗与任务追踪状态
  const [createOpen, setCreateOpen] = useState<boolean>(false);
  const [createCheckedIds, setCreateCheckedIds] = useState<string[]>([]);
  const [createCreatorId, setCreateCreatorId] = useState<string>("");
  const [creatingGroup, setCreatingGroup] = useState<boolean>(false);
  const [activeJob, setActiveJob] = useState<JobState | null>(null);

  // Agent 运行列表与详情弹窗
  const [agentRuns, setAgentRuns] = useState<AgentRunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState<boolean>(false);
  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [detailRun, setDetailRun] = useState<AgentRunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Refs：滚动与竞态保护
  const messagesBoxRef = useRef<HTMLDivElement | null>(null);
  const hasLoadedOlderRef = useRef<boolean>(false);
  const selectedGroupIdRef = useRef<string | null>(null);
  const detailRunIdRef = useRef<string | null>(null);
  const groupsReqSeqRef = useRef<number>(0);
  const msgReqSeqRef = useRef<number>(0);
  const runsReqSeqRef = useRef<number>(0);
  const detailReqSeqRef = useRef<number>(0);
  const jobTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const groupsRef = useRef<GroupItem[]>([]);
  const preCreateGroupIdsRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  useEffect(() => {
    selectedGroupIdRef.current = selectedGroupId;
  }, [selectedGroupId]);

  useEffect(() => {
    detailRunIdRef.current = detailRunId;
  }, [detailRunId]);

  const selectedGroup = useMemo(
    () => groups.find((g) => g.id === selectedGroupId) ?? null,
    [groups, selectedGroupId]
  );

  const isLeftGroup = useMemo(
    () => (selectedGroup ? selectedGroup.status.trim().toLowerCase() === "left" : false),
    [selectedGroup]
  );

  const canWriteGroup = !viewer && !isLeftGroup;

  const filteredGroups = useMemo(() => {
    const q = groupFilter.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter((g) => {
      if (g.id.toLowerCase().includes(q)) return true;
      if (g.creatorAccountId.toLowerCase().includes(q)) return true;
      return g.members.some(
        (m) =>
          m.platformUserId.toLowerCase().includes(q) ||
          m.accountId.toLowerCase().includes(q)
      );
    });
  }, [groups, groupFilter]);

  const blockedRunsCount = useMemo(
    () => agentRuns.filter((r) => isBlockedRun(r)).length,
    [agentRuns]
  );

  const scrollMessagesToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const el = messagesBoxRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, []);

  const isNearBottom = useCallback((): boolean => {
    const el = messagesBoxRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  // 加载群组列表
  const fetchGroups = useCallback(
    async (preferGroupId?: string | null, existingGroupIdsBeforeCreate?: Set<string> | null) => {
      const seq = ++groupsReqSeqRef.current;
      setGroupsLoading(true);
      try {
        const res = await api("/api/groups", "GET");
        if (seq !== groupsReqSeqRef.current) return;
        const list = normalizeGroups(res);
        setGroups(list);
        setSelectedGroupId((prev) => {
          if (preferGroupId && list.some((g) => g.id === preferGroupId)) {
            return preferGroupId;
          }
          if (existingGroupIdsBeforeCreate) {
            const newlyCreated = list.find((g) => !existingGroupIdsBeforeCreate.has(g.id));
            if (newlyCreated) {
              return newlyCreated.id;
            }
          }
          if (prev && list.some((g) => g.id === prev)) {
            return prev;
          }
          return list.length > 0 ? list[0].id : null;
        });
      } catch (err) {
        if (seq !== groupsReqSeqRef.current) return;
        setErrorBanner(`加载群组列表失败：${formatErrorText(err)}`);
      } finally {
        if (seq === groupsReqSeqRef.current) {
          setGroupsLoading(false);
        }
      }
    },
    [api]
  );

  // 加载最新 50 条消息（支持切换群重置或 version 增量合并）
  const fetchLatestMessages = useCallback(
    async (groupId: string, reset: boolean, forceScrollBottom = false) => {
      const seq = ++msgReqSeqRef.current;
      const shouldStickBottom = reset || forceScrollBottom || isNearBottom();
      if (reset) {
        setMessagesLoading(true);
        hasLoadedOlderRef.current = false;
      }
      try {
        const res = await api(`/api/groups/${encodeURIComponent(groupId)}/messages?limit=50`, "GET");
        if (seq !== msgReqSeqRef.current || selectedGroupIdRef.current !== groupId) return;
        const { items, nextCursor: freshCursor } = normalizeMessages(res);
        setMessages((prev) =>
          reset
            ? mergeChronologicalMessages([], items, "latest")
            : mergeChronologicalMessages(prev, items, "latest")
        );
        if (reset || !hasLoadedOlderRef.current) {
          setNextCursor(freshCursor);
        }
        if (shouldStickBottom) {
          scrollMessagesToBottom();
        }
      } catch (err) {
        if (seq !== msgReqSeqRef.current || selectedGroupIdRef.current !== groupId) return;
        setErrorBanner(`加载群消息失败：${formatErrorText(err)}`);
      } finally {
        if (seq === msgReqSeqRef.current) {
          setMessagesLoading(false);
        }
      }
    },
    [api, isNearBottom, scrollMessagesToBottom]
  );

  // 加载更早消息（不重复且保持滚动位置）
  const handleLoadOlderMessages = useCallback(async () => {
    if (!selectedGroupId || !nextCursor || loadingOlder) return;
    const targetGroupId = selectedGroupId;
    const cursor = nextCursor;
    const box = messagesBoxRef.current;
    const prevScrollHeight = box ? box.scrollHeight : 0;
    const prevScrollTop = box ? box.scrollTop : 0;

    setLoadingOlder(true);
    try {
      const res = await api(
        `/api/groups/${encodeURIComponent(targetGroupId)}/messages?limit=50&before=${encodeURIComponent(cursor)}`,
        "GET"
      );
      if (selectedGroupIdRef.current !== targetGroupId) return;
      const { items, nextCursor: olderCursor } = normalizeMessages(res);
      hasLoadedOlderRef.current = true;
      setMessages((prev) => mergeChronologicalMessages(prev, items, "older"));
      setNextCursor(olderCursor && olderCursor !== cursor ? olderCursor : null);

      requestAnimationFrame(() => {
        const el = messagesBoxRef.current;
        if (el) {
          const delta = el.scrollHeight - prevScrollHeight;
          el.scrollTop = prevScrollTop + Math.max(0, delta);
        }
      });
    } catch (err) {
      if (selectedGroupIdRef.current !== targetGroupId) return;
      setErrorBanner(`加载更早消息失败：${formatErrorText(err)}`);
    } finally {
      setLoadingOlder(false);
    }
  }, [api, loadingOlder, nextCursor, selectedGroupId]);

  // 加载 Agent Runs 列表
  const fetchAgentRuns = useCallback(
    async (groupId: string, showLoading: boolean) => {
      const seq = ++runsReqSeqRef.current;
      if (showLoading) setRunsLoading(true);
      try {
        const res = await api(`/api/groups/${encodeURIComponent(groupId)}/agent-runs`, "GET");
        if (seq !== runsReqSeqRef.current || selectedGroupIdRef.current !== groupId) return;
        setAgentRuns(normalizeAgentRuns(res));
      } catch (err) {
        if (seq !== runsReqSeqRef.current || selectedGroupIdRef.current !== groupId) return;
        setErrorBanner(`加载 Agent 运行记录失败：${formatErrorText(err)}`);
      } finally {
        if (seq === runsReqSeqRef.current) {
          setRunsLoading(false);
        }
      }
    },
    [api]
  );

  // 加载单个 Agent Run 全详情
  const fetchAgentRunDetail = useCallback(
    async (runId: string, showSpinner = true) => {
      const seq = ++detailReqSeqRef.current;
      const switchingRun = detailRunIdRef.current !== runId;
      setDetailRunId(runId);
      setDetailError(null);
      if (switchingRun) {
        setDetailRun(null);
      }
      if (showSpinner) setDetailLoading(true);
      try {
        const res = await api(`/api/agent-runs/${encodeURIComponent(runId)}`, "GET");
        if (seq !== detailReqSeqRef.current) return;
        if (res && typeof res === "object") {
          const r = res as Record<string, unknown>;
          const runObj =
            r.run && typeof r.run === "object" ? (r.run as Record<string, unknown>) : r;
          const rawSteps = Array.isArray(r.steps)
            ? r.steps
            : Array.isArray(runObj.steps)
              ? runObj.steps
              : [];
          const steps: AgentRunStep[] = rawSteps
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
            .map((s) => ({
              kind: s.kind != null && String(s.kind).length > 0 ? String(s.kind) : null,
              toolUseId:
                s.toolUseId != null && String(s.toolUseId).length > 0 ? String(s.toolUseId) : null,
              name: s.name != null && String(s.name).length > 0 ? String(s.name) : null,
              input: s.input,
              resultSummary:
                s.resultSummary == null
                  ? null
                  : typeof s.resultSummary === "string"
                    ? s.resultSummary
                    : formatPayload(s.resultSummary),
              isError: Boolean(s.isError),
              errorCode:
                s.errorCode != null && String(s.errorCode).length > 0 ? String(s.errorCode) : null,
              auditVerdict:
                s.auditVerdict != null && String(s.auditVerdict).length > 0
                  ? String(s.auditVerdict)
                  : null,
              rawResponse: s.rawResponse,
            }));
          setDetailRun({
            id: String(runObj.id ?? runId),
            status: String(runObj.status ?? "unknown"),
            endReason: runObj.endReason != null ? String(runObj.endReason) : null,
            summary: runObj.summary != null ? String(runObj.summary) : null,
            createdAt:
              typeof runObj.createdAt === "string" || typeof runObj.createdAt === "number"
                ? runObj.createdAt
                : null,
            updatedAt:
              typeof runObj.updatedAt === "string" || typeof runObj.updatedAt === "number"
                ? runObj.updatedAt
                : null,
            startedAt:
              typeof runObj.startedAt === "string" || typeof runObj.startedAt === "number"
                ? runObj.startedAt
                : null,
            finishedAt:
              typeof runObj.finishedAt === "string" || typeof runObj.finishedAt === "number"
                ? runObj.finishedAt
                : null,
            auditVerdict: runObj.auditVerdict != null ? String(runObj.auditVerdict) : null,
            blocked: Boolean(runObj.blocked) || steps.some((st) => isBlockedStep(st)),
            steps,
          });
        } else {
          setDetailRun({ id: runId, status: "unknown", steps: [] });
        }
      } catch (err) {
        if (seq !== detailReqSeqRef.current) return;
        setDetailError(`获取运行详情失败：${formatErrorText(err)}`);
      } finally {
        if (seq === detailReqSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [api]
  );

  // 轮询后台任务进度 GET /api/jobs/:jobId
  const stopJobPolling = useCallback(() => {
    if (jobTimerRef.current !== null) {
      clearTimeout(jobTimerRef.current);
      jobTimerRef.current = null;
    }
  }, []);

  const pollJob = useCallback(
    async (jobId: string, label: string, selectNewGroup = false) => {
      stopJobPolling();
      try {
        const res = await api(`/api/jobs/${encodeURIComponent(jobId)}`, "GET");
        const r = res && typeof res === "object" ? (res as Record<string, unknown>) : {};
        const status = String(r.status ?? "running");
        const resultObj =
          r.result && typeof r.result === "object" ? (r.result as Record<string, unknown>) : null;
        const groupId = extractGroupIdFromPayload(r);
        const rawError = r.error ?? r.errorMessage ?? r.failReason ?? r.reason;
        const errors = normalizeJobErrors(
          Array.isArray(r.errors) ? r.errors : resultObj?.errors
        );
        const nextJob: JobState = {
          jobId,
          label,
          status,
          progress:
            typeof r.progress === "number"
              ? r.progress > 0 && r.progress < 1
                ? Math.round(r.progress * 100)
                : r.progress
              : null,
          step: r.step != null ? String(r.step) : null,
          message: r.message != null ? String(r.message) : null,
          error: rawError != null && String(rawError).length > 0 ? String(rawError) : null,
          errorCode:
            r.errorCode != null
              ? String(r.errorCode)
              : r.failCode != null
                ? String(r.failCode)
                : null,
          errors,
          groupId,
          selectNewGroup,
        };
        setActiveJob(nextJob);

        if (isTerminalJobStatus(status)) {
          const snapshotBeforeCreate = selectNewGroup ? preCreateGroupIdsRef.current : null;
          if (selectNewGroup) {
            preCreateGroupIdsRef.current = null;
          }
          if (isJobSuccessStatus(status)) {
            if (errors.length === 0) {
              setInfoBanner(`${label}已完成（任务 ${jobId}）`);
            }
            void fetchGroups(groupId, snapshotBeforeCreate);
          } else if (groupId || snapshotBeforeCreate) {
            void fetchGroups(groupId, snapshotBeforeCreate);
          }
          return;
        }
        jobTimerRef.current = setTimeout(() => {
          void pollJob(jobId, label, selectNewGroup);
        }, JOB_POLL_INTERVAL_MS);
      } catch (err) {
        setActiveJob((prev) => ({
          jobId,
          label,
          status: "failed",
          progress: prev?.progress ?? null,
          step: prev?.step ?? null,
          message: null,
          error: formatErrorText(err),
          errorCode: extractErrorInfo(err).code ?? null,
          errors: prev?.errors ?? [],
          groupId: prev?.groupId ?? null,
          selectNewGroup,
        }));
      }
    },
    [api, fetchGroups, stopJobPolling]
  );

  useEffect(() => {
    return () => {
      stopJobPolling();
    };
  }, [stopJobPolling]);

  // 初始加载及 version 变化自动刷新
  const isFirstVersionEffectRef = useRef<boolean>(true);
  useEffect(() => {
    void fetchGroups();
    if (!isFirstVersionEffectRef.current) {
      const gid = selectedGroupIdRef.current;
      if (gid) {
        void fetchLatestMessages(gid, false);
        void fetchAgentRuns(gid, false);
      }
      const openRunId = detailRunIdRef.current;
      if (openRunId) {
        void fetchAgentRunDetail(openRunId, false);
      }
    }
    isFirstVersionEffectRef.current = false;
  }, [version, fetchGroups, fetchLatestMessages, fetchAgentRuns, fetchAgentRunDetail]);

  // 切换选中群组时重置并加载消息与 Agent Runs
  useEffect(() => {
    if (!selectedGroupId) {
      setMessages([]);
      setNextCursor(null);
      setAgentRuns([]);
      return;
    }
    setMessages([]);
    setNextCursor(null);
    setAgentRuns([]);
    void fetchLatestMessages(selectedGroupId, true, true);
    void fetchAgentRuns(selectedGroupId, true);
  }, [selectedGroupId, fetchLatestMessages, fetchAgentRuns]);

  // 群成员变化时保持有效的发言成员默认选项
  useEffect(() => {
    if (!selectedGroup || selectedGroup.members.length === 0) {
      setSendAccountId("");
      return;
    }
    setSendAccountId((prev) => {
      if (prev && selectedGroup.members.some((m) => m.accountId === prev)) {
        return prev;
      }
      const onlineMember = selectedGroup.members.find((m) => {
        const acc = accountMap.get(m.accountId);
        return acc ? isOnlineStatus(acc.status) : false;
      });
      return (onlineMember ?? selectedGroup.members[0]).accountId;
    });
  }, [selectedGroup, accountMap]);

  // 弹窗 ESC 快捷关闭
  useEffect(() => {
    if (!createOpen && !confirmLeaveOpen && !detailRunId) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (detailRunId) {
        setDetailRunId(null);
        setDetailRun(null);
        setDetailError(null);
      } else if (confirmLeaveOpen && !leavingAll) {
        setConfirmLeaveOpen(false);
      } else if (createOpen && !creatingGroup) {
        setCreateOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmLeaveOpen, createOpen, creatingGroup, detailRunId, leavingAll]);

  // 手动全量刷新
  const handleManualRefresh = () => {
    setErrorBanner(null);
    void fetchGroups();
    if (selectedGroupId) {
      void fetchLatestMessages(selectedGroupId, false);
      void fetchAgentRuns(selectedGroupId, true);
    }
  };

  // 打开新建群组弹窗
  const openCreateModal = () => {
    if (viewer) return;
    setErrorBanner(null);
    const defaultIds = onlineAccounts.slice(0, 2).map((a) => a.id);
    setCreateCheckedIds(defaultIds);
    setCreateCreatorId(defaultIds[0] ?? "");
    setCreateOpen(true);
  };

  const toggleCreateAccount = (accId: string) => {
    setCreateCheckedIds((prev) => {
      const exists = prev.includes(accId);
      const next = exists ? prev.filter((id) => id !== accId) : [...prev, accId];
      setCreateCreatorId((currCreator) => {
        if (exists && currCreator === accId) {
          return next[0] ?? "";
        }
        if (!exists && !currCreator) {
          return accId;
        }
        return currCreator;
      });
      return next;
    });
  };

  const selectCreatorAccount = (accId: string) => {
    setCreateCheckedIds((prev) => (prev.includes(accId) ? prev : [...prev, accId]));
    setCreateCreatorId(accId);
  };

  const createMemberIds = useMemo(
    () => createCheckedIds.filter((id) => id !== createCreatorId),
    [createCheckedIds, createCreatorId]
  );

  const canSubmitCreate =
    !viewer &&
    !creatingGroup &&
    createCreatorId.length > 0 &&
    createMemberIds.length >= 1 &&
    onlineAccounts.some((a) => a.id === createCreatorId) &&
    createMemberIds.every((id) => onlineAccounts.some((a) => a.id === id));

  const handleCreateGroup = async () => {
    if (!canSubmitCreate) return;
    setCreatingGroup(true);
    setErrorBanner(null);
    setInfoBanner(null);
    const beforeIds = new Set(groupsRef.current.map((g) => g.id));
    preCreateGroupIdsRef.current = beforeIds;
    try {
      const res = await api("/api/groups", "POST", {
        creatorAccountId: createCreatorId,
        memberAccountIds: createMemberIds,
      });
      const resObj = res && typeof res === "object" ? (res as Record<string, unknown>) : {};
      const jobId = resObj.jobId != null ? String(resObj.jobId) : null;
      const directGroupId = extractGroupIdFromPayload(resObj);
      setCreateOpen(false);
      if (jobId) {
        setActiveJob({
          jobId,
          label: "创建群组",
          status: "queued",
          progress: null,
          step: "已提交建群任务",
          message: null,
          error: null,
          errorCode: null,
          errors: [],
          groupId: directGroupId,
          selectNewGroup: true,
        });
        void pollJob(jobId, "创建群组", true);
      } else {
        preCreateGroupIdsRef.current = null;
        setInfoBanner("建群请求已提交");
        void fetchGroups(directGroupId, beforeIds);
      }
    } catch (err) {
      preCreateGroupIdsRef.current = null;
      setErrorBanner(`创建群组失败：${formatErrorText(err)}`);
    } finally {
      setCreatingGroup(false);
    }
  };

  // PATCH 两个开关
  const handleToggleSwitch = async (field: "agentEnabled" | "autoKickEnabled") => {
    if (!canWriteGroup || !selectedGroup || patchingField) return;
    const targetId = selectedGroup.id;
    const nextValue = !selectedGroup[field];
    setPatchingField(field);
    setErrorBanner(null);
    try {
      const updated = await api(`/api/groups/${encodeURIComponent(targetId)}`, "PATCH", {
        [field]: nextValue,
      });
      setGroups((prev) =>
        prev.map((g) => {
          if (g.id !== targetId) return g;
          if (updated && typeof updated === "object") {
            const u = updated as Record<string, unknown>;
            return {
              ...g,
              agentEnabled:
                typeof u.agentEnabled === "boolean"
                  ? u.agentEnabled
                  : field === "agentEnabled"
                    ? nextValue
                    : g.agentEnabled,
              autoKickEnabled:
                typeof u.autoKickEnabled === "boolean"
                  ? u.autoKickEnabled
                  : field === "autoKickEnabled"
                    ? nextValue
                    : g.autoKickEnabled,
              status: typeof u.status === "string" ? u.status : g.status,
            };
          }
          return { ...g, [field]: nextValue };
        })
      );
      setInfoBanner(
        field === "agentEnabled"
          ? `已${nextValue ? "开启" : "关闭"}群组 Agent 响应`
          : `已${nextValue ? "开启" : "关闭"}自动踢人开关`
      );
    } catch (err) {
      setErrorBanner(`更新群开关失败：${formatErrorText(err)}`);
    } finally {
      setPatchingField(null);
    }
  };

  // 全员退群 POST /api/groups/:id/leave-all
  const handleConfirmLeaveAll = async () => {
    if (!canWriteGroup || !selectedGroup || leavingAll) return;
    const targetId = selectedGroup.id;
    setLeavingAll(true);
    setErrorBanner(null);
    setInfoBanner(null);
    try {
      const res = await api(`/api/groups/${encodeURIComponent(targetId)}/leave-all`, "POST", {});
      setConfirmLeaveOpen(false);
      const jobId =
        res && typeof res === "object" && res.jobId != null ? String(res.jobId) : null;
      if (jobId) {
        setActiveJob({
          jobId,
          label: `全员退群 (${targetId})`,
          status: "queued",
          progress: null,
          step: "已提交全员退群任务",
          message: null,
          error: null,
          errorCode: null,
          errors: [],
          groupId: targetId,
          selectNewGroup: false,
        });
        void pollJob(jobId, `全员退群 (${targetId})`, false);
      } else {
        setInfoBanner(`群组 ${targetId} 已执行全员退群`);
        void fetchGroups(targetId);
      }
    } catch (err) {
      setErrorBanner(`全员退群失败：${formatErrorText(err)}`);
    } finally {
      setLeavingAll(false);
    }
  };

  // 发送消息 / 模拟外部用户来信
  const handleSendMessage = async () => {
    if (!canWriteGroup || !selectedGroup || sendingMsg) return;
    const text = composerText.trim();
    if (!text) return;
    if (composerMode === "send" && !sendAccountId) {
      setErrorBanner("请先选择用于发送消息的群成员账号");
      return;
    }

    const targetId = selectedGroup.id;
    setSendingMsg(true);
    setErrorBanner(null);
    try {
      if (composerMode === "send") {
        await api(`/api/groups/${encodeURIComponent(targetId)}/send`, "POST", {
          accountId: sendAccountId,
          text,
        });
      } else {
        await api(`/api/groups/${encodeURIComponent(targetId)}/simulate`, "POST", {
          text,
        });
      }
      setComposerText("");
      void fetchLatestMessages(targetId, false, true);
      void fetchAgentRuns(targetId, false);
    } catch (err) {
      setErrorBanner(
        `${composerMode === "send" ? "发送群消息" : "模拟外部来信"}失败：${formatErrorText(err)}`
      );
    } finally {
      setSendingMsg(false);
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void handleSendMessage();
    }
  };

  const closeRunDetail = () => {
    setDetailRunId(null);
    setDetailRun(null);
    setDetailError(null);
  };

  return (
    <div className="grp-root">
      {/* 顶部任务进度与错误/提示横幅 */}
      {(errorBanner || infoBanner || activeJob) && (
        <div className="grp-banners">
          {activeJob && (
            <div
              role="status"
              aria-live="polite"
              className={`grp-banner ${
                isJobSuccessStatus(activeJob.status)
                  ? activeJob.errors.length > 0
                    ? "grp-banner--info"
                    : "grp-banner--success"
                  : isTerminalJobStatus(activeJob.status)
                    ? "grp-banner--error"
                    : "grp-banner--info"
              }`}
            >
              <div className="grp-banner-main">
                <strong>{activeJob.label}</strong>
                <span className="grp-id-text">任务 {activeJob.jobId}</span>
                <span
                  className={`grp-badge ${
                    isJobSuccessStatus(activeJob.status)
                      ? activeJob.errors.length > 0
                        ? "grp-badge--warn"
                        : "grp-badge--primary"
                      : isTerminalJobStatus(activeJob.status)
                        ? "grp-badge--danger"
                        : "grp-badge--warn"
                  }`}
                >
                  {activeJob.status}
                  {typeof activeJob.progress === "number" ? ` ${activeJob.progress}%` : ""}
                </span>
                {activeJob.step && <span>{activeJob.step}</span>}
                {activeJob.message && <span>{activeJob.message}</span>}
                {activeJob.error && (
                  <span>
                    失败原因：{activeJob.errorCode ? `[${activeJob.errorCode}] ` : ""}
                    {activeJob.error}
                  </span>
                )}
                {activeJob.errors.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, width: "100%" }}>
                    {activeJob.errors.map((errItem, idx) => (
                      <span
                        key={`${errItem.step ?? "err"}-${errItem.code ?? idx}-${idx}`}
                        className="grp-badge grp-badge--danger"
                      >
                        {errItem.step ? `step: ${errItem.step}` : `错误 #${idx + 1}`}
                        {errItem.code ? ` | code: ${errItem.code}` : ""}
                        {errItem.accountId ? ` | account: ${errItem.accountId}` : ""}
                        {errItem.message ? ` · ${errItem.message}` : ""}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="grp-banner-actions">
                {!isTerminalJobStatus(activeJob.status) && (
                  <button
                    type="button"
                    className="grp-btn grp-btn--sm"
                    onClick={() =>
                      void pollJob(
                        activeJob.jobId,
                        activeJob.label,
                        Boolean(activeJob.selectNewGroup)
                      )
                    }
                  >
                    立即刷新
                  </button>
                )}
                {isTerminalJobStatus(activeJob.status) && (
                  <button
                    type="button"
                    className="grp-btn grp-btn--sm"
                    onClick={() => setActiveJob(null)}
                  >
                    关闭
                  </button>
                )}
              </div>
            </div>
          )}

          {errorBanner && (
            <div role="alert" className="grp-banner grp-banner--error">
              <div className="grp-banner-main">{errorBanner}</div>
              <button
                type="button"
                className="grp-btn grp-btn--sm"
                onClick={() => setErrorBanner(null)}
              >
                关闭
              </button>
            </div>
          )}

          {infoBanner && (
            <div role="status" aria-live="polite" className="grp-banner grp-banner--success">
              <div className="grp-banner-main">{infoBanner}</div>
              <button
                type="button"
                className="grp-btn grp-btn--sm"
                onClick={() => setInfoBanner(null)}
              >
                关闭
              </button>
            </div>
          )}
        </div>
      )}

      <div className="grp-layout">
        {/* 左栏：群组列表 */}
        <aside className="grp-card grp-sidebar" aria-label="群组列表">
          <div className="grp-sidebar-head">
            <h2 className="grp-title">
              群组
              <span className="grp-count">{groups.length}</span>
            </h2>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="grp-btn grp-btn--sm"
                onClick={handleManualRefresh}
                disabled={groupsLoading}
                title="刷新群组与详情"
              >
                {groupsLoading ? "刷新中" : "刷新"}
              </button>
              {!viewer && (
                <button
                  type="button"
                  className="grp-btn grp-btn--sm grp-btn--primary"
                  onClick={openCreateModal}
                  disabled={creatingGroup}
                >
                  + 新建群组
                </button>
              )}
            </div>
          </div>

          <div className="grp-sidebar-tools">
            <input
              type="text"
              className="grp-search-input"
              placeholder="筛选群 ID / 成员..."
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              aria-label="筛选群组"
            />
          </div>

          <div className="grp-list">
            {groupsLoading && groups.length === 0 ? (
              <div className="grp-empty">正在加载群组列表...</div>
            ) : filteredGroups.length === 0 ? (
              <div className="grp-empty">
                {groups.length === 0 ? "暂无群组记录" : "未找到匹配的群组"}
              </div>
            ) : (
              filteredGroups.map((g) => {
                const st = groupStatusMeta(g.status);
                const selected = g.id === selectedGroupId;
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`grp-list-item ${selected ? "grp-list-item--active" : ""}`}
                    onClick={() => setSelectedGroupId(g.id)}
                  >
                    <div className="grp-list-item-top">
                      <span className="grp-id-text" title={g.id}>
                        {g.id}
                      </span>
                      <span className={`grp-badge grp-badge--${st.tone}`}>{st.label}</span>
                    </div>
                    <div className="grp-list-meta">
                      <span>{g.members.length} 名成员</span>
                      <span
                        className={`grp-badge ${
                          g.agentEnabled ? "grp-badge--primary" : "grp-badge--neutral"
                        }`}
                      >
                        Agent {g.agentEnabled ? "开" : "关"}
                      </span>
                      <span
                        className={`grp-badge ${
                          g.autoKickEnabled ? "grp-badge--warn" : "grp-badge--neutral"
                        }`}
                      >
                        踢人 {g.autoKickEnabled ? "开" : "关"}
                      </span>
                      {g.activeAgentRunId && (
                        <span className="grp-badge grp-badge--warn">Agent 执行中</span>
                      )}
                      {g.activeSequenceRunId && (
                        <span className="grp-badge grp-badge--neutral">序列中</span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* 右侧主操作区 */}
        <section className="grp-main" aria-label="群组详情与业务操作台">
          {!selectedGroup ? (
            <div className="grp-card grp-empty-main">
              <div>请从左侧选择一个群组查看消息与 Agent 运行详情</div>
              {!viewer && (
                <button
                  type="button"
                  className="grp-btn grp-btn--primary"
                  onClick={openCreateModal}
                  disabled={creatingGroup}
                >
                  + 新建群组
                </button>
              )}
            </div>
          ) : (
            <>
              {/* 群详情头部与开关 */}
              <div className="grp-card grp-detail-head">
                <div className="grp-detail-row">
                  <div className="grp-detail-ident">
                    <div className="grp-detail-title-line">
                      <h3 className="grp-detail-title">{selectedGroup.id}</h3>
                      <span
                        className={`grp-badge grp-badge--${groupStatusMeta(selectedGroup.status).tone}`}
                      >
                        {groupStatusMeta(selectedGroup.status).label}
                      </span>
                      {viewer && <span className="grp-badge grp-badge--neutral">只读视图</span>}
                    </div>
                    <div className="grp-detail-sub">
                      <span>
                        群主账号：
                        <strong className="grp-id-text">
                          {selectedGroup.members.find(
                            (m) => m.accountId === selectedGroup.creatorAccountId
                          )?.platformUserId ?? selectedGroup.creatorAccountId}
                        </strong>
                      </span>
                      {selectedGroup.activeAgentRunId && (
                        <button
                          type="button"
                          className="grp-badge grp-badge--warn grp-badge--clickable"
                          onClick={() =>
                            void fetchAgentRunDetail(selectedGroup.activeAgentRunId as string)
                          }
                        >
                          当前 Agent 运行：{selectedGroup.activeAgentRunId}
                        </button>
                      )}
                      {selectedGroup.activeSequenceRunId && (
                        <span className="grp-badge grp-badge--neutral">
                          活跃定时序列：{selectedGroup.activeSequenceRunId}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 管理员控制项 vs viewer / left 只读徽章 */}
                  <div className="grp-controls">
                    {!canWriteGroup ? (
                      <>
                        <span
                          className={`grp-badge ${
                            selectedGroup.agentEnabled ? "grp-badge--primary" : "grp-badge--neutral"
                          }`}
                        >
                          Agent 响应：{selectedGroup.agentEnabled ? "已开启" : "已关闭"}
                        </span>
                        <span
                          className={`grp-badge ${
                            selectedGroup.autoKickEnabled ? "grp-badge--warn" : "grp-badge--neutral"
                          }`}
                        >
                          自动踢人：{selectedGroup.autoKickEnabled ? "已开启" : "已关闭"}
                        </span>
                      </>
                    ) : (
                      <>
                        <div className="grp-switch-wrap">
                          <span>Agent 响应</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={selectedGroup.agentEnabled}
                            aria-label="切换 Agent 响应开关"
                            className={`grp-switch ${
                              selectedGroup.agentEnabled ? "grp-switch--on" : ""
                            }`}
                            disabled={patchingField !== null || leavingAll}
                            onClick={() => void handleToggleSwitch("agentEnabled")}
                          >
                            <span className="grp-switch-thumb" />
                          </button>
                        </div>

                        <div className="grp-switch-wrap">
                          <span>自动踢人</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={selectedGroup.autoKickEnabled}
                            aria-label="切换自动踢人开关"
                            className={`grp-switch ${
                              selectedGroup.autoKickEnabled ? "grp-switch--on" : ""
                            }`}
                            disabled={patchingField !== null || leavingAll}
                            onClick={() => void handleToggleSwitch("autoKickEnabled")}
                          >
                            <span className="grp-switch-thumb" />
                          </button>
                        </div>

                        <button
                          type="button"
                          className="grp-btn grp-btn--danger"
                          disabled={leavingAll || patchingField !== null}
                          onClick={() => setConfirmLeaveOpen(true)}
                        >
                          {leavingAll ? "退群中..." : "全员退群"}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* 群成员与角色列表 */}
                <div className="grp-members-bar" aria-label="群成员列表">
                  <span className="grp-members-label">
                    群成员 ({selectedGroup.members.length})：
                  </span>
                  {selectedGroup.members.length === 0 ? (
                    <span className="grp-composer-hint">暂无成员信息</span>
                  ) : (
                    selectedGroup.members.map((m) => {
                      const acc = accountMap.get(m.accountId);
                      const online = acc ? isOnlineStatus(acc.status) : false;
                      const isCreator =
                        m.accountId === selectedGroup.creatorAccountId ||
                        m.role.toLowerCase() === "owner" ||
                        m.role.toLowerCase() === "creator";
                      return (
                        <span
                          key={`${m.accountId}-${m.platformUserId}`}
                          className="grp-member-chip"
                          title={`accountId: ${m.accountId} | 状态: ${acc?.status ?? "未知"}`}
                        >
                          <span
                            className={`grp-dot ${online ? "grp-dot--online" : "grp-dot--offline"}`}
                          />
                          <span>{m.platformUserId}</span>
                          <span
                            className={`grp-badge ${
                              isCreator ? "grp-badge--primary" : "grp-badge--neutral"
                            }`}
                          >
                            {roleLabel(m.role)}
                          </span>
                        </span>
                      );
                    })
                  )}
                </div>
              </div>

              {/* 下方双栏：聊天气泡 + Agent 运行记录 */}
              <div className="grp-workspace-grid">
                {/* 群聊消息面板 */}
                <div className="grp-card grp-chat-panel">
                  <div className="grp-panel-head">
                    <h4 className="grp-panel-title">
                      群聊消息
                      <span className="grp-count">{messages.length}</span>
                    </h4>
                    <button
                      type="button"
                      className="grp-btn grp-btn--sm"
                      disabled={messagesLoading}
                      onClick={() => void fetchLatestMessages(selectedGroup.id, false)}
                    >
                      {messagesLoading ? "同步中" : "同步最新"}
                    </button>
                  </div>

                  <div className="grp-messages-scroll" ref={messagesBoxRef}>
                    {nextCursor && (
                      <div className="grp-load-more-wrap">
                        <button
                          type="button"
                          className="grp-btn grp-btn--sm"
                          disabled={loadingOlder}
                          onClick={() => void handleLoadOlderMessages()}
                        >
                          {loadingOlder ? "正在加载更早消息..." : "加载更早消息"}
                        </button>
                      </div>
                    )}

                    {messagesLoading && messages.length === 0 ? (
                      <div className="grp-empty">正在加载消息记录...</div>
                    ) : messages.length === 0 ? (
                      <div className="grp-empty">该群暂无消息记录</div>
                    ) : (
                      messages.map((m) => {
                        const matchedMember = selectedGroup.members.find(
                          (mem) => mem.platformUserId === m.senderPlatformUserId
                        );
                        const delivText = deliveryStatusLabel(m.deliveryStatus);
                        const isFailed =
                          Boolean(m.failCode) ||
                          String(m.deliveryStatus ?? "").toLowerCase() === "failed";
                        return (
                          <div
                            key={messageKey(m)}
                            className={`grp-msg-row ${m.isOwn ? "grp-msg-row--own" : ""}`}
                          >
                            <div className="grp-msg-meta">
                              <span className="grp-msg-sender">{m.senderPlatformUserId}</span>
                              {matchedMember && (
                                <span className="grp-badge grp-badge--neutral">
                                  {roleLabel(matchedMember.role)}
                                </span>
                              )}
                              {!m.isOwn && !matchedMember && (
                                <span className="grp-badge grp-badge--warn">外部用户</span>
                              )}
                              <span>{formatTime(m.sentAt)}</span>
                            </div>
                            <div className="grp-msg-bubble">{m.text}</div>
                            {(delivText || m.failCode || m.msgId) && (
                              <div className="grp-msg-foot">
                                {delivText && (
                                  <span className={isFailed ? "grp-msg-fail" : undefined}>
                                    {delivText}
                                  </span>
                                )}
                                {m.failCode && (
                                  <span className="grp-msg-fail">错误码：{m.failCode}</span>
                                )}
                                {m.msgId && <span title={m.msgId}>#{m.msgId.slice(-8)}</span>}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* 消息操作栏：仅管理员且非 left 群显示 */}
                  {!canWriteGroup ? (
                    <div className="grp-readonly-bar">
                      {viewer
                        ? "当前为只读权限，仅可查看消息与运行审计记录"
                        : "该群组已退出（left），已隐藏所有写操作，仅可查看历史消息与运行记录"}
                    </div>
                  ) : (
                    <div className="grp-composer">
                      <div className="grp-composer-tabs">
                        <div className="grp-tab-group" role="tablist" aria-label="发信模式">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={composerMode === "send"}
                            className={`grp-tab ${composerMode === "send" ? "grp-tab--active" : ""}`}
                            onClick={() => setComposerMode("send")}
                          >
                            以群成员发送
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={composerMode === "simulate"}
                            className={`grp-tab ${
                              composerMode === "simulate" ? "grp-tab--active" : ""
                            }`}
                            onClick={() => setComposerMode("simulate")}
                          >
                            模拟外部来信
                          </button>
                        </div>

                        {composerMode === "send" ? (
                          <select
                            className="grp-select"
                            value={sendAccountId}
                            onChange={(e) => setSendAccountId(e.target.value)}
                            disabled={sendingMsg || selectedGroup.members.length === 0}
                            aria-label="选择发言群成员"
                          >
                            {selectedGroup.members.length === 0 ? (
                              <option value="">无可用群成员</option>
                            ) : (
                              selectedGroup.members.map((m) => {
                                const acc = accountMap.get(m.accountId);
                                const statusTag = acc
                                  ? isOnlineStatus(acc.status)
                                    ? "在线"
                                    : acc.status
                                  : "未知";
                                return (
                                  <option key={m.accountId} value={m.accountId}>
                                    {m.platformUserId}（{roleLabel(m.role)} · {statusTag}）
                                  </option>
                                );
                              })
                            )}
                          </select>
                        ) : (
                          <span className="grp-badge grp-badge--warn">
                            将以外部来信注入群聊并触发规则
                          </span>
                        )}
                      </div>

                      <div className="grp-composer-input-row">
                        <textarea
                          className="grp-textarea"
                          placeholder={
                            composerMode === "send"
                              ? "输入以所选群成员身份发送的消息内容（Ctrl/Cmd + Enter 发送）"
                              : "输入模拟外部用户发来的消息内容（Ctrl/Cmd + Enter 提交）"
                          }
                          value={composerText}
                          onChange={(e) => setComposerText(e.target.value)}
                          onKeyDown={handleComposerKeyDown}
                          disabled={sendingMsg}
                        />
                        <button
                          type="button"
                          className="grp-btn grp-btn--primary"
                          disabled={
                            sendingMsg ||
                            composerText.trim().length === 0 ||
                            (composerMode === "send" && !sendAccountId)
                          }
                          onClick={() => void handleSendMessage()}
                        >
                          {sendingMsg
                            ? "发送中..."
                            : composerMode === "send"
                              ? "发送消息"
                              : "模拟来信"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Agent 运行记录面板 */}
                <div className="grp-card grp-runs-panel">
                  <div className="grp-panel-head">
                    <h4 className="grp-panel-title">
                      Agent 运行记录
                      <span className="grp-count">{agentRuns.length}</span>
                    </h4>
                    <button
                      type="button"
                      className="grp-btn grp-btn--sm"
                      disabled={runsLoading}
                      onClick={() => void fetchAgentRuns(selectedGroup.id, true)}
                    >
                      {runsLoading ? "加载中" : "刷新"}
                    </button>
                  </div>

                  {blockedRunsCount > 0 && (
                    <div role="alert" className="grp-blocked-alert">
                      <span>!</span>
                      <span>发现 {blockedRunsCount} 条 BLOCKED（已拦截）运行记录，请点击核查</span>
                    </div>
                  )}

                  <div className="grp-runs-list">
                    {runsLoading && agentRuns.length === 0 ? (
                      <div className="grp-empty">正在加载运行记录...</div>
                    ) : agentRuns.length === 0 ? (
                      <div className="grp-empty">暂无 Agent 运行记录</div>
                    ) : (
                      agentRuns.map((run) => {
                        const blocked = isBlockedRun(run);
                        const meta = runStatusMeta(run);
                        return (
                          <button
                            key={run.id}
                            type="button"
                            className={`grp-run-item ${blocked ? "grp-run-item--blocked" : ""}`}
                            onClick={() => void fetchAgentRunDetail(run.id)}
                          >
                            <div className="grp-run-top">
                              <span className="grp-id-text" title={run.id}>
                                {run.id}
                              </span>
                              <span className={`grp-badge grp-badge--${meta.tone}`}>
                                {meta.label}
                              </span>
                            </div>
                            {run.endReason && (
                              <div className="grp-list-meta">
                                <span>结束原因：{run.endReason}</span>
                              </div>
                            )}
                            {run.summary && <div className="grp-run-summary">{run.summary}</div>}
                            <div className="grp-run-foot">
                              <span>
                                {formatTime(run.updatedAt ?? run.startedAt ?? run.createdAt)}
                              </span>
                              <span style={{ color: "var(--grp-primary)", fontWeight: 600 }}>
                                查看全详情 →
                              </span>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      {/* 弹窗 1：管理员新建群组 */}
      {!viewer && createOpen && (
        <div
          className="grp-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="grp-create-title"
          onClick={() => {
            if (!creatingGroup) setCreateOpen(false);
          }}
        >
          <div className="grp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="grp-modal-head">
              <h3 id="grp-create-title" className="grp-modal-title">
                新建群组（选择在线账号）
              </h3>
              <button
                type="button"
                className="grp-btn grp-btn--sm"
                disabled={creatingGroup}
                onClick={() => setCreateOpen(false)}
              >
                关闭
              </button>
            </div>

            <div className="grp-modal-body">
              <div className="grp-create-summary">
                <div>
                  在线可用账号：<strong>{onlineAccounts.length}</strong> /{" "}
                  {normalizedAccounts.length}（需勾选至少 2 个在线账号：1 名群主 + 至少 1 名成员）
                </div>
                <div>
                  当前已选群主：
                  <strong>
                    {createCreatorId
                      ? accountMap.get(createCreatorId)?.platformUserId ?? createCreatorId
                      : "未选择"}
                  </strong>
                  {" ｜ "}成员：<strong>{createMemberIds.length}</strong> 名
                </div>
              </div>

              {onlineAccounts.length < 2 ? (
                <div role="alert" className="grp-banner grp-banner--error">
                  在线账号不足 2 个，无法创建群组。请先确保至少有 2 个账号处于 online 状态。
                </div>
              ) : (
                <div className="grp-acc-list">
                  {onlineAccounts.map((acc) => {
                    const checked = createCheckedIds.includes(acc.id);
                    const isCreator = createCreatorId === acc.id;
                    return (
                      <div
                        key={acc.id}
                        className={`grp-acc-row ${checked ? "grp-acc-row--checked" : ""}`}
                      >
                        <label className="grp-acc-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={creatingGroup}
                            onChange={() => toggleCreateAccount(acc.id)}
                          />
                          <div className="grp-acc-info">
                            <span className="grp-acc-name">{acc.platformUserId}</span>
                            <span className="grp-acc-id">{acc.id}</span>
                          </div>
                        </label>

                        <button
                          type="button"
                          className={`grp-btn grp-btn--sm ${
                            isCreator ? "grp-btn--primary" : ""
                          }`}
                          disabled={creatingGroup}
                          onClick={() => selectCreatorAccount(acc.id)}
                        >
                          {isCreator ? "当前群主" : "设为群主"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="grp-modal-foot">
              <button
                type="button"
                className="grp-btn"
                disabled={creatingGroup}
                onClick={() => setCreateOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="grp-btn grp-btn--primary"
                disabled={!canSubmitCreate}
                onClick={() => void handleCreateGroup()}
              >
                {creatingGroup ? "提交中..." : "确认创建群组"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 2：全员退群二次确认 */}
      {canWriteGroup && confirmLeaveOpen && selectedGroup && (
        <div
          className="grp-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="grp-leave-title"
          onClick={() => {
            if (!leavingAll) setConfirmLeaveOpen(false);
          }}
        >
          <div className="grp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="grp-modal-head">
              <h3 id="grp-leave-title" className="grp-modal-title">
                确认全员退群
              </h3>
              <button
                type="button"
                className="grp-btn grp-btn--sm"
                disabled={leavingAll}
                onClick={() => setConfirmLeaveOpen(false)}
              >
                关闭
              </button>
            </div>

            <div className="grp-modal-body">
              <div className="grp-banner grp-banner--error">
                该操作将使群组 <strong className="grp-id-text">{selectedGroup.id}</strong> 内的全部{" "}
                <strong>{selectedGroup.members.length}</strong> 个己方账号退出群聊，且不可撤销。
              </div>
              <div style={{ color: "var(--grp-ink-muted)" }}>
                请再次确认是否执行 <code>POST /api/groups/{selectedGroup.id}/leave-all</code>？
              </div>
            </div>

            <div className="grp-modal-foot">
              <button
                type="button"
                className="grp-btn"
                disabled={leavingAll}
                onClick={() => setConfirmLeaveOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="grp-btn grp-btn--danger-solid"
                disabled={leavingAll}
                onClick={() => void handleConfirmLeaveAll()}
              >
                {leavingAll ? "正在执行退群..." : "确认全员退群"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 3：Agent Run 全详情 */}
      {detailRunId && (
        <div
          className="grp-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="grp-run-detail-title"
          onClick={closeRunDetail}
        >
          <div
            className="grp-modal grp-modal--wide"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="grp-modal-head">
              <h3 id="grp-run-detail-title" className="grp-modal-title">
                <span>Agent 运行详情</span>
                <span className="grp-id-text">{detailRunId}</span>
                {detailRun && (
                  <span className={`grp-badge grp-badge--${runStatusMeta(detailRun).tone}`}>
                    {runStatusMeta(detailRun).label}
                  </span>
                )}
              </h3>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="grp-btn grp-btn--sm"
                  disabled={detailLoading}
                  onClick={() => void fetchAgentRunDetail(detailRunId, true)}
                >
                  {detailLoading ? "刷新中" : "刷新"}
                </button>
                <button
                  type="button"
                  className="grp-btn grp-btn--sm"
                  onClick={closeRunDetail}
                >
                  关闭
                </button>
              </div>
            </div>

            <div className="grp-modal-body">
              {detailError && (
                <div role="alert" className="grp-banner grp-banner--error">
                  {detailError}
                </div>
              )}

              {detailLoading && !detailRun ? (
                <div className="grp-empty">正在加载运行步骤详情...</div>
              ) : detailRun ? (
                <>
                  {isBlockedRun(detailRun) && (
                    <div role="alert" className="grp-banner grp-banner--error">
                      <strong>BLOCKED 拦截告警：</strong>
                      本次 Agent 运行处于 blocked 状态，请检查下方步骤的 auditVerdict 与错误码。
                    </div>
                  )}

                  <div className="grp-run-detail-meta">
                    <div className="grp-kv">
                      <span className="grp-kv-label">运行状态 (status)</span>
                      <span className="grp-kv-val">{detailRun.status}</span>
                    </div>
                    <div className="grp-kv">
                      <span className="grp-kv-label">结束原因 (endReason)</span>
                      <span className="grp-kv-val">{detailRun.endReason || "—"}</span>
                    </div>
                    <div className="grp-kv grp-kv--full">
                      <span className="grp-kv-label">运行摘要 (summary)</span>
                      <span className="grp-kv-val">{detailRun.summary || "—"}</span>
                    </div>
                  </div>

                  <div>
                    <h4 className="grp-panel-title" style={{ marginBottom: 8 }}>
                      执行步骤详情 (steps)
                      <span className="grp-count">{detailRun.steps?.length ?? 0}</span>
                    </h4>

                    {!detailRun.steps || detailRun.steps.length === 0 ? (
                      <div className="grp-empty">暂无步骤详情</div>
                    ) : (
                      <div className="grp-steps-list">
                        {detailRun.steps.map((step, idx) => {
                          const stepBlocked = isBlockedStep(step);
                          const stepErr = Boolean(step.isError || step.errorCode);
                          const verdictLower = String(step.auditVerdict ?? "").toLowerCase();
                          const verdictTone = stepBlocked
                            ? "blocked"
                            : verdictLower === "allow" || verdictLower === "allowed" || verdictLower === "pass"
                              ? "primary"
                              : verdictLower
                                ? "warn"
                                : "neutral";
                          return (
                            <div
                              key={`${step.toolUseId ?? "step"}-${idx}`}
                              className={`grp-step-card ${
                                stepBlocked
                                  ? "grp-step-card--blocked"
                                  : stepErr
                                    ? "grp-step-card--error"
                                    : ""
                              }`}
                            >
                              <div className="grp-step-head">
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  <strong>#{idx + 1}</strong>
                                  {step.kind && (
                                    <span className="grp-badge grp-badge--neutral">
                                      kind: {step.kind}
                                    </span>
                                  )}
                                  {step.name && (
                                    <span className="grp-id-text">name: {step.name}</span>
                                  )}
                                  {step.toolUseId && (
                                    <span className="grp-acc-id">
                                      toolUseId: {step.toolUseId}
                                    </span>
                                  )}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  {step.auditVerdict && (
                                    <span className={`grp-badge grp-badge--${verdictTone}`}>
                                      auditVerdict: {step.auditVerdict}
                                    </span>
                                  )}
                                  {step.isError && (
                                    <span className="grp-badge grp-badge--danger">
                                      isError: true
                                    </span>
                                  )}
                                  {step.errorCode && (
                                    <span className="grp-badge grp-badge--danger">
                                      errorCode: {step.errorCode}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div className="grp-step-body">
                                <div className="grp-kv">
                                  <span className="grp-kv-label">输入参数 (input)</span>
                                  <pre className="grp-pre">{formatPayload(step.input)}</pre>
                                </div>

                                <div className="grp-kv">
                                  <span className="grp-kv-label">结果摘要 (resultSummary)</span>
                                  <div className="grp-kv-val">{step.resultSummary || "—"}</div>
                                </div>

                                <div className="grp-kv">
                                  <span className="grp-kv-label">原始响应 (rawResponse)</span>
                                  <pre className="grp-pre">{formatPayload(step.rawResponse)}</pre>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>

            <div className="grp-modal-foot">
              <button type="button" className="grp-btn" onClick={closeRunDetail}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
