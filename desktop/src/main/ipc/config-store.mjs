import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolveModel, modelIdsOf, pickUsableProvider } from '../model-config.mjs';
import { setLanguage, resolveLanguage, t } from '../../renderer/i18n/core.mjs';
import { testProviderConnection } from '../provider-test.mjs';
import { summarizeChunked, requestSignal, readChatText, summarizeHttpError, DEFAULT_REQUEST_TIMEOUT_MS } from '../summarize-core.mjs';
import { TITLE_SYSTEM_PROMPT, cleanSessionTitle } from '../session-title.mjs';

// 配置 schema v2：{ providers: [{ id, name, baseUrl, apiFormat, apiKey, models, enabled }], activeProviderId }
// 兼容旧单供应商形状 { baseUrl, apiKey, model } → 映射为一个 provider
// agent-service 必须动态 import（engineUrl）：main 打包时不能被静态拉进 bundle，
// 否则 src/playbooks.mjs 的 import.meta.url 会指向 out/，方法论库路径失效。
export function createConfigStore({ app, getDataRoot, engineUrl }) {
  const configFile = () => process.env.FINALCHECK_CONFIG_FILE || path.join(getDataRoot(), 'config.json');

  let providerLimitsLoader = null;
  const loadProviderLimits = () => {
    if (!providerLimitsLoader) {
      providerLimitsLoader = import(engineUrl('desktop/src/main/agent-service.mjs'))
        .then((m) => m.normalizeProviderLimits)
        .catch((e) => { providerLimitsLoader = null; throw e; });
    }
    return providerLimitsLoader;
  };

  const normalizeConfig = async (raw) => {
    const cfg = raw && typeof raw === 'object' ? raw : {};
    let providers = Array.isArray(cfg.providers) ? cfg.providers : null;
    if (!providers) {
      providers = (cfg.baseUrl || cfg.apiKey || cfg.model)
        ? [{ id: 'legacy-default', name: '默认供应商', baseUrl: cfg.baseUrl, apiFormat: 'chat-completions', apiKey: cfg.apiKey, models: cfg.model ? [cfg.model] : [], enabled: true }]
        : [];
    }
    let normalizeProviderLimits = () => ({});
    try {
      const fn = await loadProviderLimits();
      if (typeof fn === 'function') normalizeProviderLimits = fn;
    } catch { /* 引擎文件缺失：按未配置扩展字段处理，不拖垮基础配置 */ }
    const normProvider = (p, i) => ({
      id: typeof p?.id === 'string' && p.id ? p.id : `p-${randomUUID().slice(0, 8)}`,
      name: String(p?.name || `供应商 ${i + 1}`).slice(0, 60),
      baseUrl: String(p?.baseUrl || '').trim(),
      apiFormat: p?.apiFormat === 'openai-responses' ? 'openai-responses' : 'chat-completions',
      apiKey: String(p?.apiKey || ''),
      // models 兼容 string[] 与混合对象数组：字符串 trim 后保留，对象原样保留（不做写入迁移）
      models: Array.isArray(p?.models)
        ? p.models
          .map((m) => (typeof m === 'string' ? m.trim() : m))
          .filter((m) => (
            typeof m === 'string'
              ? m.length > 0
              : !!(m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim())
          ))
        : [],
      // 跨家族复核用的家族名（可选）：缺省时 family 判定回落到 name/baseUrl host
      ...(typeof p?.family === 'string' && p.family.trim() ? { family: p.family.trim().slice(0, 60) } : {}),
      // contextWindow / maxOutputTokens / toolConcurrency 按配置原样保留；缺省不写，消费方各回落默认值
      ...normalizeProviderLimits(p),
      enabled: p?.enabled !== false
    });
    const out = { ...cfg, providers: providers.map(normProvider) };
    out.permissionMode = cfg.permissionMode === 'full' ? 'full' : 'ask'; // 权限模式（仿 ZCode Full access）
    // 界面语言只有 zh / en；旧配置的 auto 或缺失先保留为 auto，读取时按系统语言落成实际值（见 loadConfig）
    out.language = cfg.language === 'en' || cfg.language === 'zh' ? cfg.language : 'auto';
    // 界面主题：只认 dark / light，未知值回落深色。
    // 默认必须是 dark——0.23.0 之前只有这一套皮肤，老用户升级后界面不该突然变白。
    out.theme = cfg.theme === 'light' ? 'light' : 'dark';
    out.activeModel = typeof cfg.activeModel === 'string' ? cfg.activeModel : '';
    out.thinkingEffort = ['low', 'medium', 'high', 'max', 'default'].includes(cfg.thinkingEffort) ? cfg.thinkingEffort : 'max';
    // 浏览器会话模式（0.31.0）：'' = 还没选过（首次使用时弹一次选择）；oneshot 无痕（默认）/ persistent 长期保留。
    // 只有值严格等于 'persistent' 才写盘，其余一律回落到 ''（脏值、旧配置、缺省都不该悄悄变成持久）。
    out.browserSessionMode = cfg.browserSessionMode === 'persistent' ? 'persistent' : cfg.browserSessionMode === 'oneshot' ? 'oneshot' : '';
    // 0.34.1 界面缩放（Ctrl/Cmd + ±）：存这里，跨重启记住。夹在 0.5–3.0，非法值回落 1。
    {
      const z = Number(cfg.uiZoom);
      out.uiZoom = Number.isFinite(z) && z >= 0.5 && z <= 3 ? z : 1;
    }
    delete out.baseUrl; delete out.apiKey; delete out.model; // 旧形状已迁移进 providers
    const ids = out.providers.map((p) => p.id);
    out.activeProviderId = ids.includes(cfg.activeProviderId) ? cfg.activeProviderId : (ids[0] ?? null);
    return out;
  };

  // 策略沙箱：mode 只认 cfg.sandboxMode，与 permissionMode（审批模式）完全独立。
  //
  // ⚠️ 2026-11-17 修正（规格 §1.2 抓到的真问题）：
  // 我最初把默认值改成 'off' 想「关沙箱 + 允许跨目录」，但 mode 这一个值同时控制三件事：
  //   · ACL 沙箱（sandbox.mjs）
  //   · 项目边界闸（checkCommandPaths 的 strictBoundary = mode !== 'off'）
  //   · 删除目标检查（checkDestructiveTargets 的 `mode === 'off'` 短路）
  // 改 off = 一次丢两道防线，只剩敏感路径。而用户要的只是「关写保护」。
  // 所以默认值恢复 'workspace'（边界闸保留），ACL 写保护由独立的 aclSandbox 开关控制。
  const SANDBOX_MODES = Object.freeze(['workspace', 'readonly', 'off']);
  const sandboxModeOf = (cfg) => (SANDBOX_MODES.includes(cfg?.sandboxMode) ? cfg.sandboxMode : 'workspace');
  // ACL 写保护独立开关（2026-11-17 用户决策：默认关）。
  // 关掉后命令全量走宿主机 Git Bash（一种 shell 一套语法），但项目边界/敏感路径/删除目标三道闸照旧。
  const aclSandboxOf = (cfg) => cfg?.aclSandbox === true;
  const sandboxAllowPathsOf = (cfg) => (
    Array.isArray(cfg?.sandboxAllowPaths) ? cfg.sandboxAllowPaths.filter((x) => typeof x === 'string') : []
  );

  // 界面语言只影响 UI 文案；旧配置 auto/缺失在此落成 zh 或 en（不改写盘上文件，保存时写实际值）
  const applyLanguage = (cfg) => {
    let systemLang = '';
    try { systemLang = app.getLocale?.() || ''; } catch { /* app ready 之前取不到 locale，按 auto→英文 */ }
    const lang = resolveLanguage(cfg?.language, systemLang);
    setLanguage(lang);
    return lang;
  };

  const loadConfig = async () => {
    let cfg;
    try { cfg = await normalizeConfig(JSON.parse(await readFile(configFile(), 'utf8'))); } catch { cfg = await normalizeConfig({}); }
    cfg.language = applyLanguage(cfg); // auto/缺失 → 实际 zh|en，UI 与后续保存都拿实际值
    return cfg;
  };
  const saveConfig = async (cfg) => {
    const next = await normalizeConfig(cfg);
    next.language = applyLanguage(next); // 保存时写回 'zh' / 'en'，不再落 auto
    await writeFile(configFile(), JSON.stringify(next, null, 2), 'utf8');
    return true;
  };

  // 对话使用的供应商：enabled 且被选中（选中者被禁用时回退到第一个 enabled）
  const pickActiveProvider = (cfg) => pickUsableProvider(cfg, '') || null;
  const firstModelId = (prov) => resolveModel(prov, null)?.id || '';

  // 非流式摘要：上下文压缩 / 手动 /compact / 每轮摘要共用（失败由调用方兜底）。
  //
  // 2026-11-17（规格 §4 步 5，修缺陷 D3/D4）：maxTokens 800 → 5120；超长时分段摘要再合并。
  // 2026-11-17（fix/zcode-codex-review）：纯逻辑拆到 summarize-core.mjs，修三处：
  //   · 每个请求单独计时（旧：整段共用 30 秒 → 长会话手动压缩必然 aborted）
  //   · 合并输入逐层分组合并，不再 slice(0, maxChars) 截掉后半段分块摘要
  //   · raw=true 时提示词原样发送（轮摘要的 6 段模板不再被包一层「压缩以下对话」）
  //   · model 可指定（旧：永远用供应商列表第一个模型，不是用户当前选的）
  // signal：调用方的取消信号（手动压缩点「停止」），对每个请求都生效。
  async function summarizeWithProvider(prov, text, {
    maxChars = 30000, maxTokens = 5120, signal = null, raw = false, model = '',
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
  } = {}) {
    const modelId = String(model || '').trim() || firstModelId(prov);
    const ask = async (prompt) => {
      const rs = requestSignal(signal, requestTimeoutMs);
      try {
        const res = await fetch(prov.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + prov.apiKey },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: maxTokens,
            // 0.27：流式（和主对话一样）。真模型实测：思考型模型非流式时，部分网关只回 reasoning、choices 为空（「空摘要」），
            // 长摘要非流式也容易撞上网关的整段超时。readChatText 对普通 JSON 响应同样兼容。
            stream: true
          }),
          signal: rs.signal
        });
        if (!res.ok) throw new Error(summarizeHttpError(res.status, { provider: prov?.name || prov?.id || '', model: modelId, t }));
        const s = await readChatText(res);
        if (!s || !String(s).trim()) throw new Error(t('空摘要'));
        return String(s).trim();
      } catch (e) {
        if (rs.timedOut()) throw new Error(t('摘要请求超时（{sec} 秒）', { sec: Math.round(requestTimeoutMs / 1000) }));
        throw e;
      } finally {
        rs.done();
      }
    };
    return summarizeChunked({ text, ask, maxChars, raw });
  }

  // 会话标题（dsh 式 AI 命名，0.43.0 对齐 fcloud 2.8.0）：首条消息发出后并行起名。
  // 用户报的「会话命名不是 AI 总结的名字，一直是我的第一句话」有三个成因，这里一起修：
  //   · max_tokens 只有 200：推理模型先把预算烧在思考上，正文标题拿不到 → 给足 4096 + 60 秒上限；
  //   · 请求是非流式的：思考型模型在部分网关上非流式只回推理、正文为空（0.27 摘要踩过同一个坑）
  //     → 改成流式，用 readChatText 读（它同时兼容 SSE 和普通 JSON）；
  //   · 带了 temperature: 0.2：主对话的请求从不带，OpenAI 官方推理模型会直接 400 拒掉 → 去掉。
  // 失败仍保留临时标题，命名永不挡住对话。
  async function generateSessionTitle(prov, { user, assistant } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    try {
      const res = await fetch(prov.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(prov.apiKey ? { authorization: 'Bearer ' + prov.apiKey } : {}) },
        body: JSON.stringify({
          model: firstModelId(prov),
          messages: [
            // 标题语言跟随对话本身（不看界面语言）
            { role: 'system', content: TITLE_SYSTEM_PROMPT },
            { role: 'user', content: `用户：${String(user || '').slice(0, 600)}\n\n助手：${String(assistant || '').slice(0, 600)}` }
          ],
          max_tokens: 4096, // 推理模型会先思考再出正文；预算给足才拿得到标题
          // 不带 temperature：主对话的请求也不带（按供应商默认）。OpenAI 官方的推理模型会拒绝
          // 非默认 temperature（400），那样标题就拿不到——又退回「标题是第一句话」。
          stream: true
        }),
        signal: ctl.signal
      });
      if (!res.ok) return null;
      const title = cleanSessionTitle(await readChatText(res));
      return title ? title.slice(0, 24) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    configFile,
    normalizeConfig,
    applyLanguage,
    loadConfig,
    saveConfig,
    pickActiveProvider,
    modelIdsOf,
    firstModelId,
    sandboxModeOf,
    aclSandboxOf,
    sandboxAllowPathsOf,
    summarizeWithProvider,
    generateSessionTitle
  };
}

// ---- 配置 IPC（读取 / 保存 / 测试供应商连通性） ----
export function registerConfigIpc({ ipcMain, store }) {
  ipcMain.handle('finalcheck:get-config', () => store.loadConfig());
  ipcMain.handle('finalcheck:set-config', (_e, cfg) => store.saveConfig(cfg));

  // 测试供应商连通性：真问一句 hi，模型有回复才算连通（/models 只用来补模型清单，不作为判据）
  ipcMain.handle('finalcheck:test-provider', async (_e, p = {}) => testProviderConnection({
    baseUrl: p?.baseUrl,
    apiKey: p?.apiKey,
    model: p?.model
  }));
}
