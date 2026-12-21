// A minimal stdio MCP server for mcp-probe tests: one tools/list page cursor,
// one resource, and the handshake fields the client needs.
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const send = (row) => process.stdout.write(`${JSON.stringify(row)}\n`);

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "probe-fixture", version: "1.0.0" },
      },
    });
  } else if (msg.method === "tools/list") {
    if (msg.params?.cursor === "page-2") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [{ name: "beta", description: "Beta tool", inputSchema: { type: "object" } }] },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{ name: "alpha", description: "Alpha tool", inputSchema: { type: "object" } }],
          nextCursor: "page-2",
        },
      });
    }
  } else if (msg.method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { resources: [{ uri: "file:///tmp/probe.txt", name: "probe" }] },
    });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
