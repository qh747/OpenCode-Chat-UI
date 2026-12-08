import type {
  AttachmentPreview,
  Catalog,
  ConnectionState,
  EditorFile,
  FormInfo,
  GitInfo,
  HistoryGroup,
  HostToWeb,
  QueuedMessage,
  Snapshot,
  WebToHost,
} from "../src/webview/protocol";
import type { SubmitKey } from "../src/util/composer-keys";
import type {
  AssistantContent,
  AssistantMessage,
  FileDiffInfo,
  MessageInfo,
  PermissionRequest,
} from "../src/opencode/types";
import type { SegmentKind } from "../src/util/live-segments";
import type { SubagentJob } from "../src/util/subagents";
import { locatePart } from "../src/util/live-segments";

export interface ChatState {
  connection: ConnectionState;
  version?: string;
  connectionError?: string;
  compatWarning?: string;
  sessionID?: string;
  title?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  busy: boolean;
  queue: QueuedMessage[];
  queuePaused: boolean;
  /** Pending session forms (the `question` tool) awaiting an answer. */
  forms: FormInfo[];
  /** Subagents currently running under this session. */
  subagents: SubagentJob[];
  /** True when the open session is a subagent's child session. */
  isSubagentSession: boolean;
  /** The parent of the open session; the back button's target. */
  parentSessionID?: string;
  messages: MessageInfo[];
  /** True when the server may still have older messages beyond the loaded pages. */
  hasEarlier: boolean;
  /** True while a backfill fetch of older messages is in flight. */
  loadingEarlier: boolean;
  pending: PermissionRequest[];
  diffs: FileDiffInfo[];
  catalog: Catalog;
  /** True once the first catalog (or snapshot carrying one) has arrived. */
  catalogLoaded: boolean;
  /** True once the host's first snapshot has been applied. */
  hydrated: boolean;
  errors: string[];
  fileResults: Record<string, { path: string; name: string }[]>;
  pickedPaths: Record<string, string[]>;
  /** 行内代码路径的悬浮手型校验结果（host stat：存在且非目录才 true）。 */
  pathOk: Record<string, boolean>;
  stagedImages: Record<string, { path: string; name: string }>;
  historyGroups: HistoryGroup[];
  /** Tokens of the latest billed assistant message — the context gauge value. */
  contextTokens?: number;
  /** Cache hit rate of the same message (0..1). */
  cacheHitRate?: number;
  /** Session timestamps, epoch ms — the session info panel. */
  created?: number;
  updated?: number;
  /** Server-computed session cost, USD (0 for subscription models). */
  cost?: number;
  workspacePath?: string;
  git?: GitInfo;
  editors: EditorFile[];
  previews: Record<string, AttachmentPreview>;
  submitKey: SubmitKey;
  showContextBar: boolean;
  maxVisibleDiffRows: number;
  /** 点 + 后、新会话落地前为 true——头部内联「创建中」反馈（spec Q10a）。 */
  creatingSession: boolean;
}

export const initialState: ChatState = {
  connection: "starting",
  busy: false,
  queue: [],
  queuePaused: false,
  forms: [],
  subagents: [],
  isSubagentSession: false,
  parentSessionID: undefined,
  messages: [],
  pending: [],
  diffs: [],
  catalog: { agents: [], models: [], commands: [], skills: [], recentModels: [] },
  catalogLoaded: false,
  hydrated: false,
  errors: [],
  fileResults: {},
  pickedPaths: {},
  pathOk: {},
  stagedImages: {},
  historyGroups: [],
  editors: [],
  previews: {},
  submitKey: "enter",
  showContextBar: true,
  maxVisibleDiffRows: 5,
  hasEarlier: false,
  loadingEarlier: false,
  creatingSession: false,
};

function applySnapshot(state: ChatState, snapshot: Snapshot): ChatState {
  return {
    ...state,
    sessionID: snapshot.sessionID,
    title: snapshot.title,
    agent: snapshot.agent,
    model: snapshot.model,
    busy: snapshot.busy,
    queue: snapshot.queue,
    queuePaused: snapshot.queuePaused,
    forms: snapshot.forms ?? state.forms,
    subagents: snapshot.subagents ?? [],
    isSubagentSession: snapshot.isSubagentSession ?? false,
    // 快照缺席即清除：父 id 是会话的属性，不是上一会话的遗留。
    parentSessionID: snapshot.parentSessionID,
    messages: snapshot.messages,
    hasEarlier: snapshot.hasEarlier ?? false,
    loadingEarlier: snapshot.loadingEarlier ?? false,
    pending: snapshot.pending,
    diffs: snapshot.diffs,
    catalog: snapshot.catalog,
    catalogLoaded: true,
    hydrated: true,
    contextTokens: snapshot.contextTokens,
    cacheHitRate: snapshot.cacheHitRate,
    workspacePath: snapshot.workspacePath,
    git: snapshot.git,
    editors: snapshot.editors ?? state.editors,
    // 会话隔离（问题 1 扩展面）：错误横幅、会话信息面板的时间/费用都
    // 属于旧会话，快照到达即清空，等新会话自己的 sessionMeta 补上。
    errors: [] as string[],
    created: undefined,
    updated: undefined,
    cost: undefined,
  };
}

