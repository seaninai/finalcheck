// @ts-check
// JSON 后端（保留给单测 / FINALCHECK_SESSION_STORE=json；生产不再走这里）。
import { atomicWriteFile as atomicWrite } from '../async-utils.mjs';
import { readdir, readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { t } from '../../renderer/i18n/core.mjs';
import { prettyTitle } from './serializers.mjs';
import { withQueue, summaryCutOf } from './queue-summary.mjs';

/**
 * 创建旧 JSON 文件会话后端。
 * @param {{ dirFor: (id?: string|null) => string, defaultDir: () => string }} deps
 */
export function createJsonStore({ dirFor, defaultDir }) {
  const fileOf = (id) => path.join(dirFor(id), `session-${id}.json`);

  async function jsonNewSession(title = t('新会话'), sessionsDir = defaultDir()) {
    const base = path.resolve(sessionsDir);
    await mkdir(base, { recursive: true });
    const now = Date.now();
    const s = { id: randomUUID(), title: String(title).slice(0, 60), createdAt: now, updatedAt: now, messages: [] };
    await writeFile(path.join(base, `session-${s.id}.json`), JSON.stringify(s), 'utf8');
    return s;
  }

  async function jsonListSessions(sessionsDir = defaultDir()) {
    const base = path.resolve(sessionsDir); // 默认「当前项目」；显式传入时才列别的项目目录
    await mkdir(base, { recursive: true });
    const files = (await readdir(base)).filter((f) => f.startsWith('session-') && f.endsWith('.json'));
    const out = [];
    for (const f of files) {
      try {
        const s = JSON.parse(await readFile(path.join(base, f), 'utf8'));
        out.push({
          id: s.id,
          title: String(s.title || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim() || t('新会话'),
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          turns: Math.floor((s.messages || []).length / 2),
          pinned: !!s.pinned,
          archived: !!s.archived,
          unread: !!s.unread,
          modelConfig: s.modelConfig || null,
          path: path.join(base, f)
        });
      } catch { /* 损坏文件跳过 */ }
    }
    // 顺序固定：新建的排在最上面；点开/发消息只更新 updatedAt，不参与排序（旧数据没有 createdAt 时退回 updatedAt）
    return out.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (Number(a.archived) - Number(b.archived)) || ((b.createdAt || b.updatedAt) - (a.createdAt || a.updatedAt)));
  }

  async function jsonLoadSession(id) {
    return JSON.parse(await readFile(fileOf(id), 'utf8'));
  }

  async function jsonGetModelConfig(id) {
    const s = await jsonLoadSession(id);
    return s.modelConfig && typeof s.modelConfig === 'object' ? s.modelConfig : {};
  }

  async function jsonAppendTurn(id, userMsg, assistantMsg) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.messages.push({ role: 'user', content: userMsg, at: Date.now() });
      s.messages.push({ role: 'assistant', content: assistantMsg.content ?? '', error: assistantMsg.error ?? null, interrupted: !!assistantMsg.interrupted, reasoning: assistantMsg.reasoning ?? '', trace: assistantMsg.trace ?? [], model: assistantMsg.model ?? null, at: Date.now() });
      const firstUser = s.messages.find((m) => m.role === 'user');
      if (s.messages.filter((m) => m.role === 'user').length === 1 && firstUser) {
        s.title = prettyTitle(firstUser.content) || t('新会话');
      }
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, title: s.title, updatedAt: s.updatedAt };
    });
  }

  async function jsonAppendUserMessage(id, userMsg, source) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.messages.push({ role: 'user', content: userMsg, ...(source ? { source } : {}), at: Date.now() });
      const firstUser = s.messages.find((m) => m.role === 'user');
      if (s.messages.filter((m) => m.role === 'user').length === 1 && firstUser) {
        s.title = prettyTitle(firstUser.content) || t('新会话');
      }
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, title: s.title, updatedAt: s.updatedAt };
    });
  }

  async function jsonAppendAssistantMessage(id, assistantMsg) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.messages.push({
        role: 'assistant',
        content: assistantMsg.content ?? '',
        error: assistantMsg.error ?? null,
        interrupted: !!assistantMsg.interrupted,
        reasoning: assistantMsg.reasoning ?? '',
        trace: assistantMsg.trace ?? [],
        workedMs: assistantMsg.workedMs ?? null,
        model: assistantMsg.model ?? null,
        at: Date.now()
      });
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, title: s.title, updatedAt: s.updatedAt };
    });
  }

  async function jsonSetModelConfig(id, cfg = {}) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      const prev = s.modelConfig || {};
      s.modelConfig = {
        providerId: String(cfg.providerId ?? prev.providerId ?? ''),
        model: String(cfg.model ?? prev.model ?? ''),
        effort: String(cfg.effort ?? prev.effort ?? ''),
      };
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, modelConfig: s.modelConfig };
    });
  }

  async function jsonSetSessionUsage(id, usage) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.usage = usage && typeof usage === 'object' ? usage : null;
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, usage: s.usage };
    });
  }

  async function jsonRewindToUserTurn(id, keepUserTurns) {
    const keep = Math.max(0, Math.floor(Number(keepUserTurns) || 0));
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      const out = [];
      let seen = 0;
      for (const m of s.messages || []) {
        if (m.role === 'user') {
          if (seen >= keep) break;
          seen += 1;
        }
        out.push(m);
      }
      const removed = (s.messages || [])[out.length];
      if (removed && Number(s.summaryAt) > 0 && Number(s.summaryAt) > Number(removed.at || 0)) {
        delete s.summary; delete s.summaryAt; delete s.summaryKeep; // 摘要覆盖了被回退的消息：作废
      }
      s.messages = out;
      if (!out.length) s.title = t('新会话');
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, messages: out.length, title: s.title };
    });
  }

  async function jsonSaveSummary(id, summary, opts = {}) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.summary = String(summary || '');
      s.summaryAt = summaryCutOf(opts);
      if (opts?.keepFromCallId) s.summaryKeep = String(opts.keepFromCallId); else delete s.summaryKeep;
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, summaryAt: s.summaryAt };
    });
  }

  async function jsonAppendNotice(id, content, kind = 'notice') {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.messages.push({ role: 'notice', kind, content: String(content || ''), at: Date.now() });
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, updatedAt: s.updatedAt };
    });
  }

  async function jsonRenameSession(id, title) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.title = String(title || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim().slice(0, 80) || t('新会话');
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, title: s.title };
    });
  }

  async function jsonSetSessionFlags(id, flags = {}) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      for (const k of ['pinned', 'archived', 'unread']) if (k in flags) s[k] = !!flags[k];
      s.updatedAt = Date.now();
      await atomicWrite(fileOf(s.id), JSON.stringify(s));
      return { id: s.id, pinned: !!s.pinned, archived: !!s.archived, unread: !!s.unread };
    });
  }

  async function jsonMoveSessionTo(id, targetDir) {
    return withQueue(id, async () => {
      const s = await jsonLoadSession(id);
      s.updatedAt = Date.now();
      const destDir = path.resolve(String(targetDir || ''));
      await mkdir(destDir, { recursive: true });
      const dest = path.join(destDir, `session-${s.id}.json`);
      await atomicWrite(dest, JSON.stringify(s));
      await unlink(fileOf(id)).catch(() => {});
      return { id: s.id, path: dest };
    });
  }

  async function jsonDeleteSession(id) {
    await unlink(fileOf(id)).catch(() => {});
    return true;
  }

  return {
    jsonNewSession,
    jsonListSessions,
    jsonGetModelConfig,
    jsonLoadSession,
    jsonAppendTurn,
    jsonAppendUserMessage,
    jsonAppendAssistantMessage,
    jsonSetModelConfig,
    jsonSetSessionUsage,
    jsonRewindToUserTurn,
    jsonSaveSummary,
    jsonAppendNotice,
    jsonRenameSession,
    jsonSetSessionFlags,
    jsonMoveSessionTo,
    jsonDeleteSession,
  };
}
