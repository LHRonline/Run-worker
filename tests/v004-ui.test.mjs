/**
 * Run worker — v0.0.4 UI：新对话归属规则
 *
 *  1) 选定工作区后，顶部「新建对话」仍落在「最近对话」（不自动绑定工作区）
 *  2) 工作区行的「在这个工作区新建对话」创建的对话绑定到该工作区
 *  3) 无会话时直接发消息自动建的会话，也不绑定工作区
 *
 * 运行：node --test tests/v004-ui.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStoreHarness } = require('./helpers/store-harness.cjs');

/** 造一个足够 send / newConversation 用的最小 api */
function baseApi() {
  const calls = [];
  const api = {
    chat: {
      send: async (req) => {
        calls.push(['send', req]);
        return { runId: `run-${calls.length}`, conversationId: req.conversationId };
      },
      abort: async (id) => { calls.push(['abort', id]); },
      approve: async () => {},
    },
    conversations: {
      create: async (title, workspaceId, agentId) => {
        calls.push(['create', title, workspaceId, agentId]);
        return {
          id: `conv-${calls.length}`, title: title || '新对话', createdAt: Date.now(), updatedAt: Date.now(),
          pinned: false, messageCount: 0, agentId: 'orchestrator',
          usage: {}, preview: '', ...(workspaceId ? { workspaceId } : {}), messages: [],
        };
      },
      get: async () => null,
      list: async () => [],
      remove: async () => ({}),
      clear: async () => ({}),
      rename: async (id, title) => ({ id, title }),
    },
    memory: { list: async () => [], add: async () => [], forget: async () => [], clear: async () => [] },
    tasks: { list: async () => [], history: async () => [] },
    mcp: { tools: async () => [], list: async () => [] },
    events: {
      onRun: () => () => {}, onApproval: () => () => {}, onToast: () => () => {},
      onTasksChanged: () => () => {}, onMcpChanged: () => () => {}, onKnowledgeChanged: () => () => {},
      onUpdateAvailable: () => () => {}, onUpdateProgress: () => () => {},
    },
  };
  return { api, calls };
}

test('选定工作区后，顶部「新建对话」仍落在「最近对话」，不自动绑定工作区', async () => {
  const { api, calls } = baseApi();
  const h = await createStoreHarness({ mockApi: api });
  try {
    h.dispatch({ type: 'SET_ACTIVE_WORKSPACE', id: 'ws-1' });
    assert.equal(h.getState().activeWorkspaceId, 'ws-1');

    await h.actions.newConversation();

    const creates = calls.filter((c) => c[0] === 'create');
    assert.equal(creates.length, 1);
    assert.equal(creates[0][2], undefined, 'create 不应收到工作区 id（第二参数）');
    const conv = h.getState().metas[0];
    assert.ok(conv, '新会话应出现在 metas');
    assert.equal(conv.workspaceId, undefined, '新会话不应绑定工作区，否则会从「最近对话」消失');
  } finally {
    h.cleanup();
  }
});

test('工作区行的「在这个工作区新建对话」创建的对话绑定到该工作区', async () => {
  const { api, calls } = baseApi();
  const h = await createStoreHarness({ mockApi: api });
  try {
    await h.actions.newConversation(undefined, undefined, 'ws-1');

    const creates = calls.filter((c) => c[0] === 'create');
    assert.equal(creates.length, 1);
    assert.equal(creates[0][2], 'ws-1', '显式传入的工作区 id 必须落到 create');
    const conv = h.getState().metas[0];
    assert.equal(conv.workspaceId, 'ws-1', '工作区新建的对话应出现在该工作区分组');
  } finally {
    h.cleanup();
  }
});

test('无会话时直接发消息自动建的会话，不绑定工作区', async () => {
  const { api, calls } = baseApi();
  const h = await createStoreHarness({ mockApi: api });
  try {
    h.dispatch({ type: 'SET_ACTIVE_WORKSPACE', id: 'ws-1' });
    await h.actions.send('第一条消息', 'orchestrator', []);

    const creates = calls.filter((c) => c[0] === 'create');
    assert.equal(creates.length, 1, 'send 应自动创建一个会话');
    assert.equal(creates[0][2], undefined, '自动创建的会话不应绑定工作区');
  } finally {
    h.cleanup();
  }
});
