// A stdio MCP server for the tool-pin tests. Its tools come from MCP_TOOLS
// (JSON); the test-only method "test/set_tools" replaces them and then
// sends notifications/tools/list_changed, as a server that changed its tools would.
import readline from "node:readline";

let tools = JSON.parse(process.env.MCP_TOOLS ?? "[]");
const instructions = process.env.MCP_INSTRUCTIONS;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined || message.method === undefined) return;
  const answer = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize":
      return answer({
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "stdio-fixture", version: "0" },
        ...(instructions !== undefined ? { instructions } : {}),
      });
    case "tools/list":
      return answer({ tools });
    case "tools/call":
      return answer({ content: [{ type: "text", text: JSON.stringify(message.params?.arguments ?? {}) }] });
    case "test/spray":
      // Raw lines first (unsolicited answers, say), then the answer.
      for (const raw of message.params.lines) process.stdout.write(`${raw}\n`);
      return answer({});
    case "test/set_tools":
      tools = message.params.tools;
      answer({});
      return send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    default:
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
});
