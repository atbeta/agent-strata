import {
  createOpencodeClient,
  type Event,
  type FilePartInput,
  type OpencodeClient,
  type Part,
  type Session,
} from "@opencode-ai/sdk/v2";
import type { OpencodePromptPart } from "./types";
import { OPENCODE_MAPPER_EVENT_TYPES } from "./mapping/mapper";
import { checkEventEnvelope, checkRows, type CompatSignal } from "./compat-observe";

type Obj = Record<string, unknown>;
type ClientConfig = NonNullable<Parameters<typeof createOpencodeClient>[0]>;

/** The event names the mapper reads. A v2 frame in one of them is not lost. */
const MAPPED_TYPES = OPENCODE_MAPPER_EVENT_TYPES;

/**
 * The v2 event types this build has no mapping for, named once per process.
 *
 * The v2 vocabulary is wider than the mapper's, and a frame the mapper does
 * not know is dropped without a word. The next question — "why did the
 * session stop updating?" — then has no answer to work from. Each type is
 * named once, so the log says what the server speaks without saying it again
 * on every reconnect.
 */
const unnamedTypes = new Set<string>();

const zeroTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

function object(value: unknown): Obj {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function number(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function v2Agent(value: unknown): string {
  const name = text(value);
  return name.toLowerCase() === "build" || name.toLowerCase() === "plan" ? name.toLowerCase() : name;
}

function directoryOf(info: Obj): string {
  return text(object(info.location).directory, text(info.directory));
}

function legacySession(raw: unknown): Session {
  const info = object(raw);
  const directory = directoryOf(info);
  const model = object(info.model);
  return {
    ...info,
    slug: text(info.slug, text(info.id)),
    directory,
    path: text(info.path, text(info.subpath)),
    version: text(info.version, "2"),
    model: info.model
      ? {
          id: text(model.id, text(model.modelID)),
          providerID: text(model.providerID),
          ...(model.variant !== undefined ? { variant: model.variant } : {}),
        }
      : undefined,
    time: {
      created: number(object(info.time).created),
      updated: number(object(info.time).updated, number(object(info.time).created)),
      ...(object(info.time).archived !== undefined ? { archived: object(info.time).archived } : {}),
    },
  } as unknown as Session;
}

function partBase(messageID: string, sessionID: string, id: string): Obj {
  return { id, messageID, sessionID };
}

/** A missing or blank id must not become the one key every part shares. */
function ident(value: unknown, fallback: string): string {
  const id = text(value).trim();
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

/**
 * A v2 attachment keeps its bytes at `source.uri` (or a bare `uri`). The
 * filename is only the label. Without the location, the transcript stores
 * `file_ref` as that label and the file cannot be opened.
 */
function filePart(messageID: string, sessionID: string, raw: Obj, index: number): Part {
  const source = object(raw.source);
  const mime = text(raw.mime, text(source.mediaType, "application/octet-stream"));
  let uri = text(raw.uri, text(raw.url, text(source.uri, text(source.url))));
  if (!uri) {
    // An inline file carries its bytes as base64 in `data` — without them a
    // pasted image degrades to a name-only chip.
    const data = text(raw.data);
    if (data) uri = data.startsWith("data:") ? data : `data:${mime};base64,${data}`;
  }
  const filename = text(raw.name, text(raw.filename, text(source.name)));
  const path = text(source.path) || fileUriPath(uri) || (uri.startsWith("/") ? uri : "");
  return {
    ...partBase(messageID, sessionID, ident(raw.id, `${messageID}:file:${index}`)),
    type: "file",
    mime,
    url: uri,
    filename: filename || path,
    ...(path ? { source: { type: "file", path } } : {}),
  } as unknown as Part;
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((row) => {
        const item = object(row);
        return text(item.text, text(item.value));
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

/**
 * A v2 tool's file content blocks, in the v1 FilePart shape the existing
 * attachment mapper already handles. `state.content` may hold text and
 * {type:"file", uri, mime} blocks; `state.attachments` is the v1 spelling.
 */
function legacyToolAttachments(content: unknown): Extract<Part, { type: "file" }>[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const files: Extract<Part, { type: "file" }>[] = [];
  for (const entry of content) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Obj;
    if (item.type !== "file" || typeof item.uri !== "string" || item.uri.length === 0) continue;
    const filename = text(item.name);
    files.push({
      type: "file",
      mime: text(item.mime, "application/octet-stream"),
      url: item.uri,
      ...(filename ? { filename } : {}),
    } as unknown as Extract<Part, { type: "file" }>);
  }
  return files.length > 0 ? files : undefined;
}

function legacyTool(raw: Obj, messageID: string, sessionID: string, index = 0): Part {
  const state = object(raw.state);
  const status = text(state.status, "completed");
  const content = outputText(state.content);
  const reported = object(state.metadata);
  const metadata = {
    ...object(state.structured),
    ...(state.content !== undefined ? { content: state.content } : {}),
    ...(state.result !== undefined ? { result: state.result } : {}),
    // A Code Mode `execute` call says which tools its script called here.
    // Dropping it left the transcript with an opaque script and the mapper
    // had nothing to attach as `tool.result.subcalls`.
    ...(Array.isArray(reported.toolCalls) ? { toolCalls: reported.toolCalls } : {}),
  };
  const mappedState =
    status === "error"
      ? {
          status: "error",
          input: object(state.input),
          error: text(object(state.error).message, content || "tool failed"),
          time: { start: number(object(raw.time).created), end: number(object(raw.time).completed) },
          metadata,
        }
      : status === "completed"
        ? {
            status: "completed",
            input: object(state.input),
            output: content || outputText(state.result),
            time: { start: number(object(raw.time).created), end: number(object(raw.time).completed) },
            metadata,
            ...(() => {
              const attachments = legacyToolAttachments(state.content);
              if (attachments !== undefined) return { attachments };
              return state.attachments !== undefined ? { attachments: state.attachments } : {};
            })(),
          }
        : {
            status: status === "pending" ? "pending" : "running",
            input: object(state.input),
            time: { start: number(object(raw.time).created) },
            metadata,
          };
  const partID = ident(raw.id, `${messageID}:tool:${index}`);
  return {
    ...partBase(messageID, sessionID, partID),
    type: "tool",
    tool: text(raw.name, text(raw.tool, "unknown")),
    callID: ident(raw.callID, ident(raw.id, partID)),
    state: mappedState,
  } as unknown as Part;
}

export function legacyMessage(raw: unknown, sessionID: string, parentID?: string) {
  const message = object(raw);
  const id = text(message.id);
  const type = text(message.type);
  const time = object(message.time);
  if (type === "user") {
    const files = Array.isArray(message.files) ? message.files : [];
    return {
      info: { id, sessionID, role: "user", time },
      parts: [
        {
          ...partBase(id, sessionID, `${id}:text`),
          type: "text",
          text: text(message.text),
        },
        ...files.map((file, index) => filePart(id, sessionID, object(file), index)),
      ],
    };
  }
  if (type === "assistant") {
    const model = object(message.model);
    const content = Array.isArray(message.content) ? message.content : [];
    const ordinals = new Map<string, number>();
    const parts = content.map((rawPart, index) => {
      const part = object(rawPart);
      const kind = part.type === "reasoning" || part.type === "text" ? part.type : undefined;
      const ordinal = kind === undefined ? 0 : (ordinals.get(kind) ?? 0);
      if (kind !== undefined) ordinals.set(kind, ordinal + 1);
      const partID = ident(part.id, kind === undefined ? `${id}:${index}` : `${id}:${kind}:${ordinal}`);
      if (part.type === "tool") return legacyTool(part, id, sessionID, index);
      return {
        ...partBase(id, sessionID, partID),
        type: part.type === "reasoning" ? "reasoning" : "text",
        text: text(part.text),
        ...(part.time !== undefined ? { time: part.time } : {}),
      } as Part;
    });
    return {
      info: {
        id,
        sessionID,
        role: "assistant",
        parentID,
        time,
        providerID: text(model.providerID),
        modelID: text(model.id, text(model.modelID)),
        ...(model.variant !== undefined ? { variant: model.variant } : {}),
        agent: text(message.agent),
        cost: number(message.cost),
        tokens: message.tokens ?? zeroTokens,
        finish: text(message.finish),
        ...(message.error !== undefined ? { error: message.error } : {}),
      },
      parts,
    };
  }
  if (type === "shell") {
    return {
      info: {
        id,
        sessionID,
        role: "assistant",
        parentID,
        time,
        providerID: "",
        modelID: "",
        tokens: zeroTokens,
      },
      parts: [
        {
          ...partBase(id, sessionID, `${id}:shell`),
          type: "tool",
          tool: "bash",
          callID: text(message.callID, id),
          state: {
            status: time.completed === undefined ? "running" : "completed",
            input: { command: text(message.command) },
            output: text(message.output),
            time: { start: number(time.created), end: number(time.completed) },
          },
        } as unknown as Part,
      ],
    };
  }
  if (type === "compaction") {
    return {
      info: {
        id,
        sessionID,
        role: "assistant",
        parentID,
        time,
        providerID: "",
        modelID: "",
        tokens: zeroTokens,
      },
      parts: [
        {
          ...partBase(id, sessionID, `${id}:compaction`),
          type: "compaction",
          auto: message.reason === "auto",
        } as unknown as Part,
      ],
    };
  }
  return undefined;
}

type PendingUsers = Map<string, Part[]>;

function latestUserMessageID(pendingUsers: PendingUsers, sessionID: string): string | undefined {
  let messageID: string | undefined;
  for (const parts of pendingUsers.values()) {
    const part = parts.find((item) => item.sessionID === sessionID);
    if (part) messageID = part.messageID;
  }
  return messageID;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * A v2 permission row, in the shape the v1 mapper already understands.
 *
 * The live event is `permission.v2.asked`: `action` is the tool, `resources`
 * are the command lines, and the call id sits on `source.id` rather than
 * `tool.callID`. A list row has the same shape and no `tool`.
 */
function legacyPermission(raw: Obj): Obj {
  const source = object(raw.source);
  const tool = object(raw.tool);
  const messageID = text(tool.messageID, text(source.messageID));
  const callID = text(tool.callID, text(source.callID, text(source.id)));
  const patterns = Array.isArray(raw.patterns) ? stringList(raw.patterns) : stringList(raw.resources);
  const always = Array.isArray(raw.always) ? stringList(raw.always) : stringList(raw.save);
  return {
    ...raw,
    permission: text(raw.permission, text(raw.action)),
    patterns,
    metadata: object(raw.metadata),
    always,
    ...(messageID || callID ? { tool: { messageID, callID } } : {}),
  };
}

function rawEnvelope(raw: unknown): Obj {
  if (!raw || typeof raw !== "object") return {};
  let envelope = raw as Obj;
  if (envelope.payload && typeof envelope.payload === "object") envelope = object(envelope.payload);
  return envelope;
}

/** Text with nothing in it does not become a part: an empty part retires the echo. */
function visibleInboxParts(parts: readonly Part[]): Part[] {
  return parts.filter((part) => part.type !== "text" || ("text" in part && Boolean(part.text)));
}

/**
 * The parts of one inbox frame, as the events the mapper already understands.
 *
 * The last one says so. The mapper writes a user turn as soon as it has
 * something to show, but holds a turn carrying an image back until the run
 * settles — every version of the turn is stored, and an image in each of them
 * is the same bytes again. A queued message is the case that never settles:
 * the agent has not reached it, so its picture would stay invisible for as
 * long as the run in front of it lasts. One frame is one whole message, so
 * the batch's end is the moment the whole turn can go out once.
 */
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

/**
 * One server frame as the v1 events the mapper already understands.
 *
 * An enqueued user message carries its text and files now. Delivery used to
 * be the only frame that did, and a session that accepts the prompt and never
 * delivers otherwise never makes a turn. A later delivery of the same parts
 * is the same stored event and does not add a second turn. The parts are
 * marked held so an idle rebuild keeps the turn until the backend's own
 * record includes it.
 */
/**
 * Retire a committed revert boundary and any later pending prompts for the
 * same session. Insertion order tracks admission order; when the boundary is
 * not in the map (e.g. an older history turn), leave earlier live entries
 * alone and let the store's own log supply the tail.
 */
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

export function normalizeV2Events(raw: unknown, pendingUsers: PendingUsers): Event[] {
  const envelope = rawEnvelope(raw);
  const kind = text(envelope.type);
  const data = object(envelope.properties && typeof envelope.properties === "object" ? envelope.properties : envelope.data);
  if (kind === "session.revert.committed") {
    const sessionID = text(data.sessionID);
    const messageID = text(data.to);
    if (!sessionID || !messageID) return [];
    const id = text(envelope.id);
    const retired = retirePendingFrom(pendingUsers, sessionID, messageID);
    return [
      ...retired.map(
        (mid, index) =>
          ({
            id: index === 0 ? id : id ? `${id}:removed:${mid}` : "",
            type: "message.removed",
            properties: {
              sessionID,
              messageID: mid,
              ...(index === 0 ? { revertCommit: true } : {}),
            },
          }) as unknown as Event,
      ),
      {
        id: id ? `${id}:revert-cleared` : "",
        type: "session.revert.cleared",
        properties: { sessionID },
      } as unknown as Event,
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
    const inboxID = text(data.inboxID);
    const parts = pendingUsers.get(inboxID) ?? [];
    const updates = inboxPartEvents(
      text(envelope.id, event.id),
      text(data.sessionID),
      parts,
      number(envelope.created),
    );
    if (updates.length > 0) {
      // The text and the files have been delivered; the payload is no longer
      // needed and a connection that lives for days would otherwise keep every
      // prompt it ever carried. The id stays, because the assistant's reply is
      // attributed through it.
      const sessionID = parts[0]?.sessionID ?? text(data.sessionID);
      pendingUsers.set(inboxID, [
        { ...partBase(inboxID, sessionID, `${inboxID}:text`), type: "text", text: "" } as unknown as Part,
      ]);
    }
    return updates.length > 0 ? updates : [event];
  }
  if (kind === "session.next.prompted") {
    // The prompt was handed to the model. Its text is already on screen from
    // the admission, so nothing is emitted here — emitting the part again
    // would blank the reader's own sentence. The copy this client kept is
    // emptied: a connection that lives for days must not keep every prompt it
    // ever carried. The id stays, because the reply is attributed through it.
    const messageID = text(data.messageID);
    const parts = pendingUsers.get(messageID);
    if (parts?.length) {
      const sessionID = parts[0]?.sessionID ?? text(data.sessionID);
      pendingUsers.set(messageID, [
        { ...partBase(messageID, sessionID, `${messageID}:text`), type: "text", text: "" } as unknown as Part,
      ]);
    }
    return [event];
  }
  return [event];
}

export function normalizeV2Event(raw: unknown, pendingUsers: PendingUsers): Event | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  let envelope = raw as Obj;
  if (envelope.payload && typeof envelope.payload === "object") envelope = object(envelope.payload);
  const type = text(envelope.type);
  if (!type) return undefined;
  const data = object(envelope.properties && typeof envelope.properties === "object" ? envelope.properties : envelope.data);
  const sessionID = text(data.sessionID);
  const location = object(envelope.location);
  const base = { id: text(envelope.id), type, properties: data } as unknown as Event;
  if (type === "session.next.prompt.admitted") {
    // Upstream's own name for the event that says the prompt is in the
    // session's inbox. The message is not in the message list yet — the
    // runner picks it up at the next loop boundary — so the reader's own
    // sentence is shown from here, held, until the backend writes its record.
    //
    // The older name for this event was `session.inbox.enqueued`. Upstream
    // never published that; it publishes `session.next.prompt.admitted`, and
    // the mapper listened for the name it did not speak. Every prompt sent to
    // a v2 server was therefore dropped on the floor: the reader's message
    // never became a turn, the optimistic echo was never replaced, and the
    // composer sat on "thinking" for ever with nothing to show for it.
    const messageID = text(data.messageID);
    const prompt = object(data.prompt);
    const files = Array.isArray(prompt.files) ? prompt.files : [];
    const parts: Part[] = [];
    const body = text(prompt.text);
    if (body) {
      parts.push({
        ...partBase(messageID, sessionID, `${messageID}:text`),
        type: "text",
        text: body,
        held: true,
      } as unknown as Part);
    }
    files.forEach((file, index) => {
      parts.push(Object.assign(filePart(messageID, sessionID, object(file), index), { held: true }));
    });
    pendingUsers.set(messageID, parts);
    return {
      ...base,
      type: "message.updated",
      properties: {
        sessionID,
        info: { id: messageID, sessionID, role: "user", time: { created: number(envelope.created) } },
      },
    } as Event;
  }
  if (type === "session.inbox.enqueued" && object(data.item).type === "user") {
    const messageID = text(data.inboxID);
    const payload = object(object(data.item).payload);
    const files = Array.isArray(payload.files) ? payload.files : [];
    const parts: Part[] = [];
    const body = text(payload.text);
    if (body) {
      parts.push({
        ...partBase(messageID, sessionID, `${messageID}:text`),
        type: "text",
        text: body,
        held: true,
      } as unknown as Part);
    }
    files.forEach((file, index) => {
      parts.push(Object.assign(filePart(messageID, sessionID, object(file), index), { held: true }));
    });
    pendingUsers.set(messageID, parts);
    return {
      ...base,
      type: "message.updated",
      properties: {
        sessionID,
        info: { id: messageID, sessionID, role: "user", time: { created: number(envelope.created) } },
      },
    } as Event;
  }
  if (type === "session.inbox.delivered") {
    const part = (pendingUsers.get(text(data.inboxID)) ?? []).find(
      (item) => item.type !== "text" || ("text" in item && item.text),
    );
    if (part) {
      return {
        ...base,
        type: "message.part.updated",
        properties: { sessionID, part, time: number(envelope.created) },
      } as Event;
    }
  }
  if (type === "session.inbox.cancelled" || type === "session.revert.committed") {
    // A busy edit can commit before the first idle rebuild has replaced the
    // held inbox turn. Retire the confirmed boundary just like a cancellation,
    // otherwise the rebuild appends that old prompt after its replacement.
    const committed = type === "session.revert.committed";
    const messageID = text(committed ? data.to : data.inboxID);
    if (!sessionID || !messageID) return undefined;
    if (committed) retirePendingFrom(pendingUsers, sessionID, messageID);
    else pendingUsers.delete(messageID);
    return {
      id: text(envelope.id),
      type: "message.removed",
      properties: { sessionID, messageID, ...(committed ? { revertCommit: true } : {}) },
    } as unknown as Event;
  }
  const withInfo = (eventType: string) => {
    const info = legacySession({
      ...object(data.info),
      id: text(object(data.info).id, sessionID),
      location: Object.keys(object(data.info)).length > 0 ? object(data.info).location : location,
      time: Object.keys(object(data.info)).length > 0 ? object(data.info).time : { created: number(envelope.created), updated: number(envelope.created) },
    });
    return {
      id: text(envelope.id),
      type: eventType,
      properties: { sessionID: text(info.id, sessionID), info },
    } as unknown as Event;
  };
  if (type === "session.created") return withInfo(type);
  if (["session.renamed", "session.metadata.updated", "session.usage.updated", "session.updated"].includes(type)) {
    return withInfo("session.updated");
  }
  if (type === "session.deleted") return withInfo(type);
  if (type === "session.execution.started") {
    return { ...base, type: "session.status", properties: { sessionID, status: { type: "busy" } } } as Event;
  }
  if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(type)) {
    return { ...base, type: "session.idle", properties: { sessionID } } as Event;
  }
  if (type === "session.step.started") {
    const model = object(data.model);
    const messageID = text(data.assistantMessageID);
    return {
      ...base,
      type: "message.updated",
      properties: {
        sessionID,
        info: {
          id: messageID,
          sessionID,
          role: "assistant",
          parentID: latestUserMessageID(pendingUsers, sessionID),
          time: { created: number(data.started, number(envelope.created)) },
          providerID: text(model.providerID),
          modelID: text(model.id),
          ...(model.variant !== undefined ? { variant: model.variant } : {}),
          agent: text(data.agent),
          tokens: zeroTokens,
        },
      },
    } as Event;
  }
  if (type === "session.step.ended") return base;
  if (type === "session.text.started" || type === "session.reasoning.started" || type === "session.text.ended" || type === "session.reasoning.ended") {
    const messageID = text(data.assistantMessageID);
    const partID = `${messageID}:${type.split(".")[1]}:${number(data.ordinal)}`;
    return {
      ...base,
      type: "message.part.updated",
      properties: {
        sessionID,
        part: {
          ...partBase(messageID, sessionID, partID),
          type: type.startsWith("session.reasoning") ? "reasoning" : "text",
          text: text(data.text),
          // This id is synthesised from the ordinal the frame carries. A v2
          // server also sends the block under the backend's own part id, and
          // the mapper needs to tell the two apart to show the block once.
          ordinalFamily: true,
        },
        time: number(envelope.created),
      },
    } as unknown as Event;
  }
  if (type === "session.text.delta" || type === "session.reasoning.delta") {
    const messageID = text(data.assistantMessageID);
    return {
      ...base,
      type: "message.part.delta",
      properties: {
        sessionID,
        messageID,
        partID: `${messageID}:${type.split(".")[1]}:${number(data.ordinal)}`,
        field: "text",
        delta: text(data.delta),
      },
    } as Event;
  }
  if (type === "permission.asked" || type === "permission.v2.asked") {
    return {
      ...base,
      type: "permission.asked",
      properties: legacyPermission(data),
    } as Event;
  }
  if (type === "permission.replied" || type === "permission.v2.replied") {
    return {
      ...base,
      type: "permission.replied",
      properties: {
        sessionID: text(data.sessionID, sessionID),
        requestID: text(data.requestID, text(data.id)),
        reply: text(data.reply, text(data.decision)),
      },
    } as Event;
  }
  if (type === "session.revert.staged" || type === "session.revert.cleared") {
    return {
      ...base,
      properties: {
        ...data,
        ...(data.messageID !== undefined ? { revert: { messageID: data.messageID } } : {}),
      },
    } as Event;
  }
  if (
    type === "session.compaction.started" ||
    type === "session.compaction.ended" ||
    type === "session.compaction.failed" ||
    type === "session.next.compaction.started" ||
    type === "session.next.compaction.ended"
  ) {
    const normalized = type.replace(/^session\.next\./, "session.");
    return {
      ...base,
      type: normalized,
      properties: {
        ...data,
        time: number(data.timestamp, number(envelope.created)),
      },
    } as Event;
  }
  return base;
}

function historyParts(events: unknown[]): Part[] {
  const parts = new Map<string, Part>();
  const pending: PendingUsers = new Map();
  for (const raw of events) {
    const event = normalizeV2Event(raw, pending);
    if (!event) continue;
    if (event.type === "message.part.updated") {
      const part = event.properties.part as Part;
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

export function createVersionedOpencodeClient(
  config: ClientConfig & { apiVersion?: "v1" | "v2"; onCompatSignal?: (signal: CompatSignal) => void },
): OpencodeClient {
  const { apiVersion = "v1", onCompatSignal, ...clientConfig } = config;
  const client = createOpencodeClient(clientConfig);
  if (apiVersion === "v1") return client;
  const observe = (signal: CompatSignal | undefined) => {
    if (!signal || !onCompatSignal) return;
    try {
      onCompatSignal(signal);
    } catch {
      // Observer errors never affect client behavior.
    }
  };

  const rawFetch = (clientConfig.fetch ?? globalThis.fetch) as typeof fetch;
  const base = text(clientConfig.baseUrl, "http://localhost:4096").replace(/\/+$/, "");
  const request = async (
    path: string,
    init?: { method?: string; body?: unknown; signal?: AbortSignal },
  ): Promise<{ data?: unknown; error?: unknown; response: Response }> => {
    const response = await rawFetch(
      new Request(`${base}${path}`, {
        method: init?.method ?? "GET",
        headers: {
          ...clientConfig.headers,
          ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: init?.signal,
      }),
    );
    const body = await response.text();
    let parsed: unknown;
    try {
      parsed = body ? JSON.parse(body) : undefined;
    } catch {
      parsed = body;
    }
    return response.ok ? { data: parsed, response } : { error: parsed, response };
  };
  const unwrap = <T>(result: { data?: { data?: T } | T }): T | undefined => {
    const data = result.data;
    if (data && typeof data === "object" && "data" in data) return (data as { data?: T }).data;
    return data as T | undefined;
  };
  const subscribe = async (options?: { signal?: AbortSignal }) => {
    const opened = await client.v2.event.subscribe(options as never);
    const pendingUsers: PendingUsers = new Map();
    const stream = (async function* () {
      for await (const raw of opened.stream) {
        if (onCompatSignal) observe(checkEventEnvelope(rawEnvelope(raw).type));
        const events = normalizeV2Events(raw, pendingUsers);
        const kind = text(object(raw).type);
        const passedThrough = events.length > 0 && events.every((event) => event.type === kind);
        if (events.length === 0 || (passedThrough && !MAPPED_TYPES.has(kind))) {
          const label = kind || "a frame with no type";
          if (!unnamedTypes.has(label)) {
            unnamedTypes.add(label);
            console.warn(`opencode v2: the event ${label} has no mapping and is dropped`);
          }
        }
        for (const event of events) yield event;
      }
    })();
    return { ...opened, stream };
  };
  const listSessions = async (options: Obj = {}) => {
    const limit = typeof options.limit === "number" ? Math.min(options.limit, 100) : options.limit;
    const result = await client.v2.session.list({ ...options, limit } as never);
    if (onCompatSignal && !result.error && result.response?.ok !== false) {
      observe(checkRows("session.list", unwrap<unknown>(result)));
    }
    const rows = unwrap<unknown[]>(result) ?? [];
    return { ...result, data: rows.map(legacySession), cursor: object(result.data).cursor };
  };
  const pageCursors = new Map<number, string>();
  const permissionSessions = new Map<string, string>();
  const questionSessions = new Map<string, string>();
  const listPermissions = async (directory?: string) => {
    const result = await client.v2.permission.request.list({ location: { directory } });
    if (onCompatSignal && !result.error && result.response?.ok !== false) {
      observe(checkRows("permission.list", object(result.data).data));
    }
    const rows = (object(result.data).data ?? []) as unknown[];
    for (const raw of rows) {
      const row = object(raw);
      if (text(row.id) && text(row.sessionID)) permissionSessions.set(text(row.id), text(row.sessionID));
    }
    return {
      ...result,
      data: rows.map((raw) => legacyPermission(object(raw))),
    };
  };
  // v2.4.1 has no question API at all. One 404 answers for the life of the
  // connection: asking again every sync round only repeated the failure in
  // the log. A server that gains the API gains it on the next connect.
  let questionsUnsupported = false;
  const listQuestions = async (directory?: string) => {
    if (questionsUnsupported) return { data: [] as unknown[] };
    const result = await client.v2.question.request.list({ location: { directory } });
    // The route to look a question's session up is how a reply finds its way
    // back, so a server without it cannot answer one — and saying "not found"
    // would blame the request rather than the server it was sent to.
    if (result.error) {
      if (result.response.status === 404) {
        questionsUnsupported = true;
        console.error("opencode v2: this server has no question API; questions cannot be answered");
        return { data: [] as unknown[] };
      }
      throw new Error(JSON.stringify(result.error));
    }
    if (onCompatSignal && result.response?.ok !== false) {
      observe(checkRows("question.list", object(result.data).data));
    }
    const rows = (object(result.data).data ?? []) as unknown[];
    for (const raw of rows) {
      const row = object(raw);
      if (text(row.id) && text(row.sessionID)) questionSessions.set(text(row.id), text(row.sessionID));
    }
    return { ...result, data: rows };
  };
  const sessionIDFor = async (requestID: string, directory: string | undefined, question: boolean) => {
    const known = (question ? questionSessions : permissionSessions).get(requestID);
    if (known) return known;
    if (question) {
      await listQuestions(directory);
      if (questionsUnsupported) throw new Error("this opencode server has no question API");
    } else await listPermissions(directory);
    const found = (question ? questionSessions : permissionSessions).get(requestID);
    if (!found) throw new Error(`${question ? "question" : "permission"} request not found: ${requestID}`);
    return found;
  };

  const compatible = {
    ...client,
    v2: client.v2,
    global: { ...client.global, event: subscribe },
    event: { ...client.event, subscribe },
    project: {
      ...client.project,
      list: async () => {
        const result = await request("/api/project");
        if (onCompatSignal && !result.error && result.response.ok) {
          const candidate = Array.isArray(result.data) ? result.data : object(result.data).data;
          observe(checkRows("project.list", candidate));
        }
        const rows = (Array.isArray(result.data) ? result.data : object(result.data).data ?? []) as unknown[];
        return {
          ...result,
          data: rows.map((raw) => {
            const project = object(raw);
            return { ...project, worktree: text(project.worktree, text(project.canonical)) };
          }),
        };
      },
    },
    experimental: {
      ...client.experimental,
      session: {
        ...client.experimental.session,
        list: async (options: Obj) => {
          const numericCursor = typeof options.cursor === "number" ? options.cursor : undefined;
          const cursor = numericCursor === undefined ? undefined : pageCursors.get(numericCursor);
          if (numericCursor !== undefined && !cursor) return { data: [] };
          const result = await listSessions({
            ...options,
            parentID: options.roots === true ? null : options.parentID,
            archived: options.archived === undefined ? true : options.archived,
            cursor,
          });
          const rows = result.data;
          const oldest = rows.reduce<number | undefined>((found, row) => {
            const updated = number(row.time?.updated, number(row.time?.created));
            return found === undefined || updated < found ? updated : found;
          }, undefined);
          const next = object(result.cursor).next;
          if (oldest !== undefined && typeof next === "string") pageCursors.set(oldest, next);
          return { ...result, data: rows };
        },
      },
    },
    session: {
      ...client.session,
      list: listSessions,
      get: async (options: { sessionID: string }) => {
        const result = await client.v2.session.get(options);
        return { ...result, data: unwrap<unknown>(result) ? legacySession(unwrap(result)) : undefined };
      },
      create: async (options: { title?: string; directory?: string }, requestOptions?: { signal?: AbortSignal }) => {
        const result = await client.v2.session.create(
          { location: { directory: options.directory } } as never,
          requestOptions as never,
        );
        const created = unwrap<unknown>(result);
        if (created && options.title) {
          await request(`/api/session/${encodeURIComponent(text(object(created).id))}`, {
            method: "PATCH",
            body: { title: options.title },
          });
        }
        return { ...result, data: created ? legacySession(created) : undefined };
      },
      messages: async (options: { sessionID: string; limit?: number }) => {
        // A limit is the newest page only. The server's default order is
        // newest first, so the page is reversed into the record order the
        // mapper walks. Following the cursor would pull the rest of the
        // transcript, which is the read this limit exists to avoid.
        const load = async (pageLimit: number | undefined) => {
          const limited = typeof pageLimit === "number";
          const rows: unknown[] = [];
          let cursor: string | undefined;
          for (;;) {
            const result = await client.v2.session.messages({
              sessionID: options.sessionID,
              ...(cursor
                ? { cursor }
                : limited
                  ? { limit: pageLimit, order: "desc" as const }
                  : { limit: 50, order: "asc" as const }),
            });
            if (result.error) throw new Error(JSON.stringify(result.error));
            const body = object(result.data);
            const page = (body.data ?? []) as unknown[];
            rows.push(...page);
            if (limited) break;
            const next = object(body.cursor).next;
            if (typeof next !== "string" || page.length < 50) break;
            cursor = next;
          }
          if (limited) rows.reverse();
          return rows;
        };
        let all = await load(options.limit);
        // An assistant with no content gets its text from the durable history,
        // and that history is the whole session. A tail cannot carry it: the
        // parts would be every message's, glued onto this one. Read the
        // session in full instead of storing the reply empty.
        const contentMissing = (raw: unknown) => {
          const message = object(raw);
          return message.type === "assistant" && (!Array.isArray(message.content) || message.content.length === 0);
        };
        if (typeof options.limit === "number" && all.some(contentMissing)) all = await load(undefined);
        const needsHistory = all.some((raw) => {
          const message = object(raw);
          return message.type === "assistant" && (!Array.isArray(message.content) || message.content.length === 0);
        });
        const history: unknown[] = [];
        if (needsHistory) {
          let after: number | undefined;
          for (;;) {
            const result = await client.v2.session.history({ sessionID: options.sessionID, limit: 500, after });
            // v2.4.1 has no `/history`. A 404 used to throw `Error("{}")` and
            // the refresh loop then wrote nothing for that session again.
            if (result.error) {
              if (result.response.status === 404) break;
              throw new Error(JSON.stringify(result.error));
            }
            const body = object(result.data);
            const rows = (body.data ?? []) as unknown[];
            history.push(...rows);
            if (body.hasMore !== true || rows.length === 0) break;
            after = number(object(object(rows.at(-1)).durable).seq, 0);
            if (after <= 0) break;
          }
        }
        let parentID: string | undefined;
        const messages = [];
        for (const raw of all) {
          const mapped = legacyMessage(raw, options.sessionID, parentID);
          if (!mapped) continue;
          if (mapped.info.role === "user") parentID = mapped.info.id;
          if (mapped.info.role === "assistant" && mapped.parts.length === 0 && history.length > 0) {
            mapped.parts = historyParts(history);
          }
          messages.push(mapped);
        }
        return { data: messages };
      },
      todo: async () => ({ data: undefined }),
      children: async (options: { sessionID: string; directory?: string }) =>
        listSessions({ directory: options.directory, parentID: options.sessionID }),
      promptAsync: async (options: {
        sessionID: string;
        parts: OpencodePromptPart[];
        agent?: string;
        model?: { providerID: string; modelID: string };
        variant?: string;
        messageID?: string;
      }, requestOptions?: { signal?: AbortSignal }) => {
        if (options.agent) {
          const switched = await client.v2.session.switchAgent({ sessionID: options.sessionID, agent: v2Agent(options.agent) });
          if (switched.error) return switched;
        }
        if (options.model || options.variant) {
          const switched = await client.v2.session.switchModel({
            sessionID: options.sessionID,
            model: {
              providerID: options.model?.providerID,
              id: options.model?.modelID,
              ...(options.variant ? { variant: options.variant } : {}),
            } as never,
          });
          if (switched.error) return switched;
        }
        const files = options.parts.filter((part): part is FilePartInput => part.type === "file");
        return request(`/api/session/${encodeURIComponent(options.sessionID)}/prompt`, {
          method: "POST",
          signal: requestOptions?.signal,
          body: {
            text: options.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
            files: files.map((file) => ({
              uri: file.url,
              ...(file.filename ? { name: file.filename } : {}),
            })),
            // The id the composer minted. This server takes it as `id`, not as
            // the `messageID` the v1 route uses, and it keeps it as the message
            // id: a message that arrives twice under one id is one message.
            // Without it a send that is tried again lands twice.
            ...(options.messageID ? { id: options.messageID } : {}),
          },
        });
      },
      status: async () => {
        const result = await client.v2.session.active();
        const active = object(object(result.data).data);
        return {
          ...result,
          data: Object.fromEntries(Object.keys(active).map((id) => [id, { type: "busy" }])),
        };
      },
      abort: async (options: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) => {
        const result = await client.v2.session.interrupt(options, requestOptions as never);
        return { ...result, data: result.error ? undefined : true };
      },
      command: async (options: Obj) => {
        const sessionID = text(options.sessionID);
        if (options.agent) {
          const switched = await client.v2.session.switchAgent({ sessionID, agent: v2Agent(options.agent) });
          if (switched.error) return switched;
        }
        if (options.model) {
          const [providerID, ...rest] = text(options.model).split("/");
          const switched = await client.v2.session.switchModel({
            sessionID,
            model: {
              providerID,
              id: rest.join("/"),
              ...(options.variant ? { variant: options.variant } : {}),
            } as never,
          });
          if (switched.error) return switched;
        }
        const parts = Array.isArray(options.parts) ? options.parts : [];
        const files = parts.filter((part): part is FilePartInput => object(part).type === "file");
        return request(`/api/session/${encodeURIComponent(sessionID)}/command`, {
          method: "POST",
          body: {
            name: options.command,
            text: options.arguments,
            files: files.map((file) => ({
              uri: file.url,
              ...(file.filename ? { name: file.filename } : {}),
            })),
          },
        });
      },
      shell: async (options: Obj) => {
        const sessionID = text(options.sessionID);
        if (options.agent) {
          const switched = await client.v2.session.switchAgent({ sessionID, agent: v2Agent(options.agent) });
          if (switched.error) return switched;
        }
        const model = object(options.model);
        if (model.providerID || model.modelID) {
          const switched = await client.v2.session.switchModel({
            sessionID,
            model: { providerID: model.providerID, id: model.modelID } as never,
          });
          if (switched.error) return switched;
        }
        return request(`/api/session/${encodeURIComponent(sessionID)}/shell`, {
          method: "POST",
          body: { command: options.command },
        });
      },
      fork: async (options: { sessionID: string; messageID?: string }) => {
        const result = await request(`/api/session/${encodeURIComponent(options.sessionID)}/fork`, {
          method: "POST",
          body: { before: options.messageID },
        });
        const created = result.data ? unwrap<unknown>(result as { data?: { data?: unknown } }) : undefined;
        return { ...result, data: created ? legacySession(created) : undefined };
      },
      summarize: async (options: { sessionID: string; providerID?: string; modelID?: string }) => {
        if (options.providerID && options.modelID) {
          const switched = await client.v2.session.switchModel({
            sessionID: options.sessionID,
            model: { providerID: options.providerID, id: options.modelID } as never,
          });
          if (switched.error) return switched;
        }
        // OpenCode v2.4+ requires a JSON object body on /compact (`id`/`delivery`
        // are optional). The generated SDK helper omits the body and gets 400.
        return request(`/api/session/${encodeURIComponent(options.sessionID)}/compact`, {
          method: "POST",
          body: {},
        });
      },
      share: async () => ({ error: "share is not supported by OpenCode v2", response: new Response(null, { status: 404 }) }),
      unshare: async () => ({ error: "share is not supported by OpenCode v2", response: new Response(null, { status: 404 }) }),
      // v2 reads `{ title, metadata, permissions, archived }` here: `archived`
      // is a boolean, and the v1 `time.archived` this client is asked for is
      // not in the payload at all — the server answers 204 and changes
      // nothing, so an archive sent the v1 way reads as a write that worked.
      // The write answers 204 with no body, so the session is read back to
      // keep the v1-shaped reply callers ingest.
      update: async (options: { sessionID: string; title?: string; time?: { archived?: number } }) => {
        const result = await request(`/api/session/${encodeURIComponent(options.sessionID)}`, {
          method: "PATCH",
          body: {
            ...(options.title !== undefined ? { title: options.title } : {}),
            ...(options.time?.archived !== undefined ? { archived: options.time.archived > 0 } : {}),
          },
        });
        if (!result.response.ok) {
          // A refused write with an empty body must not read as a success.
          return { ...result, error: result.error ?? { message: `session update failed (${result.response.status})` } };
        }
        const written = result.data ? unwrap<unknown>(result as { data?: { data?: unknown } }) : undefined;
        if (written) return { ...result, data: legacySession(written) };
        // The write landed and said nothing. A read-back that fails must not
        // turn it into a failure, so the reply then carries no session.
        const reread = await client.v2.session.get({ sessionID: options.sessionID }).catch((error: unknown) => {
          console.error("opencode v2: a session could not be read back after an update:", error);
          return undefined;
        });
        const info = reread ? unwrap<unknown>(reread) : undefined;
        return { ...result, data: info ? legacySession(info) : undefined };
      },
      delete: async (options: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) =>
        request(`/api/session/${encodeURIComponent(options.sessionID)}`, {
          method: "DELETE",
          signal: requestOptions?.signal,
        }),
    },
    provider: {
      ...client.provider,
      list: async () => {
        const result = await client.v2.model.list();
        const models = (object(result.data).data ?? []) as unknown[];
        const providers = new Map<string, Obj>();
        const defaults: Record<string, string> = {};
        for (const raw of models) {
          const model = object(raw);
          if (model.enabled === false) continue;
          const providerID = text(model.providerID);
          const id = text(model.id);
          if (!providerID || !id) continue;
          if (!providers.has(providerID)) {
            providers.set(providerID, { id: providerID, source: "custom", env: [], models: {} });
            defaults[providerID] = id;
          }
          const provider = providers.get(providerID)!;
          const variants = Array.isArray(model.variants)
            ? Object.fromEntries(model.variants.map((variant) => [text(object(variant).id), {}]))
            : {};
          object(provider.models)[id] = {
            name: text(model.name, id),
            variants,
            limit: model.limit,
          };
        }
        return {
          ...result,
          data: {
            all: [...providers.values()],
            connected: [...providers.keys()],
            default: defaults,
          },
        };
      },
    },
    app: {
      ...client.app,
      agents: async () => {
        const result = await client.v2.agent.list();
        const rows = (object(result.data).data ?? []) as unknown[];
        return {
          ...result,
          data: rows.map((raw) => {
            const agent = object(raw);
            return { ...agent, name: text(agent.name, text(agent.id)) };
          }),
        };
      },
    },
    command: {
      ...client.command,
      list: async (options: { directory?: string }) => {
        const result = await client.v2.command.list({ location: { directory: options.directory } });
        return { ...result, data: object(result.data).data ?? [] };
      },
    },
    permission: {
      ...client.permission,
      list: (options: { directory?: string }) => listPermissions(options.directory),
      reply: async (options: { requestID: string; reply: "once" | "always" | "reject"; message?: string; directory?: string }) => {
        const sessionID = await sessionIDFor(options.requestID, options.directory, false);
        // The SDK still posts `{ reply }`. This server requires `{ decision }`
        // and answers 204 with an empty body, which is a successful reply.
        const result = await request(
          `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(options.requestID)}/reply`,
          {
            method: "POST",
            body: { decision: options.reply, ...(options.message ? { message: options.message } : {}) },
          },
        );
        return { ...result, data: result.error ? undefined : true };
      },
    },
    question: {
      ...client.question,
      list: (options: { directory?: string }) => listQuestions(options.directory),
      reply: async (options: { requestID: string; answers: string[][]; directory?: string }) => {
        const sessionID = await sessionIDFor(options.requestID, options.directory, true);
        return client.v2.session.question.reply({
          sessionID,
          requestID: options.requestID,
          questionV2Reply: { answers: options.answers },
        });
      },
      reject: async (options: { requestID: string; directory?: string }) => {
        const sessionID = await sessionIDFor(options.requestID, options.directory, true);
        return client.v2.session.question.reject({ sessionID, requestID: options.requestID });
      },
    },
    mcp: {
      ...client.mcp,
      connect: async (options: { name: string; directory?: string }) => {
        const q = options.directory ? `?${new URLSearchParams({ "location[directory]": options.directory })}` : "";
        return request(`/api/experimental/mcp/${encodeURIComponent(options.name)}/connect${q}`, {
          method: "POST",
          body: {},
        });
      },
      disconnect: async (options: { name: string; directory?: string }) => {
        const q = options.directory ? `?${new URLSearchParams({ "location[directory]": options.directory })}` : "";
        return request(`/api/experimental/mcp/${encodeURIComponent(options.name)}/disconnect${q}`, {
          method: "POST",
          body: {},
        });
      },
      add: async (options: { name: string; config: unknown; directory?: string }) => {
        const q = options.directory ? `?${new URLSearchParams({ "location[directory]": options.directory })}` : "";
        return request(`/api/mcp${q}`, { method: "POST", body: { name: options.name, config: options.config } });
      },
    },
  };
  return compatible as unknown as OpencodeClient;
}
