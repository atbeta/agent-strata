import { describe, expect, test } from "bun:test";
import type { Event } from "@opencode-ai/sdk/v2";
import { OpencodeMapper } from "../src/index";
import { normalizeV2Event } from "../src/v2-client";
import { freshId, msgUpdated, partUpdated, sessionCreated, sid } from "./helpers";

/**
 * One block per logical part.
 *
 * A v2 server describes a block through two families of frames: its own
 * `message.part.*` frames under the backend's part id, and the ordinal
 * `session.text` / `session.reasoning` family, which this client gives an id
 * of its own. Both land in the message's parts, so the reader used to see the
 * thought twice — an empty row while the other one streamed, then the same
 * words again. These drive both families through the real normaliser and the
 * real mapper, because the pairing only exists once both have been through it.
 */

type Frame = { partial?: boolean; content: { type: string; text?: string }[] };

/** A raw v2 frame, as the server sends it, mapped to the event the mapper reads. */
const v2 = (type: string, data: Record<string, unknown>): Event =>
  normalizeV2Event({ id: freshId("raw"), type, created: 5, data: { sessionID: sid, ...data } }, new Map())!;

const snaps = (events: { type: string; data: unknown }[]): Frame[] =>
  events
    .filter((e) => e.type === "turn.assistant")
    .map((e) => e.data as Frame);

function streaming(now: () => number) {
  const m = new OpencodeMapper({ now });
  m.handle(sessionCreated());
  m.handle(msgUpdated({ id: "u1", sessionID: sid, role: "user", time: { created: 1 } }));
  m.handle(partUpdated({ id: "pu", sessionID: sid, messageID: "u1", type: "text", text: "hi" }));
  m.handle(
    msgUpdated({
      id: "a1",
      sessionID: sid,
      role: "assistant",
      parentID: "u1",
      time: { created: 2 },
      providerID: "p",
      modelID: "m",
    }),
  );
  return m;
}

const reasoning = (id: string, text: string) =>
  partUpdated({ id, sessionID: sid, messageID: "a1", type: "reasoning", text });

/** An import replaying a stored part under the id its snapshot synthesised. */
const imported = (id: string, text: string) =>
  ({
    id: `import:${freshId("pt")}`,
    type: "message.part.updated",
    properties: {
      sessionID: sid,
      part: { id, sessionID: sid, messageID: "a1", type: "reasoning", text },
      time: 0,
    },
  }) as unknown as Event;

const completed = () =>
  msgUpdated({
    id: "a1",
    sessionID: sid,
    role: "assistant",
    parentID: "u1",
    time: { created: 2, completed: 90 },
    providerID: "p",
    modelID: "m",
    cost: 0,
    finish: "stop",
    tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 0, write: 0 } },
  });

describe("a block two families describe", () => {
  test("is one block in every frame, and the longer text wins", () => {
    let t = 0;
    const m = streaming(() => t);
    const frames: Frame[] = [];
    t = 1000;
    frames.push(...snaps(m.handle(reasoning("prt_r", ""))));
    t = 1100;
    // the ordinal family opens the same thought, with nothing in it yet
    frames.push(...snaps(m.handle(v2("session.reasoning.started", { assistantMessageID: "a1", ordinal: 0 }))));
    t = 1200;
    frames.push(...snaps(m.handle(reasoning("prt_r", "mull it over"))));
    t = 1300;
    // ... and closes it carrying the whole text
    frames.push(
      ...snaps(m.handle(v2("session.reasoning.ended", { assistantMessageID: "a1", ordinal: 0, text: "mull it over" }))),
    );

    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame.content).toHaveLength(1);
    expect(frames.at(-1)!.content).toEqual([{ type: "thinking", text: "mull it over" }]);
  });

  test("is one block in the durable final too", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(reasoning("prt_r", "mull it over"));
    t = 1100;
    m.handle(v2("session.reasoning.started", { assistantMessageID: "a1", ordinal: 0 }));
    t = 1200;
    m.handle(v2("session.reasoning.ended", { assistantMessageID: "a1", ordinal: 0, text: "mull it over" }));

    const final = snaps(m.handle(completed())).filter((f) => f.partial !== true);
    expect(final).toHaveLength(1);
    expect(final[0]!.content).toEqual([{ type: "thinking", text: "mull it over" }]);
  });

  test("an import of the stored record does not add a third block", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(reasoning("prt_r", "mull it over"));
    t = 1100;
    m.handle(v2("session.reasoning.started", { assistantMessageID: "a1", ordinal: 0 }));
    t = 1200;
    const replayed = {
      id: `import:${freshId("pt")}`,
      type: "message.part.updated",
      properties: {
        sessionID: sid,
        part: { id: "a1:0", sessionID: sid, messageID: "a1", type: "reasoning", text: "mull it over" },
        time: 0,
      },
    } as unknown as Event;
    const frames = snaps(m.handle(replayed));
    expect(frames.at(-1)!.content).toEqual([{ type: "thinking", text: "mull it over" }]);
  });

  test("text is paired the same way", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(partUpdated({ id: "prt_t", sessionID: sid, messageID: "a1", type: "text", text: "the answer" }));
    t = 1100;
    m.handle(v2("session.text.started", { assistantMessageID: "a1", ordinal: 0 }));
    t = 1200;
    const frames = snaps(m.handle(v2("session.text.ended", { assistantMessageID: "a1", ordinal: 0, text: "the answer" })));
    expect(frames.at(-1)!.content).toEqual([{ type: "text", text: "the answer" }]);
  });
});

