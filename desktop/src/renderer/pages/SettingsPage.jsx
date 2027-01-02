// 模型设置页（Cherry Studio 式）：左列供应商列表 + 右列编辑详情
// 配置 schema v2：{ providers: [{ id, name, baseUrl, apiFormat, apiKey, models, enabled }], activeProviderId }
// models 兼容 string[] 与混合对象数组：{ id, contextWindow?, maxOutputTokens?, vision? }
import React, { useEffect, useRef, useState } from 'react';
import { api, Card, ErrorNote } from '../lib/ui.jsx';
import McpSettings from '../components/McpSettings.jsx';
import PermissionRules from '../components/PermissionRules.jsx';
import WebSearchSettings from '../components/WebSearchSettings.jsx';
import HooksSettings from '../components/HooksSettings.jsx';
import MobileAccessSettings from '../components/MobileAccessSettings.jsx';
import ZoomSettings from '../components/ZoomSettings.jsx';
import ConfirmDialog from '../components/ConfirmDialog.jsx';
import { initialUpdateState, reduceUpdateEvent, describeUpdate } from '../lib/updater-state.mjs';
import UsagePage from './UsagePage.jsx';
// 双语：界面语言开关（auto 跟随系统 / zh / en）；applyLanguage 立即生效，保存后写入 config
import { t, setLanguage as applyLanguage, resolveLanguage } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
// 主题：外观节的两个选项（dark 墨黑鎏金 / light 宣纸暖白）
import { normalizeTheme, readCachedTheme, writeCachedTheme, applyThemeToDocument } from '../lib/theme.mjs';
// 每模型上下文窗口 / 表单校验：纯函数已搬到 lib/settings-model-form.mjs（具名导出见下方 re-export）
import {
  DEFAULT_CONTEXT_WINDOW,
  asPositiveInt,
  modelEntryView,
  formatWindowBadge,
  toModelObjects
} from '../lib/settings-model-form.mjs';
import { IconEye, IconEyeOff, IconPencil, IconPlus, IconTrash, IconX } from './settings/SettingsIcons.jsx';
import { Field, ProviderEmptyState, ProviderTestResult } from './settings/SettingsPrimitives.jsx';
import { SettingsNav, SettingsSectionHeader } from './settings/SettingsNav.jsx';
import { AppearanceCard, LanguageCard } from './settings/GeneralSection.jsx';
import { BrowserCard, RuntimeCard } from './settings/BrowserRuntimeSection.jsx';
import AboutSection from './settings/AboutSection.jsx';
import ModelEditorDialog from './settings/ModelEditorDialog.jsx';

