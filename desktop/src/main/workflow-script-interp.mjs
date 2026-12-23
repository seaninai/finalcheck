// 脚本 DSL 的纯函数：${...} 文本插值与 when/until 条件判定。
//
// 零状态叶子模块：整块由 workflow-script.mjs 第 1096–1137 行搬出。
// 依赖只有两处：consts 的 VAR_RE / NODE_ID_RE / isObj，以及 workflow-outputs 的
// withFullOutputHint（正文截断时下沉「完整输出」路径）。
// 注意：本文件**不得** import './workflow.mjs'（workflow.mjs ↔ workflow-script.mjs
// 已有依赖环，新模块不能再把环织进来）；workflow-outputs.mjs 只依赖 transcripts.mjs
// 与 node 内置模块，不 import workflow-script.mjs，因此这里不会形成新环。
import { isObj, NODE_ID_RE, VAR_RE } from './workflow-script-consts.mjs';
import { withFullOutputHint } from './workflow-outputs.mjs';

/**
 * 只做两种字符串插值：
 *  - ${name}：当前 fanout / loop / recurse 变量（vars[name]）
 *  - ${nodeId.content}：已执行节点的正文（失败节点给 [失败] 文本）
 * 其他语法原样保留；只替换一遍，替换出来的内容不会再次插值。
 */
export function interpolateScriptText(template, vars = {}, results = new Map()) {
  const input = String(template ?? '');
  return input.replace(/\$\{([^{}]+)\}/g, (raw, expr) => {
    const name = String(expr).trim();
    if (VAR_RE.test(name) && Object.prototype.hasOwnProperty.call(vars, name)) {
      return String(vars[name]);
    }
    const contentMatch = name.match(/^([A-Za-z0-9_.#-]{1,96})\.content$/);
    if (contentMatch && NODE_ID_RE.test(contentMatch[1])) {
      const found = results instanceof Map ? results.get(contentMatch[1]) : results?.[contentMatch[1]];
      if (found) {
        const body = found.ok ? String(found.content || '') : `[失败] ${found.error || '无结果'}`;
        // 正文被截断时下沉「完整输出」路径，子代理可以用 read_file 读全文
        return withFullOutputHint(body, found.fullOutputPath || null);
      }
    }
    return raw;
  });
}

/**
 * 条件判定：contains / equals / notEmpty 全部满足才算命中（AND）。
 * @returns {boolean}
 */
export function matchScriptCondition(when, target) {
  const content = String(target?.content ?? '');
  const test = when && isObj(when.test) ? when.test : {};
  let ok = true;
  if (test.contains !== undefined) ok = ok && content.includes(String(test.contains));
  if (test.equals !== undefined) ok = ok && content.trim() === String(test.equals).trim();
  if (test.notEmpty !== undefined) {
    const nonEmpty = content.trim().length > 0;
    ok = ok && (test.notEmpty ? nonEmpty : !nonEmpty);
  }
  return ok;
}
