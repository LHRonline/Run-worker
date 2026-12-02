/**
 * Run worker — 0.0.4 响应速度与 token 优化回归
 *  1) 路由规则命中时不额外调用 LLM（省一次请求与首字延迟）
 *  2) 历史摘要改为后台执行，不阻塞当前回复
 *  3) 知识库检索与路由并行，不串行等待
 * 运行：npm run build:main && node --test tests/v004.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';

const require = createRequire(import.meta.url);
const DIST = path.resolve('dist-electron');
const { routeTask } = require(path.join(DIST, 'main/agents/orchestrator.js'));
const { createDefaultSettings } = require(path.join(DIST, 'shared/presets.js'));
const { createContext } = require(path.join(DIST, 'main/chat/context.js'));
const { createUpdater, isBetaVersion } = require(path.join(DIST, 'main/platform/updater.js'));
const { EVT } = require(path.join(DIST, 'shared/ipc.js'));

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

function target(port) {
  return { providerId: 'test', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', model: 'm' };
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => resolve(raw));
  });
}

/** send() 是后台执行，测试里等 run:end 再断言落库结果 */
function waitRun(emitHook) {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return {
    emit: (channel, payload) => {
      emitHook?.(channel, payload);
      if (channel === EVT.run && payload?.type === 'run:end') resolve(payload);
    },
    promise,
  };
}

/* 1) 明确命中路由规则时，不应再调用 LLM */
test('路由：规则命中直接用规则，不额外发 LLM 请求', async () => {
  let hits = 0;
  const { server, port } = await listen(async (_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"agentId":"orchestrator","reason":"不应被调用"}' } }] }));
  });
  try {
    const settings = createDefaultSettings();
    const decision = await routeTask({ text: '帮我画一张产品海报', current: 'orchestrator', settings, target: target(port) });
    assert.equal(decision.agentId, 'image');
    assert.equal(decision.usedLlm, false, '明确关键词命中不应再走模型路由');
    assert.equal(hits, 0, `规则命中不应产生模型请求，实际 ${hits} 次`);
  } finally {
    server.close();
  }
});

/* 1b) 极短寒暄不触发 LLM 路由 */
test('路由：极短寒暄直接由总调度处理，不发路由请求', async () => {
  let hits = 0;
  const { server, port } = await listen(async (_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"agentId":"code","reason":"不应被调用"}' } }] }));
  });
  try {
    const settings = createDefaultSettings();
    for (const text of ['你好', '谢谢！', '嗯嗯']) {
      const decision = await routeTask({ text, current: 'orchestrator', settings, target: target(port) });
      assert.equal(decision.agentId, 'orchestrator', `"${text}" 应保持总调度`);
      assert.equal(decision.usedLlm, false);
    }
    assert.equal(hits, 0, `短文本不应产生路由请求，实际 ${hits} 次`);
  } finally {
    server.close();
  }
});

