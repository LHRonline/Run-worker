/**
 * Run worker — 界面导航回归：每个按钮都能到达对应界面
 *
 *  1) 六个 view 都能通过 setView 到达，且切界面不丢当前会话
 *  2) 设置页 / 更新弹窗开着时切界面，两个模态一起收起，新界面不会被盖住
 *  3) 设置页内的「打开 MCP / 知识库」跳转同样直接落到对应界面
 *
 * 运行：node --test tests/v004-nav.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStoreHarness } = require('./helpers/store-harness.cjs');

function baseApi() {
  return {
    chat: { send: async () => ({ runId: 'run-1', conversationId: 'conv-1' }), abort: async () => {}, approve: async () => {} },
    conversations: {
      create: async (title) => ({ id: 'conv-1', title: title || '新对话', createdAt: 1, updatedAt: 1, pinned: false, messageCount: 0, agentId: 'orchestrator', usage: {}, preview: '', messages: [] }),
      get: async () => null, list: async () => [], remove: async () => ({}), clear: async () => ({}), rename: async (id, title) => ({ id, title }),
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
}

const VIEWS = ['chat', 'agents', 'tasks', 'kb', 'mcp', 'memory'];

test('六个界面都能到达，切界面不丢当前会话', async () => {
  const h = await createStoreHarness({ mockApi: baseApi() });
  try {
    await h.actions.newConversation();
    const activeId = h.getState().activeId;
    assert.ok(activeId);
    for (const view of VIEWS) {
      h.actions.setView(view);
      assert.equal(h.getState().view, view, `未到达 ${view} 界面`);
      assert.equal(h.getState().activeId, activeId, `切到 ${view} 丢了当前会话`);
    }
  } finally {
    h.cleanup();
  }
});

test('设置页与更新弹窗开着时切界面，模态一并收起（不会看着像点了没反应）', async () => {
  const h = await createStoreHarness({ mockApi: baseApi() });
  try {
    h.actions.openSettings(true);
    h.actions.setReleaseNotesOpen(true);
    assert.equal(h.getState().settingsOpen, true);
    assert.equal(h.getState().releaseNotesOpen, true);

    h.actions.setView('memory');
    assert.equal(h.getState().view, 'memory');
    assert.equal(h.getState().settingsOpen, false, '设置页未收起');
    assert.equal(h.getState().releaseNotesOpen, false, '更新弹窗未收起，会盖住新界面');
  } finally {
    h.cleanup();
  }
});

test('设置页内跳 MCP / 知识库直接落到对应界面', async () => {
  const h = await createStoreHarness({ mockApi: baseApi() });
  try {
    h.actions.openSettings(true);
    h.actions.setView('mcp');
    assert.equal(h.getState().view, 'mcp');
    assert.equal(h.getState().settingsOpen, false);

    h.actions.openSettings(true);
    h.actions.setView('kb');
    assert.equal(h.getState().view, 'kb');
    assert.equal(h.getState().settingsOpen, false);
  } finally {
    h.cleanup();
  }
});