const API_FORMATS = [
  { value: 'chat-completions', label: 'chat-completions（OpenAI 兼容）' },
  { value: 'openai-responses', label: 'openai-responses（暂未支持对话）' }
];
// 策略沙箱（与 permissionMode 审批模式独立，Full access 下也生效）
//
// 2026-11-17 说明变更（规格 §2 + §8）：ACL 写保护已拆成独立开关（默认关），
// 所以这里的 mode 只控制「项目边界」这一层，不再等于「有沙箱」。
// 下面三道闸随时生效，与 mode 无关：敏感路径 / 项目边界 / 删除目标。
const SANDBOX_MODES = [
  { value: 'workspace', label: 'workspace', desc: '项目目录内可读写；命令里写明的项目外路径整条拒绝；跨目录需你在消息里点名该目录。敏感路径（~/.ssh、私钥等）与删除项目外文件永久拒绝' },
  { value: 'readonly', label: 'readonly', desc: '全部只读：拒绝任何写入与命令执行（敏感路径与删除检查同样生效）' },
  { value: 'off', label: 'off', desc: '放开项目边界（跨目录不必逐个授权）；但敏感路径与删除项目外文件仍然拒绝——这两道闸不看 mode' }
];
const DEFAULT_TOOL_CONCURRENCY = 8;
// 界面语言：只有中文 / English 两态（不再有跟随系统）。旧配置的 auto 在读取时落成实际语言。
export const LANGUAGE_MODES = [
  { value: 'zh', label: '中文', desc: '界面文案用中文；AI 回复与报告跟随你的提问语言。' },
  { value: 'en', label: 'English', desc: '界面文案用英文；AI 回复与报告跟随你的提问语言。' }
];
const SECTIONS = ['models', 'appearance', 'language', 'mobile', 'runtime', 'browser', 'mcp', 'permissions', 'hooks', 'usage', 'about'];
// 浏览器会话模式：默认「长期保留」（0.38.4 起）。用户切到一次性后按一次性运行。
// value 与配置字段同名（browserSessionMode），便于直接写回。
export const ADVANCED_SECTIONS = new Set(['runtime', 'mcp', 'permissions', 'hooks', 'browser']);
export const BROWSER_SESSION_MODES = [
  { value: 'persistent', label: '长期保留（默认）', desc: '登录态与 Cookie 写进本机磁盘，重启 FinalCheck 后仍保留。登录一次，之后一直有效。' },
  { value: 'oneshot', label: '一次性（无痕）', desc: '每次关闭浏览器就清空登录态与 Cookie，不写磁盘。共享电脑、临时抓取用这一项。' }
];
// 外观：主题只有两套（深色是 0.23.0 之前的唯一皮肤，保持默认）
export const THEME_MODES = [
  { value: 'dark', label: '深色', desc: '墨黑鎏金：暗底金字，长时间看不刺眼。' },
  { value: 'light', label: '浅色', desc: '宣纸暖白：亮底深字，白天或投影时更清楚。' }
];
const newId = () => `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const formatProviderHost = (baseUrl) => {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return u.host || '';
  } catch {
    return '';
  }
};

/* ---- 每模型上下文窗口：解析 / 徽标 / 智能识别 / 表单校验（纯函数，已搬到 ../lib/settings-model-form.mjs） ---- */
// 具名导出保持向后兼容（页面内部用的是文件顶部的 import）
export {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  asPositiveInt,
  modelEntryView,
  formatWindowBadge,
  detectSmartWindow,
  parseTokenCountInput,
  validateModelForm,
  buildModelObject,
  toModelObjects
} from '../lib/settings-model-form.mjs';

export default function SettingsPage({ onBack, initialSection = 'models', running = false, theme: controlledTheme, onThemeChange }) {
  const y = api();
  const lang = useLanguage(); // 切换语言后本页跟着重渲染（t() 读的是模块级语言状态）
  const [providers, setProviders] = useState([]);   // 草稿（保存前仅在本地）
  const [activeId, setActiveId] = useState(null);   // 对话使用的供应商（activeProviderId）
  const [selectedId, setSelectedId] = useState(null); // 右侧正在编辑的供应商
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [err, setErr] = useState(null); // { key, msg?, fallback? }：渲染时取译文，切换语言后跟着变
  const errText = !err ? '' : t(err.key, { msg: err.msg || (err.fallback ? t(err.fallback) : '') });
  const [modelDialog, setModelDialog] = useState(null); // { isNew, index, entry }
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState(null);     // { ok, reason, hint, count, models }
  const [baseCfg, setBaseCfg] = useState({});       // 保留 permissionMode / activeModel / thinkingEffort 等字段
  const [sandboxMode, setSandboxMode] = useState('workspace');
  // 浏览器会话模式：'persistent'（默认）/ 'oneshot'
  const [browserMode, setBrowserMode] = useState('persistent');
  const [browserClear, setBrowserClear] = useState(null); // 清空结果：{ ok, removed, failed } | { error }
  const [browserClearing, setBrowserClearing] = useState(false);
  const [browserPolicy, setBrowserPolicy] = useState(null); // 主进程解析出的「当前生效」策略（含 partition / open）
  const [toolConc, setToolConc] = useState(DEFAULT_TOOL_CONCURRENCY);
  const [language, setLanguageChoice] = useState(() => resolveLanguage(undefined, navigator.language)); // 界面语言：zh / en（旧配置 auto 读取时落成实际值）
  const [theme, setThemeChoice] = useState(() => readCachedTheme(typeof localStorage !== 'undefined' ? localStorage : null)); // 界面主题：dark / light
  const [section, setSection] = useState(() => (SECTIONS.includes(initialSection) ? initialSection : 'models'));
  // 0.33.7「高级」分组：默认收起；从外面直接跳到高级里的某一节（比如审批卡上的「管理规则」）时自动展开
  const [advOpen, setAdvOpen] = useState(() => ADVANCED_SECTIONS.has(initialSection));
  useEffect(() => { if (ADVANCED_SECTIONS.has(section)) setAdvOpen(true); }, [section]); // 设置页内分节：models / runtime / usage / about（仿 ZCode 左侧分组导航）
  const [update, setUpdate] = useState(initialUpdateState); // 更新状态机（纯函数见 lib/updater-state.mjs）
  const [appVersion, setAppVersion] = useState('');
  const [diagExporting, setDiagExporting] = useState(false);
  const [diagMsg, setDiagMsg] = useState(null);
  const [pendingDelete, setPendingDelete] = useState(null); // { id, name }：等用户确认的供应商删除（黑金弹窗，不用原生 confirm）
  const [showApiKey, setShowApiKey] = useState(false); // API Key 明文显示开关，切换供应商时自动重置
  useEffect(() => { setShowApiKey(false); }, [selectedId]);
  const modelTriggerRef = useRef(null); // 打开模型弹窗的按钮，关闭弹窗后焦点回到这里

  // App 通过 initialSection 指定落点（如 page='usage'）；同一组件内切换分节不卸载草稿
  useEffect(() => {
    if (!SECTIONS.includes(initialSection)) return;
    setSection((prev) => (prev === initialSection ? prev : initialSection));
  }, [initialSection]);

  useEffect(() => {
    if (!y) return;
    y.getConfig()
      .then((c) => {
        const list = Array.isArray(c?.providers) ? c.providers : [];
        setBaseCfg(c || {});
        setProviders(list.map((p) => ({ ...p, models: [...(p.models || [])] })));
        setActiveId(c?.activeProviderId ?? null);
        setSandboxMode(SANDBOX_MODES.some((m) => m.value === c?.sandboxMode) ? c.sandboxMode : 'workspace');
        // 浏览器会话模式：缺省或脏值 → 显示「长期保留」（0.38.4 起的默认）
        setBrowserMode(c?.browserSessionMode === 'oneshot' ? 'oneshot' : 'persistent');
        const conc = Number(c?.toolConcurrency);
        setToolConc(Number.isFinite(conc) && conc > 0 ? Math.min(16, Math.max(1, Math.trunc(conc))) : DEFAULT_TOOL_CONCURRENCY);
        // 兼容旧配置：language 缺失或为 'auto' 时按系统语言落成实际值，UI 上选中对应项
        setLanguageChoice(resolveLanguage(c?.language, navigator.language));
        setThemeChoice(normalizeTheme(c?.theme));
        setSelectedId(list[0]?.id ?? null);
        setLoaded(true);
      })
      .catch((e) => { setErr({ key: '读取配置失败：{msg}', msg: e.message }); setLoaded(true); });
  }, [y]);

  // 浏览器会话：进设置页时读一次主进程实际解析出的策略（保存/清空后重读，界面标识与实际一致）
  const refreshBrowserPolicy = () => {
    if (!y?.browserSessionInfo) return;
    y.browserSessionInfo().then((p) => setBrowserPolicy(p || null)).catch(() => setBrowserPolicy(null));
  };
  useEffect(() => { refreshBrowserPolicy(); }, [y]);

  // ---- 关于 / 更新：当前版本 + 订阅主进程更新事件（卸载时取消订阅） ----
  useEffect(() => {
    if (!y) return undefined;
    let alive = true;
    if (y.getVersion) {
      y.getVersion().then((v) => { if (alive) setAppVersion(String(v || '')); }).catch(() => {});
    }
    if (!y.onUpdateEvent) return () => { alive = false; };
    const off = y.onUpdateEvent((ev) => {
      if (alive) setUpdate((prev) => reduceUpdateEvent(prev, ev));
    });
    return () => { alive = false; if (typeof off === 'function') off(); };
  }, [y]);

  const checkUpdate = async () => {
    if (!y?.updateCheck) return;
    setUpdate((prev) => ({ ...prev, phase: 'checking', percent: null, message: '' }));
    try {
      const r = await y.updateCheck();
      if (r && !r.ok) {
        setUpdate((prev) => (prev.phase === 'error' ? prev : reduceUpdateEvent(prev, { type: 'error', message: r.error || '检查更新失败' })));
        return;
      }
      // 正常路径由主进程事件驱动；这里只做事件丢失时的兜底。
      //
      // 0.33.8（官网优先源）：兜底不能只看 phase === 'checking'。
      //   GitHub 那条路可能先推一个 not-available（把 phase 改成 not-available），
      //   而官网随后才报出更高版本；旧写法会把官网的结果直接丢掉 —— 表现是
      //   「明明有新版本，界面却显示已是最新」。所以：只要 check 的返回值说
      //   有比当前更高的版本，就无条件按 available 渲染（这个值本身就是主进程
      //   比对过两个源得出的结论，比事件时序可靠）。
      if (r?.latestVersion) {
        setUpdate((prev) => {
          const already = String(prev.latestVersion || '') === String(r.latestVersion);
          if (already && prev.phase === 'available') return prev; // 幂等：同一个版本不重复迁移状态
          return reduceUpdateEvent(prev, { type: 'available', version: r.latestVersion });
        });
      } else if (r?.ok) {
        setUpdate((prev) => (prev.phase === 'checking' ? reduceUpdateEvent(prev, { type: 'not-available', version: r.currentVersion }) : prev));
      }
    } catch (e) {
      setUpdate((prev) => reduceUpdateEvent(prev, { type: 'error', message: e?.message }));
    }
  };

  const downloadUpdate = async () => {
    if (!y?.updateDownload) return;
    setUpdate((prev) => ({ ...prev, phase: 'downloading', percent: 0, message: '' }));
    try {
      const r = await y.updateDownload();
      if (r && !r.ok) setUpdate((prev) => reduceUpdateEvent(prev, { type: 'error', message: r.error || '下载更新失败' }));
    } catch (e) {
      setUpdate((prev) => reduceUpdateEvent(prev, { type: 'error', message: e?.message }));
    }
  };

  const installUpdate = async () => {
    if (!y?.updateInstall) return;
    try {
      const r = await y.updateInstall();
      if (r && !r.ok) setUpdate((prev) => reduceUpdateEvent(prev, { type: 'error', message: r.error || '安装更新失败' }));
    } catch (e) {
      setUpdate((prev) => reduceUpdateEvent(prev, { type: 'error', message: e?.message }));
    }
  };

  const selected = providers.find((p) => p.id === selectedId) || null;

  // 诊断包导出：主进程负责脱敏；失败只提示，不影响设置页
  const exportDiagnostics = async () => {
    if (diagExporting) return;
    if (!y?.exportDiagnostics) { setDiagMsg({ key: '当前版本不支持导出诊断' }); return; }
    setDiagExporting(true);
    setDiagMsg(null);
    try {
      const r = await y.exportDiagnostics();
      if (r?.canceled) setDiagMsg({ key: '已取消' });
      else if (r?.ok && r?.path) setDiagMsg({ key: '已导出：{path}', vars: { path: r.path } });
      else setDiagMsg({ key: r?.error || '导出失败' });
    } catch (e) {
      setDiagMsg({ key: '导出失败：{msg}', vars: { msg: e?.message || String(e) } });
    } finally { setDiagExporting(false); }
  };

  const touch = () => { setDirty(true); setSaved(false); };

  const patchSelected = (patch) => {
    setProviders((ps) => ps.map((p) => (p.id === selectedId ? { ...p, ...patch } : p)));
    touch();
  };

  const addProvider = () => {
    const p = { id: newId(), name: t('新供应商'), baseUrl: '', apiFormat: 'chat-completions', apiKey: '', models: [], enabled: true };
    setProviders((ps) => [...ps, p]);
    setSelectedId(p.id);
    setTestRes(null);
    touch();
  };

  // 点删除只登记待删项，弹软件自带的黑金确认框（系统原生确认弹窗是 OS 皮肤，风格不搭）
  const removeProvider = (id) => {
    const p = providers.find((x) => x.id === id);
    setPendingDelete({ id, name: p?.name || id });
  };

  // 确认框里点了「删除」才真的删；取消/ Esc / 点遮罩都走这里，什么都不做
  const confirmRemoveProvider = () => {
    const id = pendingDelete?.id;
    setPendingDelete(null);
    if (id == null) return;
    const rest = providers.filter((x) => x.id !== id);
    setProviders(rest);
    if (activeId === id) setActiveId(rest.find((x) => x.enabled)?.id ?? rest[0]?.id ?? null);
    if (selectedId === id) setSelectedId(rest[0]?.id ?? null);
    setTestRes(null);
    touch();
  };

  const openAddModel = (e) => {
    if (!selected) return;
    modelTriggerRef.current = e?.currentTarget ?? document.activeElement;
    setModelDialog({ isNew: true, index: null, entry: null, providerId: selected.id });
  };

  const openEditModel = (index, trigger) => {
    if (!selected) return;
    modelTriggerRef.current = trigger ?? document.activeElement;
    setModelDialog({ isNew: false, index, entry: (selected.models || [])[index] ?? null, providerId: selected.id });
  };

  const applyModelEdit = (entry) => {
    // 弹窗期间若选中项被切走，按原 provider 校验，避免把条目写进另一个供应商
    if (!selected || !modelDialog || modelDialog.providerId !== selected.id) return;
    const models = [...(selected.models || [])];
    if (modelDialog.isNew) models.push(entry);
    else models[modelDialog.index] = entry;
    patchSelected({ models });
    setModelDialog(null);
  };

  const removeModel = (index) => {
    if (!selected) return;
    patchSelected({ models: (selected.models || []).filter((_, i) => i !== index) });
  };

  const makeDefaultModel = (index) => {
    if (!selected || index <= 0) return;
    const list = [...(selected.models || [])];
    if (index >= list.length) return;
    const [item] = list.splice(index, 1);
    list.unshift(item);
    patchSelected({ models: list });
  };

  // 外观：主题两套（受控组件——状态由 App 持有，设置页与标题栏共用一份，
  // 否则「标题栏切了、外观页还显示旧的已选」这种双源 bug 必然复发）。
  // 没传 props 时（单独渲染/测试）退回本地状态，仍可用。
  const themeValue = controlledTheme ?? theme;
  const onPickTheme = (value) => {
    setThemeChoice(value);
    // 主题是即时生效 + 当场落盘的（走 App 的 onThemeChange），不参与「未保存修改」计数：
    // 再调 touch() 会让底部的「保存」一直亮着，暗示还有东西没存，属于假信号。
    applyThemeToDocument(document, value);
    writeCachedTheme(typeof localStorage !== 'undefined' ? localStorage : null, value);
    onThemeChange?.(value);
  };

  const save = async () => {
    setErr(null);
    try {
      const clean = providers.map((p) => {
        const windowRaw = asPositiveInt(p.contextWindow);
        // 以原对象为底：family / 供应商级 toolConcurrency 等非界面字段必须原样保留，否则一次保存就丢
        const entry = {
          ...p,
          id: p.id, name: String(p.name || '').trim() || t('未命名供应商'),
          baseUrl: String(p.baseUrl || '').trim(), apiFormat: p.apiFormat === 'openai-responses' ? 'openai-responses' : 'chat-completions',
          apiKey: String(p.apiKey || '').trim(),
          // 写回统一转对象：{ id, contextWindow?, maxOutputTokens?, vision? }，空字段不写（继承供应商）
          models: toModelObjects(p.models),
          contextWindow: windowRaw != null ? Math.min(Math.max(windowRaw, 8000), 2000000) : DEFAULT_CONTEXT_WINDOW,
          enabled: p.enabled !== false
        };
        const maxOut = asPositiveInt(p.maxOutputTokens);
        if (maxOut != null) entry.maxOutputTokens = maxOut;
        return entry;
      });
      const mode = SANDBOX_MODES.some((m) => m.value === sandboxMode) ? sandboxMode : 'workspace';
      const conc = Math.min(16, Math.max(1, Math.trunc(Number(toolConc)) || DEFAULT_TOOL_CONCURRENCY));
      const nextCfg = {
        ...baseCfg,
        sandboxMode: mode,
        toolConcurrency: conc,
        // 浏览器会话模式：只写 oneshot / persistent（缺省时界面显示的是默认值「长期保留」）
        browserSessionMode: browserMode === 'oneshot' ? 'oneshot' : 'persistent',
        language: language === 'en' ? 'en' : 'zh',
        theme: normalizeTheme(themeValue),
        providers: clean,
        activeProviderId: clean.some((p) => p.id === activeId) ? activeId : (clean[0]?.id ?? null)
      };
      await y.setConfig(nextCfg);
      setBaseCfg(nextCfg);
      setProviders(clean);
      setSandboxMode(mode);
      setToolConc(conc);
      // 保存后重读主进程策略：改模式会关掉旧窗口（partition 改不了），界面标识要跟着变
      refreshBrowserPolicy();
      // 语言立即生效：只切界面文案；agent / 报告不再跟随界面语言（AI 按用户提问语言输出）
      applyLanguage(nextCfg.language);
      // 主题同样立即生效并写本地缓存（设置页内选完就已经落 DOM 了，这里再对齐一次）
      applyThemeToDocument(document, nextCfg.theme);
      writeCachedTheme(typeof localStorage !== 'undefined' ? localStorage : null, nextCfg.theme);
      setDirty(false);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) { setErr({ key: '保存失败：{msg}', msg: e?.message, fallback: '请检查配置是否可写（Electron 中运行）' }); }
  };

  const testConnection = async () => {
    if (!selected || !y) return;
    setTestRes(null);
    setTesting(true);
    try {
      const first = modelEntryView((selected.models || [])[0], selected);
      const r = await y.testProvider({ baseUrl: selected.baseUrl, apiKey: selected.apiKey, model: first.id });
      setTestRes(r);
    } catch (e) {
      setTestRes({ ok: false, reason: '调用失败：' + e.message, hint: '请确认应用运行在 Electron 中' });
    } finally { setTesting(false); }
  };

  // 浏览器会话（0.31.0）：无痕 / 持久 + 清空持久数据。
  const clearBrowserData = async () => {
    if (!y?.browserClearData || browserClearing) return;
    setBrowserClearing(true);
    setBrowserClear(null);
    try {
      const r = await y.browserClearData();
      setBrowserClear(r || { ok: true, removed: [], failed: [] });
      refreshBrowserPolicy();
    } catch (e) {
      setBrowserClear({ ok: false, error: e?.message || String(e) });
    } finally { setBrowserClearing(false); }
  };
  // 0.38.4：内置浏览器默认长期保留登录（登录一次一直有效）；这里只留切换 + 清空。
  const browserChoices = BROWSER_SESSION_MODES.map((m) => ({ value: m.value, label: t(m.label) }));
  const browserStatusNote = browserPolicy?.persistent === true
    ? t('现在会记住登录（存在本机）。共享电脑请改成一次性，再清空数据。')
    : t('关闭浏览器就清空，不写磁盘。');

  // 关于 / 更新：文案与按钮可见性全部来自纯函数 describeUpdate（不硬编码 owner/repo，不展示原始 JSON）
  const updateView = describeUpdate(update, appVersion);

  return (
    <div className="h-full min-h-0 flex">
      {/* ---- 设置导航（仿 ZCode：Basics / Agent / Data and statistics） ---- */}
      <SettingsNav
        onBack={onBack}
        section={section}
        onSelectSection={setSection}
        advOpen={advOpen}
        onToggleAdv={() => setAdvOpen((v) => !v)}
        hasUpdate={updateView.hasUpdate}
        onSelectBrowser={() => { setSection('browser'); refreshBrowserPolicy(); }}
      />

      {/* ---- 内容区 ---- */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {section === 'usage' ? (
          <UsagePage running={running} />
        ) : (
          <>
            <SettingsSectionHeader section={section} />

            <div className="flex-1 min-h-0 flex overflow-hidden">
              {section === 'models' ? (
                <>
                  {/* ---- Providers 列 ---- */}
                  <div className="w-[256px] shrink-0 border-r border-edge/40 flex flex-col min-h-0">
                    <div className="px-4 pt-3 pb-2 flex items-center justify-between">
                      <span className="text-[10.5px] font-medium uppercase tracking-[0.12em] text-mute/55">{t('供应商')}</span>
                      {providers.length > 0 && (
                        <span className="text-[10.5px] font-mono text-mute/45">{providers.length}</span>
                      )}
                    </div>
                    <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2.5 pb-2 space-y-1.5">
                      {providers.length === 0 && loaded && (
                        <div className="text-xs text-mute/70 px-2 py-3">{t('还没有供应商，点下方按钮添加。')}</div>
                      )}
                      {providers.map((p) => {
                        const sel = p.id === selectedId;
                        const host = formatProviderHost(p.baseUrl);
                        const modelCount = (p.models || []).length;
                        return (
                          <button key={p.id} type="button" onClick={() => { setSelectedId(p.id); setTestRes(null); }}
                            className={`w-full text-left rounded-xl px-3 py-2.5 border transition-[background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 ${
                              sel
                                ? 'border-gold/30 bg-lift/[0.07] shadow-[inset_0_1px_0_rgb(var(--fc-lift)/0.06)]'
                                : 'border-transparent hover:bg-lift/[0.04] hover:border-edge/50'
                            }`}>
                            <div className="flex items-center gap-2 min-w-0">
                              {/* 绿点 = 已启用（与 ZCode 一致） */}
                              <span title={p.enabled !== false ? t('已启用') : t('已停用')}
                                className={`w-2 h-2 rounded-full shrink-0 ${p.enabled !== false ? 'bg-jade' : 'bg-mute/30'}`} />
                              <span className={`min-w-0 flex-1 truncate text-[13.5px] leading-snug ${sel ? 'text-ink font-medium' : 'text-ink/85'}`}>
                                {p.name || t('未命名供应商')}
                              </span>
                              {p.id === activeId && (
                                <span className="badge bg-gold/15 text-goldSoft border border-gold/30 !px-1.5 !py-0.5 !text-[10px] shrink-0">{t('当前')}</span>
                              )}
                            </div>
                            <div className="mt-1.5 pl-4 flex items-center justify-between gap-2 min-w-0">
                              <span className="font-mono text-[11px] text-mute/65 truncate min-w-0 flex-1">
                                {host || t('未配置地址')}
                              </span>
                              <span className="text-[10.5px] font-mono text-mute/55 bg-lift/[0.04] border border-edge/50 rounded-md px-1.5 py-px shrink-0">
                                {t('{n} 模型', { n: modelCount })}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    <div className="p-2.5 border-t border-edge/40">
                      <button type="button" className="glass-row w-full flex items-center justify-center gap-1.5 rounded-xl px-3 h-9 text-[12.5px] font-medium text-ink/85 hover:text-ink disabled:opacity-40" onClick={addProvider} disabled={!y || !loaded}>
                        <IconPlus /> {t('添加供应商')}
                      </button>
                    </div>
                  </div>

                  {/* ---- 供应商详情 ---- */}
                  <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                    {!selected ? (
                      <ProviderEmptyState onAdd={addProvider} disabled={!y || !loaded} />
                    ) : (
                      <div className="max-w-[760px] mx-auto px-8 py-6 space-y-5">
                        {/* 顶部供应商栏 */}
                        <div className="flex flex-wrap items-center justify-between gap-3 pb-1">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <h2 className="text-xl font-semibold tracking-tight truncate">{selected.name || t('未命名供应商')}</h2>
                            {selected.id === activeId
                              ? <span className="badge bg-gold/15 text-goldSoft border border-gold/30 shrink-0">{t('对话使用中')}</span>
                              : <button type="button" className="btn-ghost text-xs px-2.5 py-1 shrink-0" onClick={() => { setActiveId(selected.id); touch(); }} disabled={selected.enabled === false}>{t('设为对话使用')}</button>}
                          </div>
                          <div className="flex items-center gap-3 shrink-0">
                            <div className="inline-flex items-center gap-2" title={t('关闭后对话不会使用该供应商')}>
                              <span className="text-xs text-mute">{t('启用')}</span>
                              <button type="button" role="switch" aria-checked={selected.enabled !== false} aria-label={t('启用供应商')} onClick={() => patchSelected({ enabled: !(selected.enabled !== false) })}
                                className={`relative w-11 h-6 rounded-full transition-colors duration-200 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/50 ${selected.enabled !== false ? 'bg-jade' : 'bg-edge'}`}>
                                <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-[rgb(var(--fc-knob))] shadow-[0_1px_3px_rgba(0,0,0,0.35)] transition-transform duration-200 ease-[cubic-bezier(.22,1,.36,1)] ${selected.enabled !== false ? 'translate-x-5' : 'translate-x-0'}`} />
                              </button>
                            </div>
                            <span className="h-4 w-px bg-edge/60" aria-hidden="true" />
                            <button type="button" title={t('删除供应商')} aria-label={t('删除供应商')}
                              data-testid="provider-delete"
                              onClick={() => removeProvider(selected.id)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-edge/70 bg-transparent px-2.5 py-1.5 text-xs text-mute hover:text-red-400 hover:border-red-500/40 hover:bg-red-500/[0.08] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-red-400/60">
                              <IconTrash />
                              {t('删除')}
                            </button>
                          </div>
                        </div>

                        {/* 连接配置卡片 */}
                        <Card className="p-5 space-y-4">
                          <div className="text-[11px] font-medium uppercase tracking-[0.1em] text-mute/65">{t('连接配置')}</div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <Field label={t('名称')}>
                              <input value={selected.name} onChange={(e) => patchSelected({ name: e.target.value })}
                                placeholder={t('供应商名称，如 硅基流动 / 自建网关')} className="input" disabled={!y} />
                            </Field>
                            <Field label={t('API 格式')}>
                              <select value={selected.apiFormat || 'chat-completions'}
                                onChange={(e) => patchSelected({ apiFormat: e.target.value })}
                                className="input appearance-none cursor-pointer" disabled={!y}>
                                {API_FORMATS.map((f) => <option key={f.value} value={f.value}>{t(f.label)}</option>)}
                              </select>
                            </Field>
                          </div>

                          <Field label="Base URL" hint={t('通常以 https:// 开头、/v1 结尾')}>
                            <input value={selected.baseUrl} onChange={(e) => patchSelected({ baseUrl: e.target.value })}
                              placeholder="https://api.example.com/v1" className="input font-mono" disabled={!y} />
                          </Field>

                          <Field label="API Key" hint={t('只存本机 desktop/config.json，不上传、不进仓库')}>
                            <div className="relative">
                              <input type={showApiKey ? 'text' : 'password'} value={selected.apiKey} onChange={(e) => patchSelected({ apiKey: e.target.value })}
                                placeholder="sk-…" className="input font-mono pr-10" disabled={!y} autoComplete="new-password" />
                              <button type="button"
                                onClick={() => setShowApiKey((v) => !v)}
                                disabled={!y}
                                title={showApiKey ? t('隐藏 API Key') : t('显示 API Key')}
                                aria-label={showApiKey ? t('隐藏 API Key') : t('显示 API Key')}
                                aria-pressed={showApiKey}
                                data-testid="api-key-toggle"
                                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-mute/70 hover:text-ink hover:bg-lift/[0.06] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 disabled:opacity-40">
                                {showApiKey ? <IconEyeOff /> : <IconEye />}
                              </button>
                            </div>
                          </Field>

                          <div className="pt-3 border-t border-edge/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="min-w-0">
                              <label htmlFor="provider-context-window" className="block text-[13px] font-medium text-ink/80">{t('供应商上下文窗口')}</label>
                              <div className="text-xs text-mute/70 mt-0.5">{t('模型未单独设置时使用；token 数，默认 1,000,000')}</div>
                            </div>
                            <input id="provider-context-window" type="number" min="8000" max="2000000" step="1000"
                              value={selected.contextWindow || 1000000}
                              onChange={(e) => patchSelected({ contextWindow: Number(e.target.value) })}
                              className="input font-mono sm:w-44 shrink-0 text-right" disabled={!y} />
                          </div>
                        </Card>

                        {/* 模型列表卡片 */}
                        <Card className="p-5 space-y-3.5">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <h3 className="text-sm font-semibold text-ink">{t('模型列表')}</h3>
                                {(selected.models || []).length > 0 && (
                                  <span className="text-[11px] font-mono text-mute/65 bg-lift/[0.05] border border-edge/60 rounded-md px-1.5 py-px">
                                    {(selected.models || []).length}
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-mute/70 mt-0.5">{t('对话使用列表中的第一个模型')}</p>
                            </div>
                            <button type="button" className="btn-ghost text-xs px-2.5 py-1.5 shrink-0" onClick={openAddModel} disabled={!y}>
                              <IconPlus /> {t('添加模型')}
                            </button>
                          </div>

                          <div className="space-y-1.5">
                            {(selected.models || []).length === 0 && (
                              <div className="rounded-xl border border-dashed border-edge/60 px-4 py-6 text-center text-xs text-mute/75">
                                {t('还没有模型，点右上角「添加模型」添加。')}
                              </div>
                            )}
                            {(selected.models || []).map((entry, idx) => {
                              const v = modelEntryView(entry, selected);
                              const windowTitle = v.window == null
                                ? t('上下文窗口未配置（默认 1,000,000）')
                                : t(v.windowSource === 'model'
                                  ? '上下文窗口 {window} tokens（模型单独设置）'
                                  : '上下文窗口 {window} tokens（继承供应商）',
                                  { window: v.window.toLocaleString('en-US') });
                              return (
                                <div key={`${idx}-${v.id}`} className="flex items-center justify-between gap-2 rounded-xl bg-well/80 border border-edge/70 hover:border-edge px-3.5 py-2.5 transition-colors duration-150 group">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="font-mono text-[13px] text-ink truncate min-w-0">{v.id || t('（空模型名）')}</span>
                                    {idx === 0 && (
                                      <span className="badge bg-gold/15 text-goldSoft border border-gold/30 !text-[10px] !px-1.5 !py-0.5 shrink-0">{t('默认')}</span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    {idx > 0 && (
                                      <button type="button"
                                        title={t('将此模型设为默认（移到第一位）')}
                                        aria-label={t('将此模型设为默认（移到第一位）')}
                                        onClick={() => makeDefaultModel(idx)}
                                        className="px-2 py-0.5 rounded-md text-[11px] text-mute/80 border border-transparent opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:text-goldSoft hover:border-gold/30 hover:bg-gold/10 transition-[color,background-color,border-color,opacity] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
                                        {t('设为默认')}
                                      </button>
                                    )}
                                    <span title={windowTitle}
                                      className={`badge !text-[10px] !px-1.5 !py-0.5 font-mono border ${
                                        v.windowSource === 'model'
                                          ? 'bg-gold/10 text-goldSoft border-gold/30'
                                          : 'bg-lift/[0.05] text-mute border-edge'
                                      }`}>
                                      {t(formatWindowBadge(v.window))}
                                    </span>
                                    {v.vision && (
                                      <span title={t('支持图片输入（多模态）')}
                                        className="badge !text-[10px] !px-1.5 !py-0.5 border border-jade/30 bg-jade/10 text-jade">
                                        Vision
                                      </span>
                                    )}
                                    <button type="button" title={t('编辑模型')} aria-label={t('编辑模型')} onClick={(e) => openEditModel(idx, e.currentTarget)}
                                      className="p-1 rounded-md text-mute/60 opacity-60 group-hover:opacity-100 group-focus-within:opacity-100 hover:text-goldSoft hover:bg-gold/10 transition-[color,background-color,opacity,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
                                      <IconPencil />
                                    </button>
                                    <button type="button" title={t('删除模型')} aria-label={t('删除模型')} onClick={() => removeModel(idx)}
                                      className="p-1 rounded-md text-mute/60 opacity-60 group-hover:opacity-100 group-focus-within:opacity-100 hover:text-red-400 hover:bg-red-500/10 transition-[color,background-color,opacity,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-red-400/60">
                                      <IconX />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </Card>

                        {/* 底部操作栏与状态 */}
                        <div className="space-y-3 pt-1">
                          <div className="flex flex-wrap items-center gap-3">
                            <button type="button" className="btn-primary min-w-[96px]" onClick={save} disabled={!y || !loaded}>{t('保存')}</button>
                            <button type="button" className="btn-ghost" onClick={testConnection} disabled={!y || testing}>
                              {testing ? t('测试中…') : t('测试连接')}
                            </button>
                            {saved && !dirty && (
                              <span className="text-sm text-jade flex items-center gap-1.5 transition-all duration-200">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>
                                {t('已保存')}
                              </span>
                            )}
                            {dirty && <span className="text-xs text-mute">{t('有未保存的修改')}</span>}
                          </div>

                          <ProviderTestResult testRes={testRes} />

                          <ErrorNote>{y ? errText : t('请在 Electron 中运行后修改设置。')}</ErrorNote>

                          <p className="flex items-center gap-1.5 text-[11.5px] text-mute/65 leading-relaxed pt-0.5">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0 text-goldSoft/80" aria-hidden="true">
                              <rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
                            </svg>
                            <span>{t('对话使用已启用且标记「当前」的供应商；选中者被禁用时自动回退到其他已启用供应商。所有 Key 只存本机。')}</span>
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              ) : section === 'about' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6">
                    <AboutSection
                      y={y}
                      lang={lang}
                      appVersion={appVersion}
                      updateView={updateView}
                      onCheckUpdate={checkUpdate}
                      onDownloadUpdate={downloadUpdate}
                      onInstallUpdate={installUpdate}
                      onExportDiagnostics={exportDiagnostics}
                      diagExporting={diagExporting}
                      diagExportLabel={diagExporting ? t('导出中…') : t('导出诊断')}
                      diagMsg={diagMsg}
                    />
                  </div>
                </div>
              ) : section === 'appearance' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6">
                    <AppearanceCard
                      themeModes={THEME_MODES}
                      themeValue={themeValue}
                      onPickTheme={onPickTheme}
                      y={y}
                      loaded={loaded}
                      saved={saved}
                      dirty={dirty}
                      onSave={save}
                    />
                    <ZoomSettings />
                  </div>
                </div>
              ) : section === 'language' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6">
                    <LanguageCard
                      languageModes={LANGUAGE_MODES}
                      language={language}
                      onSelectLanguage={(value) => { setLanguageChoice(value); touch(); applyLanguage(value); }}
                      y={y}
                      loaded={loaded}
                      saved={saved}
                      dirty={dirty}
                      errText={errText}
                      onSave={save}
                    />
                  </div>
                </div>
              ) : section === 'mobile' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6"><MobileAccessSettings /></div>
                </div>
              ) : section === 'browser' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6">
                    <BrowserCard
                      choices={browserChoices}
                      browserMode={browserMode}
                      onSelectBrowserMode={(value) => { setBrowserMode(value); touch(); }}
                      browserStatusNote={browserStatusNote}
                      clearLabel={t('清空浏览器数据')}
                      browserClearing={browserClearing}
                      browserClear={browserClear}
                      onClear={clearBrowserData}
                      y={y}
                      loaded={loaded}
                      saved={saved}
                      dirty={dirty}
                      errText={errText}
                      onSave={save}
                    />
                  </div>
                </div>
              ) : section === 'mcp' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6"><McpSettings /></div>
                </div>
              ) : section === 'permissions' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6"><PermissionRules /></div>
                </div>
              ) : section === 'hooks' ? (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6"><HooksSettings /></div>
                </div>
              ) : (
                <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                  <div className="max-w-2xl px-6 py-6 space-y-4">
                    <RuntimeCard
                      sandboxModes={SANDBOX_MODES}
                      sandboxMode={sandboxMode}
                      onSelectSandboxMode={(value) => { setSandboxMode(value); touch(); }}
                      toolConc={toolConc}
                      onChangeToolConc={(value) => { setToolConc(value); touch(); }}
                      onStepToolConc={(delta) => {
                        setToolConc((v) => Math.min(16, Math.max(1, (Math.trunc(Number(v)) || DEFAULT_TOOL_CONCURRENCY) + delta)));
                        touch();
                      }}
                      onBlurToolConc={() => setToolConc((v) => Math.min(16, Math.max(1, Math.trunc(Number(v)) || DEFAULT_TOOL_CONCURRENCY)))}
                      y={y}
                      loaded={loaded}
                      saved={saved}
                      dirty={dirty}
                      errText={errText}
                      onSave={save}
                    />
                    <WebSearchSettings />
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Edit model settings（黑金弹窗，参照 ZCode 版式） */}
      {modelDialog && selected && (
        <ModelEditorDialog
          provider={selected}
          isNew={modelDialog.isNew}
          initialEntry={modelDialog.entry}
          otherIds={(selected.models || [])
            .map((m, i) => (i === modelDialog.index ? null : modelEntryView(m, selected).id))
            .filter(Boolean)}
          onSave={applyModelEdit}
          onClose={() => setModelDialog(null)}
          returnFocusRef={modelTriggerRef}
          SwitchComponent={Switch}
        />
      )}

      {/* 删除供应商确认：软件自带的黑金弹窗（不用系统原生确认对话框） */}
      <ConfirmDialog
        open={!!pendingDelete}
        title={t('删除供应商')}
        message={pendingDelete ? t('删除供应商「{name}」？', { name: pendingDelete.name }) : ''}
        hint={t('确认删除后，点「保存」才会写入配置。')}
        confirmLabel={t('确定删除')}
        cancelLabel={t('取消')}
        danger
        onConfirm={confirmRemoveProvider}
        onCancel={() => setPendingDelete(null)}
        testId="confirm-dialog"
      />
    </div>
  );
}

function Switch({ checked, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={!!checked} aria-label={label} onClick={() => onChange(!checked)}
      className={`relative w-11 h-6 rounded-full transition-colors duration-200 shrink-0 ${checked ? 'bg-jade' : 'bg-edge'}`}>
      <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-[rgb(var(--fc-knob))] shadow-[0_1px_3px_rgba(0,0,0,0.35)] transition-transform duration-200 ease-[cubic-bezier(.22,1,.36,1)] ${checked ? 'translate-x-5' : 'translate-x-0'}`} />
    </button>
  );
}