/* 1c) 相同工具+相同参数的重复调用应在第二次就被拦截 */
test('工具去重：相同参数第 2 次调用直接拦截，不再真实执行', async () => {
  const { runAgentLoop } = require(path.join(DIST, 'main/agents/orchestrator.js'));
  const executed = [];
  let dedupRound = 0;
  const registry = {
    schemas: () => [
      { type: 'function', function: { name: 'demo.tool', description: '演示工具', parameters: { type: 'object', properties: {} } } },
    ],
    execute: async (name, args) => {
      executed.push({ name, args });
      return { ok: true, content: `第 ${executed.length} 次结果` };
    },
  };

  const { server, port } = await listen(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    dedupRound += 1;
    if (dedupRound === 1) {
      // 一轮里模型对同一工具发了两次完全相同的调用
      send({
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, id: 'call_a', type: 'function', function: { name: 'demo_tool', arguments: '{"q":"同样的参数"}' } },
              { index: 1, id: 'call_b', type: 'function', function: { name: 'demo_tool', arguments: '{"q":"同样的参数"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        }],
      });
    } else {
      send({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const noop = () => {};
  const rt = {
    settings: () => ({}),
    permissions: null,
    memory: null,
    kb: null,
    scheduler: null,
    mcp: null,
    log: { info: noop, warn: noop, error: noop, debug: noop },
    workspace: () => '.',
    artifactsDir: '.',
    askApproval: async () => true,
    notify: noop,
  };
  const events = [];
  const controller = new AbortController();
  try {
    const result = await runAgentLoop({
      target: { providerId: 'test', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', model: 'm' },
      agent: 'orchestrator',
      messages: [{ role: 'user', content: '调用两次工具' }],
      maxSteps: 3,
      temperature: 0,
      maxOutputTokens: 512,
      toolsEnabled: true,
      toolOutputLimit: 4000,
      signal: controller.signal,
      deps: { runId: 'run-dedup', rt, emitRun: (e) => events.push(e) },
      registry,
      onDelta: noop,
      onReasoning: noop,
    });
    assert.equal(executed.length, 1, `相同参数只应真实执行 1 次，实际 ${executed.length} 次`);
    const statuses = result.toolCalls.map((t) => t.status);
    assert.deepEqual(statuses.sort(), ['done', 'error'], '一次执行成功、一次被拦截');
    const blocked = result.toolCalls.find((t) => t.status === 'error');
    assert.match(blocked.error || '', /重复调用/, '拦截记录应说明原因');
  } finally {
    server.close();
  }
});

/* 2) 长历史触发摘要时，主回复先发出；摘要不阻塞当前回复 */
test('历史压缩：主回复先于摘要请求发出，且压缩不丢本轮消息', async () => {
  const requests = [];
  const { server, port } = await listen(async (req, res) => {
    const raw = await readBody(req);
    const body = JSON.parse(raw);
    const isSummary = JSON.stringify(body.messages || []).includes('你在压缩对话历史');
    requests.push({ stream: body.stream, isSummary, at: Date.now() });
    if (isSummary) {
      await new Promise((r) => setTimeout(r, 120));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '此前在讨论项目预算。' } }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"本轮正常回复"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const dir = mkdtempSync(path.join(tmpdir(), 'rw-v004-compress-'));
  try {
    const run = waitRun();
    const ctx = createContext({ dataDir: dir, appInfo: { version: '0.0.4', repoUrl: 'LHRonline/Run-worker' }, emit: run.emit });
    const settings = ctx.store.getSettings();
    settings.providers = [{ id: 'test', name: '测试', kind: 'custom', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', models: ['m'], enabled: true }];
    settings.activeProviderId = 'test';
    settings.activeModel = 'm';
    settings.agent.autoDelegate = false; // 隔离路由请求
    settings.memory.autoExtract = false; // 隔离记忆抽取请求
    ctx.store.updateSettings(settings);
    ctx.store.getSettings().tokenSave.compressThreshold = 200; // migrate 会夹到 4000，写回内存以便测试触发压缩

    const conv = ctx.store.createConversation('长对话');
    for (let i = 0; i < 6; i += 1) {
      conv.messages.push({ id: `u${i}`, role: 'user', content: `历史问题 ${i}：${'内容'.repeat(30)}`, createdAt: i });
      conv.messages.push({ id: `a${i}`, role: 'assistant', content: `历史回答 ${i}：${'回答'.repeat(30)}`, createdAt: i + 1 });
    }
    ctx.store.saveConversation(conv);

    ctx.chat.send({ conversationId: conv.id, text: '继续', agentId: 'orchestrator' });
    await run.promise;
    assert.ok(requests.length >= 1, '至少应有主回复请求');
    assert.equal(requests[0].stream, true, '第一个模型请求必须是当前主回复，而不是摘要');
    assert.equal(requests[0].isSummary, false);

    // 等后台摘要完成（它不应阻塞上面的返回）
    for (let i = 0; i < 30 && !requests.some((r) => r.isSummary); i += 1) await new Promise((r) => setTimeout(r, 30));
    assert.ok(requests.some((r) => r.isSummary), '摘要仍应在后台执行');

    let saved = ctx.store.getConversation(conv.id);
    for (let i = 0; i < 30 && !saved?.summary; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      saved = ctx.store.getConversation(conv.id);
    }
    assert.ok(saved.summary && saved.summary.includes('项目预算'), '摘要应写入会话');
    assert.ok(saved.messages.some((m) => m.role === 'user' && m.content === '继续'), '本轮用户消息不能被压缩丢掉');
    assert.ok(saved.messages.some((m) => m.role === 'assistant' && m.content === '本轮正常回复'), '本轮助手回复不能被压缩丢掉');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* 3) 知识库检索与路由并行：KB 未返回时路由请求就应已发出 */
test('检索与路由并行：KB 检索未结束时，路由请求已经发出', async () => {
  let routeRequested = false;
  const { server, port } = await listen(async (req, res) => {
    const raw = await readBody(req);
    const body = JSON.parse(raw);
    const isRoute = body.stream === false;
    if (isRoute) {
      routeRequested = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"agentId":"orchestrator","reason":"综合处理"}' } }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"完成"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const dir = mkdtempSync(path.join(tmpdir(), 'rw-v004-parallel-'));
  try {
    const run = waitRun();
    const ctx = createContext({ dataDir: dir, appInfo: { version: '0.0.4', repoUrl: 'LHRonline/Run-worker' }, emit: run.emit });
    const settings = ctx.store.getSettings();
    settings.providers = [{ id: 'test', name: '测试', kind: 'custom', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', models: ['m'], enabled: true }];
    settings.activeProviderId = 'test';
    settings.activeModel = 'm';
    settings.memory.autoExtract = false;
    ctx.store.updateSettings(settings);

    // 制造一个会挂起的 KB 检索
    ctx.kb.stats = () => ({ sources: 1 });
    let releaseKb;
    const kbGate = new Promise((r) => { releaseKb = r; });
    ctx.kb.search = async () => {
      await kbGate;
      return [];
    };

    const conv = ctx.store.createConversation('并行测试');
    ctx.chat.send({ conversationId: conv.id, text: '请帮我综合评估一下这个项目的整体方案设计，说说你觉得哪里做得好、哪里还有明显的短板和改进空间' });
    // 给路由一点时间发出；若仍是串行，KB 未释放时路由绝不会发出
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(routeRequested, true, 'KB 检索未返回时路由就应已发出，不能串行等待');
    releaseKb();
    await run.promise;
    const saved = ctx.store.getConversation(conv.id);
    assert.ok(saved.messages.some((m) => m.role === 'assistant' && m.content === '完成'));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* 3b) 缓存友好：KB 上下文不再进 0 号位系统提示，改在用户消息之前注入 */
test('缓存友好：知识库上下文不进系统提示，作为独立消息插在用户消息之前', async () => {
  const bodies = [];
  const { server, port } = await listen(async (req, res) => {
    const raw = await readBody(req);
    bodies.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"完成"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const dir = mkdtempSync(path.join(tmpdir(), 'rw-v004-kbcache-'));
  try {
    const run = waitRun();
    const ctx = createContext({ dataDir: dir, appInfo: { version: '0.0.4', repoUrl: 'LHRonline/Run-worker' }, emit: run.emit });
    const settings = ctx.store.getSettings();
    settings.providers = [{ id: 'test', name: '测试', kind: 'custom', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', models: ['m'], enabled: true }];
    settings.activeProviderId = 'test';
    settings.activeModel = 'm';
    settings.agent.autoDelegate = false;
    settings.memory.autoExtract = false;
    ctx.store.updateSettings(settings);

    ctx.kb.stats = () => ({ sources: 1 });
    ctx.kb.search = async () => [
      { title: '预算表', path: 'D:/docs/预算.csv', snippet: '项目预算总额 120 万', score: 0.9 },
    ];

    const conv = ctx.store.createConversation('KB 缓存测试');
    ctx.chat.send({ conversationId: conv.id, text: '结合资料说说预算情况' });
    await run.promise;

    assert.ok(bodies.length >= 1);
    const body = bodies[bodies.length - 1];
    assert.equal(body.messages[0].role, 'system');
    assert.ok(!body.messages[0].content.includes('项目预算总额'), '0 号位系统提示不应再包含 KB 内容（否则前缀缓存每轮失效）');
    const kbMsg = body.messages.find((m) => m.role === 'system' && String(m.content).includes('项目预算总额'));
    assert.ok(kbMsg, 'KB 内容应作为独立 system 消息注入');
    const kbIdx = body.messages.indexOf(kbMsg);
    const lastIdx = body.messages.length - 1;
    assert.equal(body.messages[lastIdx].role, 'user', '最后一条应是本轮用户消息');
    assert.ok(kbIdx > 0 && kbIdx < lastIdx, 'KB 消息应位于历史之后、用户消息之前');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* 4) 字母版归入 beta：stable 只看无字母正式版，beta 包含字母版 */
test('更新通道：字母版只进 beta，stable 只发无字母版本', async () => {
  assert.equal(isBetaVersion('0.0.3d'), true);
  assert.equal(isBetaVersion('v0.0.4-beta.1'), true);
  assert.equal(isBetaVersion('0.0.4'), false);

  const releases = [
    { tag_name: 'v0.0.3d', prerelease: false, draft: false, body: '字母版', html_url: 'https://example.com/d' },
    { tag_name: 'v0.0.3', prerelease: false, draft: false, body: '正式版', html_url: 'https://example.com/stable' },
  ];
  const { server, port } = await listen(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(releases));
  });

  try {
    for (const [channel, expected] of [['stable', '0.0.3'], ['beta', '0.0.3d']]) {
      const dir = mkdtempSync(path.join(tmpdir(), `rw-v004-channel-${channel}-`));
      try {
        let settings = createDefaultSettings();
        settings = {
          ...settings,
          update: { ...settings.update, channel, feed: `http://127.0.0.1:${port}/releases` },
        };
        const updater = createUpdater({
          dataDir: dir,
          appVersion: '0.0.2',
          repoUrl: 'LHRonline/run-worker',
          settings: () => settings,
          saveSettings: (patch) => { settings = { ...settings, ...patch }; return settings; },
          emit: () => {},
          log: { info() {}, warn() {}, error() {} },
        });
        const info = await updater.check(true);
        assert.equal(info.latestVersion, expected, `${channel} 通道版本选择错误`);
        assert.equal(info.prerelease, expected === '0.0.3d');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    server.close();
  }
});
