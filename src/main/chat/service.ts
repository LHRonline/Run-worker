/**
 * Run worker — 对话服务：一次 run 的完整生命周期
 * 入参立即返回 runId，之后全部通过 EVT.run 流式推送，结束时落库。
 */
import type {
  AgentId,
  AgentTraceStep,
  ChatMessage,
  ChatSendRequest,
  Citation,
  Conversation,
  ProviderConfig,
  RunEvent,
  Settings,
  ToolCallRecord,
  UsageStats,
} from '../../shared/types';
import { DEFAULT_USAGE } from '../../shared/types';
import { EVT } from '../../shared/ipc';
import { completeText, estimateTokens } from '../llm/client';
import type { LlmMessage, LlmTarget, RawUsage } from '../llm/client';
import { buildSystemPrompt, buildUtilityPrompt } from '../llm/prompts';
import { chineseRatio, needsRewrite, rewriteThinkingToChinese } from '../llm/chinese';
import { estimateCostCny } from '../llm/pricing';
import { agentDescriptor, agentRuntime } from '../agents/registry';
import { routeTask, ruleRoutePublic, runAgentLoop } from '../agents/orchestrator';
import { attachmentsToParts, conversationToMessages, makeSummaryMessage, planCompression, renderForSummary, SUMMARY_SYSTEM } from './history';
import { streamDemoReply } from './demo';
import type { MainContext } from './context';
import { makeToolRuntime } from './context';

interface ActiveRun {
  runId: string;
  conversationId: string;
  controller: AbortController;
  startedAt: number;
}

interface ResolvedTarget {
  target: LlmTarget | null;
  provider: ProviderConfig | null;
  reason: string;
}

const MEMORY_SYSTEM = [
  '从这轮对话中抽取值得长期记住的信息，最多 3 条。',
  '只抽：用户稳定的偏好（工具、语言、风格）、关于用户或项目的事实、明确的长期指令。',
  '不要抽：一次性的任务内容、助手说过的话、可以随时再问到的信息。',
  '没有可记的就返回空数组。只输出 JSON：{"facts":[{"text":"...","kind":"preference|fact|project|instruction","weight":0.6}]}',
].join('\n');

export class ChatService {
  private readonly runs = new Map<string, ActiveRun>();
  /**
   * 已彻底删除的会话 id。在途 run 持有 conv 对象引用，若不设屏障，
   * 删除后 execute 的 saveConversation / 记忆抽取 / 工具写入会把会话整体「复活」。
   */
  private readonly deletedConversations = new Set<string>();

  constructor(private readonly ctx: MainContext) {}

  /** 会话是否被彻底删除（execute 内每次落库前都要问一次） */
  private isDeleted(conversationId: string): boolean {
    return this.deletedConversations.has(conversationId);
  }

  /** 标记单个会话已删除；之后它在途 run 的所有写回都会被丢弃 */
  markDeleted(conversationId: string): void {
    this.deletedConversations.add(conversationId);
    // 会话 id 单调递增，保留最近一批即可，避免长期运行无限增长。
    // 裁剪时优先淘汰「没有在途 run」的 id：若把某个在途 run 的会话淘汰掉，
    // 它结束时 isDeleted 变 false，落库会把刚清空的会话复活成幽灵条目。
    if (this.deletedConversations.size > 500) {
      const inFlight = new Set([...this.runs.values()].map((r) => r.conversationId));
      let victim: string | undefined;
      for (const id of this.deletedConversations) {
        if (!inFlight.has(id)) { victim = id; break; }
      }
      if (!victim) victim = this.deletedConversations.values().next().value;
      if (victim) this.deletedConversations.delete(victim);
    }
  }

  /** 清空全部会话时，把当时存在的所有会话都标记为已删除 */
  markAllDeleted(): void {
    for (const meta of this.ctx.store.listConversations()) this.markDeleted(meta.id);
    for (const run of this.runs.values()) this.markDeleted(run.conversationId);
  }

