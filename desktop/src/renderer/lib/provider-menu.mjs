// 模型面板里「供应商列表 / 正在查看的供应商 / 它的模型」的纯逻辑（无 React，不持有状态）。
// 约定（用户 0.41 要求）：
// - 鼠标移到供应商头就弹出供应商列表，里面列**全部**供应商（停用 enabled===false 也列，UI 弱化并标「已停用」）；
// - 点某个供应商只是「查看它的模型」，不直接采用（不切会话配置）；点模型才算选定。
// 这里只做数据计算，文案/样式在 Composer.jsx。
import { modelEntriesOf } from './app-helpers.mjs';

/** 供应商是否被停用（配置里 enabled 显式为 false） */
export const isProviderDisabled = (p) => p?.enabled === false;

const asList = (providers) => (Array.isArray(providers) ? providers.filter((p) => p && p.id) : []);

/**
 * 当前会话生效的供应商：
 * 会话指定的那家（即便被停用也照旧，发送前的能力检查会回落全局默认）→ 第一家启用的 → null。
 */
export function pickActiveProvider(providers, providerId) {
  const list = asList(providers);
  return list.find((p) => p.id === providerId) || list.find((p) => !isProviderDisabled(p)) || null;
}

/**
 * 正在查看的供应商：
 * 用户在列表里点过的那家（含已停用，否则点了停用的没反应）→ 回落到当前生效的 activeProv → null（未配置供应商）。
 */
export function pickViewedProvider(providers, viewProvId, activeProv = null) {
  const hit = asList(providers).find((p) => p.id === viewProvId);
  return hit || activeProv || null;
}

/**
 * 供应商列表条目（保持传入顺序，全部列出，含已停用的）：
 * 在原 provider 对象上补展示标记——disabled（弱化 + 已停用）、isEmpty（无模型）、
 * isActive（当前会话生效，打勾）、isViewed（正在查看，高亮）。
 */
export function providerMenuList(providers, { activeId = null, viewedId = null } = {}) {
  return asList(providers).map((p) => ({
    ...p,
    disabled: isProviderDisabled(p),
    isEmpty: modelEntriesOf(p).length === 0,
    isActive: activeId != null && p.id === activeId,
    isViewed: viewedId != null && p.id === viewedId
  }));
}

/**
 * 整棵菜单的数据：{ list, active, viewed, models }
 * - list：全部供应商条目（见 providerMenuList）
 * - active：当前生效的供应商（可 null）
 * - viewed：正在查看的供应商（可 null）
 * - models：viewed 的模型条目（viewed 为 null 时是 []，不会炸）
 */
export function menuTree({ providers = [], activeProviderId = null, viewProvId = null, viewed = undefined } = {}) {
  const active = pickActiveProvider(providers, activeProviderId);
  const viewing = viewed === undefined ? pickViewedProvider(providers, viewProvId, active) : (viewed || null);
  return {
    list: providerMenuList(providers, { activeId: active?.id ?? null, viewedId: viewing?.id ?? null }),
    active,
    viewed: viewing,
    models: modelEntriesOf(viewing)
  };
}
