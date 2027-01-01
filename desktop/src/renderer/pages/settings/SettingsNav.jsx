// 设置页左侧分组导航与页头（仿 ZCode：Basics / Advanced）
import React from 'react';
import { t } from '../../i18n/core.mjs';
import {
  IconChart,
  IconChevronLeft,
  IconGlobe,
  IconHook,
  IconLayers,
  IconPalette,
  IconPhone,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconShieldRule,
  IconSliders,
  NavGroup,
  NavRow
} from './SettingsIcons.jsx';

export function SettingsNav({ onBack, section, onSelectSection, advOpen, onToggleAdv, hasUpdate, onSelectBrowser }) {
  return (
    <nav className="glass-side w-[240px] shrink-0 flex flex-col">
      <div className="px-2.5 pt-2.5 pb-2">
        <button onClick={onBack} disabled={!onBack}
          className="glass-row w-full flex items-center gap-2 rounded-xl px-3 py-2 text-[12px] text-ink/85 hover:text-ink disabled:opacity-40">
          <IconChevronLeft />
          {t('返回工作区')}
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2.5 pb-4 space-y-5">
        {/* 0.33.7：常用的放上面；运行时 / MCP / 权限 / 钩子 / 浏览器数据收进默认折叠的「高级」——
            这些大多可以直接在对话里让 AI 配（「以后跑测试别问我」「帮我接上 GitHub」），平时不挡路 */}
        <NavGroup label={t('基础')}>
          <NavRow label={t('模型设置')} active={section === 'models'} onClick={() => onSelectSection('models')} icon={<IconLayers />} />
          <NavRow label={t('外观')} active={section === 'appearance'} onClick={() => onSelectSection('appearance')} icon={<IconPalette />} />
          <NavRow label={t('语言')} active={section === 'language'} onClick={() => onSelectSection('language')} icon={<IconGlobe />} />
          <NavRow label={t('手机访问')} active={section === 'mobile'} onClick={() => onSelectSection('mobile')} icon={<IconPhone />} />
          <NavRow label={t('用量统计')} active={section === 'usage'} onClick={() => onSelectSection('usage')} icon={<IconChart />} />
          <NavRow label={t('关于与更新')} active={section === 'about'} onClick={() => onSelectSection('about')} icon={<IconRefresh />}
            trailing={hasUpdate ? <span className="rounded-full bg-goldSoft/15 px-1.5 py-px text-goldSoft">{t('有新版本')}</span> : ''} />
        </NavGroup>
        <div data-testid="settings-advanced">
          <button type="button" onClick={onToggleAdv} aria-expanded={advOpen}
            className="w-full flex items-center gap-1.5 px-3 py-1 text-[10.5px] font-medium uppercase tracking-[0.09em] text-mute/55 hover:text-mute transition-colors duration-150">
            {t('高级')}
            <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"
              className={`transition-transform duration-200 ${advOpen ? 'rotate-180' : ''}`}><path d="m6 9 6 6 6-6" /></svg>
          </button>
          {advOpen ? (
            <div className="mt-1 space-y-0.5 animate-[fadeIn_.18s_ease]">
              <NavRow label={t('运行时')} active={section === 'runtime'} onClick={() => onSelectSection('runtime')} icon={<IconSliders />} />
              <NavRow label={t('MCP 服务器')} active={section === 'mcp'} onClick={() => onSelectSection('mcp')} icon={<IconPlug />} />
              <NavRow label={t('权限规则')} active={section === 'permissions'} onClick={() => onSelectSection('permissions')} icon={<IconShieldRule />} />
              <NavRow label="Hooks" active={section === 'hooks'} onClick={() => onSelectSection('hooks')} icon={<IconHook />} />
              <NavRow label={t('浏览器数据')} active={section === 'browser'} onClick={onSelectBrowser} icon={<IconGlobe />} />
            </div>
          ) : null}
        </div>
      </div>
    </nav>
  );
}

export function SettingsSectionHeader({ section, onAddProvider, addDisabled }) {
  const title = section === 'models' ? t('模型设置')
    : section === 'appearance' ? t('外观')
      : section === 'language' ? t('语言')
        : section === 'mobile' ? t('手机访问')
          : section === 'runtime' ? t('运行时')
            : section === 'browser' ? t('浏览器数据')
              : section === 'mcp' ? t('MCP 服务器')
                : section === 'permissions' ? t('权限规则')
                  : section === 'hooks' ? 'Hooks'
                    : t('关于');

  const subtitle = section === 'models'
    ? t('管理自定义模型供应商。配置好后可在对话里选择使用。')
    : section === 'appearance'
      ? t('深色（墨黑鎏金）与浅色（宣纸暖白）两套主题；切换立即生效。')
      : section === 'language'
        ? t('只切换界面文案（按钮、菜单、表单、提示）；立即生效。AI 回复与报告跟随你的提问语言。')
        : section === 'mobile'
          ? t('用手机浏览器接着用这台电脑上的 FinalCheck：同一个引擎、同一份会话，两边实时同步。')
          : section === 'runtime'
            ? t('沙箱与工具并发：对所有供应商生效，与权限模式（Full access）独立。')
            : section === 'browser'
              ? t('内置浏览器记不记登录、清空它的数据。默认长期保留：登录一次，之后一直有效；共享电脑可改成一次性（无痕）。')
              : section === 'mcp'
                ? t('接入外部 MCP 服务器（GitHub、数据库、设计工具……），它们的工具会出现在 AI 的工具箱里。')
                : section === 'permissions'
                  ? t('长期有效的允许 / 拒绝规则：常用命令不用每次点批准，危险操作永远不让 AI 做。')
                  : section === 'hooks'
                    ? t('在关键时刻自动跑你的脚本：改完文件自动格式化、拦截危险命令、回复结束发通知。')
                    : t('版本信息与更新：从官网与 GitHub 检查新版本，取更新的那个，下载后重启安装。');

  return (
    <div className="shrink-0 px-8 pt-6 pb-5 flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="fc-title text-[22px] leading-tight">{title}</h1>
        <p className="text-[12px] text-mute mt-1.5 leading-relaxed">{subtitle}</p>
      </div>
      {section === 'models' && (
        <button className="btn-primary shrink-0" onClick={onAddProvider} disabled={addDisabled}>
          <IconPlus /> {t('添加供应商')}
        </button>
      )}
    </div>
  );
}