  /** 中止某个会话的全部在途 run，返回中止数量 */
  abortByConversation(conversationId: string): number {
    let n = 0;
    for (const [runId, run] of this.runs) {
      if (run.conversationId !== conversationId) continue;
      run.controller.abort();
      this.ctx.approval.cancelForRun(runId);
      n += 1;
    }
    return n;
  }

  /** 中止全部在途 run，返回中止数量 */
  abortAll(): number {
    const n = this.runs.size;
    this.abort();
    return n;
  }

  /* ------------------------------ 对外 API ------------------------------ */

  /** 立即返回，后台执行 */
  send(req: ChatSendRequest): { runId: string; conversationId: string } {
    const settings = this.ctx.settings();
    const conv = this.ensureConversation(req, settings);
    const runId = this.newRunId();
    const controller = new AbortController();
    this.runs.set(runId, { runId, conversationId: conv.id, controller, startedAt: Date.now() });

    void this.execute(runId, req, conv, controller).catch((err) => {
      this.ctx.log.error('[chat] run 未捕获异常', err);
    }).finally(() => {
      this.runs.delete(runId);
    });

    return { runId, conversationId: conv.id };
  }

  /** 定时任务调用：等待完整结果 */
  async runForScheduler(
    prompt: string,
    opts?: { agentId?: AgentId; title?: string; source?: string },
  ): Promise<{ text: string; conversationId: string }> {
    const conv = this.ctx.store.createConversation(opts?.title ?? prompt.slice(0, 30), opts?.agentId ?? 'orchestrator');
    const runId = this.newRunId();
    const controller = new AbortController();
    this.runs.set(runId, { runId, conversationId: conv.id, controller, startedAt: Date.now() });
    try {
      const result = await this.execute(
        runId,
        { conversationId: conv.id, text: prompt, agentId: opts?.agentId },
        conv,
        controller,
      );
      return { text: result.text, conversationId: conv.id };
    } finally {
      this.runs.delete(runId);
    }
  }

  abort(runId?: string): void {
    const ids = runId ? [runId] : [...this.runs.keys()];
    for (const id of ids) {
      const run = this.runs.get(id);
      if (!run) continue;
      run.controller.abort();
      this.ctx.approval.cancelForRun(id);
    }
  }

  approve(requestId: string, approved: boolean, remember?: boolean): void {
    const hit = this.ctx.approval.resolve(requestId, approved);
    if (hit && approved && remember) {
      this.ctx.log.info('[chat] 用户选择记住本次授权', requestId);
    }
  }

  /** 运行中的 run 数量，供退出时等待 */
  activeCount(): number {
    return this.runs.size;
  }

  /* ---------------------------- 内部实现 ---------------------------- */