describe("nothing a model wrote is merged away", () => {
  test("two blocks of one family stay two blocks, prefix or not", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(reasoning("p1", "Let me check."));
    t = 1100;
    const frames = snaps(m.handle(reasoning("p2", "Let me check. Now the disk.")));
    expect(frames.at(-1)!.content).toEqual([
      { type: "thinking", text: "Let me check." },
      { type: "thinking", text: "Let me check. Now the disk." },
    ]);
  });

  test("two families whose texts do not line up keep both blocks", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(reasoning("prt_r", "the first thought"));
    t = 1100;
    m.handle(v2("session.reasoning.started", { assistantMessageID: "a1", ordinal: 0 }));
    t = 1200;
    const frames = snaps(
      m.handle(v2("session.reasoning.ended", { assistantMessageID: "a1", ordinal: 0, text: "something else" })),
    );
    expect(frames.at(-1)!.content).toEqual([
      { type: "thinking", text: "the first thought" },
      { type: "thinking", text: "something else" },
    ]);
  });

  test("a delta still extends the part it names after the pairing", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(reasoning("prt_r", ""));
    t = 1100;
    m.handle(v2("session.reasoning.started", { assistantMessageID: "a1", ordinal: 0 }));
    t = 1200;
    const delta = {
      id: freshId("d"),
      type: "message.part.delta",
      properties: { sessionID: sid, messageID: "a1", partID: "prt_r", field: "text", delta: "mull" },
    } as unknown as Event;
    const frames = snaps(m.handle(delta));
    expect(frames.at(-1)!.content).toEqual([{ type: "thinking", text: "mull" }]);
  });

  test("a family that missed a part does not pair its block with another thought", () => {
    let t = 0;
    const m = streaming(() => t);
    // The import holds both thoughts; the live bus only ever carried the second.
    t = 1000;
    m.handle(imported("a1:0", "Let me check."));
    t = 1100;
    m.handle(imported("a1:1", "Let me check. Now the disk."));
    t = 1200;
    const frames = snaps(m.handle(reasoning("prt_b", "Let me check. Now the disk.")));
    expect(frames.at(-1)!.content).toEqual([
      { type: "thinking", text: "Let me check." },
      { type: "thinking", text: "Let me check. Now the disk." },
    ]);
  });

  test("a thought that opens empty borrows a partner and gives it back", () => {
    let t = 0;
    const m = streaming(() => t);
    t = 1000;
    m.handle(imported("a1:0", "the earlier thought"));
    t = 1100;
    const opening = snaps(m.handle(reasoning("prt_new", "")));
    expect(opening.at(-1)!.content).toEqual([{ type: "thinking", text: "the earlier thought" }]);
    // Its own words arrive and do not line up: both thoughts are back.
    t = 1200;
    const written = snaps(m.handle(reasoning("prt_new", "something else")));
    expect(written.at(-1)!.content).toEqual([
      { type: "thinking", text: "the earlier thought" },
      { type: "thinking", text: "something else" },
    ]);
  });
});