type StreamPart = Extract<AssistantContent, { type: "text" } | { type: "reasoning" }>;

function partIndex(content: AssistantContent[], kind: SegmentKind, ordinal: number): number {
  return locatePart(content, kind, ordinal);
}

function ensurePart(
  content: AssistantContent[],
  kind: SegmentKind,
  ordinal: number,
): AssistantContent[] {
  if (partIndex(content, kind, ordinal) >= 0) {
    return content;
  }
  return [...content, { type: kind, text: "" } as StreamPart];
}

function editPart(
  content: AssistantContent[],
  kind: SegmentKind,
  ordinal: number,
  edit: (text: string) => string,
): AssistantContent[] {
  const ensured = ensurePart(content, kind, ordinal);
  const index = partIndex(ensured, kind, ordinal);
  const next = [...ensured];
  const part = next[index] as StreamPart;
  next[index] = { ...part, text: edit(part.text) };
  return next;
}

function withAssistant(
  state: ChatState,
  messageID: string,
  transform: (message: AssistantMessage) => AssistantMessage,
): ChatState {
  const index = state.messages.findIndex(
    (candidate) => candidate.type === "assistant" && candidate.id === messageID,
  );
  if (index < 0) {
    return state;
  }
  const messages = [...state.messages];
  messages[index] = transform(state.messages[index] as AssistantMessage);
  return { ...state, messages };
}

/** The first events of a turn can arrive before the message list mentions it. */
function ensureAssistant(state: ChatState, messageID: string): ChatState {
  const known = state.messages.some(
    (candidate) => candidate.type === "assistant" && candidate.id === messageID,
  );
  if (known) {
    return state;
  }
  const synthetic: AssistantMessage = {
    type: "assistant",
    id: messageID,
    time: { created: Date.now() },
    content: [],
  };
  return { ...state, messages: [...state.messages, synthetic] };
}

/**
 * 会话归属守卫:消息盖的章必须就是显示会话的章,否则丢弃(严格比对——
 * 空 `?? ""` 兜底标签永不匹配任何真实会话 ID)。此前十一个 case 的守卫
 * 逐字重复,收进这一个入口;可选 sessionID 的请求/响应类消息
 * (sessionMeta/fileResults/pickedPaths/imageStaged)语义不同(undefined
 * 表示「无会话时的合法落点」),不走这里。
 */
function sameSession(state: ChatState, sessionID: string): boolean {
  return sessionID === state.sessionID;
}