  private newRunId(): string {
    return `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  private ensureConversation(req: ChatSendRequest, settings: Settings): Conversation {
    if (req.conversationId) {
      const found = this.ctx.store.getConversation(req.conversationId);
      if (found) return found;
    }
    return this.ctx.store.createConversation(undefined, req.agentId ?? 'orchestrator');
  }

  /** 挑选可用的服务商与模型 */
  private resolveTarget(settings: Settings, override?: { providerId: string; model: string }): ResolvedTarget {
    const usable = (p: ProviderConfig | undefined): p is ProviderConfig => {
      if (!p || !p.enabled) return false;
      if (!p.baseUrl.trim()) return false;
      if (p.kind === 'ollama' || p.kind === 'custom' || p.kind === 'openai-compatible') {
        return p.kind === 'ollama' ? true : !!p.apiKey.trim();
      }
      return !!p.apiKey.trim();
    };

    if (override?.providerId) {
      const p = settings.providers.find((x) => x.id === override.providerId);
      if (usable(p)) {
        return {
          provider: p,
          target: { providerId: p.id, baseUrl: p.baseUrl, apiKey: p.apiKey, model: override.model || p.models[0] || '', kind: p.kind, label: p.name },
          reason: '使用指定模型',
        };
      }
    }

    const active = settings.providers.find((p) => p.id === settings.activeProviderId);
    const pick = (() => {
      if (settings.freeMode) {
        const free = settings.providers.filter((p) => usable(p) && (p.free || p.kind === 'ollama'));
        if (free.length > 0) return free[0];
      }
      if (usable(active)) return active;
      return settings.providers.find((p) => usable(p)) ?? null;
    })();

    if (!pick) {
      return { target: null, provider: null, reason: '没有可用的服务商（缺少 API Key）' };
    }
    const model = pick.id === settings.activeProviderId && settings.activeModel
      ? settings.activeModel
      : pick.models[0] ?? settings.activeModel;
    if (!model) {
      return { target: null, provider: pick, reason: `服务商「${pick.name}」还没有选择模型` };
    }
    return {
      provider: pick,
      target: { providerId: pick.id, baseUrl: pick.baseUrl, apiKey: pick.apiKey, model, kind: pick.kind, label: pick.name },
      reason: settings.freeMode ? '免费优先模式' : '使用当前选中的服务商',
    };
  }

  /**
   * 汇总本轮所有请求的 usage。多步工具调用会发多次请求，必须逐轮累加才是真实消耗；
   * 同时记录「有几轮是服务商精确值、有几轮是本地估算」，界面据此显示「精确」或「约」。
   */
  private usageFrom(model: string, usages: RawUsage[]): UsageStats {
    let promptTokens = 0;
    let completionTokens = 0;
    let reasoningTokens = 0;
    let cachedTokens = 0;
    let totalTokens = 0;
    let exactRequests = 0;
    for (const u of usages) {
      promptTokens += u.prompt_tokens ?? 0;
      completionTokens += u.completion_tokens ?? 0;
      reasoningTokens += u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0;
      cachedTokens += u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
      totalTokens += u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
      if (!u.__estimated) exactRequests += 1;
    }
    const totalRequests = usages.length;
    const estimated = totalRequests - exactRequests;
    if (totalTokens === 0) totalTokens = promptTokens + completionTokens;
    return {
      promptTokens,
      completionTokens,
      reasoningTokens,
      cachedTokens,
      totalTokens,
      costCny: estimateCostCny(model, promptTokens, completionTokens, cachedTokens),
      tokenSource: estimated === 0 ? 'api' : exactRequests === 0 ? 'estimated' : 'mixed',
      exactRequests,
      totalRequests,
    };
  }

  /** 演示/无 usage 时的估算统计，明确标为 estimated */
  private estimatedUsage(promptText: string, completionText: string): UsageStats {
    const promptTokens = estimateTokens(promptText);
    const completionTokens = estimateTokens(completionText);
    return {
      promptTokens,
      completionTokens,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: promptTokens + completionTokens,
      costCny: 0,
      tokenSource: 'estimated',
      exactRequests: 0,
      totalRequests: 1,
    };
  }

  /** 会话绑定的工作区文件夹；没绑定或目录失效时回退全局工作目录。
   *  与 context.workspaceDirForConversation 共用一套规则，保证产物写入与删除指向同一目录。 */
  private workspaceFor(conv: Conversation): string {
    return this.ctx.workspaceDirForConversation(conv.id);
  }

  private systemPrompt(settings: Settings, agent: AgentId, knowledge: string, workspaceDir: string, workspaceId?: string | null): string {
    const memoryDigest = settings.memory.enabled && settings.memory.longTerm ? this.ctx.memoryForWorkspace(workspaceId).digest(1000) : '';
    // 前缀缓存优化开启时，知识库上下文不进系统提示：它几乎每轮都变，
    // 放在第 0 条消息里会把服务商的前缀缓存整个打穿（每轮多付全量输入费）。
    // 改由主循环把它作为独立上下文消息插到用户消息之前。
    const inlineKnowledge = settings.tokenSave.cacheFriendlyPrefix ? '' : knowledge;
    const base = buildSystemPrompt({
      persona: settings.persona,
      agent: agentDescriptor(agent),
      duty: agentRuntime(agent).duty,
      memory: memoryDigest,
      knowledge: inlineKnowledge,
      workspaceDir,
      toolsEnabled: true,
      thinking: settings.thinking.enabled,
    });
    // 关闭前缀缓存优化时才插入易变内容，避免破坏缓存命中
    if (!settings.tokenSave.cacheFriendlyPrefix) {
      return `${base}\n\n当前时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`;
    }
    return base;
  }

  /** 知识库检索单独封装，便于与路由 / 摘要并行执行 */
  private async searchKnowledge(text: string): Promise<{ context: string; citations: Citation[] }> {
    try {
      if (this.ctx.kb.stats().sources <= 0) return { context: '', citations: [] };
      const hits = await this.ctx.kb.search(text.slice(0, 400), 5);
      if (hits.length === 0) return { context: '', citations: [] };
      return {
        context: hits
          .map((h, i) => `[${i + 1}] ${h.title}（${h.path}）\n${h.snippet.trim()}`)
          .join('\n\n'),
        citations: hits.map((h) => ({
          title: h.title,
          sourcePath: h.path,
          snippet: h.snippet.slice(0, 300),
          score: h.score,
        })),
      };
    } catch (err) {
      this.ctx.log.warn('[chat] 知识库检索失败', err);
      return { context: '', citations: [] };
    }
  }

  /** 合并本次请求的临时覆盖项 */
  private effectiveSettings(base: Settings, overrides?: ChatSendRequest['overrides']): Settings {
    if (!overrides) return base;
    let next = base;
    if (overrides.personaPreset) {
      next = { ...next, persona: { ...next.persona, preset: overrides.personaPreset } };
    }
    if (typeof overrides.tokenSave === 'boolean') {
      next = { ...next, tokenSave: { ...next.tokenSave, enabled: overrides.tokenSave } };
    }
    return next;
  }

  /** 一次 run 的主体 */
  private async execute(
    runId: string,
    req: ChatSendRequest,
    conv: Conversation,
    controller: AbortController,
  ): Promise<{ text: string; conversationId: string }> {
    let ended = false;
    const citations: Citation[] = [];
    const emitRun = (event: RunEvent) => {
      if (event.type === 'run:citation') {
        for (const c of event.citations) {
          if (!citations.some((x) => x.sourcePath === c.sourcePath && x.title === c.title)) citations.push(c);
        }
      }
      this.ctx.emit(EVT.run, event);
    };
    const notify = (level: 'info' | 'warn' | 'error', text: string) =>
      emitRun({ type: 'run:notice', runId, level, text });
    const end = (status: 'done' | 'error' | 'aborted', messageId?: string, error?: string) => {
      if (ended) return;
      ended = true;
      emitRun({ type: 'run:end', runId, status, messageId, error });
    };
    // try 块里的 let 在 catch / finally 不可见，提前放到外层
    let startCompression: (() => void) | undefined;
    let releaseCompressionWrite: (() => void) | undefined;
    try {
    const settings = this.effectiveSettings(this.ctx.settings(), req.overrides);
    const thinkingVisible = settings.thinking.enabled;
    const signal = controller.signal;

    // 手动指定优先：本次请求显式给了 agentId，或会话基线已是某个子 Agent，都不再覆盖用户选择。
    // 唯一例外是「总调度」——它本身就是路由器，选它等价于自动分派。
    const requestedAgent: AgentId = req.agentId ?? conv.agentId ?? 'orchestrator';
    const manual =
      requestedAgent !== 'orchestrator' && (Boolean(req.agentId) || conv.agentId !== 'orchestrator');
    let agent: AgentId = requestedAgent;
    // conv.agentId 只记「用户为会话选定的基线 Agent」，自动路由不回写
    if (manual && conv.agentId !== requestedAgent) conv.agentId = requestedAgent;
    const resolved = this.resolveTarget(settings, req.overrides?.model);
    const modelName = resolved.target?.model ?? '演示模式';

    emitRun({
      type: 'run:start',
      runId,
      conversationId: conv.id,
      agentId: agent,
      model: modelName,
      at: Date.now(),
    });

    const trace: AgentTraceStep[] = [];
    const userMessage: ChatMessage = {
      id: `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: req.text,
      createdAt: Date.now(),
      attachments: req.attachments,
      status: 'done',
    };

