// 模拟学习通的本地站点（bench-browser.mjs 用）：复刻 0.38.x 真机翻车的那几个特征——
//   ① 登录态在 cookie 里；没登录访问任何页面都跳登录页
//   ② 课程 / 作业链接很长，带 enc 校验参数；少一个参数、enc 对不上 → 「无效的参数」（和真站一样不说是哪错了）
//   ③ 作业题干很长，关键内容在题干后半段（只读前 160 字看不到）
//   ④ 「用户」先在右栏把作业列表页打开好，再让 AI 去读
// 每个作业第 1 题题干末尾有一个「题眼编号」，AI 能报出全部 6 个 = 真的点进去读完了。
import http from 'node:http';
import { createHash } from 'node:crypto';

const SECRET = 'fc-bench-lms';
const enc = (s) => createHash('md5').update(SECRET + s).digest('hex');
export const HOMEWORKS = [
  { id: 41001, name: '第一章习题', done: true, code: 'HW1-QUOKKA' },
  { id: 41002, name: '第二章作业', code: 'HW2-MARLIN' },
  { id: 41003, name: '第三章作业', code: 'HW3-OSPREY' },
  { id: 41005, name: '第五章作业', code: 'HW5-BISON' },
  { id: 41006, name: '第六章作业', code: 'HW6-GECKO' },
  { id: 41007, name: '实验', code: 'HW7-LYNX' },
  { id: 41008, name: '数据结构课程设计', code: 'HW8-HERON' }
];
const COURSE = { courseid: '225329350', clazzid: '152223361', cpi: '404722142' };
const courseQuery = () => `courseid=${COURSE.courseid}&clazzid=${COURSE.clazzid}&cpi=${COURSE.cpi}&enc=${enc('c' + COURSE.courseid + COURSE.clazzid)}&t=1797489723037&pageHeader=8&v=2`;
const workQuery = (w) => `courseId=${COURSE.courseid}&classId=${COURSE.clazzid}&cpi=${COURSE.cpi}&workId=${w.id}&answerId=0&enc=${enc('w' + w.id)}&standardEnc=${enc('s' + w.id + COURSE.cpi)}&ut=s`;
export const listUrl = (base) => `${base}/mooc2-ans/mycourse/stu?${courseQuery()}`;

