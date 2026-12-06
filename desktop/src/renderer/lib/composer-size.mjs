// 输入框（textarea）的高度策略。
//
// 问题（0.36.4 用户实测）：在会话 A 打了几行没发，切到会话 B 发一条，再切回 A——
// 草稿文字回来了，输入框却被压回一行高，多行字挤在框里滚动。
// 以前高度只在 onChange（敲键盘）时重算；恢复草稿、回填旧消息、取回排队消息都是程序改值，
// 不敲键盘，就没人重算。窗口变窄、折行变多时同样没人管。
//
// 原则：**高度只跟「现在的内容和宽度」走，不跟「谁改的值」走**。
// 值一变（Composer 的 layout effect）调 refitComposerValue，宽度一变（Composer 的 ResizeObserver）调 refitComposerWidth。
//
// 要读 DOM 才能量高度，所以不是纯函数；逻辑都收在这一个文件里，单测用假元素覆盖。

/** 输入框最多长到多高（像素），再长就在框里滚动 */
export const COMPOSER_MAX_HEIGHT = 160;

/** 每个输入框上一次量到的内容高度（像素）：宽度变化时靠它判断「变化之前是不是停在末尾」 */
const lastContentHeight = new WeakMap();
/** 挂载后已经量过至少一次的输入框 */
const measured = new WeakSet();

/**
 * 把输入框调到刚好装下当前内容（封顶 COMPOSER_MAX_HEIGHT）。
 * 先量后写：每次都先回到 auto 再量，内容变少了才会缩回去。
 * 返回内容是否仍然装不下（也就是框里现在可以滚动）。
 * 没渲染出来的元素（宽 0，比如祖先 display:none）量出来是 0：不动它，等它有宽度了再调。
 */
export function fitComposerHeight(el) {
  if (!el || !el.clientWidth) return false;
  el.style.height = 'auto';
  const full = el.scrollHeight;
  el.style.height = Math.min(full, COMPOSER_MAX_HEIGHT) + 'px';
  lastContentHeight.set(el, full);
  return full > COMPOSER_MAX_HEIGHT;
}

/** 光标（没有选区）停在末尾 */
const caretAtEnd = (el) => el.selectionStart === el.selectionEnd && el.selectionStart === el.value.length;

/**
 * 内容装不下时，光标停在末尾就把框滚到末尾：恢复出来的长草稿显示的是草稿的末尾，而不是开头
 * （光标位置不保存，程序改值后光标总在末尾）。只管程序改值——人正在框里打字时浏览器自己会跟着光标滚。
 * 返回有没有滚。
 */
export function keepComposerEndInView(el) {
  if (!el || el.ownerDocument.activeElement === el || !caretAtEnd(el)) return false;
  el.scrollTop = el.scrollHeight;
  return true;
}

/**
 * 值变了以后重量（Composer 的 layout effect，每次 input 变都走这里，敲键盘和程序改值一视同仁）。
 * 内容装不下时显示末尾。刚挂载那一次（比如从设置页回到工作区）输入框还没被聚焦过，光标停在开头——
 * 这时不存在「人正在里面改中间某处」，所以把光标放到末尾，再显示末尾。
 * 返回内容是否仍然装不下。
 */
export function refitComposerValue(el) {
  if (!el) return false;
  // 先记「量过」再看宽度：挂载时宽度是 0（祖先隐藏）也没关系，这一次挪光标宁可作废——
  // 不能留到用户已经在里面打字之后的某次值变化再挪（那会把人正在改中间的光标甩到末尾）。
  const first = !measured.has(el);
  measured.add(el);
  if (!el.clientWidth) return false;
  if (first && el.value) {
    try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* 个别输入类型不允许设选区 */ }
  }
  const overflowed = fitComposerHeight(el);
  if (overflowed) keepComposerEndInView(el);
  return overflowed;
}

/**
 * 宽度变了以后重量（右栏开合 / 窗口缩放 / 侧栏拖宽）。折行数一变，内容在框里的位置会整体挪动：
 * 原来停在末尾的，重量后仍停在末尾；原来翻上去看的，保持原样，不把人拽回末尾。
 *
 * 调用的时候新宽度下的折行已经排好、框里的内容已经挪过了，所以「原来在不在末尾」不能拿现在的
 * scrollHeight 判断，要拿上一次量到的内容高度（lastContentHeight）。
 */
export function refitComposerWidth(el) {
  if (!el || !el.clientWidth) return;
  const before = lastContentHeight.get(el);
  const atEnd = before != null && el.scrollTop + el.clientHeight >= before - 1;
  fitComposerHeight(el);
  if (atEnd) el.scrollTop = el.scrollHeight;
}
