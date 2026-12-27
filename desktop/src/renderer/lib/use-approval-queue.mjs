// 权限审批队列 Hook：从 App.jsx 抽离审批入队、跨端同步关闭、会话标题查找与决策回传。
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { selfOrigin, isOwnSync } from './remote-sync.mjs';

/** 从 Super-Agent 项目列表里按 sessionId 查找对应会话标题。 */
export function findSessionTitleInProjects(projects, sessionId) {
  const sid = sessionId == null ? '' : String(sessionId);
  if (!sid) return '';
  for (const p of (projects || [])) {
    const hit = (p?.sessions || []).find((s) => String(s?.id) === sid);
    if (hit) return String(hit.title || '').trim();
  }
  return '';
}

export function useApprovalQueue({ y, superAgentProjects, pushNotice }) {
  const approvalsRef = useRef([]); // 排队中的审批（并行子代理可能同时要命令审批）
  const [approval, setApproval] = useState(null); // 待审批：{callId, tool, summary}（主进程 fail-closed 推送）

  // 权限审批：主进程推送待确认条目（run_command 等）→ 聊天流渲染确认条；多条排队（并行子代理）
  useEffect(() => {
    if (!y?.onApprovalRequest) return undefined;
    return y.onApprovalRequest((p) => {
      if (!p || !p.callId) return;
      setApproval((cur) => {
        if (!cur) return p;
        approvalsRef.current.push(p);
        return cur;
      });
    });
  }, [y]);

  // 审批在另一端处理掉了：这边的卡片跟着收起（谁先点算谁的）
  useEffect(() => {
    if (!y?.onApprovalResolved) return undefined;
    const me = selfOrigin();
    return y.onApprovalResolved((p) => {
      if (!p?.callId || isOwnSync(p, me)) return;
      approvalsRef.current = approvalsRef.current.filter((a) => a?.callId !== p.callId);
      setApproval((cur) => (cur?.callId === p.callId ? (approvalsRef.current.shift() || null) : cur));
    });
  }, [y]);

  const clearApprovals = useCallback(() => {
    setApproval(null);
    approvalsRef.current = [];
  }, []);

  // 审批条上显示「来自会话：{名称}」——用 Super-Agent 看板那份会话列表（含所有项目）查标题
  const approvalSessionTitle = findSessionTitleInProjects(
    superAgentProjects,
    approval && typeof approval === 'object' ? approval.sessionId : ''
  );

  // 回填审批决定：点击即回传主进程并收起确认条（主进程侧超时 120s 兜底拒绝）
  const decideApproval = async (decision, { saveRule = false } = {}) => {
    if (!approval || !y?.approvalDecide) return;
    const { callId, rule } = approval;
    // 「总是允许（存为规则）」：先写进 config.permissionRules（以后的会话都免审），本次按本会话总是允许放行
    if (saveRule && rule && y.permissionRulesAdd) {
      try {
        const r = await y.permissionRulesAdd('allow', rule);
        if (r?.ok) pushNotice(t('已存为长期规则：{rule}（可在设置 → 权限规则里改）', { rule }));
      } catch { /* 存规则失败不影响本次决定 */ }
    }
    // 并发子代理可能同时要审批：先弹下一个排队项，再回传决定
    const next = approvalsRef.current.shift() || null;
    setApproval(next);
    try { await y.approvalDecide(callId, decision); } catch { /* 决定回传失败由主进程超时兜底拒绝 */ }
  };

  return { approval, approvalSessionTitle, decideApproval, clearApprovals };
}