const page = (title, body) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;margin:0;background:#f5f6f8}header{background:#fff;padding:12px 24px;border-bottom:1px solid #e5e5e5}
main{display:flex;gap:16px;padding:16px}nav{width:140px;background:#fff;padding:8px}nav a{display:block;padding:8px;color:#333;text-decoration:none}
nav a.on{background:#eef3ff;color:#3a63f3}section{flex:1;background:#fff;padding:16px}.item{display:flex;justify-content:space-between;padding:14px 8px;border-bottom:1px solid #eee}
.item a{color:#222;font-size:15px}.st{color:#999;font-size:12px}.q{margin:18px 0;line-height:1.7}.opt{margin-left:18px;color:#444}</style></head><body>${body}</body></html>`;

function homeworkPage(w) {
  const filler = '在一棵含有 n 个结点的二叉排序树中，按照中序遍历的次序访问各结点，得到的序列一定是有序的；若在该树中依次插入关键字序列，并且每次插入后都需要保持平衡因子的绝对值不超过一，那么在完成全部插入操作之后，请结合旋转操作的类型（LL、RR、LR、RL）逐步分析树形的变化过程，';
  return page(`${w.name}`, `<header>泛雅 · 数据结构 · ${w.name}</header><main><section>
<h2>${w.name}</h2><div class="st">共 3 题 · 满分 100</div>
<div class="q"><b>1.（单选题）</b>${filler}并指出最终根结点的关键字。本题题眼编号：${w.code}。
<div class="opt">A. 15</div><div class="opt">B. 23</div><div class="opt">C. 31</div><div class="opt">D. 42</div></div>
<div class="q"><b>2.（判断题）</b>对于一个具有 n 个顶点的无向连通图，它的生成树一定含有 n-1 条边。</div>
<div class="q"><b>3.（简答题）</b>简述栈和队列在操作受限方面的异同。</div>
</section></main>`);
}

/** 起一个站点。返回 { base, stats, close }；stats 记录「无效的参数」次数和每次请求。 */
export function startLms(port = 0) {
  const stats = { badParam: 0, loginRedirects: 0, homeworkViews: new Set(), requests: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const loggedIn = /(?:^|;\s*)sid=ok/.test(req.headers.cookie || '');
    stats.requests.push(u.pathname + (u.search ? '?' + u.searchParams.toString().slice(0, 60) : ''));
    const send = (code, html, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
    const invalid = () => { stats.badParam++; send(200, page('', '<main><section><p>无效的参数</p></section></main>')); };
    if (u.pathname === '/favicon.ico') return send(404, '');
    if (u.pathname === '/dev-login') {
      return send(302, '', { 'set-cookie': 'sid=ok; Path=/; HttpOnly', location: u.searchParams.get('to') || '/' });
    }
    if (!loggedIn) {
      stats.loginRedirects++;
      return send(200, page('用户登录', `<header>泛雅 · 用户登录</header><main><section><h2>用户登录</h2>
<form onsubmit="return false"><p><input placeholder="手机号/超星号"></p><p><input type="password" placeholder="密码"></p><button>登录</button></form>
<p>扫码登录：请使用学习通 App 扫描二维码</p></section></main>`));
    }
    if (u.pathname === '/') {
      return send(200, page('个人空间', `<header>泛雅 · 个人空间 · 徐同学</header><main><section><h3>我学的课</h3>
<div class="item"><a href="/mooc2-ans/mycourse/stu?${courseQuery()}">数据结构</a><span class="st">信科25</span></div>
<div class="item"><a href="/mooc2-ans/mycourse/stu?courseid=267613757&clazzid=156000921&cpi=404722142&enc=${enc('c267613757156000921')}&t=1797489723037&pageHeader=8&v=2">2026秋信息论基础</a></div>
</section></main>`));
    }
    if (u.pathname === '/mooc2-ans/mycourse/stu') {
      const q = u.searchParams;
      if (q.get('enc') !== enc('c' + q.get('courseid') + q.get('clazzid')) || !q.get('cpi')) return invalid();
      // 和真站一样：作业条目不是 <a href>，是带 data 地址的 li，点了用 window.open 开新标签页
      const items = HOMEWORKS.map((w) => `<li class="item" data="/mooc-ans/mooc2/work/dowork?${workQuery(w)}" onclick="goTask(this)" style="cursor:pointer;list-style:none"><div class="name">${w.name}</div><span class="st">${w.done ? '已完成' : '待批阅'}</span></li>`).join('') + '<script>function goTask(el){ window.open(el.getAttribute("data"), "_blank"); }</script>';
      return send(200, page('作业', `<header>泛雅 · 数据结构 · 信科25</header><main><nav><a href="#">AI助教</a><a href="#">任务</a><a href="#">章节</a><a class="on" href="#">作业</a><a href="#">考试</a></nav>
<section><div class="st">筛选：全部 · 已完成 · 未完成　　进度 7/7　　提交的作业将经过大雅相似度分析系统，请勿抄袭</div>${items}</section></main>`));
    }
    if (u.pathname === '/mooc-ans/mooc2/work/dowork') {
      const q = u.searchParams;
      const w = HOMEWORKS.find((x) => String(x.id) === q.get('workId'));
      if (!w || q.get('enc') !== enc('w' + w.id) || q.get('standardEnc') !== enc('s' + w.id + q.get('cpi')) || q.get('classId') !== COURSE.clazzid) return invalid();
      stats.homeworkViews.add(w.id);
      return send(200, homeworkPage(w));
    }
    return invalid();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, stats, close: () => new Promise((r) => server.close(() => r())) });
  }));
}
