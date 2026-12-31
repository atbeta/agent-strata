import type {
  CompactionPart,
  Event,
  EventMessageRemoved,
  FilePart,
  Part,
  ReasoningPart,
  Session,
  TextPart,
  ToolPart,
  ToolState,
} from "@opencode-ai/sdk/v2";

export type Obj = Record<string, unknown>;
export type PendingUsers = Map<string, Part[]>;

export const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

export function asObject(value: unknown): Obj {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

export function asText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export function v2Agent(value: unknown): string {
  const name = asText(value);
  return name.toLowerCase() === "build" || name.toLowerCase() === "plan" ? name.toLowerCase() : name;
}

export function directoryOf(info: Obj): string {
  return asText(asObject(info.location).directory, asText(info.directory));
}

export function rawEnvelope(raw: unknown): Obj {
  if (!raw || typeof raw !== "object") return {};
  let envelope = raw as Obj;
  if (envelope.payload && typeof envelope.payload === "object") envelope = asObject(envelope.payload);
  return envelope;
}

/** A missing or blank id must not become the one key every part shares. */
function ident(value: unknown, fallback: string): string {
  const id = asText(value).trim();
  return id || fallback;
}

function fileUriPath(uri: string): string {
  if (!uri.startsWith("file:")) return "";
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return "";
  }
}

export function legacySession(raw: unknown): Session {
  const info = asObject(raw);
  const directory = directoryOf(info);
  const model = asObject(info.model);
  const time = asObject(info.time);
  const archived = optionalNumber(time.archived);
  const variant = optionalText(model.variant);
  const id = asText(info.id);
  const session: Session = {
    ...(info as Partial<Session>),
    id,
    projectID: asText(info.projectID),
    title: asText(info.title),
    slug: asText(info.slug, id),
    directory,
    path: asText(info.path, asText(info.subpath)),
    version: asText(info.version, "2"),
    model: info.model
      ? {
          id: asText(model.id, asText(model.modelID)),
          providerID: asText(model.providerID),
          ...(variant !== undefined ? { variant } : {}),
        }
      : undefined,
    time: {
      created: asNumber(time.created),
      updated: asNumber(time.updated, asNumber(time.created)),
      ...(archived !== undefined ? { archived } : {}),
    },
  };
  return session;
}

/**
 * A v2 attachment keeps its bytes at `source.uri` (or a bare `uri`). The
 * filename is only the label. Without the location, the transcript stores
 * `file_ref` as that label and the file cannot be opened.
 */
