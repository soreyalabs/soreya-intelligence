// Stands in for the Claude API: streams scripted answers and keeps what it was asked. No key, no cost.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type Reply = { text?: string[]; tools?: { name: string; input: object }[]; status?: number; stop?: string };
export class Claude {
  asked: any[] = [];
  next: (body: any) => Reply = () => ({ text: ["ok"] });
  async listen() {
    const s = createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d)).on("end", () => {
        const body = JSON.parse(b), r = this.next(body);
        this.asked.push(body);
        if (r.status) return void res.writeHead(r.status, { "content-type": "application/json", "x-should-retry": "false" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: "scripted" } }));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        send("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
        let index = 0;
        if (r.text) {
          send("content_block_start", { index, content_block: { type: "text", text: "" } });
          for (const text of r.text) send("content_block_delta", { index, delta: { type: "text_delta", text } });
          send("content_block_stop", { index: index++ });
        }
        for (const t of r.tools ?? []) {
          send("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_${index}`, name: t.name, input: {} } });
          send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(t.input) } });
          send("content_block_stop", { index: index++ });
        }
        send("message_delta", { delta: { stop_reason: r.stop ?? (r.tools ? "tool_use" : "end_turn"), stop_sequence: null }, usage: { output_tokens: 20 } });
        send("message_stop", {});
        res.end();
      });
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    s.unref();
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }
}