    // 1) 历史压缩改到后台：主请求先发出，摘要完成后再落到最新会话，不阻塞当前回复
    let kbContext = '';
    let kbCitations: Citation[] = [];
    // 演示模式用不到知识库上下文，不必白跑一次检索
    const kbPromise = resolved.target
      ? this.searchKnowledge(req.text)
      : Promise.resolve({ context: '', citations: [] });

    if (resolved.target && settings.tokenSave.enabled) {
      const targetForSummary = resolved.target;
      const plan = planCompression(conv.messages, settings.tokenSave.compressThreshold);
      if (plan) {
        let signalMainStarted!: () => void;
        let signalMainDone!: () => void;
        const mainStarted = new Promise<void>((resolve) => { signalMainStarted = resolve; });
        const mainDone = new Promise<void>((resolve) => { signalMainDone = resolve; });
        startCompression = () => signalMainStarted();
        releaseCompressionWrite = () => signalMainDone();
        const olderIds = new Set(plan.older.map((m) => m.id).filter(Boolean));
        const older = conv.summary ? `【已有摘要】${conv.summary}\n\n` : '';
        const summaryInput = `${older}${renderForSummary(plan.older)}`;
        void (async () => {
          await mainStarted;
          const digest = (
            await completeText(
              targetForSummary,
              summaryInput,
              { system: SUMMARY_SYSTEM, maxTokens: 600, temperature: 0.2, signal, timeoutMs: 40_000 },
            )
          ).trim();
          await mainDone;
          if (!digest || signal.aborted || this.isDeleted(conv.id)) return;
          const latest = this.ctx.store.getConversation(conv.id);
          if (!latest) return;
          latest.summary = digest;
          latest.messages = [
            makeSummaryMessage(digest),
            ...latest.messages.filter((m) => !olderIds.has(m.id)),
          ];
          this.ctx.store.saveConversation(latest);
          notify('info', '历史对话已压缩为摘要，以节省 token。');
        })().catch((err) => {
          this.ctx.log.warn('[chat] 后台历史压缩失败（已忽略）', err);
        }).finally(() => signalMainDone());
      }
    }