function filePart(messageID: string, sessionID: string, raw: Obj, index: number, held = false): FilePart & { held?: boolean } {
  const source = asObject(raw.source);
  const mime = asText(raw.mime, asText(source.mediaType, "application/octet-stream"));
  let uri = asText(raw.uri, asText(raw.url, asText(source.uri, asText(source.url))));
  if (!uri) {
    const data = asText(raw.data);
    if (data) uri = data.startsWith("data:") ? data : `data:${mime};base64,${data}`;
  }
  const filename = asText(raw.name, asText(raw.filename, asText(source.name)));
  const path = asText(source.path) || fileUriPath(uri) || (uri.startsWith("/") ? uri : "");
  const part: FilePart & { held?: boolean } = {
    id: ident(raw.id, `${messageID}:file:${index}`),
    messageID,
    sessionID,
    type: "file",
    mime,
    url: uri,
    filename: filename || path,
    ...(path ? { source: { type: "file", path, text: { value: "", start: 0, end: 0 } } } : {}),
    ...(held ? { held: true } : {}),
  };
  return part;
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((row) => {
        const item = asObject(row);
        return asText(item.text, asText(item.value));
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

/** Minimal attachment entry expected by the v1 attachment mapper and v2 tests. */
export interface ToolContentAttachment {
  type: "file";
  mime: string;
  url: string;
  filename?: string;
}

function legacyToolAttachments(content: unknown): ToolContentAttachment[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const files: ToolContentAttachment[] = [];
  for (const entry of content) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Obj;
    if (item.type !== "file" || typeof item.uri !== "string" || item.uri.length === 0) continue;
    const filename = asText(item.name);
    files.push({
      type: "file",
      mime: asText(item.mime, "application/octet-stream"),
      url: item.uri,
      ...(filename ? { filename } : {}),
    });
  }
  return files.length > 0 ? files : undefined;
}

function legacyTool(raw: Obj, messageID: string, sessionID: string, index = 0): ToolPart {
  const state = asObject(raw.state);
  const status = asText(state.status, "completed");
  const content = outputText(state.content);
  const reported = asObject(state.metadata);
  const time = asObject(raw.time);
  const metadata: Obj = {
    ...asObject(state.structured),
    ...(state.content !== undefined ? { content: state.content } : {}),
    ...(state.result !== undefined ? { result: state.result } : {}),
    ...(Array.isArray(reported.toolCalls) ? { toolCalls: reported.toolCalls } : {}),
  };
  let mappedState: ToolState;
  if (status === "error") {
    mappedState = {
      status: "error",
      input: asObject(state.input),
      error: asText(asObject(state.error).message, content || "tool failed"),
      time: { start: asNumber(time.created), end: asNumber(time.completed) },
      metadata,
    };
  } else if (status === "completed") {
    const attachments = legacyToolAttachments(state.content);
    const resolvedAttachments =
      attachments !== undefined
        ? attachments
        : Array.isArray(state.attachments)
          ? (state.attachments as FilePart[])
          : undefined;
    mappedState = {
      status: "completed",
      input: asObject(state.input),
      output: content || outputText(state.result),
      title: asText(state.title),
      time: { start: asNumber(time.created), end: asNumber(time.completed) },
      metadata,
      ...(resolvedAttachments !== undefined ? { attachments: resolvedAttachments as FilePart[] } : {}),
    };
  } else if (status === "pending") {
    mappedState = {
      status: "pending",
      input: asObject(state.input),
      raw: asText(state.raw),
    };
  } else {
    mappedState = {
      status: "running",
      input: asObject(state.input),
      time: { start: asNumber(time.created) },
      metadata,
    };
  }
  const partID = ident(raw.id, `${messageID}:tool:${index}`);
  return {
    id: partID,
    messageID,
    sessionID,
    type: "tool",
    tool: asText(raw.name, asText(raw.tool, "unknown")),
    callID: ident(raw.callID, ident(raw.id, partID)),
    state: mappedState,
  };
}

export function legacyMessage(raw: unknown, sessionID: string, parentID?: string) {
  const message = asObject(raw);
  const id = asText(message.id);
  const type = asText(message.type);
  const time = asObject(message.time);
  if (type === "user") {
    const files = asArray(message.files);
    const textPart: TextPart = {
      id: `${id}:text`,
      messageID: id,
      sessionID,
      type: "text",
      text: asText(message.text),
    };
    return {
      info: { id, sessionID, role: "user" as const, time },
      parts: [textPart, ...files.map((file, index) => filePart(id, sessionID, asObject(file), index))],
    };
  }
  if (type === "assistant") {
    const model = asObject(message.model);
    const content = asArray(message.content);
    const ordinals = new Map<string, number>();
    const parts: Part[] = content.map((rawPart, index) => {
      const part = asObject(rawPart);
      const kind = part.type === "reasoning" || part.type === "text" ? part.type : undefined;
      const ordinal = kind === undefined ? 0 : (ordinals.get(kind) ?? 0);
      if (kind !== undefined) ordinals.set(kind, ordinal + 1);
      const partID = ident(part.id, kind === undefined ? `${id}:${index}` : `${id}:${kind}:${ordinal}`);
      if (part.type === "tool") return legacyTool(part, id, sessionID, index);
      if (part.type === "reasoning") {
        const partTime = asObject(part.time);
        const reasoningPart: ReasoningPart = {
          id: partID,
          messageID: id,
          sessionID,
          type: "reasoning",
          text: asText(part.text),
          time: {
            start: asNumber(partTime.start),
            ...(optionalNumber(partTime.end) !== undefined ? { end: optionalNumber(partTime.end) } : {}),
          },
        };
        return reasoningPart;
      }
      const partTime = part.time !== undefined ? asObject(part.time) : undefined;
      const textPart: TextPart = {
        id: partID,
        messageID: id,
        sessionID,
        type: "text",
        text: asText(part.text),
        ...(partTime !== undefined
          ? {
              time: {
                start: asNumber(partTime.start),
                ...(optionalNumber(partTime.end) !== undefined ? { end: optionalNumber(partTime.end) } : {}),
              },
            }
          : {}),
      };
      return textPart;
    });
    return {
      info: {
        id,
        sessionID,
        role: "assistant" as const,
        parentID,
        time,
        providerID: asText(model.providerID),
        modelID: asText(model.id, asText(model.modelID)),
        ...(model.variant !== undefined ? { variant: model.variant } : {}),
        agent: asText(message.agent),
        cost: asNumber(message.cost),
        tokens: message.tokens ?? ZERO_TOKENS,
        finish: asText(message.finish),
        ...(message.error !== undefined ? { error: message.error } : {}),
      },
      parts,
    };
  }
  if (type === "shell") {
    const shellPart: ToolPart = {
      id: `${id}:shell`,
      messageID: id,
      sessionID,
      type: "tool",
      tool: "bash",
      callID: asText(message.callID, id),
      state:
        time.completed === undefined
          ? {
              status: "running",
              input: { command: asText(message.command) },
              time: { start: asNumber(time.created) },
            }
          : {
              status: "completed",
              input: { command: asText(message.command) },
              output: asText(message.output),
              title: "",
              metadata: {},
              time: { start: asNumber(time.created), end: asNumber(time.completed) },
            },
    };
    return {
      info: {
        id,
        sessionID,
        role: "assistant" as const,
        parentID,
        time,
        providerID: "",
        modelID: "",
        tokens: ZERO_TOKENS,
      },
      parts: [shellPart],
    };
  }
  if (type === "compaction") {
    const compactionPart: CompactionPart = {
      id: `${id}:compaction`,
      messageID: id,
      sessionID,
      type: "compaction",
      auto: message.reason === "auto",
    };
    return {
      info: {
        id,
        sessionID,
        role: "assistant" as const,
        parentID,
        time,
        providerID: "",
        modelID: "",
        tokens: ZERO_TOKENS,
      },
      parts: [compactionPart],
    };
  }
  return undefined;
}

function latestUserMessageID(pendingUsers: PendingUsers, sessionID: string): string | undefined {
  let messageID: string | undefined;
  for (const parts of pendingUsers.values()) {
    const part = parts.find((item) => item.sessionID === sessionID);
    if (part) messageID = part.messageID;
  }
  return messageID;
}

/**
 * A v2 permission row, in the shape the v1 mapper already understands.
 */
export function legacyPermission(raw: Obj): Obj {
  const source = asObject(raw.source);
  const tool = asObject(raw.tool);
  const messageID = asText(tool.messageID, asText(source.messageID));
  const callID = asText(tool.callID, asText(source.callID, asText(source.id)));
  const patterns = Array.isArray(raw.patterns) ? stringList(raw.patterns) : stringList(raw.resources);
  const always = Array.isArray(raw.always) ? stringList(raw.always) : stringList(raw.save);
  return {
    ...raw,
    permission: asText(raw.permission, asText(raw.action)),
    patterns,
    metadata: asObject(raw.metadata),
    always,
    ...(messageID || callID ? { tool: { messageID, callID } } : {}),
  };
}

/** Text with nothing in it does not become a part: an empty part retires the echo. */
function visibleInboxParts(parts: readonly Part[]): Part[] {
  return parts.filter((part) => part.type !== "text" || ("text" in part && Boolean(part.text)));
}

function inboxPartEvents(id: string, sessionID: string | undefined, parts: readonly Part[], time: number | undefined): Event[] {
  const visible = visibleInboxParts(parts);
  return visible.map(
    (part, index) =>
      ({
        id: `${id}:part:${index}`,
        type: "message.part.updated",
        properties: { sessionID, part, time, ...(index === visible.length - 1 ? { batchEnd: true } : {}) },
      }) as Event,
  );
}

function retirePendingFrom(pendingUsers: PendingUsers, sessionID: string, boundaryID: string): string[] {
  const retired = [boundaryID];
  if (!pendingUsers.has(boundaryID)) return retired;
  let seen = false;
  for (const [id, parts] of [...pendingUsers.entries()]) {
    if (id === boundaryID) {
      seen = true;
      pendingUsers.delete(id);
      continue;
    }
    if (seen && parts.some((part) => part.sessionID === sessionID)) {
      pendingUsers.delete(id);
      retired.push(id);
    }
  }
  return retired;
}

function makeEmptyTextPart(messageID: string, sessionID: string): TextPart {
  return { id: `${messageID}:text`, messageID, sessionID, type: "text", text: "" };
}

function makeHeldUserParts(messageID: string, sessionID: string, body: string, files: unknown[]): Part[] {
  const parts: Part[] = [];
  if (body) {
    const textPart: TextPart & { held: true } = {
      id: `${messageID}:text`,
      messageID,
      sessionID,
      type: "text",
      text: body,
      held: true,
    };
    parts.push(textPart);
  }
  files.forEach((file, index) => {
    parts.push(filePart(messageID, sessionID, asObject(file), index, true));
  });
  return parts;
}

/** Cast a synthetic or pass-through v2 wire frame into the SDK Event union. */
function wireEvent(frame: { id: string; type: string; properties: Obj }): Event {
  return frame as Event;
}

export function normalizeV2Events(raw: unknown, pendingUsers: PendingUsers): Event[] {
  const envelope = rawEnvelope(raw);
  const kind = asText(envelope.type);
  const data = asObject(envelope.properties && typeof envelope.properties === "object" ? envelope.properties : envelope.data);
  if (kind === "session.revert.committed") {
    const sessionID = asText(data.sessionID);
    const messageID = asText(data.to);
    if (!sessionID || !messageID) return [];
    const id = asText(envelope.id);
    const retired = retirePendingFrom(pendingUsers, sessionID, messageID);
    const removedEvents: Event[] = retired.map((mid, index) => {
      const properties: EventMessageRemoved["properties"] & { revertCommit?: boolean } = {
        sessionID,
        messageID: mid,
        ...(index === 0 ? { revertCommit: true } : {}),
      };
      const removed: EventMessageRemoved = {
        id: index === 0 ? id : id ? `${id}:removed:${mid}` : "",
        type: "message.removed",
        properties,
      };
      return removed;
    });
    return [
      ...removedEvents,
      wireEvent({
        id: id ? `${id}:revert-cleared` : "",
        type: "session.revert.cleared",
        properties: { sessionID },
      }),
    ];
  }
  const event = normalizeV2Event(raw, pendingUsers);
  if (!event) return [];
  if ((kind === "session.inbox.enqueued" || kind === "session.next.prompt.admitted") && event.type === "message.updated") {
    const props = event.properties as {
      sessionID?: string;
      info?: { id?: string; role?: string; time?: { created?: number } };
    };
    const messageID = props.info?.role === "user" ? props.info.id : undefined;
    const updates = inboxPartEvents(
      event.id,
      props.sessionID,
      messageID ? pendingUsers.get(messageID) ?? [] : [],
      props.info?.time?.created,
    );
    return updates.length > 0 ? [event, ...updates] : [event];
  }
  if (kind === "session.inbox.delivered") {
    const inboxID = asText(data.inboxID);
    const parts = pendingUsers.get(inboxID) ?? [];
    const updates = inboxPartEvents(
      asText(envelope.id, event.id),
      asText(data.sessionID),
      parts,
      asNumber(envelope.created),
    );
    if (updates.length > 0) {
      const sessionID = parts[0]?.sessionID ?? asText(data.sessionID);
      pendingUsers.set(inboxID, [makeEmptyTextPart(inboxID, sessionID)]);
    }
    return updates.length > 0 ? updates : [event];
  }
  if (kind === "session.next.prompted") {
    const messageID = asText(data.messageID);
    const parts = pendingUsers.get(messageID);
    if (parts?.length) {
      const sessionID = parts[0]?.sessionID ?? asText(data.sessionID);
      pendingUsers.set(messageID, [makeEmptyTextPart(messageID, sessionID)]);
    }
    return [event];
  }
  return [event];
}

export function normalizeV2Event(raw: unknown, pendingUsers: PendingUsers): Event | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  let envelope = raw as Obj;
  if (envelope.payload && typeof envelope.payload === "object") envelope = asObject(envelope.payload);
  const type = asText(envelope.type);
  if (!type) return undefined;
  const data = asObject(envelope.properties && typeof envelope.properties === "object" ? envelope.properties : envelope.data);
  const sessionID = asText(data.sessionID);
  const location = asObject(envelope.location);
  const id = asText(envelope.id);
  const base = wireEvent({ id, type, properties: data });
  if (type === "session.next.prompt.admitted") {
    const messageID = asText(data.messageID);
    const prompt = asObject(data.prompt);
    pendingUsers.set(messageID, makeHeldUserParts(messageID, sessionID, asText(prompt.text), asArray(prompt.files)));
    return wireEvent({
      id,
      type: "message.updated",
      properties: {
        sessionID,
        info: { id: messageID, sessionID, role: "user", time: { created: asNumber(envelope.created) } },
      },
    });
  }
  if (type === "session.inbox.enqueued" && asObject(data.item).type === "user") {
    const messageID = asText(data.inboxID);
    const payload = asObject(asObject(data.item).payload);
    pendingUsers.set(messageID, makeHeldUserParts(messageID, sessionID, asText(payload.text), asArray(payload.files)));
    return wireEvent({
      id,
      type: "message.updated",
      properties: {
        sessionID,
        info: { id: messageID, sessionID, role: "user", time: { created: asNumber(envelope.created) } },
      },
    });
  }
  if (type === "session.inbox.delivered") {
    const part = (pendingUsers.get(asText(data.inboxID)) ?? []).find(
      (item) => item.type !== "text" || ("text" in item && item.text),
    );
    if (part) {
      return {
        id,
        type: "message.part.updated",
        properties: { sessionID, part, time: asNumber(envelope.created) },
      };
    }
  }
  if (type === "session.inbox.cancelled" || type === "session.revert.committed") {
    const committed = type === "session.revert.committed";
    const messageID = asText(committed ? data.to : data.inboxID);
    if (!sessionID || !messageID) return undefined;
    if (committed) retirePendingFrom(pendingUsers, sessionID, messageID);
    else pendingUsers.delete(messageID);
    const properties: EventMessageRemoved["properties"] & { revertCommit?: boolean } = {
      sessionID,
      messageID,
      ...(committed ? { revertCommit: true } : {}),
    };
    const removed: EventMessageRemoved = { id, type: "message.removed", properties };
    return removed;
  }
  const withInfo = (eventType: "session.created" | "session.updated" | "session.deleted"): Event => {
    const rawInfo = asObject(data.info);
    const hasInfo = Object.keys(rawInfo).length > 0;
    const info = legacySession({
      ...rawInfo,
      id: asText(rawInfo.id, sessionID),
      location: hasInfo ? rawInfo.location : location,
      time: hasInfo ? rawInfo.time : { created: asNumber(envelope.created), updated: asNumber(envelope.created) },
    });
    return {
      id,
      type: eventType,
      properties: { sessionID: asText(info.id, sessionID), info },
    };
  };
  if (type === "session.created") return withInfo("session.created");
  if (["session.renamed", "session.metadata.updated", "session.usage.updated", "session.updated"].includes(type)) {
    return withInfo("session.updated");
  }
  if (type === "session.deleted") return withInfo("session.deleted");
  if (type === "session.execution.started") {
    return { id, type: "session.status", properties: { sessionID, status: { type: "busy" } } };
  }
  if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(type)) {
    return { id, type: "session.idle", properties: { sessionID } };
  }
  if (type === "session.step.started") {
    const model = asObject(data.model);
    const messageID = asText(data.assistantMessageID);
    return wireEvent({
      id,
      type: "message.updated",
      properties: {
        sessionID,
        info: {
          id: messageID,
          sessionID,
          role: "assistant",
          parentID: latestUserMessageID(pendingUsers, sessionID),
          time: { created: asNumber(data.started, asNumber(envelope.created)) },
          providerID: asText(model.providerID),
          modelID: asText(model.id),
          ...(model.variant !== undefined ? { variant: model.variant } : {}),
          agent: asText(data.agent),
          tokens: ZERO_TOKENS,
        },
      },
    });
  }
  if (type === "session.step.ended") return base;
  if (
    type === "session.text.started" ||
    type === "session.reasoning.started" ||
    type === "session.text.ended" ||
    type === "session.reasoning.ended"
  ) {
    const messageID = asText(data.assistantMessageID);
    const partID = `${messageID}:${type.split(".")[1]}:${asNumber(data.ordinal)}`;
    const part: (TextPart | ReasoningPart) & { ordinalFamily: true } = type.startsWith("session.reasoning")
      ? {
          id: partID,
          messageID,
          sessionID,
          type: "reasoning",
          text: asText(data.text),
          time: { start: asNumber(envelope.created) },
          ordinalFamily: true,
        }
      : {
          id: partID,
          messageID,
          sessionID,
          type: "text",
          text: asText(data.text),
          ordinalFamily: true,
        };
    return {
      id,
      type: "message.part.updated",
      properties: { sessionID, part, time: asNumber(envelope.created) },
    };
  }
  if (type === "session.text.delta" || type === "session.reasoning.delta") {
    const messageID = asText(data.assistantMessageID);
    return {
      id,
      type: "message.part.delta",
      properties: {
        sessionID,
        messageID,
        partID: `${messageID}:${type.split(".")[1]}:${asNumber(data.ordinal)}`,
        field: "text",
        delta: asText(data.delta),
      },
    };
  }
  if (type === "permission.asked" || type === "permission.v2.asked") {
    return wireEvent({ id, type: "permission.asked", properties: legacyPermission(data) });
  }
  if (type === "permission.replied" || type === "permission.v2.replied") {
    return wireEvent({
      id,
      type: "permission.replied",
      properties: {
        sessionID: asText(data.sessionID, sessionID),
        requestID: asText(data.requestID, asText(data.id)),
        reply: asText(data.reply, asText(data.decision)),
      },
    });
  }
  if (type === "session.revert.staged" || type === "session.revert.cleared") {
    return wireEvent({
      id,
      type,
      properties: {
        ...data,
        ...(data.messageID !== undefined ? { revert: { messageID: data.messageID } } : {}),
      },
    });
  }
  if (
    type === "session.compaction.started" ||
    type === "session.compaction.ended" ||
    type === "session.compaction.failed" ||
    type === "session.next.compaction.started" ||
    type === "session.next.compaction.ended"
  ) {
    const normalized = type.replace(/^session\.next\./, "session.");
    return wireEvent({
      id,
      type: normalized,
      properties: {
        ...data,
        time: asNumber(data.timestamp, asNumber(envelope.created)),
      },
    });
  }
  return base;
}

export function historyParts(events: unknown[]): Part[] {
  const parts = new Map<string, Part>();
  const pending: PendingUsers = new Map();
  for (const raw of events) {
    const event = normalizeV2Event(raw, pending);
    if (!event) continue;
    if (event.type === "message.part.updated") {
      const part = event.properties.part;
      parts.set(part.id, part);
      continue;
    }
    if (event.type === "message.part.delta") {
      const delta = event.properties;
      const previous = parts.get(delta.partID);
      if (previous && (previous.type === "text" || previous.type === "reasoning")) {
        parts.set(delta.partID, { ...previous, text: previous.text + delta.delta });
      }
    }
  }
  return [...parts.values()];
}
