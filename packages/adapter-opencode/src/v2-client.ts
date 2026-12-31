import {
  createOpencodeClient,
  type FilePartInput,
  type OpencodeClient,
} from "@opencode-ai/sdk/v2";
import { checkEventEnvelope, checkRows, type CompatSignal } from "./compat-observe";
import { OPENCODE_MAPPER_EVENT_TYPES } from "./mapping/mapper";
import type { OpencodePromptPart } from "./types";
import {
  asArray,
  asNumber,
  asObject,
  asText,
  historyParts,
  legacyMessage,
  legacyPermission,
  legacySession,
  normalizeV2Event,
  normalizeV2Events,
  rawEnvelope,
  v2Agent,
  type Obj,
  type PendingUsers,
} from "./v2-decode";

export { legacyMessage, normalizeV2Event, normalizeV2Events };

type ClientConfig = NonNullable<Parameters<typeof createOpencodeClient>[0]>;

/** The event names the mapper reads. A v2 frame in one of them is not lost. */
const MAPPED_TYPES = OPENCODE_MAPPER_EVENT_TYPES;

/**
 * The v2 event types this build has no mapping for, named once per process.
 */
const unnamedTypes = new Set<string>();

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
  const base = asText(clientConfig.baseUrl, "http://localhost:4096").replace(/\/+$/, "");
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
        const kind = asText(asObject(raw).type);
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
    return { ...result, data: rows.map(legacySession), cursor: asObject(result.data).cursor };
  };

  const pageCursors = new Map<number, string>();
  const permissionSessions = new Map<string, string>();
  const questionSessions = new Map<string, string>();

  const listPermissions = async (directory?: string) => {
    const result = await client.v2.permission.request.list({ location: { directory } });
    if (onCompatSignal && !result.error && result.response?.ok !== false) {
      observe(checkRows("permission.list", asObject(result.data).data));
    }
    const rows = asArray(asObject(result.data).data);
    for (const raw of rows) {
      const row = asObject(raw);
      if (asText(row.id) && asText(row.sessionID)) permissionSessions.set(asText(row.id), asText(row.sessionID));
    }
    return {
      ...result,
      data: rows.map((raw) => legacyPermission(asObject(raw))),
    };
  };

  let questionsUnsupported = false;
  const listQuestions = async (directory?: string) => {
    if (questionsUnsupported) return { data: [] as unknown[] };
    const result = await client.v2.question.request.list({ location: { directory } });
    if (result.error) {
      if (result.response.status === 404) {
        questionsUnsupported = true;
        console.error("opencode v2: this server has no question API; questions cannot be answered");
        return { data: [] as unknown[] };
      }
      throw new Error(JSON.stringify(result.error));
    }
    if (onCompatSignal && result.response?.ok !== false) {
      observe(checkRows("question.list", asObject(result.data).data));
    }
    const rows = asArray(asObject(result.data).data);
    for (const raw of rows) {
      const row = asObject(raw);
      if (asText(row.id) && asText(row.sessionID)) questionSessions.set(asText(row.id), asText(row.sessionID));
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
          const candidate = Array.isArray(result.data) ? result.data : asObject(result.data).data;
          observe(checkRows("project.list", candidate));
        }
        const rows = Array.isArray(result.data) ? result.data : asArray(asObject(result.data).data);
        return {
          ...result,
          data: rows.map((raw) => {
            const project = asObject(raw);
            return { ...project, worktree: asText(project.worktree, asText(project.canonical)) };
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
            const updated = asNumber(row.time?.updated, asNumber(row.time?.created));
            return found === undefined || updated < found ? updated : found;
          }, undefined);
          const next = asObject(result.cursor).next;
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
        const unwrapped = unwrap<unknown>(result);
        return { ...result, data: unwrapped ? legacySession(unwrapped) : undefined };
      },
      create: async (options: { title?: string; directory?: string }, requestOptions?: { signal?: AbortSignal }) => {
        const result = await client.v2.session.create(
          { location: { directory: options.directory } } as never,
          requestOptions as never,
        );
        const created = unwrap<unknown>(result);
        if (created && options.title) {
          await request(`/api/session/${encodeURIComponent(asText(asObject(created).id))}`, {
            method: "PATCH",
            body: { title: options.title },
          });
        }
        return { ...result, data: created ? legacySession(created) : undefined };
      },
      messages: async (options: { sessionID: string; limit?: number }) => {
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
            const body = asObject(result.data);
            const page = asArray(body.data);
            rows.push(...page);
            if (limited) break;
            const next = asObject(body.cursor).next;
            if (typeof next !== "string" || page.length < 50) break;
            cursor = next;
          }
          if (limited) rows.reverse();
          return rows;
        };
        let all = await load(options.limit);
        const contentMissing = (raw: unknown) => {
          const message = asObject(raw);
          return message.type === "assistant" && (!Array.isArray(message.content) || message.content.length === 0);
        };
        if (typeof options.limit === "number" && all.some(contentMissing)) all = await load(undefined);
        const needsHistory = all.some(contentMissing);
        const history: unknown[] = [];
        if (needsHistory) {
          let after: number | undefined;
          for (;;) {
            const result = await client.v2.session.history({ sessionID: options.sessionID, limit: 500, after });
            if (result.error) {
              if (result.response.status === 404) break;
              throw new Error(JSON.stringify(result.error));
            }
            const body = asObject(result.data);
            const rows = asArray(body.data);
            history.push(...rows);
            if (body.hasMore !== true || rows.length === 0) break;
            after = asNumber(asObject(asObject(rows.at(-1)).durable).seq, 0);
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
      promptAsync: async (
        options: {
          sessionID: string;
          parts: OpencodePromptPart[];
          agent?: string;
          model?: { providerID: string; modelID: string };
          variant?: string;
          messageID?: string;
        },
        requestOptions?: { signal?: AbortSignal },
      ) => {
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
            ...(options.messageID ? { id: options.messageID } : {}),
          },
        });
      },
      status: async () => {
        const result = await client.v2.session.active();
        const active = asObject(asObject(result.data).data);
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
        const sessionID = asText(options.sessionID);
        if (options.agent) {
          const switched = await client.v2.session.switchAgent({ sessionID, agent: v2Agent(options.agent) });
          if (switched.error) return switched;
        }
        if (options.model) {
          const [providerID, ...rest] = asText(options.model).split("/");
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
        const parts = asArray(options.parts);
        const files = parts.filter((part): part is FilePartInput => asObject(part).type === "file");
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
        const sessionID = asText(options.sessionID);
        if (options.agent) {
          const switched = await client.v2.session.switchAgent({ sessionID, agent: v2Agent(options.agent) });
          if (switched.error) return switched;
        }
        const model = asObject(options.model);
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
        return request(`/api/session/${encodeURIComponent(options.sessionID)}/compact`, {
          method: "POST",
          body: {},
        });
      },
      share: async () => ({ error: "share is not supported by OpenCode v2", response: new Response(null, { status: 404 }) }),
      unshare: async () => ({ error: "share is not supported by OpenCode v2", response: new Response(null, { status: 404 }) }),
      update: async (options: { sessionID: string; title?: string; time?: { archived?: number } }) => {
        const result = await request(`/api/session/${encodeURIComponent(options.sessionID)}`, {
          method: "PATCH",
          body: {
            ...(options.title !== undefined ? { title: options.title } : {}),
            ...(options.time?.archived !== undefined ? { archived: options.time.archived > 0 } : {}),
          },
        });
        if (!result.response.ok) {
          return { ...result, error: result.error ?? { message: `session update failed (${result.response.status})` } };
        }
        const written = result.data ? unwrap<unknown>(result as { data?: { data?: unknown } }) : undefined;
        if (written) return { ...result, data: legacySession(written) };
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
        const models = asArray(asObject(result.data).data);
        const providers = new Map<string, Obj>();
        const defaults: Record<string, string> = {};
        for (const raw of models) {
          const model = asObject(raw);
          if (model.enabled === false) continue;
          const providerID = asText(model.providerID);
          const id = asText(model.id);
          if (!providerID || !id) continue;
          if (!providers.has(providerID)) {
            providers.set(providerID, { id: providerID, source: "custom", env: [], models: {} });
            defaults[providerID] = id;
          }
          const provider = providers.get(providerID)!;
          const variants = Array.isArray(model.variants)
            ? Object.fromEntries(model.variants.map((variant) => [asText(asObject(variant).id), {}]))
            : {};
          asObject(provider.models)[id] = {
            name: asText(model.name, id),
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
        const rows = asArray(asObject(result.data).data);
        return {
          ...result,
          data: rows.map((raw) => {
            const agent = asObject(raw);
            return { ...agent, name: asText(agent.name, asText(agent.id)) };
          }),
        };
      },
    },
    command: {
      ...client.command,
      list: async (options: { directory?: string }) => {
        const result = await client.v2.command.list({ location: { directory: options.directory } });
        return { ...result, data: asObject(result.data).data ?? [] };
      },
    },
    permission: {
      ...client.permission,
      list: (options: { directory?: string }) => listPermissions(options.directory),
      reply: async (options: { requestID: string; reply: "once" | "always" | "reject"; message?: string; directory?: string }) => {
        const sessionID = await sessionIDFor(options.requestID, options.directory, false);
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