    const history = conversationToMessages(conv, {
      maxHistoryMessages: settings.tokenSave.enabled ? settings.tokenSave.maxHistoryMessages : 200,
      skipReasoningResend: settings.tokenSave.skipReasoningResend,
      summary: conv.summary,
    });

    // 2) 知识库检索与后面的路由并行跑，主循环前再取结果

    // 3) 落用户消息
    conv.messages.push(userMessage);
    if (conv.title === '新对话' || !conv.title.trim()) conv.title = deriveTitleSafe(req.text);
    if (!this.isDeleted(conv.id)) this.ctx.store.saveConversation(conv);

    /* ---------------------------- 演示模式 ---------------------------- */
    if (!resolved.target) {
      // 演示模式与真实路径同构：手动指定 / 自动路由 / 路由判定三态都写入 trace
      if (manual) {
        trace.push({
          id: `tr_${Date.now().toString(36)}`,
          agentId: agent,
          action: '手动指定',
          detail: '用户已指定 Agent，跳过自动路由',
          at: Date.now(),
        });
      } else if (agent === 'orchestrator' && settings.agent.autoDelegate) {
        const decision = ruleRoutePublic(req.text, agent, true);
        if (decision.agentId !== agent) {
          emitRun({
            type: 'run:routing',
            runId,
            from: agent,
            to: decision.agentId,
            reason: '按任务关键词匹配',
          });
          trace.push({
            id: `tr_${Date.now().toString(36)}`,
            agentId: decision.agentId,
            action: '自动路由',
            detail: `${agent} → ${decision.agentId}：按任务关键词匹配`,
            at: Date.now(),
          });
          agent = decision.agentId;
        } else {
          trace.push({
            id: `tr_${Date.now().toString(36)}`,
            agentId: agent,
            action: '路由判定',
            detail: `保持 ${agent}：未命中任何子 Agent 关键词`,
            at: Date.now(),
          });
        }
      }
      notify('info', '未配置可用的模型 API Key，已进入演示模式。');
      let demoText = '';
      let demoThinking = '';
      try {
        const demo = await streamDemoReply({
          text: req.text,
          agentId: agent,
          settings,
          signal,
          onThinking: (delta) => {
            demoThinking += delta;
            if (thinkingVisible) emitRun({ type: 'run:thinking', runId, delta });
          },
          onDelta: (delta) => emitRun({ type: 'run:content', runId, delta }),
        });
        demoText = demo.text;
        if (!demoThinking) demoThinking = demo.thinking;
      } catch (err) {
        this.ctx.log.error('[chat] 演示模式生成失败', err);
      }
      const demoMsg: ChatMessage = {
        id: `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        content: demoText,
        thinking: thinkingVisible && demoThinking ? demoThinking : undefined,
        createdAt: Date.now(),
        agentId: agent,
        model: '演示模式',
        status: signal.aborted ? 'aborted' : 'done',
      };
      conv.messages.push(demoMsg);
      conv.trace = [...(conv.trace ?? []), ...trace].slice(-200);
      // 演示模式没有服务端 usage，给一个明确标注为「估算」的值，而不是误导性的 0 token
      demoMsg.usage = this.estimatedUsage(req.text, demoText);
      const saved = this.isDeleted(conv.id) ? null : this.ctx.store.saveConversation(conv);
      emitRun({
        type: 'run:usage',
        runId,
        usage: demoMsg.usage,
        conversationUsage: saved?.usage ?? conv.usage ?? { ...DEFAULT_USAGE },
      });
      end(signal.aborted ? 'aborted' : 'done', demoMsg.id);
      return { text: demoText, conversationId: conv.id };
    }

    const target = resolved.target;

    /* ----------------------------- 路由 ----------------------------- */
    if (manual) {
      // 手动模式不发 run:routing：UI 已有当前 Agent 徽章，避免「总调度→总调度」噪音
      trace.push({
        id: `tr_${Date.now().toString(36)}`,
        agentId: agent,
        action: '手动指定',
        detail: '用户已指定 Agent，跳过自动路由',
        at: Date.now(),
      });
    } else if (settings.agent.autoDelegate) {
      try {
        const decision = await routeTask({
          text: req.text,
          current: agent,
          settings,
          target,
          signal,
        });
        if (decision.agentId !== agent) {
          const from = agent;
          emitRun({ type: 'run:routing', runId, from, to: decision.agentId, reason: decision.reason });
          trace.push({
            id: `tr_${Date.now().toString(36)}`,
            agentId: decision.agentId,
            action: '自动路由',
            detail: `${from} → ${decision.agentId}：${decision.reason}`,
            at: Date.now(),
          });
          // 只改本轮执行者，不回写 conv.agentId（会话基线仍是总调度，下次还能重新分派）
          agent = decision.agentId;
        } else {
          trace.push({
            id: `tr_${Date.now().toString(36)}`,
            agentId: agent,
            action: '路由判定',
            detail: `保持 ${agent}：${decision.reason}`,
            at: Date.now(),
          });
        }
      } catch (err) {
        this.ctx.log.warn('[chat] 路由失败，沿用当前 Agent', err);
      }
    }

    const kb = await kbPromise;
    kbContext = kb.context;
    kbCitations = kb.citations;

    /* ---------------------------- 主循环 ---------------------------- */
    const workspaceDir = this.workspaceFor(conv);
    const messages: LlmMessage[] = [{ role: 'system', content: this.systemPrompt(settings, agent, kbContext, workspaceDir, conv.workspaceId) }, ...history];
    // 缓存友好的知识库注入：紧跟在历史之后、用户消息之前，
    // 系统提示（0 号位）保持逐字节稳定，服务商前缀缓存可以持续命中
    if (kbContext && settings.tokenSave.cacheFriendlyPrefix) {
      messages.push({
        role: 'system',
        content: `以下是从用户本地知识库检索到的片段，回答涉及这些内容时以此为准，并标注来源：\n${kbContext}`,
      });
    }
    const userParts = attachmentsToParts(req.attachments);
    messages.push(
      userParts.length > 0
        ? { role: 'user', content: [{ type: 'text', text: req.text }, ...userParts] }
        : { role: 'user', content: req.text },
    );

    let content = '';
    let thinking = '';
    let toolCalls: ToolCallRecord[] = [];
    let usages: RawUsage[] = [];
    const rt = makeToolRuntime(this.ctx, runId, notify, conv.id, workspaceDir);

    try {
      const result = await runAgentLoop({
        target,
        agent,
        messages,
        maxSteps: settings.agent.maxSteps,
        temperature: settings.persona.temperature,
        maxOutputTokens: settings.tokenSave.maxOutputTokens,
        toolsEnabled: true,
        toolOutputLimit: settings.tokenSave.toolOutputLimit,
        conversationId: conv.id,
        signal,
        deps: { runId, rt, emitRun },
        onDelta: (delta) => emitRun({ type: 'run:content', runId, delta }),
        onReasoning: (delta) => {
          if (thinkingVisible) emitRun({ type: 'run:thinking', runId, delta });
        },
        onStepStart: (step) => emitRun({ type: 'run:step', runId, step }),
        onRequestStart: startCompression,
      });
      content = result.text;
      thinking = thinkingVisible ? result.reasoning : '';
      toolCalls = result.toolCalls;
      usages = result.usages;

      for (const t of toolCalls.filter((c) => c.status === 'done')) {
        trace.push({
          id: `tr_${t.id}`,
          agentId: agent,
          action: `工具 ${t.name}`,
          detail: t.result?.slice(0, 160),
          at: t.startedAt ?? Date.now(),
        });
      }
    } catch (err) {
      const aborted = signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      if (!aborted) this.ctx.log.error('[chat] 模型调用失败', err);

      const partial = this.usageFrom(target.model, usages);
      const failMsg: ChatMessage = {
        id: `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        content: content || (aborted ? '（已停止生成）' : ''),
        thinking: thinking || undefined,
        createdAt: Date.now(),
        agentId: agent,
        model: target.model,
        providerId: target.providerId,
        usage: (partial.totalRequests ?? 0) > 0 ? partial : undefined,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        status: aborted ? 'aborted' : 'error',
        error: aborted ? undefined : message,
      };
      conv.messages.push(failMsg);
      if (!this.isDeleted(conv.id)) this.ctx.store.saveConversation(conv);
      if (!aborted) notify('error', message);
      end(aborted ? 'aborted' : 'error', failMsg.id, aborted ? undefined : message);
      return { text: content, conversationId: conv.id };
    }

