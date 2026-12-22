import http from "node:http";
import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export class SwarmBoardMcpServer {
  constructor(manager) {
    this.manager = manager;
    this.identities = new Map();
  }

  async issue(swarmId, workerName) {
    if (!this.starting) {
      const server = this.server = http.createServer((req,res) => {
        this.handle(req,res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      this.starting = new Promise((resolve,reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve(server.address().port));
      });
    }
    const port = await this.starting;
    const value = randomBytes(32).toString("hex");
    this.identities.set(value, {swarmId, workerName});
    return { type: "http", name: "swarm_board", url: "http://127.0.0.1:" + port + "/mcp",
      headers: [{ name: "x-swarm-token", value }] };
  }

  async handle(req,res) {
    const token = req.headers["x-swarm-token"];
    const identity = this.identities.get(token);
    if (!identity) return res.writeHead(token ? 403 : 401).end();
    const {swarmId:id, workerName:name} = identity;
    const m = this.manager;
    if (!m.accepts(id, name)) {
      this.identities.delete(token);
      return res.writeHead(403).end();
    }
    if (req.url !== "/mcp") return res.writeHead(404).end();
    if (req.method !== "POST") return res.writeHead(405, {Allow:"POST"}).end();

    // 每次请求创建无状态传输，工具闭包只使用校验过的身份。
    const server = new McpServer({name:"swarm-board", version:"1.0.0"});
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined, enableJsonResponse:true});
    const tool = (key, description, schema, fn) => server.registerTool(key,
      {description, inputSchema:z.object(schema)}, async args => {
        const result = await fn(args);
        return {structuredContent:result,content:[{type:"text",text:JSON.stringify(result)}]};
      });
    const text = z.string().trim().min(1).max(8000);
    tool("board_post","向成员、coordinator 或 all 发消息；有歧义用 question，阻塞或越权求助用 escalation，跨成员移交用 handoff",{
      to:z.union([text,z.array(text).min(1)]), body:text,
      type:z.enum(["question","escalation","review","update","handoff"]).optional(),
      taskId:text.optional(), replyTo:text.optional(), wake:z.boolean().optional(),
    },args=>m.post(id,args,name));
    tool("board_read","读取收件箱并推进游标",{
      unreadOnly:z.boolean().optional(),limit:z.number().int().min(1).max(100).optional(),
    },args=>m.inbox(id,name,args));
    tool("board_ack","确认已读序号",{upToSeq:z.number().int().nonnegative()},args=>m.inbox(id,name,args));
    tool("task_report","报告任务状态、交付摘要、结果(succeeded/failed)、改动文件与验证证据（done 以 worker_done 通知协调者并解锁下游，blocked 升级提醒协调者）",{
      taskId:text.optional(),
      dispatchId:text.optional(),
      status:z.enum(["in_progress","blocked","done","failed"]),
      outcome:z.enum(["succeeded","failed"]).optional(),
      summary:text,
      evidence:text.optional(),
      filesModified:z.array(text).max(60).optional(),
      nextStep:text.optional(),
    },args=>m.report(id,name,args));
    tool("worker_wait","显式声明等待后续指令或上游依赖，避免被误判为未报告停机；调用后结束当前回合",{
      summary:text.optional(),
    },args=>m.reportWait(id,name,args));
    tool("worker_spawn_helper","在嵌套深度上限内派生一个助手子成员协作完成子任务（停父将级联停止子成员）",{
      name:text,
      role:text.optional(),
      brief:text,
      workspaceMode:z.enum(["inherit","branch"]).optional(),
      modelId:text.optional(),
      dependsOn:z.array(text).optional(),
    },args=>m.spawnHelper(id,name,args));
    res.once("close", () => void server.close().catch(() => {}));
    await server.connect(transport);
    await transport.handleRequest(req,res);
  }

  async close() {
    this.identities.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = this.starting = null;
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}