export function reducer(state: ChatState, message: HostToWeb): ChatState {
  switch (message.kind) {
    case "state": {
      const cleared = message.state === "connected" ? { errors: [] as string[] } : {};
      return {
        ...state,
        ...cleared,
        connection: message.state,
        version: message.version ?? state.version,
        connectionError: message.error,
        compatWarning: message.compatWarning,
        submitKey: message.composer?.submitKey ?? state.submitKey,
        showContextBar: message.composer?.showContextBar ?? state.showContextBar,
        maxVisibleDiffRows: message.diffList?.maxVisibleRows ?? state.maxVisibleDiffRows,
      };
    }
    case "snapshot":
      return applySnapshot(state, message.snapshot);
    case "catalog":
      return { ...state, catalog: message.catalog, catalogLoaded: true };
    case "editors":
      return { ...state, editors: message.editors };
    case "pathValidation": {
      // 行内代码悬浮手型的校验结果按 path 幂等合并。只有 ok=true 进状态：
      // false 保持 undefined 交由下条消息复验（流式期间早校验的半截路径
      // 不得永久黏住不亮——审查轮修复，spec .scratch/inline-open）。
      const pathOk = { ...state.pathOk };
      for (const result of message.results) {
        if (result.ok) {
          pathOk[result.path] = true;
        }
      }
      return { ...state, pathOk };
    }
    case "attachmentPreview":
      return {
        ...state,
        previews: { ...state.previews, [message.preview.requestId]: message.preview },
      };
    case "sessionMeta": {
      if (message.sessionID !== undefined && message.sessionID !== state.sessionID) {
        return state;
      }
      return {
        ...state,
        title: message.title ?? state.title,
        agent: message.agent ?? state.agent,
        model: message.model ?? state.model,
        busy: message.busy ?? state.busy,
        contextTokens: message.contextTokens ?? state.contextTokens,
        cacheHitRate: message.cacheHitRate ?? state.cacheHitRate,
        isSubagentSession: message.isSubagentSession ?? state.isSubagentSession,
        // parentSessionID 不是可独立缺省的属性：host 每条 meta 都整体下发，
        // 缺席即清除，不保留上一个子会话的父 id（评审修正：脏 id 与返回
        // 按钮的双重门控曾构成隐性耦合）。
        parentSessionID: message.parentSessionID,
        created: message.created ?? state.created,
        updated: message.updated ?? state.updated,
        cost: message.cost ?? state.cost,
      };
    }
    case "git": {
      return { ...state, git: message.git };
    }
    case "textStarted":
    case "reasoningStarted": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      const kind: SegmentKind = message.kind === "textStarted" ? "text" : "reasoning";
      const next = ensureAssistant(state, message.messageID);
      return withAssistant(next, message.messageID, (assistant) => ({
        ...assistant,
        content: ensurePart(assistant.content, kind, message.ordinal),
      }));
    }
    case "textDelta":
    case "reasoningDelta": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      const kind: SegmentKind = message.kind === "textDelta" ? "text" : "reasoning";
      const next = ensureAssistant(state, message.messageID);
      return withAssistant(next, message.messageID, (assistant) => ({
        ...assistant,
        content: editPart(assistant.content, kind, message.ordinal, (text) => text + message.delta),
      }));
    }
    case "textEnded":
    case "reasoningEnded": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      const kind: SegmentKind = message.kind === "textEnded" ? "text" : "reasoning";
      const next = ensureAssistant(state, message.messageID);
      return withAssistant(next, message.messageID, (assistant) => ({
        ...assistant,
        content: editPart(assistant.content, kind, message.ordinal, () => message.text),
      }));
    }
    case "messageContent": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      // The server's own content array wins over anything assembled locally.
      const next = ensureAssistant(state, message.messageID);
      return withAssistant(next, message.messageID, (assistant) => ({
        ...assistant,
        content: message.content,
      }));
    }
    case "messages": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      return {
        ...state,
        messages: message.messages,
        hasEarlier: message.hasEarlier ?? state.hasEarlier,
        loadingEarlier: message.loadingEarlier ?? state.loadingEarlier,
      };
    }
    case "busy": {
      // 广播消息的 sessionID 由类型保证必填,守卫只做严格归属比对。
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      // Inline failures belong to the turn that produced them: once a new turn
      // starts they no longer describe the current state of the conversation.
      return { ...state, busy: message.busy, errors: message.busy ? [] : state.errors };
    }
    case "queue": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      return { ...state, queue: message.queue, queuePaused: message.paused };
    }
    case "forms": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      return { ...state, forms: message.forms };
    }
    case "subagents": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      return { ...state, subagents: message.jobs };
    }
    case "permissions": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      return { ...state, pending: message.pending };
    }
    case "diffs": {
      if (!sameSession(state, message.sessionID)) {
        return state;
      }
      return { ...state, diffs: message.diffs };
    }
    case "error":
      return { ...state, errors: [...state.errors.slice(-2), message.message] };
    case "fileResults":
      // 附件检索结果归属发起请求时的会话（宿主在收到请求时盖章）：
      // 会话已切换的结果一律丢弃，避免 A 发起的补全/拾取串到 B。
      if (message.sessionID !== undefined && message.sessionID !== state.sessionID) {
        return state;
      }
      return { ...state, fileResults: { ...state.fileResults, [message.requestId]: message.results } };
    case "pickedPaths":
      if (message.sessionID !== undefined && message.sessionID !== state.sessionID) {
        return state;
      }
      return { ...state, pickedPaths: { ...state.pickedPaths, [message.requestId]: message.paths } };
    case "imageStaged":
      if (message.sessionID !== undefined && message.sessionID !== state.sessionID) {
        return state;
      }
      return {
        ...state,
        stagedImages: {
          ...state.stagedImages,
          [message.requestId]: { path: message.path, name: message.name },
        },
      };
    case "history":
      return { ...state, historyGroups: message.groups };
    case "creatingSession":
      return { ...state, creatingSession: message.creating };
    default:
      return state;
  }
}

/** Sender of WebToHost messages (Composer/App dispatch). */
export type Dispatch = (message: WebToHost) => void;

export type { HostToWeb };