    /* ------------------------- 思考语言治理 ------------------------- */
    if (thinking && settings.thinking.forceChinese) {
      const ratio = chineseRatio(thinking);
      if (needsRewrite(thinking, settings.thinking.chineseRatioThreshold)) {
        const rewritten = await rewriteThinkingToChinese(
          thinking,
          {
            complete: async (input, o) =>
              completeText(target, input, {
                system: o?.system,
                maxTokens: o?.maxTokens ?? 1200,
                temperature: 0.2,
                signal: o?.signal,
                timeoutMs: 25_000,
              }),
          },
          {
            threshold: settings.thinking.chineseRatioThreshold,
            signal,
            onEvent: (info) => {
              if (info.rewritten) {
                emitRun({ type: 'run:thinking-lang', runId, ratio: info.ratio, rewritten: true });
              } else {
                emitRun({ type: 'run:thinking-lang', runId, ratio: info.ratio, rewritten: false });
              }
            },
          },
        );
        if (rewritten.rewritten) thinking = rewritten.text;
        else if (rewritten.failed) {
          thinking = rewritten.text;
          notify('warn', '思考内容未能自动转为中文，已保留原文。');
        }
      } else {
        emitRun({ type: 'run:thinking-lang', runId, ratio, rewritten: false });
      }
    }

