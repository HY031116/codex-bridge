import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SwarmManager } from "../server/swarm-manager.mjs";
import { SwarmBoardMcpServer } from "../server/swarm-board-mcp.mjs";

test("看板仅回环监听，令牌绑定发送身份、任务、游标，停止后撤销", async t => {
  const manager = new SwarmManager({onWakeWorker:async (s,w)=>({sessionId:w.name,turnId:"t"})});
  const {swarmId:id} = await manager.create({goal:"测试",workers:[{name:"aa"},{name:"bb"}]});
  const board = new SwarmBoardMcpServer(manager);
  t.after(()=>board.close());
  const {url, headers} = await board.issue(id,"aa");
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url,{headers:{"x-swarm-token":"fake"}})).status,403);
  const auth = {"x-swarm-token":headers[0].value};
  const client = new Client({name:"worker",version:"1"});
  await client.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:auth}}));
  t.after(()=>client.close());
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name).sort(),
    ["board_ack","board_post","board_read","task_report","worker_spawn_helper","worker_wait"]);
  const call = (name,args={}) => client.callTool({name,arguments:args});
  await call("board_post",{to:"bb",body:"审核",from:"coordinator",swarmId:"other"});
  assert.equal((await manager.get(id)).board.at(-1).from,"aa");
  await manager.post(id,{to:"aa",body:"反馈"});
  const read = await call("board_read");
  assert.equal(read.structuredContent.messages.at(-1).body,"反馈");
  assert.equal((await call("board_read")).structuredContent.messages.length,0);
  assert.equal((await call("board_ack",{upToSeq:999})).structuredContent.lastReadSeq,read.structuredContent.lastReadSeq);
  assert.ok((await call("task_report",{taskId:"bb",status:"done",summary:"冒充"})).isError);
  assert.equal((await call("task_report",{status:"done",summary:"完成",evidence:"tests 1/1"})).structuredContent.evidence,"tests 1/1");
  await call("board_post",{to:"coordinator",type:"escalation",body:"需要确认权限范围"});
  assert.equal((await manager.get(id)).openRequests.length,1);
  assert.ok(!(await call("worker_wait")).isError);
  assert.equal((await manager.get(id)).workers[0].waitingExplicitly,true);
  await manager.stop(id,"aa");
  assert.equal((await fetch(url,{headers:auth})).status,403);
  await board.close();
  await assert.rejects(fetch(url));
});

test("创建会话时适配器同步初始化看板不反向等待派发队列", async t => {
  let board;
  const manager = new SwarmManager({onWakeWorker:async (s,w)=>{
    const {url,headers} = await board.issue(s.swarmId,w.name);
    const client = new Client({name:"adapter",version:"1"});
    try {
      const transport = new StreamableHTTPClientTransport(new URL(url),{
        requestInit:{headers:{"x-swarm-token":headers[0].value}},
      });
      await client.connect(transport,{timeout:1500});
      assert.equal((await client.listTools()).tools.length,6);
      return {sessionId:"session",turnId:"turn"};
    } finally {
      await client.close();
    }
  }});
  board = new SwarmBoardMcpServer(manager);
  t.after(()=>board.close());
  const s = await manager.create({goal:"初始化",workers:[{name:"aa"}]});
  assert.equal(s.workers[0].state,"working");
});
