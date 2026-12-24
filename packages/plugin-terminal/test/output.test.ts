import { describe, expect, test } from "bun:test";
import { OutputRing, terminalText } from "../src/output";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

describe("terminal output", () => {
  test("keeps absolute cursors when the bounded ring drops a prefix", () => {
    const ring = new OutputRing(5);
    ring.push(bytes("abc"));
    ring.push(bytes("defg"));
    expect(text(ring.replay())).toBe("cdefg");
    const old = ring.read(0, 10);
    expect(old.dropped).toBe(true);
    expect(text(old.data)).toBe("cdefg");
    expect(old.next_offset).toBe(7);
    expect(ring.read(7, 10)).toEqual({ data: new Uint8Array(), next_offset: 7, dropped: false });
  });

  test("reads a tail without losing the next byte offset", () => {
    const ring = new OutputRing(20);
    ring.push(bytes("abcdef"));
    const page = ring.read(undefined, 3);
    expect(text(page.data)).toBe("def");
    expect(page.next_offset).toBe(6);
  });

  test("agent output drops display controls rather than terminal text", () => {
    expect(terminalText(bytes("a\r\n\u001b[31mred\u001b[0m\u0007b"))).toBe("a\nredb");
    expect(terminalText(bytes("\u001b]0;title\u0007next"))).toBe("next");
  });

  test("a carriage return rewrites the line instead of starting another", () => {
    expect(terminalText(bytes("hello\rworld"))).toBe("world");
    expect(terminalText(bytes("\r10%\r100%\n"))).toBe("100%\n");
    expect(terminalText(bytes("hello\r\u001b[Kworld\n"))).toBe("world\n");
  });

  test("a row that fills the width stays its own row", () => {
    // `ps` truncates its own output to the terminal width, so a finished row
    // is exactly as wide as the margin. Rejoining on the width would join two
    // finished rows and lose the line between them, so the width is not used
    // to rejoin anything.
    expect(terminalText(bytes("12345678\nnext line\n"))).toBe("12345678\nnext line\n");
    expect(terminalText(bytes("AAAAAAAA\nBBBBBBBB\nCCCCCCCC\n"))).toBe(
      "AAAAAAAA\nBBBBBBBB\nCCCCCCCC\n",
    );
  });

  test("a tab between fields is kept", () => {
    expect(terminalText(bytes("name\tvalue\n1\t2\n"))).toBe("name\tvalue\n1\t2\n");
  });

  test("a character-set escape leaves nothing behind", () => {
    expect(terminalText(bytes("x\u001b(B\u001b[0my\n"))).toBe("xy\n");
  });

  test("a banner's run of blank lines collapses to one", () => {
    expect(terminalText(bytes("banner\n\n\n\nps\n"))).toBe("banner\n\nps\n");
  });

  test("UTF-8 multi-byte characters are not split across read pages or ring eviction", () => {
    // Each Chinese character is 3 UTF-8 bytes ("你好世界" = 12 bytes).
    const ring = new OutputRing(10);
    ring.push(bytes("你好世界"));
    // Evicting 2 bytes from 12 lands mid-character; leading continuation byte
    // must be skipped so replay starts cleanly on "好".
    expect(text(ring.replay())).toBe("好世界");
    expect(text(ring.replay())).not.toContain("\uFFFD");

    // Paginated read with maxBytes=5 cuts mid-character ("你"=3 bytes, "好"=bytes 3..5).
    const full = new OutputRing(64);
    full.push(bytes("你好世界"));
    const first = full.read(0, 5);
    expect(text(first.data)).toBe("你");
    expect(first.next_offset).toBe(3);
    const second = full.read(first.next_offset, 5);
    expect(text(second.data)).toBe("好");
    expect(second.next_offset).toBe(6);
    const rest = full.read(second.next_offset, 16);
    expect(text(rest.data)).toBe("世界");
    expect(rest.next_offset).toBe(12);

    // Tail read landing mid-character steps forward to the next valid char.
    const tail = full.read(undefined, 5);
    expect(text(tail.data)).toBe("界");
    expect(text(tail.data)).not.toContain("\uFFFD");

    // Small maxBytes (1–3) still backs off to a character boundary when a
    // complete character precedes the cut ("a😀b" = [0x61, 0xf0, 0x9f, 0x98, 0x80, 0x62]).
    const emoji = new OutputRing(64);
    emoji.push(bytes("a😀b"));
    const p1 = emoji.read(0, 2);
    expect(text(p1.data)).toBe("a");
    expect(p1.next_offset).toBe(1);
    const p2 = emoji.read(p1.next_offset, 4);
    expect(text(p2.data)).toBe("😀");
    expect(p2.next_offset).toBe(5);
    const p3 = emoji.read(p2.next_offset, 4);
    expect(text(p3.data)).toBe("b");
    expect(p3.next_offset).toBe(6);

    // Explicit offset landing mid-character steps forward cleanly instead of emitting U+FFFD.
    const mid = full.read(2, 10);
    expect(text(mid.data)).toBe("好世界");
    expect(text(mid.data)).not.toContain("\uFFFD");
  });

  test("leading continuation bytes are preserved when no eviction occurred", () => {
    const ring = new OutputRing(64);
    const raw = new Uint8Array([0x80, 0x81, 0x61, 0x62]);
    ring.push(raw);
    const page = ring.read(0, 10);
    expect(page.dropped).toBe(false);
    expect(Array.from(page.data)).toEqual([0x80, 0x81, 0x61, 0x62]);
    expect(page.next_offset).toBe(4);
  });
});