    /* ---------------------------- 落库 ---------------------------- */
    const usage = this.usageFrom(target.model, usages);
    const allCitations = [...kbCitations, ...citations];
    const assistant: ChatMessage = {
      id: `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      role: 'assistant',
      content: content || '（模型没有返回内容，可以换个说法再试一次）',
      thinking: thinking || undefined,
      createdAt: Date.now(),
      agentId: agent,
      model: target.model,
      providerId: target.providerId,
      usage,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      citations: allCitations.length > 0 ? dedupeCitations(allCitations) : undefined,
      status: signal.aborted ? 'aborted' : 'done',
    };
    conv.messages.push(assistant);
    conv.trace = [...(conv.trace ?? []), ...trace].slice(-200);
    const saved = this.isDeleted(conv.id) ? null : this.ctx.store.saveConversation(conv);
    const conversationUsage = saved?.usage ?? conv.usage ?? { ...DEFAULT_USAGE };

    if (assistant.citations && assistant.citations.length > 0) {
      emitRun({ type: 'run:citation', runId, citations: assistant.citations });
    }
    emitRun({ type: 'run:usage', runId, usage, conversationUsage });

    const budget = settings.tokenSave.budgetAlertCny;
    if (budget > 0 && conversationUsage.costCny > budget) {
      notify('warn', `本对话累计成本约 ¥${conversationUsage.costCny.toFixed(2)}，已超过预算提醒线 ¥${budget}。`);
    }

    end(signal.aborted ? 'aborted' : 'done', assistant.id);

    /* ------------------------- 长期记忆抽取 ------------------------- */
    if (
      settings.memory.enabled && settings.memory.longTerm && settings.memory.autoExtract &&
      !signal.aborted && !this.isDeleted(conv.id)
    ) {
      void this.extractMemory(target, req.text, content, conv.id, signal).catch((err) => {
        this.ctx.log.warn('[chat] 记忆抽取失败（已忽略）', err);
      });
    }

    return { text: content, conversationId: conv.id };
    } catch (fatal) {
      this.ctx.log.error('[chat] run 意外中断，已补发 run:end', fatal);
      end('error');
      return { text: '', conversationId: conv.id };
    } finally {
      // 主请求因故从未发出时（如刚发送就点停止），onRequestStart 不会触发，
      // 后台压缩会永远卡在 await mainStarted；Promise resolve 幂等，这里兜底放行，
      // 让挂起的摘要请求走完自身的 aborted 守卫后安全结束，不泄漏闭包。
      startCompression?.();
      releaseCompressionWrite?.();
    }
  }

  /** 用一次轻量调用抽取 0-3 条长期记忆 */
  private async extractMemory(
    target: LlmTarget,
    question: string,
    answer: string,
    conversationId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!question.trim() || !answer.trim()) return;
    const raw = await completeText(
      target,
      `用户：${question.slice(0, 800)}\n\n助手：${answer.slice(0, 1200)}`,
      {
        system: buildUtilityPrompt(MEMORY_SYSTEM),
        maxTokens: 300,
        temperature: 0,
        json: true,
        timeoutMs: 20_000,
        signal,
      },
    );
    // 会话已被彻底删除或用户已停止：不能把刚清掉的记忆又写回去
    if (signal?.aborted || (conversationId && this.isDeleted(conversationId))) return;
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return;
    let parsed: { facts?: Array<{ text?: string; kind?: string; weight?: number }> };
    try {
      parsed = JSON.parse(raw.slice(start, end + 1)) as typeof parsed;
    } catch {
      return;
    }
    const facts = (parsed.facts ?? []).filter((f) => typeof f.text === 'string' && f.text.trim().length >= 4).slice(0, 3);
    for (const f of facts) {
      if (signal?.aborted || (conversationId && this.isDeleted(conversationId))) return;
      const kind = ['preference', 'fact', 'project', 'instruction'].includes(f.kind ?? '')
        ? (f.kind as 'preference' | 'fact' | 'project' | 'instruction')
        : 'fact';
      const ms = conversationId ? this.ctx.memoryForConversation(conversationId) : this.ctx.memory;
      ms.add({
        text: (f.text ?? '').trim().slice(0, 200),
        kind,
        weight: typeof f.weight === 'number' ? Math.min(1, Math.max(0, f.weight)) : 0.55,
        source: conversationId ? `auto:${conversationId}` : 'auto',
      });
    }
  }
}

function dedupeCitations(list: Citation[]): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const c of list) {
    const key = `${c.sourcePath}::${c.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out.slice(0, 12);
}

function deriveTitleSafe(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '新对话';
  return clean.length > 30 ? `${clean.slice(0, 30)}…` : clean;
}
