import { describe, expect, test } from "bun:test";
import { startService } from "../src/index";
import { fakeOpencode } from "./fake-opencode";

describe("a session's children", () => {
  test("a child asked nothing while its parent is on auto", async () => {
    const oc = fakeOpencode({ "/permission/p-child/reply": () => Response.json(true) });
    const svc = startService({ db: ":memory:", port: 0 });
    const base = `http://127.0.0.1:${svc.port}`;
    try {
      await fetch(`${base}/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: oc.baseUrl, directory: "/repo" }),
      });
      for (const [id, parentID, created] of [
        ["ses_root", undefined, 1],
        ["ses_child", "ses_root", 2],
      ] as const) {
        oc.push({
          directory: "/repo",
          payload: {
            type: "session.created",
            properties: {
              sessionID: id,
              info: {
                id,
                title: id,
                directory: "/repo",
                ...(parentID ? { parentID } : {}),
                time: { created, updated: created },
              },
            },
          },
        });
      }
      await Bun.sleep(250);
      await fetch(`${base}/sessions/${encodeURIComponent("opencode:ses_root")}/policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      oc.push({
        directory: "/repo",
        payload: {
          type: "permission.asked",
          properties: {
            id: "p-child",
            sessionID: "ses_child",
            permission: "bash",
            patterns: ["ls"],
            metadata: {},
            always: [],
          },
        },
      });
      let reply: { path: string; body: string } | undefined;
      for (let i = 0; i < 40 && !reply; i++) {
        reply = oc.seen.find((s) => s.path === "/permission/p-child/reply");
        if (!reply) await Bun.sleep(50);
      }
      expect(reply).toBeDefined();
      expect(JSON.parse(reply!.body).reply).toBe("once");
    } finally {
      oc.stop();
      svc.stop();
    }
  });

  test("descendants are listed and a waiting grandchild marks its parent and root", async () => {
    const oc = fakeOpencode();
    const svc = startService({ db: ":memory:", port: 0 });
    const base = `http://127.0.0.1:${svc.port}`;
    try {
      await fetch(`${base}/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: oc.baseUrl, directory: "/repo" }),
      });
      const created = (id: string, parentID?: string, created = 1) =>
        oc.push({
          directory: "/repo",
          payload: {
            type: "session.created",
            properties: {
              sessionID: id,
              info: {
                id,
                title: id,
                directory: "/repo",
                ...(parentID ? { parentID } : {}),
                time: { created, updated: created },
              },
            },
          },
        });
      created("ses_root");
      created("ses_child", "ses_root", 2);
      created("ses_grandchild", "ses_child", 3);
      oc.push({
        directory: "/repo",
        payload: {
          type: "permission.asked",
          properties: {
            id: "p-grandchild",
            sessionID: "ses_grandchild",
            permission: "bash",
            patterns: ["ls"],
            metadata: {},
            always: [],
          },
        },
      });
      for (let i = 0; i < 40; i++) {
        const r = await fetch(`${base}/permissions`).then((x) => x.json()) as {
          pending: { request_id: string; session_id: string }[];
        };
        if (r.pending.some((p) => p.request_id === "p-grandchild")) break;
        await Bun.sleep(50);
      }

      const roots = await fetch(`${base}/sessions?limit=50&roots=1`).then((x) => x.json()) as {
        sessions: { summary: { session_id: string }; needs_input?: boolean }[];
      };
      expect(roots.sessions.map((s) => s.summary.session_id)).toEqual(["opencode:ses_root"]);
      expect(roots.sessions[0]!.needs_input).toBe(true);

      const descendants = await fetch(
        `${base}/sessions/${encodeURIComponent("opencode:ses_root")}/descendants`,
      ).then((x) => x.json()) as {
        sessions: { summary: { session_id: string }; parent?: string; needs_input?: boolean }[];
      };
      expect(descendants.sessions.map((s) => s.summary.session_id).sort()).toEqual([
        "opencode:ses_child",
        "opencode:ses_grandchild",
      ]);
      const child = descendants.sessions.find((s) => s.summary.session_id === "opencode:ses_child")!;
      const grandchild = descendants.sessions.find(
        (s) => s.summary.session_id === "opencode:ses_grandchild",
      )!;
      expect(child.parent).toBe("opencode:ses_root");
      expect(child.needs_input).toBe(true);
      expect(grandchild.parent).toBe("opencode:ses_child");
      expect(grandchild.needs_input).toBe(true);
    } finally {
      oc.stop();
      svc.stop();
    }
  });
});
