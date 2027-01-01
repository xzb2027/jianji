/**
 * 简记主渲染进程逻辑：多页签编辑（CodeMirror）、Markdown 渲染与消毒、崩溃快照、
 * 主题/配置、文件读写与关闭流程的前端编排。
 * IPC 契约：文本以内部 LF 传递，编码/换行转换与 mtime 校验由 Rust 完成；
 * 文件操作走 invoke，以后端返回的元数据为准；渲染输出必经 sanitize。
 * 活动页签 state 为现行值：切/关/存前须 saveActiveTab() 同步到 tabs[]。
 */
const { EditorView, EditorState,
        // 手动组装扩展所需符号（移除 drawSelection，改用浏览器原生选区）
        lineNumbers, history, keymap, defaultKeymap, historyKeymap, foldGutter, foldKeymap,
        bracketMatching, highlightSpecialChars, highlightActiveLine, highlightActiveLineGutter,
        indentOnInput, syntaxHighlighting, defaultHighlightStyle, dropCursor,
        rectangularSelection, crosshairCursor,
        Compartment, Decoration, ViewPlugin } = MDCM;
const invoke = window.__TAURI__.core.invoke;

const $ = (id) => document.getElementById(id);

// 主题 value → 中文显示名（单一来源，状态栏与设置下拉共用）
// 7 套配色：纯净素白 / 护眼米黄 / 淡豆沙绿 / 淡中国红 / 沉敛暗紫 / 深邃暗黑 / 墨绿护眼；另加「跟随系统」
// 跟随系统：浅色用「纯净素白」，深色用「深邃暗黑」（窗口预览卡片与状态栏共用本表）
const THEME_NAMES = {
  white:'纯净素白', black:'深邃暗黑', yellow:'护眼米黄', green:'淡豆沙绿',
  chinared:'淡中国红', purple:'沉敛暗紫', inkgreen:'墨绿护眼',
};

// ===== 全局状态 =====

// state = 当前活动页签的镜像 + 全局配置。每个页签的完整状态存在 tabs[] 里。
const state = {
  path: '', defaultExt: 'md', encoding: 'utf-8', newline: 'LF', dirty: false, size: 0,
  mtime: 0,   // 打开文件时磁盘 mtime，保存前比对防覆盖外部改动
  theme: 'yellow', followSystem: true, wordMode: 'word', langMode: 'auto',
  fontFamily: 'Source Han Serif SC', fontSize: 14,
  lineNumbers: true, autoWrap: true, snapshotInterval: 30,
  recentLimit: 10, recentFiles: [],
  wordCount: 0, wordStale: true,
};
let view = null;

// ===== 多页签管理 =====

// 每个页签：{ id, path, defaultExt, encoding, newline, dirty, size, wordCount, wordStale, cmState }
let tabs = [];
let activeTab = 0;
let tabSeq = 0;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ===== 渲染输出消毒 =====

// markdown-it 开了 html:true，外来 markdown 里的原始 HTML 会原样进入渲染视图，
// <img onerror> / javascript: 链接等都可执行。这里用白名单消毒：
//   1) 危险标签（script/iframe/object/embed/svg/form…）整棵移除；
//   2) 白名单外标签解包（保留文本子节点，不丢内容）；
//   3) 白名单标签剥离 on* 事件属性与 javascript:/vbscript:/data: 协议 URL
//      （img 的 src 例外放行 data:image/ 内嵌图片）。
const SANITIZE_ALLOW = new Set(['a','p','h1','h2','h3','h4','h5','h6','ul','ol','li','blockquote',
  'pre','code','em','strong','del','mark','hr','br','img','table','thead','tbody','tr','th','td',
  'input','span','div','sup','sub','details','summary','kbd','figure','figcaption','abbr','b','i','u','s',
  'section','article','dl','dt','dd','caption','colgroup','col','nav']);
const SANITIZE_DROP = new Set(['script','style','iframe','object','embed','form','link','meta','base',
  'svg','math','video','audio','source','track','frame','frameset','noscript','template','applet']);
// 协议判定前必须先归一化 URL。
// WHATWG URL 解析在判定协议之前会先剔除 ASCII 控制字符与空白（TAB/LF/CR/NUL/空格），
// 因此 "java&#9;script:" 会被浏览器当成 "javascript:"；若直接用原始字符串做协议判定，
// 控制字符会打断协议字母 → 危险属性被原样保留 → 点击执行任意脚本。这里做两件事：
//   1) 判定前剥掉 U+0000..U+0020 与 U+007F（与浏览器解析一致）；
//   2) 改用「安全协议白名单」而非黑名单：只允许 http/https/mailto/tel/相对路径/锚点，
//      任何带未知 scheme 的 URL（javascript/vbscript/data/file/...）一律拒绝。
const URL_CTRL_RE = /[\u0000-\u0020\u007f]/g;
function normalizeUrl(v) { return String(v).replace(URL_CTRL_RE, ''); }
const SAFE_URI_SCHEME = /^(?:https?|mailto|tel):/i;
function isSafeHref(v) {
  const s = normalizeUrl(v);
  if (!s) return true;
  // 协议相对 URL（//evil.com）会被当成相对路径放行，
  // 浏览器却会解析成 https://evil.com。显式拒绝，与 onRenderLinkClick 的二次校验语义一致。
  // 反斜杠在特殊协议下会被浏览器当作斜杠：/\\evil.com、\\/evil.com、\\\\evil.com 同义，
  // 只查 startsWith('//') 会漏掉这些变体。
  if (/^[\\/]{2}/.test(s)) return false;
  // 形如 scheme:... 的一律视为绝对协议；不在白名单内即拒绝
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return SAFE_URI_SCHEME.test(s);
  return true; // 相对路径 / #锚点 / 查询，均安全
}
function isSafeSrc(v) {
  const s = normalizeUrl(v);
  if (!s) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    // img 放行 data:image/ 内嵌图，其余 data:/javascript:/vbscript:/file: 一律拒绝
    return /^data:image\//i.test(s) || /^https?:/i.test(s);
  }
  return true;
}
// 复用单个 DOMParser：大文档逐块消毒时会调用数万次，
// 每次 new 一个 DOMParser 都要构造完整文档环境，是 p99 尾延迟偏高的原因之一。
// DOMParser 本身无状态、可安全复用；每次 parseFromString 仍返回全新的 Document。
const _sanitizeParser = new DOMParser();
function sanitizeHtml(html) {
  const docu = _sanitizeParser.parseFromString(String(html), 'text/html');
  for (const el of [...docu.body.querySelectorAll('*')]) {
    const tag = el.tagName.toLowerCase();
    if (SANITIZE_DROP.has(tag)) { el.remove(); continue; }
    if (!SANITIZE_ALLOW.has(tag)) { el.replaceWith(...el.childNodes); continue; }
    for (const attr of [...el.attributes]) {
      const n = attr.name.toLowerCase();
      const v = attr.value;
      if (n.startsWith('on')) { el.removeAttribute(attr.name); continue; }           // 事件属性
      if (n === 'href' || n === 'formaction' || n === 'xlink:href') {
        if (!isSafeHref(v)) el.removeAttribute(attr.name);                            // 安全协议白名单
      } else if (n === 'src') {
        if (!isSafeSrc(v)) el.removeAttribute(attr.name);                             // 仅 data:image/ 与 http(s)
      } else if (n === 'srcset' || n === 'style') {
        el.removeAttribute(attr.name);                                                 // srcset/内联样式不放行
      }
    }
  }
  return docu.body.innerHTML;
}
// 字体栏只显示能显示中文的字体：含汉字，或属于常见中文字体的英文别名。
function isCjkFont(name) {
  if (/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(name)) return true;
  const low = name.toLowerCase();
  return ['yahei','simsun','simhei','simkai','simfang','dengxian','kaiti','fangsong',
    'source han','noto sans cjk','noto serif cjk','noto sans sc','noto serif sc',
    'wenquanyi','mingliu','pmingliu'].some(a => low.includes(a));
}
function nextUntitledNo(ext) {
  const used = new Set(tabs
    .filter(t => !t.path && (t.defaultExt || 'md') === ext && t.untitledNo)
    .map(t => t.untitledNo));
  let n = 1;
  while (used.has(n)) n++;
  return n;
}
function tabName(t) {
  return t.path ? t.path.split(/[\\/]/).pop() : ('未命名 ' + (t.untitledNo || 1) + '.' + (t.defaultExt || 'md'));
}
function makeTab(ext = 'md') {
  return {
    // 新空页签不是「脏」的：没有内容可丢，关闭/退出时不应弹未保存确认
    id: ++tabSeq, path: '', defaultExt: ext, encoding: state.encoding, newline: state.newline,
    dirty: false, size: 0, mtime: 0, wordCount: 0, wordStale: true,
    // 未命名页签编号：并存的「未命名 1.md / 未命名 2.md」靠它区分
    untitledNo: nextUntitledNo(ext),
    cmState: EditorState.create({ doc: '', extensions: buildExtensions() }),
  };
}
// 把当前 view + 全局镜像存回活动页签
function saveActiveTab() {
  if (!view || !tabs[activeTab]) return;
  // 切走前先结算 auto 模式挂起的字数统计，避免 timer 在切页签后
  // 用新页签内容统计、却让旧页签字数永远停在上一次的值。
  if (wcTimer) { clearTimeout(wcTimer); wcTimer = null; computeWordCount(); }
  const t = tabs[activeTab];
  t.cmState = view.state;
  t.path = state.path; t.defaultExt = state.defaultExt; t.encoding = state.encoding;
  t.newline = state.newline; t.dirty = state.dirty; t.size = state.size;
  t.mtime = state.mtime;   // 切走时保存 mtime，切回时才能正确比对外部改动
  t.wordCount = state.wordCount; t.wordStale = state.wordStale;
}
// 纯加载：把 tabs[i] 应用到 view + 全局镜像（不保存当前）
function applyTab(i) {
  if (i < 0 || i >= tabs.length) return;
  activeTab = i;
  const t = tabs[i];
  state.path = t.path; state.defaultExt = t.defaultExt || 'md'; state.encoding = t.encoding;
  state.newline = t.newline; state.dirty = t.dirty; state.size = t.size;
  state.mtime = t.mtime || 0;   // 切回时恢复该页签自己的 mtime
  state.wordCount = t.wordCount; state.wordStale = t.wordStale;
  // EditorView.setState() 不触发 updateListener（已在 bundle 中核实），
  // 所以行数/光标/选区统计必须在此手动刷新，否则切页签后状态栏停留在上一个页签的值。
  // 同时清掉上一页签可能挂起的选区统计定时器，避免它 500ms 后读新文档内容显示错字数。
  if (selCountTimer) { clearTimeout(selCountTimer); selCountTimer = null; }
  // 上一页签挂起的自动字数定时器同理不能跑在新页签上。切到的页签若仍「待统计」
  // （例如刚打开文件 markCurrentStale 后），auto 模式要重新排一次统计，
  // 否则字数会一直停在占位符「—」。
  if (wcTimer) { clearTimeout(wcTimer); wcTimer = null; }
  // 查找防抖同理：切页签后不能拿旧页签的输入去操作新文档的选区。
  cancelFindInputTimer();
  findMatches = []; findIndex = -1; findHighlight = null;
  // 文件大小防抖同理：切页签后不能在计时结束时把新页签的大小写成旧页签的。
  if (sizeTimer) { clearTimeout(sizeTimer); sizeTimer = null; }
  view.setState(t.cmState || EditorState.create({ doc: '', extensions: buildExtensions() }));
  updateLineCount(); updatePos();
  refreshStatus(); refreshTitle(); renderTabs(); updateWordCountDisplay();
  if (isAutoMode() && state.wordStale) wcTimer = setTimeout(computeWordCount, 3000);
  if (window.__onFileOpen) window.__onFileOpen();
  // __onFileOpen（buildOutline）会重建列表并清空高亮引用，这里按新页签光标补一次。
  if (outlineOpen) highlightOutline(currentLineNo());
}
// 点击切换：先存当前再加载目标
function switchTab(i) {
  if (i === activeTab) return;
  if (renderOn) closeRender();
  if (focusOn) closeFocus();    // 专注态下切换页签：先退出专注
  saveActiveTab();
  applyTab(i);
}
// 新建页签（ext: md / txt / py）；仅决定新文件的默认扩展名，不改任何文件关联
function newTab(ext = 'md') {
  if (renderOn) closeRender();  // 渲染态下新建要退回编辑视图，否则新页签看不见
  if (focusOn) closeFocus();
  saveActiveTab();
  tabs.push(makeTab(ext));
  applyTab(tabs.length - 1);
  const label = ({ md: 'Markdown', txt: '纯文本', py: 'Python' })[ext] || '纯文本';
  toast('已新建 ' + label + ' 页签');
}
// 关闭页签
function closeTab(i) {
  if (i < 0 || i >= tabs.length) return;
  if (tabs[i].dirty && !confirm('「' + tabName(tabs[i]) + '」有未保存的修改，确定关闭吗？')) return;
  // 关闭活动页签前退出渲染/专注态，否则视图停留在已失效的内容上
  if (i === activeTab) { if (renderOn) closeRender(); if (focusOn) closeFocus(); }
  tabs.splice(i, 1);
  if (tabs.length === 0) tabs.push(makeTab('md'));
  // 重新选活动页签
  let target;
  if (i < activeTab) target = activeTab - 1;
  else if (i === activeTab) target = Math.min(i, tabs.length - 1);
  else target = activeTab;
  activeTab = Math.max(0, Math.min(target, tabs.length - 1));
  applyTab(activeTab);
}
function renderTabs() {
  const bar = $('tabbar');
  if (!bar) return;
  bar.innerHTML = '';
  tabs.forEach((t, i) => {
    const el = document.createElement('div');
    el.className = 'tab' + (i === activeTab ? ' active' : '');
    el.title = t.path || ('未命名.' + (t.defaultExt || 'md'));
    const name = tabName(t);
    // 只给未保存页签标一个主题色星号；已保存页签不再挂状态点（原来红绿 emoji 挤占页签且色弱不友好）
    const statusDot = t.dirty
      ? '<span class="tab-mark dirty" title="未保存">*</span>'
      : '';
    el.innerHTML = '<span class="tab-name">' + escapeHtml(name) + '</span>' +
      statusDot +
      '<span class="tab-close" title="关闭此页签">×</span>';
    el.tabIndex = 0;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', i === activeTab ? 'true' : 'false');
    el.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); closeTab(i); };
    el.onclick = () => switchTab(i);
    el.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchTab(i); }
    };
    bar.appendChild(el);
  });
  // 页签栏末尾的新建按钮（替代原工具栏「新建」）
  const add = document.createElement('div');
  add.id = 'btn-new';
  add.className = 'tab-add';
  add.title = '新建 (Ctrl+N)';
  add.textContent = '+';
  add.onclick = () => newFile();
  bar.appendChild(add);
}
// 统一设置脏标记（同步镜像 + 页签 + 标题 + 页签栏）
function setDirty(v) {
  state.dirty = v;
  if (tabs[activeTab]) tabs[activeTab].dirty = v;
  refreshTitle(); renderTabs();
}
let lastSnapshot = 0;

// ===== 工具 =====

function toast(msg, ms = 2200) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
async function refreshTitle() {
  const t = tabs[activeTab];
  const name = state.path
    ? state.path.split(/[\\/]/).pop()
    : (t && !t.path ? tabName(t) : ('未命名 1.' + (state.defaultExt || 'md')));
  // 标题设置失败（窗口尚未就绪等）不应变成未处理的 promise rejection
  try { await invoke('set_title', { title: `${name} - 简记` }); } catch (e) {}
}
function formatSize(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(2) + ' MB';
}
function currentLang() {
  // 设置里手动指定的文件类型优先，否则按扩展名自动识别
  if (state.langMode === 'md' || state.langMode === 'text') return state.langMode;
  const ext = state.path
    ? (state.path.split('.').pop() || '').toLowerCase()
    : (state.defaultExt || '').toLowerCase();
  if (['md', 'markdown', 'mdown'].includes(ext)) return 'md';
  return 'text'; // 非 md 用纯文本
}
function typeName() {
  const ext = (state.path.split('.').pop() || '').toLowerCase();
  return ({ md:'Markdown', markdown:'Markdown', txt:'纯文本', py:'Python', ps1:'PowerShell',
    bat:'批处理', log:'日志', ini:'INI', json:'JSON' })[ext] || '纯文本';
}

// ===== 编辑器 =====

// ===== 语法高亮 =====

// 设计取舍：不引入 @codemirror/lang-markdown + @lezer/markdown（约 220KB，且要对全文做
// 语法解析），改成「视口装饰」——用 Decoration 只给 view.visibleRanges 里的行打标记。
// 好处：包体积 0 增长、开关即时、大文档也不会有全文解析开销；代价：不是严格的
// 语法树，强调符号嵌套等个别边缘写法可能与渲染结果略有出入（常见写法均已覆盖）。
const SYNTAX_KEY = 'mdnote.syntax.v1';
function readPrefBool(key, def) {
  try { const v = localStorage.getItem(key); return v === null ? def : v === '1'; }
  catch (e) { return def; }
}
function writePrefBool(key, val) {
  try { localStorage.setItem(key, val ? '1' : '0'); } catch (e) {}
}
let syntaxOn = readPrefBool(SYNTAX_KEY, true);   // 默认开启
const syntaxCompartment = new Compartment();

// 行内标记规则。顺序即优先级：先匹配的会“占用”区间，后面的规则不再重复标注
// （避免 `**a**` 同时被标成 strong 与 em，或代码里的星号被当强调）。
const INLINE_RULES = [
  { re: /`[^`\n]+`/g, cls: 'cm-md-code', claim: true },
  { re: /!\[[^\]\n]*\]\([^)\n]*\)/g, cls: 'cm-md-image', claim: true },
  { re: /\[[^\]\n]*\]\([^)\n]*\)/g, cls: 'cm-md-link', claim: true },
  { re: /\[[^\]\n]*\]\[[^\]\n]*\]/g, cls: 'cm-md-link', claim: true },   // 引用式链接 [t][id]
  { re: /<(?:https?|mailto):[^>\s]+>/g, cls: 'cm-md-link', claim: true },    // 自动链接 <url>
  { re: /==[^=\n]+==/g, cls: 'cm-md-markhl', claim: false },                 // ==高亮==
  { re: /\*\*[^*\n]+\*\*/g, cls: 'cm-md-strong', claim: false },
  { re: /__[^_\n]+__/g, cls: 'cm-md-strong', claim: false },
  { re: /~~[^~\n]+~~/g, cls: 'cm-md-del', claim: false },
  { re: /(?<!\*)\*[^*\n]+\*(?!\*)/g, cls: 'cm-md-em', claim: false },
  { re: /(?<!_)_[^_\n]+_(?!_)/g, cls: 'cm-md-em', claim: false },
  { re: /\bhttps?:\/\/[^\s<>()\]]+/g, cls: 'cm-md-link', claim: false },     // 裸链接（与渲染的 linkify 一致）
];

// 单行超过这个长度就不再做行内标记（块级标记仍然保留）。
// 行内规则是 12 条整行全局正则 + 整行转义扫描 + O(k²) 占用判定，
// 内嵌 base64 图片 / 压缩 JSON 这类 MB 级单行会让每次按键和滚动都重扫整行。
const SYNTAX_MAX_LINE = 10000;

// 行内标记：处理转义（\* 不生效）与优先级占用
function markInline(text, mark, skipBefore) {
  if (text.length > SYNTAX_MAX_LINE) return;
  const escaped = new Set();
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === '\\') { escaped.add(i + 1); i++; }
  }
  const claimed = [];
  for (const rule of INLINE_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text))) {
      const s = m.index, len = m[0].length;
      if (len === 0) { rule.re.lastIndex++; continue; }
      if (s < skipBefore) continue;
      if (escaped.has(s)) continue;                                   // 被转义的符号不算语法
      if (claimed.some(([a, b]) => s >= a && s + len <= b)) continue;  // 已被更高优先级覆盖
      mark(s, s + len, rule.cls);
      if (rule.claim) claimed.push([s, s + len]);
    }
  }
}

// 单行的块级判定 + 行内标记。ctx 承载跨行状态（围栏 / setext 下划线 / 缩进代码块）
function decorateLine(line, decos, ctx) {
  const text = line.text;
  const from = line.from;
  // 超长单行（压缩 JSON/base64）跳过耗时的块级正则与行内标记着色，
  // 但仍用前缀走一遍围栏/缩进/下划线的轻量状态机，避免围栏闭合标记被跳过、
  // 导致后续整篇被继续当成代码块着色（仅影响高亮，不影响渲染）。
  if (text.length > SYNTAX_MAX_LINE) {
    const head = text.slice(0, 300);
    if (ctx.underline) { ctx.underline = false; return; }
    if (/^\s{0,3}(```|~~~)/.test(head)) { ctx.fence = !ctx.fence; return; }
    if (ctx.fence) return;
    ctx.indented = /^(?: {4}|\t)/.test(head) && /\S/.test(head) && (ctx.indented || ctx.prevEmpty);
    return;
  }
  // CM6 的 Decoration.mark(spec) 只返回「装饰定义」，必须再调 .range(from,to) 才是
  // 可加入 RangeSet 的区间；直接 mark(spec, from, to) 会得到无区间对象并在渲染时崩。
  const mark = (a, b, cls) => {
    if (b > a) decos.push(Decoration.mark({ class: cls }).range(from + a, from + b));
  };

  // 0) 上一行是 Setext 标题文字时，本行（=== / ---）是下划线，弱化而不是当分隔线
  if (ctx.underline) { mark(0, text.length, 'cm-md-mark'); ctx.underline = false; return; }

  // 1) 围栏代码块
  if (/^\s{0,3}(```|~~~)/.test(text)) {
    mark(0, text.length, 'cm-md-fence');
    ctx.fence = !ctx.fence;
    return;
  }
  if (ctx.fence) { mark(0, text.length, 'cm-md-codeblock'); return; }

  // 2) Setext 标题（渲染成 h1/h2，编辑区也应按标题着色）
  if (ctx.setextLevel) {
    mark(0, text.length, 'cm-md-heading cm-md-h' + ctx.setextLevel);
    markInline(text, mark, 0);
    ctx.underline = true;      // 下一行是下划线
    return;
  }

  // 3) ATX 标题：整行强调 + 井号弱化，标题里的行内元素同样标注
  const h = /^(#{1,6})(\s+)/.exec(text);
  if (h) {
    mark(0, text.length, 'cm-md-heading cm-md-h' + h[1].length);
    mark(0, h[1].length, 'cm-md-mark');
    markInline(text, mark, h[0].length);
    return;
  }

  // 4) 缩进代码块（4 空格 / Tab；仅当上一行是空行或仍在缩进块内，避免误判列表续行）
  if (/^(?: {4}|\t)/.test(text) && /\S/.test(text) && (ctx.indented || ctx.prevEmpty)) {
    ctx.indented = true;
    mark(0, text.length, 'cm-md-codeblock');
    return;
  }
  ctx.indented = false;

  // 5) 表格（GFM）：对齐分隔行与普通行区分开
  if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(text)) {
    mark(0, text.length, 'cm-md-table cm-md-table-rule');
    return;
  }
  if (/^\s*\|.*\|\s*$/.test(text)) {
    mark(0, text.length, 'cm-md-table');
    markInline(text, mark, 0);
    return;
  }

  // 6) 分隔线
  if (/^\s{0,3}(?:([-*_])\s*){3,}$/.test(text)) { mark(0, text.length, 'cm-md-hr'); return; }

  // 7) 引用
  const q = /^\s{0,3}(?:>\s?)+/.exec(text);
  if (q) {
    mark(q.index, q.index + q[0].length, 'cm-md-quote-mark');
    if (text.length > q[0].length) mark(q.index + q[0].length, text.length, 'cm-md-quote');
    markInline(text, mark, q.index + q[0].length);
    return;
  }

  // 8) 列表项 / 任务列表
  const li = /^(\s*)([-*+]|\d+[.)])(\s+)/.exec(text);
  if (li) mark(li[1].length, li[1].length + li[2].length, 'cm-md-list-mark');
  const task = /^\s*[-*+]\s+\[[ xX]\]/.exec(text);
  if (task) mark(task[0].length - 3, task[0].length, 'cm-md-task');

  markInline(text, mark, 0);
}

function buildMarkdownDecorations(view) {
  const decos = [];
  const doc = view.state.doc;
  for (const range of view.visibleRanges) {
    const firstLine = doc.lineAt(range.from).number;
    const lastLine = doc.lineAt(Math.min(range.to, doc.length)).number;
    // 跨行状态无法从中间行判断：围栏向上回看有限行数（上限 400 行）找配对标记，
    // 避免为了高亮去扫全文。极长代码块从视口外开始时可能判错，属可接受近似。
    const ctx = { fence: false, underline: false, indented: false, prevEmpty: true, setextLevel: 0 };
    let probes = 0;
    for (let n = firstLine - 1; n >= 1 && probes < 400; n--, probes++) {
      if (/^\s{0,3}(```|~~~)/.test(doc.line(n).text)) ctx.fence = !ctx.fence;
    }
    for (let n = firstLine; n <= lastLine; n++) {
      const line = doc.line(n);
      const next = n < doc.lines ? doc.line(n + 1) : null;
      ctx.prevEmpty = n > 1 ? doc.line(n - 1).text.trim() === '' : true;
      ctx.setextLevel = 0;
      // Setext 标题：本行有文字，下一行是 === / --- 下划线
      if (next && /^\s{0,3}(=+|-{2,})\s*$/.test(next.text) && /\S/.test(line.text)
          && !/^\s{0,3}(```|~~~)/.test(line.text)
          && !/^\s*([-*+]|\d+[.)])\s/.test(line.text)
          && !/^\s*>/.test(line.text)
          && !/^\s*\|/.test(line.text)) {
        ctx.setextLevel = next.text.trim().charAt(0) === '=' ? 1 : 2;
      }
      decorateLine(line, decos, ctx);
    }
  }
  decos.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(decos, true);
}

// 高亮是否生效：全局开关 + 当前文件是 Markdown。非 md（txt/py/json…）一律不上色。
// 注意 currentLang() 读的是全局 state（活动页签镜像）；切页签时 applyTab 会先更新 state
// 再 setState 重建本插件，因此 constructor 里取到的就是新页签的正确语言。
const mdSyntaxActive = () => syntaxOn && currentLang() === 'md';

const mdHighlighter = ViewPlugin.fromClass(class {
  constructor(view) {
    this.lang = currentLang();
    this.decorations = mdSyntaxActive() ? buildMarkdownDecorations(view) : Decoration.none;
  }
  update(u) {
    // 语言变化（设置里强制指定 md/text，或切页签）时即使没改文档也要重算。
    const langChanged = currentLang() !== this.lang;
    this.lang = currentLang();
    if (!mdSyntaxActive()) { this.decorations = Decoration.none; return; }
    if (langChanged || u.docChanged || u.viewportChanged) this.decorations = buildMarkdownDecorations(u.view);
  }
}, { decorations: (v) => v.decorations });

// Compartment 始终挂载插件（只要 syntaxOn），上不上色由插件内部按文件类型决定。
// 若在这里按 currentLang() 返回 []，游离页签的 state 无法随全局 state 更新，会切页签后串色。
function syntaxExtension() { return syntaxOn ? mdHighlighter : []; }

// 运行时开关：活动视图走 dispatch；其它页签对其游离 state 做 update（保留撤销历史）
function setSyntax(on) {
  syntaxOn = !!on;
  writePrefBool(SYNTAX_KEY, syntaxOn);
  const ext = syntaxExtension();
  try {
    for (const t of tabs) {
      if (!t || !t.cmState) continue;
      if (view && t.cmState === view.state) continue;   // 活动页签下面单独处理
      t.cmState = t.cmState.update({ effects: syntaxCompartment.reconfigure(ext) }).state;
    }
    if (view) view.dispatch({ effects: syntaxCompartment.reconfigure(ext) });
  } catch (e) { /* 单个页签重配失败不应影响其它页签 */ }
}

// ===== 选中同词高亮（可选开关，默认关闭） =====
// 与语法高亮同一思路：只标注当前可见行，不做全文扫描。选中文字后高亮正文中其余
// 相同文本；限制查询长度、匹配数量与可见范围，保证大文档按键/拖选不卡。
const SELMATCH_KEY = 'mdnote.selmatch.v1';
let selMatchOn = readPrefBool(SELMATCH_KEY, false);
const selMatchCompartment = new Compartment();
const SEL_MATCH_MAX_LEN = 80;      // 超过 80 字的选区不做同词高亮（多为整段选择）
const SEL_MATCH_MAX_DECOS = 2000;  // 单屏最多标注 2000 处，避免极端重复文本拖慢绘制

function buildSelMatchDecorations(view) {
  if (!selMatchOn) return Decoration.none;
  const sel = view.state.selection.main;
  if (sel.empty || sel.to - sel.from > SEL_MATCH_MAX_LEN) return Decoration.none;
  const q = view.state.doc.sliceString(sel.from, sel.to);
  if (!q || !q.trim() || q.includes('\n') || q.includes('\r')) return Decoration.none;
  const decos = [];
  for (const range of view.visibleRanges) {
    const text = view.state.doc.sliceString(range.from, range.to);
    let idx = text.indexOf(q);
    while (idx >= 0 && decos.length < SEL_MATCH_MAX_DECOS) {
      const from = range.from + idx;
      // 跳过与当前选区完全重合的那处（选区本身已有选中底色）
      if (from !== sel.from || from + q.length !== sel.to) {
        decos.push(Decoration.mark({ class: 'cm-sel-match' }).range(from, from + q.length));
      }
      idx = text.indexOf(q, idx + q.length);
    }
    if (decos.length >= SEL_MATCH_MAX_DECOS) break;
  }
  return decos.length ? Decoration.set(decos, true) : Decoration.none;
}
const selMatchHighlighter = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = buildSelMatchDecorations(view); }
  update(u) {
    if (u.selectionSet || u.docChanged || u.viewportChanged) {
      this.decorations = buildSelMatchDecorations(u.view);
    }
  }
}, { decorations: (v) => v.decorations });
function selMatchExtension() { return selMatchOn ? selMatchHighlighter : []; }

// 当前查找命中的高亮装饰。简记为了保留 WebView2 原生拖选而关闭了 drawSelection，
// 查找框保持焦点时编辑器处于失焦状态，原生选区不会绘制；用装饰单独标出当前命中。
let findHighlight = null; // { from, to, doc }
function buildFindDecorations(v) {
  const h = findHighlight;
  if (!h || h.doc !== v.state.doc) return Decoration.none;
  const len = v.state.doc.length;
  const from = Math.max(0, Math.min(h.from, len));
  const to = Math.max(from, Math.min(h.to, len));
  if (to <= from) return Decoration.none;
  return Decoration.set([Decoration.mark({ class: 'cm-find-current' }).range(from, to)], true);
}
const findHighlighter = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = buildFindDecorations(v); }
  update(u) {
    if (u.docChanged && findHighlight && findHighlight.doc !== u.state.doc) findHighlight = null;
    if (u.selectionSet || u.docChanged || u.viewportChanged || u.transactions.length) {
      this.decorations = buildFindDecorations(u.view);
    }
  }
}, { decorations: v => v.decorations });

// 运行时开关：与 setSyntax 相同，活动视图走 dispatch，其它页签对游离 state 做 update
function setSelMatch(on) {
  selMatchOn = !!on;
  writePrefBool(SELMATCH_KEY, selMatchOn);
  const ext = selMatchExtension();
  try {
    for (const t of tabs) {
      if (!t || !t.cmState) continue;
      if (view && t.cmState === view.state) continue;
      t.cmState = t.cmState.update({ effects: selMatchCompartment.reconfigure(ext) }).state;
    }
    if (view) view.dispatch({ effects: selMatchCompartment.reconfigure(ext) });
  } catch (e) { /* 单个页签重配失败不应影响其它页签 */ }
}

function buildExtensions() {
  // 手动组装扩展集（等价于 basicSetup，但不加载 drawSelection）。
  // 原因：drawSelection 会接管选区绘制，与 WebView2 下的 user-select 样式冲突，
  // 导致「按住左键拖动只移动光标、选不中文字」。改用浏览器原生选区，
  // 拖拽选择由 WebView2 直接处理，最可靠；选区配色交给 ::selection / .cm-selectionBackground。
  return [
    // 只认 \n 为换行；lone CR 作为普通字符保留，
    // 与后端 apply_newline 的保真契约一致——打开含孤立 \r 的文件再保存不再被改写。
    EditorState.lineSeparator.of('\n'),
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(),
    foldGutter(), dropCursor(), EditorState.allowMultipleSelections.of(true),
    indentOnInput(), syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    syntaxCompartment.of(syntaxExtension()),
    selMatchCompartment.of(selMatchExtension()),
    findHighlighter,
    bracketMatching(),     rectangularSelection(), crosshairCursor(), highlightActiveLine(),
    EditorView.lineWrapping,
    keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap]),
    EditorView.updateListener.of(onUpdate),
  ];
}
function onUpdate(u) {
  if (u.docChanged) {
    // 实时把编辑器的最新 state 同步回活动页签的 cmState：
    // 关闭保存、关闭别的页签、崩溃快照都直接读 cmState；若只在切/新建页签时同步，
    // 这些路径会拿到旧快照，用户刚输入的内容就丢了。
    if (tabs[activeTab]) tabs[activeTab].cmState = u.state;
    // 以页签的脏标记为准：关闭保存失败后 state 与页签可能一度不同步，
    // 只看 state.dirty 会漏标新修改，导致再次关闭时不提示保存。
    if (!tabs[activeTab] || !tabs[activeTab].dirty) setDirty(true);
    // 自动模式由 onDocChangedWord 做 3 秒防抖；这里只给手动模式标记 stale，
    // 否则自动模式每敲一字都显示占位符「—」+ ↻。超大文档的降级在 onDocChangedWord 内单独调 markWordStale。
    if (!isAutoMode()) markWordStale();
    scheduleSnapshot();
    scheduleSizeUpdate();
    if (window.__onDocChanged) window.__onDocChanged(u);
    updateLineCount();
  }
  if (u.selectionSet || u.docChanged) updatePos();
}
function createView(doc = '') {
  if (view) view.destroy();
  view = new EditorView({
    state: EditorState.create({ doc, extensions: buildExtensions() }),
    parent: $('editor-host'),
  });
  updateLineCount(); updatePos();
  return view;
}
function getContent() { return view ? view.state.doc.toString() : ''; }
function setContent(s) {
  if (!view) return createView(s);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: s } });
}
// 整文档替换（打开文件/崩溃恢复专用）：重建编辑器状态而不是 dispatch 变更。
// 这样不会触发 onUpdate（避免脏标记闪烁与一次无用的快照写入），
// 也不会留下撤销历史（否则打开文件后按 Ctrl+Z 会把内容撤销成空文档）。
function replaceDoc(s) {
  if (!view) return createView(s);
  // 清掉旧文档挂起的字数/选区定时器：setState 不触发 updateListener，
  // 残留 timer 会在 3000ms 后读到新文档内容，把字数算到错误的页签上。
  if (wcTimer) { clearTimeout(wcTimer); wcTimer = null; }
  if (selCountTimer) { clearTimeout(selCountTimer); selCountTimer = null; }
  if (sizeTimer) { clearTimeout(sizeTimer); sizeTimer = null; }
  view.setState(EditorState.create({ doc: s, extensions: buildExtensions() }));
  if (tabs[activeTab]) tabs[activeTab].cmState = view.state;
  updateLineCount(); updatePos();
  // 打开/恢复文件走的是 setState 而非 dispatch，不会触发 __onDocChanged，
  // 自动字数模式必须在这里主动安排一次统计，否则数字一直停在旧值。
  onDocChangedWord();
}
function updateLineCount() {
  const n = view ? view.state.doc.lines : 0;
  $('sb-lines').textContent = `共 ${n.toLocaleString()} 行`;
}
// 选区字数：只统计当前选中的文本，口径跟随字数模式，不读取/改动全文统计。
// 无选区时隐藏；有选区时显示「选中 N 字」或「选中 N 字符」。
// 统一防抖：拖拽时每次选区变化都会触发本函数，若逐帧扫描会造成数字跳动与卡顿
// （实测 110 万字符全选时每次约 36ms）；改为停手 500ms 后只算一次，数字稳定不跳。
let selCountTimer = null;
const SEL_COUNT_DEBOUNCE = 500;
function updateSelCount() {
  const el = $('sb-sel');
  if (!view || !el) return;
  const sel = view.state.selection.main;
  if (sel.empty) {
    if (selCountTimer) { clearTimeout(selCountTimer); selCountTimer = null; }
    el.textContent = ''; el.classList.add('hidden');
    return;
  }
  const doCount = () => {
    selCountTimer = null;
    const s = view.state.selection.main;
    if (s.empty) return;
    // 全文全选时 sliceString 会拉出整篇文档做正则替换，产生大额内存与卡顿。
    // 超过上限（与自动字数一致 20MB）则只显示提示，不做逐字符扫描。
    // 选区统计上限与手动字数统计（MANUAL_WORDCOUNT_MAX）一致，避免"全文能算、选区不算"。
    if (s.to - s.from > MANUAL_WORDCOUNT_MAX) {
      el.textContent = '选中内容过大，未统计';
      el.classList.remove('hidden');
      return;
    }
    const text = view.state.doc.sliceString(s.from, s.to);
    const noNl = text.replace(/\r?\n/g, '');
    let n = 0;
    if (isCharMode()) {
      for (const _c of noNl) n++;
    } else {
      const stripped = noNl.replace(/[\p{P}\p{S}\s]/gu, '');
      for (const _c of stripped) n++;
    }
    el.textContent = `选中 ${n.toLocaleString()} ${isCharMode() ? '字符' : '字'}`;
    el.classList.remove('hidden');
  };
  clearTimeout(selCountTimer);
  selCountTimer = setTimeout(doCount, SEL_COUNT_DEBOUNCE);
  el.textContent = '统计中…';
  el.classList.remove('hidden');
}
function updatePos() {
  if (!view) return;
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  $('sb-pos').textContent = `行 ${line.number}, 列 ${pos - line.from + 1}`;
  updateSelCount();
}
// 状态栏文件大小：编辑时防抖刷新（停止输入 400ms 后再整体编码一次；
// 超过 2MB 的文档跳过实时重算，避免每次停顿都分配全文，性能优先）。
let sizeTimer = null;
function scheduleSizeUpdate() {
  if (sizeTimer) clearTimeout(sizeTimer);
  sizeTimer = setTimeout(() => {
    sizeTimer = null;
    if (!view) return;
    if (view.state.doc.length > 2 * 1024 * 1024) return;
    const bytes = new Blob([view.state.doc.toString()]).size;
    state.size = bytes;
    if (tabs[activeTab]) tabs[activeTab].size = bytes;
    $('sb-size').textContent = formatSize(bytes);
  }, 400);
}
function refreshStatus(info) {
  if (info) { state.encoding = info.encoding; state.newline = info.newline; state.size = info.size; }
  const encMap = { 'utf-8':'UTF-8','utf-8-bom':'UTF-8 BOM','gbk':'GBK','utf-16le':'UTF-16LE','utf-16be':'UTF-16BE' };
  $('sb-encoding').textContent = encMap[state.encoding] || state.encoding;
  $('sb-newline').textContent = state.newline;
  $('sb-type').textContent = currentLang() === 'md' ? 'Markdown' : typeName();
  $('sb-size').textContent = formatSize(state.size || new Blob([getContent()]).size);
  $('sb-theme').textContent = state.followSystem ? '跟随系统' :
    (THEME_NAMES[state.theme] || state.theme);
  updateLangButtons();
}

// 非 Markdown 文档：隐藏「标题导航」与「渲染」按钮；Markdown 时恢复。
// 渲染按钮位于文档操作群最右，隐藏它不会改变其余按钮的相对位置。
function updateLangButtons() {
  const isMd = currentLang() === 'md';
  $('btn-outline').classList.toggle('hidden', !isMd);
  $('btn-render').classList.toggle('hidden', !isMd);
  // 「语法」按钮插入的是 Markdown 语法，仅对 md 文件有意义：
  // 非 md 文件（txt/py/log/...）隐藏它；渲染视图下也隐藏（见 openRender/closeRender）。
  // 渲染视图是否已打开直接读 DOM（#render-view 可见），不依赖后面才声明的 renderOn，
  // 避免本函数在初始化早期被调用时触发 TDZ。
  const inRenderView = !$('render-view').classList.contains('hidden');
  $('btn-snippet').classList.toggle('hidden', !isMd || inRenderView);
  $('btn-export').classList.toggle('hidden', !isMd);
  if (!isMd && outlineOpen) toggleOutline(false); // 非 md 时收起可能已打开的大纲抽屉
  // 切到非 md 时收起语法菜单：直接操作 DOM，避免依赖后面才声明的 snippetMenu 变量。
  const menu = document.getElementById('snippet-menu');
  if (!isMd && menu) menu.classList.add('hidden');
  const em = document.getElementById('export-menu');
  if (!isMd && em) em.classList.add('hidden');
}

// ===== 字数统计 =====

// 四种模式：word 字数(手动) / char 字符数(手动) / auto 自动实时字数 / auto-char 自动实时字符数
// 统计口径：先去掉换行符；字数再剔除标点/符号/空白，字符数则全部计入。
function isAutoMode() { return state.wordMode === 'auto' || state.wordMode === 'auto-char'; }
function isCharMode() { return state.wordMode === 'char' || state.wordMode === 'auto-char'; }
function markWordStale() {
  state.wordStale = true;
  // 自动模式超限也走这里：显示占位「—」并露出 ↻ 按钮，否则数字冻结且按钮恒隐藏。
  $('wordcount-value').textContent = '—';
  $('btn-wordcount').classList.remove('hidden');
}
function updateWordCountDisplay() {
  $('wordcount-label').textContent = isCharMode() ? '字符' : '字数';
  if (state.wordStale) {
    $('wordcount-value').textContent = '—';
    $('btn-wordcount').classList.remove('hidden');
  } else {
    $('wordcount-value').textContent = (state.wordCount || 0).toLocaleString();
    $('btn-wordcount').classList.add('hidden');
  }
}
// 自动字数统计的文档大小上限：超过则自动退回手动模式（全扫描 + 正则剥离在大文档上
// 会产生数秒卡顿与数百 MB 瞬时内存，不值得为一个状态栏数字付出）。
const AUTO_WORDCOUNT_MAX = 20 * 1024 * 1024;
// 手动统计同样设上限：超限则放弃统计并明确提示，避免两次全量正则替换产生数百 MB 瞬时内存。
const MANUAL_WORDCOUNT_MAX = 60 * 1024 * 1024;
function computeWordCount() {
  wcTimer = null;
  const text = getContent();
  if (text.length > MANUAL_WORDCOUNT_MAX) {
    state.wordStale = true;
    $('wordcount-value').textContent = '过大';
    $('btn-wordcount').classList.add('hidden');
    if (tabs[activeTab]) { tabs[activeTab].wordStale = true; }
    if (!hugeDocToastShown) { hugeDocToastShown = true; toast('文档过大，已跳过字数统计'); }
    return;
  }
  // 字符数：不含换行符；字数：不含标点与空白。
  // 用 for...of 按码点计数，不再用 Array.from(...).length——后者在 20MB 文档上
  // 会创建上千万元素的临时数组，瞬时堆内存接近 500MB。
  const noNl = text.replace(/\r?\n/g, '');
  let n = 0;
  if (isCharMode()) {
    for (const _c of noNl) n++;
  } else {
    const stripped = noNl.replace(/[\p{P}\p{S}\s]/gu, '');
    for (const _c of stripped) n++;
  }
  state.wordCount = n;
  state.wordStale = false;
  // 同步回活动页签
  if (tabs[activeTab]) { tabs[activeTab].wordCount = n; tabs[activeTab].wordStale = false; }
  updateWordCountDisplay();
}
let wcTimer = null;
let hugeDocToastShown = false;  // 大文档提示只弹一次，避免每次输入都打扰
let snapshotSkipWarned = false; // 快照跳过提示只弹一次
function onWordCountClick() { computeWordCount(); }
function onDocChangedWord() {
  if (isAutoMode()) {
    // 超大文档自动模式降级为手动：只标记「待更新」，由用户点按钮触发。
    // 长度直接读 doc.length（O(1)）：这里不能用 getContent()，那会每次按键都把
    // 整篇文档 toString() 一遍，大文档上等于每敲一个字就分配一份全文。
    if ((view ? view.state.doc.length : 0) > AUTO_WORDCOUNT_MAX) {
      clearTimeout(wcTimer); wcTimer = null;
      markWordStale();
      if (!hugeDocToastShown) { hugeDocToastShown = true; toast('文档较大，已暂停自动字数统计，可点 ↻ 手动更新'); }
      return;
    }
    // 自动模式：用户停止修改 3000ms 后才扫描更新（防抖）
    clearTimeout(wcTimer);
    wcTimer = setTimeout(computeWordCount, 3000);
  }
  // 手动模式：文档改动由 onUpdate 里的 markWordStale() 标记为「待更新」，
  // 绝不自动扫描；必须用户手动点「更新」按钮才统计。
}
// 字数统计入口：__onDocChanged 在下方统一赋值（含渲染刷新），此处只暴露手动更新入口
window.__updateWordCount = onWordCountClick;

// ===== 大纲抽屉 =====

let outlineOpen = false;
let outlineItems = [];
let outlineActiveItem = null;   // 当前高亮的大纲项（数据对象）
let outlineActiveEl = null;     // 当前高亮的大纲项（DOM 节点）
function buildOutline() {
  // 抽屉关闭时什么都不做：切页签 / 打开文件 / 恢复快照都会走到这里，
  // 全量 split('\n') + 逐行正则 + 为每个标题建 DOM 在大文档上并不便宜。
  if (!outlineOpen) return;
  const text = getContent();
  const lines = text.split('\n');
  outlineItems = [];
  // 围栏代码块内的 `# 标题` 不是标题，不能进大纲。按 CommonMark 的围栏规则
  // 跟踪开/闭栅栏（最多 3 空格缩进；闭合栅栏同字符且不短于开头、后面只能有空白）。
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.ch && f[1].length >= fence.len && !f[2].trim()) fence = null;
      continue;
    }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fence = { ch: f[1][0], len: f[1].length };
      continue;
    }
    // ATX 标题：最多 3 空格缩进，`#` 后必须有空格/Tab（或行尾）；末尾的闭合 # 串去掉。
    const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (m) {
      const title = (m[2] || '').replace(/[ \t]+#+[ \t]*$/, '').trim() || '(无标题)';
      outlineItems.push({ level: m[1].length, title, line: i + 1 });
    }
  }
  renderOutline();
}
function renderOutline() {
  const list = $('outline-list');
  list.innerHTML = '';
  outlineActiveItem = null;   // 旧节点已被丢弃，高亮引用一并失效
  outlineActiveEl = null;
  // 全量渲染大纲（不设条数上限）：2000 条之后的标题也要能点击跳转；
  // 用 DocumentFragment 一次性批量 append，避免逐条插入触发回流（2.6 万标题解析约 20ms）。
  const frag = document.createDocumentFragment();
  for (let i = 0; i < outlineItems.length; i++) {
    const it = outlineItems[i];
    const d = document.createElement('div');
    d.className = `ol-item l${it.level}`;
    d.textContent = it.title;
    d.dataset.line = it.line;
    it.el = d;                       // 记下节点，高亮时 O(1) 定位，不再全量查 DOM
    d.onclick = () => jumpToLine(it.line);
    frag.appendChild(d);
  }
  list.appendChild(frag);
}
function jumpToLine(n) {
  if (!view) return;
  const line = view.state.doc.line(Math.min(n, view.state.doc.lines));
  view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
  view.focus();
  highlightOutline(n);
}
function highlightOutline(lineNo) {
  // 找当前行之前最近的标题
  let cur = null;
  for (const it of outlineItems) { if (it.line <= lineNo) cur = it; else break; }
  // 高亮项没变就不碰 DOM；变了也只动「上一个」和「当前」两个节点。
  // 每次滚动只改「上一个」与「当前」两个节点；不要 querySelectorAll 全部标题逐个 toggle，标题上万时会明显掉帧。
  if (cur === outlineActiveItem) return;
  outlineActiveItem = cur;
  if (outlineActiveEl) { outlineActiveEl.classList.remove('active'); outlineActiveEl = null; }
  if (cur && cur.el) { cur.el.classList.add('active'); outlineActiveEl = cur.el; }
}
function toggleOutline(force) {
  outlineOpen = force === undefined ? !outlineOpen : force;
  $('outline').classList.toggle('hidden', !outlineOpen);
  $('btn-outline').classList.toggle('active', outlineOpen); // 符号按钮用高亮表达状态
  if (outlineOpen) { buildOutline(); highlightOutline(currentLineNo()); }
  saveConfig();
}
function currentLineNo() {
  if (!view) return 1;
  return view.state.doc.lineAt(view.state.selection.main.head).number;
}
// 滚动事件按帧合并：编辑器滚动会高频触发，逐次全量遍历大纲项会拖慢滚动。
let outlineScrollRaf = 0;
window.addEventListener('scroll', () => {
  if (!outlineOpen || !view || outlineScrollRaf) return;
  outlineScrollRaf = requestAnimationFrame(() => {
    outlineScrollRaf = 0;
    highlightOutline(currentLineNo());
  });
}, true);
$('btn-outline').onclick = () => toggleOutline();
$('outline-close').onclick = () => toggleOutline(false);
$('outline-close').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleOutline(false); } };
window.__onFileOpen = buildOutline;

// ===== 查找替换 =====

let findMatches = [];
let findIndex = -1;
let findInputTimer = 0;
const FIND_MATCH_CAP = 100000; // 防止超大文档 + 单字符查询产生百万级匹配撑爆内存/卡死界面
function cancelFindInputTimer() {
  if (findInputTimer) { clearTimeout(findInputTimer); findInputTimer = 0; }
}
function setFindHighlight(from, to) {
  findHighlight = view ? { from, to, doc: view.state.doc } : null;
}
function clearFindHighlight() {
  if (!findHighlight) return;
  findHighlight = null;
  if (view) view.dispatch({});
}
function openFind(replace = false) {
  $('find-panel').classList.remove('hidden');
  $('replace-row').style.display = replace ? 'flex' : 'none';
  $('find-input').focus(); $('find-input').select();
}
function closeFind() {
  // 关闭时取消尚未触发的防抖：否则 120ms 后 doSearch 仍会执行并抢走焦点。
  cancelFindInputTimer();
  clearFindHighlight();
  $('find-panel').classList.add('hidden');
  if (view) view.focus();
}
function collectMatches(q, caseSensitive) {
  findMatches = [];
  if (!view || !q) return;
  const text = getContent();
  // 不在 lowerCase 后的副本上取下标：İ(U+0130) 等字符小写后会变成
  // 两个码位（i + 组合点），使 haystack 与原文长度不一致，后续命中下标整体偏移。
  // 改用正则 ignoreCase 在「原文」上遍历 exec：匹配下标始终基于原文，且不做全量副本。
  let re;
  try {
    const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(esc, caseSensitive ? 'g' : 'gi');
  } catch (e) { return; }
  let m;
  while ((m = re.exec(text)) !== null) {
    findMatches.push(m.index);
    if (findMatches.length >= FIND_MATCH_CAP) break;
    // 防止零宽匹配导致死循环（q 非空，正常不会出现，但保险）
    if (m[0].length === 0) re.lastIndex++;
  }
}
function selectMatch(i) {
  const q = $('find-input').value;
  if (!view || !q || findMatches.length === 0) {
    $('find-count').textContent = '0 / 0';
    clearFindHighlight();
    return;
  }
  findIndex = (i + findMatches.length) % findMatches.length;
  const from = findMatches[findIndex];
  const to = from + q.length;
  setFindHighlight(from, to);
  view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
  // 查找导航不得抢走查找框焦点：否则后续键入与 Enter 会落进编辑器并改写文档。
  $('find-count').textContent = `${findIndex + 1} / ${findMatches.length}`;
}
function doSearch() {  // 重新搜并定位到第一个
  cancelFindInputTimer();
  const q = $('find-input').value;
  const caseSensitive = $('find-case').checked;
  collectMatches(q, caseSensitive);
  if (!q || findMatches.length === 0) {
    findIndex = -1;
    $('find-count').textContent = '0 / 0';
    clearFindHighlight();
    return;
  }
  selectMatch(0);
}
function findStep(delta) {  // 相对当前匹配前后移动
  cancelFindInputTimer();
  const q = $('find-input').value;
  const caseSensitive = $('find-case').checked;
  // 内容可能被编辑过，重新收集以保持索引有效
  collectMatches(q, caseSensitive);
  if (!q || findMatches.length === 0) {
    findIndex = -1;
    $('find-count').textContent = '0 / 0';
    clearFindHighlight();
    return;
  }
  // 以当前选区为锚，而不是信任可能已失效的 findIndex：
  // 选区正好等于某个匹配 → 相对它前后移动；否则定位光标之后/之前最近的匹配。
  const sel = view ? view.state.selection.main : { from: 0, to: 0, empty: true };
  let idx = -1;
  if (!sel.empty && sel.to - sel.from === q.length) idx = findMatches.indexOf(sel.from);
  if (idx >= 0) {
    idx += delta;
  } else if (delta > 0) {
    idx = findMatches.findIndex(p => p >= sel.from);
    if (idx < 0) idx = 0; // 光标之后没有 → 回卷到第一个
  } else {
    for (let i = findMatches.length - 1; i >= 0; i--) if (findMatches[i] < sel.from) { idx = i; break; }
    if (idx < 0) idx = findMatches.length - 1; // 光标之前没有 → 回卷到最后一个
  }
  selectMatch(idx);
}
// 查找输入防抖：大文档上每次按键都全文扫描会卡顿，停手 120ms 再搜。
// 输入法组合期间不触发搜索；回车/上下一个会取消未执行的防抖，避免刚定位又被拉回第一个。
$('find-input').addEventListener('input', (e) => {
  if (e.isComposing) return;
  cancelFindInputTimer();
  findInputTimer = setTimeout(() => { findInputTimer = 0; doSearch(); }, 120);
});
$('find-input').addEventListener('compositionend', () => {
  cancelFindInputTimer();
  findInputTimer = setTimeout(() => { findInputTimer = 0; doSearch(); }, 120);
});
$('find-input').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
});
$('find-next').onclick = () => findStep(1);
$('find-prev').onclick = () => findStep(-1);
$('find-close').onclick = closeFind;
$('find-case').onchange = () => { cancelFindInputTimer(); doSearch(); };
$('replace-one').onclick = () => {
  cancelFindInputTimer();
  if (!view) return;
  const q = $('find-input').value;
  const caseSensitive = $('find-case').checked;
  if (!q) { $('find-count').textContent = '0 / 0'; clearFindHighlight(); return; }
  collectMatches(q, caseSensitive);
  if (findMatches.length === 0) {
    findIndex = -1;
    $('find-count').textContent = '0 / 0';
    clearFindHighlight();
    return;
  }
  const sel = view.state.selection.main;
  let idx = -1;
  if (!sel.empty && sel.to - sel.from === q.length) idx = findMatches.indexOf(sel.from);
  if (idx < 0) {
    // 当前选区不是有效匹配时只定位，不替换无关选区
    let next = findMatches.findIndex(p => p >= sel.from);
    if (next < 0) next = 0;
    selectMatch(next);
    return;
  }
  const rep = $('replace-input').value;
  // 替换内容相同就不 dispatch，避免无修改却把文档标脏
  if (view.state.doc.sliceString(sel.from, sel.to) !== rep) {
    view.dispatch({ changes: { from: sel.from, to: sel.to, insert: rep } });
  }
  collectMatches(q, caseSensitive);
  if (findMatches.length) {
    // 替换后定位到替换位置之后的下一个匹配，避免反复命中同一处
    // （替换文本含查找串时尤其要注意）。
    const anchor = sel.from + rep.length;
    let next = findMatches.findIndex(p => p >= anchor);
    if (next < 0) next = 0;
    selectMatch(next);
  } else {
    findIndex = -1;
    $('find-count').textContent = '0 / 0';
    clearFindHighlight();
  }
};
$('replace-all').onclick = () => {
  cancelFindInputTimer();
  const q = $('find-input').value, rep = $('replace-input').value;
  if (!view || !q) return;
  const text = getContent();
  const caseSensitive = $('find-case').checked;
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi');
  // 次数用 exec 循环统计并封顶：text.match(re) 会把全部匹配子串物化成一个数组，
  // 大文档 + 单字符查询时是上千万个小字符串，白白多占几百 MB。
  const reCount = new RegExp(re.source, re.flags);
  let count = 0;
  for (let m = reCount.exec(text); m; m = reCount.exec(text)) {
    count++;
    if (count >= FIND_MATCH_CAP) break;
    if (m[0].length === 0) reCount.lastIndex++;
  }
  // 封顶后再探一次：后面还有匹配才说明真实数量超过上限（恰好等于上限时不能显示「+」）
  const overCap = count >= FIND_MATCH_CAP && !!reCount.exec(text);
  if (count === 0) {
    $('find-count').textContent = '0 / 0';
    findMatches = []; findIndex = -1;
    clearFindHighlight();
    toast('未找到可替换的内容');
    return;
  }
  // 用函数形式替换，避免用户输入里的 $& / $1 等被当成正则反向引用
  const replaced = text.replace(re, () => rep);
  if (replaced === text) {
    toast('替换内容没有变化');
    return;
  }
  view.dispatch({ changes: { from: 0, to: text.length, insert: replaced } });
  toast(overCap ? `已替换 ${count}+ 处` : `已替换 ${count} 处`);
  $('find-count').textContent = '0 / 0';
  findMatches = []; findIndex = -1;
  clearFindHighlight();
};
window.__openFind = openFind;

// ===== 主题 =====

// 首屏 paint 缓存：applyTheme() 把「最终生效的主题/排版/字体」同步写进 localStorage，
// 由 theme-boot.js 在下次启动、样式表解析之前同步读回，使第一帧就是正确外观。
// 键名与字段必须与 theme-boot.js 保持一致（那边只做同步读取，不做写入）。
const PAINT_CACHE_KEY = 'mdnote.paint.v1';
function savePaintCache() {
  try {
    localStorage.setItem(PAINT_CACHE_KEY, JSON.stringify({
      theme: state.theme, followSystem: !!state.followSystem,
      lineNumbers: !!state.lineNumbers, autoWrap: !!state.autoWrap,
      fontFamily: state.fontFamily, fontSize: state.fontSize,
    }));
  } catch (e) { /* localStorage 不可用（隐私模式/被禁用）时启动退回默认主题，不影响功能 */ }
}
function applyTheme() {
  const t = state.followSystem ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'black' : 'white') : state.theme;
  document.documentElement.dataset.theme = t;
  document.documentElement.dataset.linenum = state.lineNumbers ? '1' : '0';
  document.documentElement.dataset.wrap = state.autoWrap ? '1' : '0';
  document.documentElement.style.setProperty('--editor-font', `"${state.fontFamily}", "Noto Serif CJK SC", serif`);
  document.documentElement.style.setProperty('--editor-size', state.fontSize + 'pt');
  $('sb-theme').textContent = state.followSystem ? '跟随系统' : (THEME_NAMES[t] || t);
  savePaintCache();
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if (state.followSystem) applyTheme();
});

// ===== 渲染视图 =====

// 分工：解析在 Worker（纯计算），主线程只做「插首屏 + 分帧补齐 + 增量打补丁」。
// 本段包含 5 项优化：
//   ① markdown-it 不再随启动加载（只有 Worker 不可用的兜底路径才注入）；
//   ② 渲染结果按「内容指纹 + 扩展开关」缓存，同一文档重复渲染 0ms；
//   ③ 分帧补齐会给用户交互让路（滚动/输入时不抢帧）；
//   ④ 文档改动很小的时候，只替换变化的块（增量重渲染）；
//   ⑤ 首屏前缀从 300 行降到 120 行。
let renderOn = false;
let focusOn = false;   // 专注模式：隐藏一切干扰，只留编辑区 + 工具栏返回键 + 状态栏

const RENDER_MAX_BYTES = 5 * 1024 * 1024;
const RENDER_MAX_LINES = 20000;
// 按 UTF-8 字节数安全截断：返回不超过 maxBytes 的最大字符下标，不切断代理对。
// 4 字节码点在 UTF-16 里占两个码元，下标必须推进 2——只推进 1 会把低位代理项
// 当成新字符再计 3 字节，导致实际切出的内容远小于预算。
function utf8SliceIndex(s, maxBytes) {
  let used = 0, i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i);
    const need = cp <= 0x7F ? 1 : cp <= 0x7FF ? 2 : cp <= 0xFFFF ? 3 : 4;
    if (used + need > maxBytes) break;
    used += need;
    i += (cp > 0xFFFF ? 2 : 1);
  }
  return i;
}

// 返回第 n 个换行（LF / CRLF / 孤立 CR 都算一个）之后的下标；不足 n 行返回 -1。
// 与 render-worker 的 prepare 保持同一套换行口径，否则兜底路径和 Worker 的截断点会不同。
function indexAfterLines(src, n) {
  let pos = 0;
  for (let k = 0; k < n; k++) {
    const lf = src.indexOf('\n', pos);
    const cr = src.indexOf('\r', pos);
    let nl;
    if (lf < 0) nl = cr;
    else if (cr < 0) nl = lf;
    else nl = lf < cr ? lf : cr;
    if (nl < 0) return -1;
    pos = nl + 1;
    if (src.charCodeAt(nl) === 13 && pos < src.length && src.charCodeAt(pos) === 10) pos++;
  }
  return pos;
}

// 源文本是否含任何原始 HTML（标签、注释、声明、处理指令）。
// 安全门控不能只看 Worker 的 risky：RISK_RE 是启发式黑名单，无法穷举属性级
// 危险写法（如 title="x"onmouseover=...、实体编码协议、style 等）。只要原文出现
// 任何原始 HTML（或开启了会生成 HTML 的扩展），就一律逐块消毒，不依赖特征判定。
const RAW_HTML_SRC_RE = /<(?:!--|!|\?|\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]))/;
function sourceHasRawHtml(text) { return RAW_HTML_SRC_RE.test(text); }

// 与 render-worker 一致的渲染器兜底特征：仅用于在 token 判定之外再兜一层。
const RISK_RE = /<(?:script|iframe|object|embed|svg|math|form|link|meta|base|style|applet|template|noscript|frame|frameset|video|audio|source|track)\b|<[a-z][^>]*[\s"'\/]on[a-z]+\s*=|(?:javascript|vbscript|data)\s*:/i;

// 任务列表插件会为 `- [x]` 生成两条固定 html_inline（带尾随空格），属于可信生成物，
// 不是用户原始 HTML。与 render-worker 的 containsRawHtml 用同一精确白名单，否则
// 纯任务列表在兜底路径会被误判为 raw 而整篇逐块消毒。
const TASKLIST_BOX_RE = /^<input type="checkbox" disabled( checked)?> $/;
function tokensHaveRawHtml(tokens) {
  for (const tk of tokens) {
    if (tk.type === 'html_block') return true;
    if (tk.type === 'html_inline') {
      if (typeof tk.content !== 'string' || !TASKLIST_BOX_RE.test(tk.content)) return true;
    }
    if (tk.children && tokensHaveRawHtml(tk.children)) return true;
  }
  return false;
}

const FIRST_SCREEN_BLOCKS = 30;      // 首屏先插多少顶层块（约两屏内容）
const BLOCKS_PER_CHUNK = 3000;       // 每帧插入块数（实测：插入次数决定总耗时，见报告）
const BUSY_BLOCKS_PER_CHUNK = 400;   // 用户正在操作时的保守批量
const INTERACT_QUIET_MS = 220;       // 交互后多久恢复全速补齐
const PREFIX_THRESHOLD = 300 * 1024; // 超过 300KB 才做两阶段首屏
const PREFIX_LINES = 120;            // 前缀解析行数（约 1.5 屏）
const PATCH_MAX_BLOCKS = 400;        // 增量补丁最多替换多少块，超过就整体重绘

// ===== Markdown 语法特性（设置页独立开关 + 按需加载） =====
// 每项特性单独存开关；Worker / 主线程兜底渲染只在启用时才加载对应脚本。
// 默认开启表格/删除线/高亮/任务列表（保持原有 GFM 体验），其余非标准语法默认关闭。
const MD_FEATURES_KEY = 'mdnote.mdFeatures.v1';
const MD_EXT_KEY = 'mdnote.mdExt.v1';   // 旧版单一开关，仅用于首次迁移
const MD_FEATURE_DEFS = [
  { key: 'table',         label: '表格',     hint: 'GFM 表格',              group: 'std' },
  { key: 'strikethrough', label: '删除线',   hint: '~~文字~~',              group: 'std' },
  { key: 'mark',          label: '高亮',     hint: '==文字==',              group: 'std' },
  { key: 'task',          label: '任务列表', hint: '- [x] 任务',            group: 'std' },
  { key: 'toc',           label: '目录',     hint: '[TOC] 自动目录',        group: 'ext' },
  { key: 'footnote',      label: '脚注',     hint: '[^1] 脚注',             group: 'ext' },
  { key: 'deflist',       label: '定义列表', hint: '术语 + : 说明',         group: 'ext' },
  { key: 'abbr',          label: '缩写',     hint: '*[缩写]: 全称',         group: 'ext' },
  { key: 'sub',           label: '下标',     hint: 'H~2~O',                 group: 'ext' },
  { key: 'sup',           label: '上标',     hint: 'x^2^',                  group: 'ext' },
  { key: 'math',          label: '数学公式', hint: '$...$ / $$...$$',       group: 'ext' },
];
const MD_FEATURE_DEFAULTS = {
  table: true, strikethrough: true, mark: true, task: true,
  toc: false, footnote: false, deflist: false, abbr: false, sub: false, sup: false, math: false,
};
const MD_FEATURE_SCRIPTS = {
  mark: 'vendor/markdown-it-mark.min.js',
  task: 'tasklist.js',
  footnote: 'vendor/md-footnote.min.js',
  deflist: 'vendor/md-deflist.min.js',
  abbr: 'vendor/md-abbr.min.js',
  sub: 'vendor/md-sub.min.js',
  sup: 'vendor/md-sup.min.js',
  toc: 'vendor/md-toc.min.js',
  math: 'vendor/md-katex.min.js',
};
const MD_FEATURE_GLOBALS = {
  mark: 'markdownitMark', task: 'MDTASK', footnote: 'MDFEAT_FOOTNOTE', deflist: 'MDFEAT_DEFLIST',
  abbr: 'MDFEAT_ABBR', sub: 'MDFEAT_SUB', sup: 'MDFEAT_SUP', toc: 'MDFEAT_TOC', math: 'MDFEAT_KATEX',
};
function loadMdFeatures() {
  const out = { ...MD_FEATURE_DEFAULTS };
  let saved = null;
  try {
    const raw = localStorage.getItem(MD_FEATURES_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (e) {}
  if (saved && typeof saved === 'object') {
    for (const d of MD_FEATURE_DEFS) if (Object.prototype.hasOwnProperty.call(saved, d.key)) out[d.key] = !!saved[d.key];
  } else {
    // 旧版「扩展语法」单开关：开启过则迁移为 5 个非标准语法开关
    if (readPrefBool(MD_EXT_KEY, false)) {
      for (const k of ['footnote', 'deflist', 'abbr', 'sub', 'sup']) out[k] = true;
    }
  }
  return out;
}
let mdFeatures = loadMdFeatures();
function featureSnapshot() {
  const o = {};
  for (const d of MD_FEATURE_DEFS) o[d.key] = !!mdFeatures[d.key];
  return o;
}
function mdFeatureKeyOf(f) {
  let s = '';
  for (const d of MD_FEATURE_DEFS) s += f[d.key] ? '1' : '0';
  return s;
}
function mdFeatureKey() { return mdFeatureKeyOf(mdFeatures); }
function writeMdFeatures() {
  try { localStorage.setItem(MD_FEATURES_KEY, JSON.stringify(featureSnapshot())); } catch (e) {}
  // 兼容旧键：仍记录「是否开启任意非标准扩展」，供旧版本/自测读取
  const legacy = !!(mdFeatures.footnote || mdFeatures.deflist || mdFeatures.abbr || mdFeatures.sub || mdFeatures.sup);
  try { localStorage.setItem(MD_EXT_KEY, legacy ? '1' : '0'); } catch (e) {}
}
function anyNonStdFeatureOn(f) {
  return !!(f.footnote || f.deflist || f.abbr || f.sub || f.sup || f.toc || f.math);
}

function loadScriptOnce(src) {
  if (!loadScriptOnce._cache) loadScriptOnce._cache = new Map();
  const hit = loadScriptOnce._cache.get(src);
  if (hit) return hit;
  const p = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error('加载失败: ' + src));
    document.head.appendChild(el);
  });
  loadScriptOnce._cache.set(src, p);
  return p;
}

// KaTeX 样式：只在开启数学公式时动态插入，不在启动路径上
let katexStylePromise = null;
function ensureKatexStylesheet() {
  if (katexStylePromise) return katexStylePromise;
  katexStylePromise = new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'vendor/katex/katex.min.css';
    link.onload = () => resolve();
    link.onerror = () => reject(new Error('公式样式加载失败'));
    document.head.appendChild(link);
  });
  return katexStylePromise;
}

// 兜底渲染需要的 markdown-it（启动时不加载，只有 Worker 失效时才注入）
let mdRuntimePromise = null;
function ensureMdRuntime() {
  if (mdRuntimePromise) return mdRuntimePromise;
  mdRuntimePromise = (async () => {
    await loadScriptOnce('vendor/markdown-it.min.js');
    if (!window.markdownit) throw new Error('渲染组件未加载');
    return window.markdownit;
  })();
  return mdRuntimePromise;
}

// 主线程兜底渲染：按当前特性开关加载对应脚本（与 Worker 的按需加载一一对应）
async function ensureFeatureRuntime(features) {
  const optional = ['mark', 'task', 'footnote', 'deflist', 'abbr', 'sub', 'sup', 'toc', 'math'];
  for (const name of optional) {
    if (!features[name]) continue;
    try { await loadScriptOnce(MD_FEATURE_SCRIPTS[name]); } catch (e) { /* 单个脚本失败 → 该特性降级 */ }
  }
  if (features.math) {
    try { await ensureKatexStylesheet(); } catch (e) {}
  }
}

// ===== Worker 客户端 =====

let renderWorker = null;
let workerBroken = false;
let renderReqSeq = 0;
const renderPending = new Map();

// 销毁当前 worker 并拒绝所有在途请求（超时 / 出错时调用）。
// 不 terminate 的话，卡在过期请求上的 worker 会继续把队列里的每条消息都解析一遍。
function dropWorker(reason) {
  if (renderWorker) {
    try { renderWorker.terminate(); } catch (e) {}
    renderWorker = null;
  }
  for (const [id, p] of renderPending) { renderPending.delete(id); p.reject(new Error(reason)); }
}

function getWorker() {
  if (workerBroken) return null;
  if (renderWorker) return renderWorker;
  try {
    const w = new Worker('render-worker.js');
    w.onmessage = (e) => {
      const m = e.data || {};
      const p = renderPending.get(m.id);
      if (!p) return;
      renderPending.delete(m.id);
      m.ok ? p.resolve(m) : p.reject(new Error(m.error || '渲染失败'));
    };
    w.onerror = () => {
      workerBroken = true;
      dropWorker('worker error');
    };
    renderWorker = w;
    return w;
  } catch (e) { workerBroken = true; return null; }
}

function parseInWorker(text, opts) {
  const w = getWorker();
  if (!w) return Promise.reject(new Error('worker unavailable'));
  const id = ++renderReqSeq;
  const o = opts || {};
  const features = featureSnapshot();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!renderPending.has(id)) return;
      // 超时多半是 worker 卡在过期请求上：直接销毁重建，避免它继续占用 CPU；
      // 连带拒绝其它在途请求，由各自的调用方决定降级。
      dropWorker('worker timeout');
    }, o.timeoutMs || 8000);
    renderPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      w.postMessage({
        id, text, maxLines: o.maxLines, features,
        incremental: o.incremental !== false,
      });
    }
    catch (e) { clearTimeout(timer); renderPending.delete(id); reject(e); }
  });
}

// ===== 主线程兜底 =====

function countHtmlElements(html) {
  let n = 0, i = 0, len = html.length;
  while ((i = html.indexOf('<', i)) >= 0) {
    const c = html.charCodeAt(i + 1);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) n++;
    i++;
  }
  return n;
}
function countTextLines(src) {
  let lines = 0, i = 0, len = src.length;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 10) { lines++; i++; }
    else if (c === 13) { lines++; i++; if (i < len && src.charCodeAt(i) === 10) i++; }
    else i++;
  }
  if (len > 0 && src.charCodeAt(len - 1) !== 10 && src.charCodeAt(len - 1) !== 13) lines++;
  return lines;
}
function fmtInt(n) { return String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function fmtBytesShort(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function makeTruncNotice(sourceFullText, truncated, truncatedBy) {
  if (!truncated) return '';
  let totalBytes = 0;
  try {
    totalBytes = typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(sourceFullText).length
      : sourceFullText.length * 3;
  } catch (e) { totalBytes = sourceFullText.length * 3; }
  const lines = countTextLines(sourceFullText);
  const size = ' / ' + fmtBytesShort(totalBytes);
  if (truncatedBy === 'bytes') {
    return '<blockquote class="render-notice">⚠ 内容过大，仅预览前 ' + Math.round(RENDER_MAX_BYTES / 1048576)
      + ' MB（全文 ' + fmtInt(lines) + ' 行' + size + '）；编辑与保存不受影响，全文仍完整保留。</blockquote>';
  }
  return '<blockquote class="render-notice">⚠ 文件较大，仅预览前 ' + fmtInt(RENDER_MAX_LINES)
    + ' 行（全文 ' + fmtInt(lines) + ' 行' + size + '）；编辑与保存不受影响，全文仍完整保留。</blockquote>';
}

// 把公式占位符还原为 KaTeX 生成的 HTML（必须在消毒之后调用）
function restoreTrustedHtml(html, trusted) {
  if (!trusted || !trusted.length || html.indexOf('data-kx=') < 0) return html;
  return html.replace(/<(span|div)\b[^>]*\bdata-kx="(\d+)"[^>]*><\/\1>/g,
    (m, tag, idx) => trusted[Number(idx)] || '');
}

let syncParser = null;
let syncParserKey = null;
async function parseSync(text) {
  const factory = await ensureMdRuntime();
  const features = featureSnapshot();
  const fkey = mdFeatureKeyOf(features);
  await ensureFeatureRuntime(features);
  if (!syncParser || syncParserKey !== fkey) {
    const p = factory({ html: true, linkify: true, breaks: false });
    if (!features.table) { try { p.disable('table'); } catch (e) {} }
    if (!features.strikethrough) { try { p.disable('strikethrough'); } catch (e) {} }
    if (features.mark && window.markdownitMark) p.use(window.markdownitMark);
    // 任务列表与 Worker 一样在 token 层处理，不对 HTML 字符串做全局正则替换。
    if (features.task && window.MDTASK && window.MDTASK.install) p.use(window.MDTASK.install);
    for (const name of ['footnote', 'deflist', 'abbr', 'sub', 'sup', 'toc', 'math']) {
      if (!features[name]) continue;
      const mod = window[MD_FEATURE_GLOBALS[name]];
      if (mod && mod.install) { try { p.use(mod.install); } catch (e) {} }
      else if (typeof mod === 'function') { try { p.use(mod); } catch (e) {} }
    }
    syncParser = p;
    syncParserKey = fkey;
  }
  // 主线程兜底也要设大小闸门：在 UI 线程解析超大文档会整窗冻结。
  if (String(text).length > 3 * 1024 * 1024) {
    throw new Error('后台渲染不可用且文档过大（超过 3MB），已跳过主线程渲染以避免界面冻结');
  }
  const md = syncParser;
  const fullText = String(text);
  let src = fullText, truncated = false, truncatedBy = '';
  // 与 render-worker 的 prepare 对齐：按 UTF-8 字节与行数两个独立条件取更小者，
  // 行数用 LF / CRLF / 孤立 CR 口径；truncated 只在真切掉内容时置真。
  let byBytes = -1;
  if (src.length * 3 > RENDER_MAX_BYTES) {
    const byteCut = utf8SliceIndex(src, RENDER_MAX_BYTES);
    if (byteCut < src.length) byBytes = byteCut;
  }
  const lineEnd = indexAfterLines(src, RENDER_MAX_LINES);
  const byLines = (lineEnd >= 0 && lineEnd < src.length) ? lineEnd : -1;
  let cutPos = -1;
  if (byBytes >= 0 && byLines >= 0) {
    cutPos = Math.min(byBytes, byLines);
    truncatedBy = byBytes <= byLines ? 'bytes' : 'lines';
  } else if (byBytes >= 0) { cutPos = byBytes; truncatedBy = 'bytes'; }
  else if (byLines >= 0) { cutPos = byLines; truncatedBy = 'lines'; }
  if (cutPos > 0 && cutPos < src.length) { src = src.slice(0, cutPos); truncated = true; }
  const env = {};
  const tokens = md.parse(src, env);
  // 按 nesting 深度归零切块（与 Worker 的 splitBlocks 一致）：扩展插件会给嵌套内
  // 的 token 标 level=0，只看 level 会把一个块从标签中间切开。
  const groups = []; let cur = []; let depth = 0;
  for (const tk of tokens) {
    if (depth === 0 && cur.length) { groups.push(cur); cur = []; }
    cur.push(tk);
    depth += tk.nesting || 0;
    if (depth < 0) depth = 0;
  }
  if (cur.length) groups.push(cur);
  // 截断提示独立于块序列（mountNotice 挂到 #render-inner 之外），offsets 与块一一对应。
  const notice = makeTruncNotice(fullText, truncated, truncatedBy);
  const offsets = [0];
  const hashes = new Uint32Array(groups.length);
  let html = '';
  for (let i = 0; i < groups.length; i++) {
    const h = md.renderer.render(groups[i], md.options, env);
    html += h;
    offsets.push(html.length);
    hashes[i] = fnv1a(h);
  }
  return {
    html, offsets: Int32Array.from(offsets), hashes, truncated, truncatedBy, notice,
    nodes: countHtmlElements(html), trusted: env.__kx || [],
    // 与 Worker 同口径：任何 raw HTML（含行内）都必须逐块消毒；插件生成的受控 HTML 不在此列，
    // 公式占位符在消毒后由 trusted 还原。RISK_RE 只作为对渲染器生成 HTML 的兜底特征。
    risky: tokensHaveRawHtml(tokens) || RISK_RE.test(html),
  };
}

// 内容指纹：用于渲染缓存命中判断（FNV-1a，1.5MB 文本约 3–5ms）
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

// ===== 绘制 =====

let lastRenderInteract = 0;
['wheel', 'mousedown', 'keydown', 'touchstart'].forEach(ev => {
  document.addEventListener(ev, () => { lastRenderInteract = Date.now(); }, { passive: true, capture: true });
});

// 把截断提示插到 #render-inner 之外，保证 inner.children 与块一一对应，
// 增量补丁的 children.length === n 判断才成立。提示是内部受控 HTML，无需消毒。
function mountNotice(box, data) {
  if (data && data.notice) box.insertAdjacentHTML('beforeend', data.notice);
}

// 增量补丁不重绘整页，但截断统计（全文行数/大小）可能随编辑变化：只同步提示本身，
// 不动 #render-inner 和块的子元素。
function syncNotice(box, data) {
  const cur = box.querySelector(':scope > .render-notice');
  if (data && data.notice) {
    if (!cur) box.insertAdjacentHTML('afterbegin', data.notice);
    else if (cur.outerHTML !== data.notice) cur.outerHTML = data.notice;
  } else if (cur) {
    cur.remove();
  }
}

function paintRender(box, data, sanitizePerChunk, ephemeral) {
  const blockCount = data.offsets.length - 1;
  const nodeCount = typeof data.nodes === 'number' ? data.nodes : countHtmlElements(data.html);
  if (virtualOn && (blockCount >= VIRTUAL_MIN_BLOCKS || nodeCount >= VIRTUAL_MIN_NODES)) {
    return paintVirtual(box, data, sanitizePerChunk);
  }
  const inner = document.createElement('div');
  inner.id = 'render-inner';
  box.textContent = '';
  mountNotice(box, data);
  box.appendChild(inner);
  const { html, offsets } = data;
  const total = offsets.length - 1;
  let i = 0;
  let cancelled = false;
  let timer = 0;
  const pushTo = (end) => {
    let chunk = html.slice(offsets[i], offsets[end]);
    if (sanitizePerChunk) chunk = sanitizeHtml(chunk);
    chunk = restoreTrustedHtml(chunk, data.trusted);
    if (chunk) inner.insertAdjacentHTML('beforeend', chunk);
    i = end;
  };
  pushTo(Math.min(total, FIRST_SCREEN_BLOCKS));   // 首屏：固定块数，不测量不强制布局
  const step = () => {
    timer = 0;
    if (cancelled || !inner.isConnected) return;
    const busy = Date.now() - lastRenderInteract < INTERACT_QUIET_MS;
    // 每帧按「时间预算 + 块数硬上限」双保险：
    // 固定 3000 块/帧实测约 216ms，是长任务，会卡住输入/滚动（60fps 要求每帧≤16ms）。
    // 这里每帧最多干到 8ms 就停（给渲染和输入留时间），并用 MAX_BLOCKS 兜底防止
    // 极端环境下 performance.now 异常导致死循环；总块数不变，只是分更多帧补齐。
    const frameStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const budget = 8;
    const hardMax = busy ? BUSY_BLOCKS_PER_CHUNK : BLOCKS_PER_CHUNK;
    let pushed = 0;
    do {
      const batch = Math.min(hardMax - pushed, 200, total - i);
      if (batch <= 0) break;
      pushTo(i + batch);
      pushed += batch;
      const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      if (now - frameStart >= budget) break;
    } while (i < total && pushed < hardMax);
    if (i < total) {
      // 用户正在滚动/输入时改成定时器续做，避免和交互抢同一帧
      if (busy) timer = setTimeout(step, 48);
      else requestAnimationFrame(step);
    }
  };
  if (i < total) requestAnimationFrame(step);
  return {
    cancel() { cancelled = true; if (timer) { clearTimeout(timer); timer = 0; } },
    isDone() { return i >= total; },
    blocks: total,
    // 临时渲染（大文档的前缀首屏）不保留 DOM：它马上会被全量结果替换，
    // 留着只会在「用户很快关掉渲染视图」时残留几十个块 + 一个未完成的填充循环。
    ephemeral: !!ephemeral,
    ...(ephemeral ? { dispose() { cancelled = true; if (timer) { clearTimeout(timer); timer = 0; } box.textContent = ''; } } : {}),
  };
}

// 顶层块与 DOM 子元素是否严格一一对应：每块恰好产出一个元素，块与块之间只有空白文本。
// 只有严格对齐时 inner.children[i] 才等于第 i 块；否则不能按 children 下标删/插：
// 注释块产出 0 个元素、HTML 块可产出多个根元素，children.length === 块数 也可能只是抵消。
// 结果按解析结果对象缓存（一次渲染只算一遍；后续补丁复用上次的 data 引用）。
const alignedCache = new WeakMap();
function blocksAreAligned(data) {
  const hit = alignedCache.get(data);
  if (hit !== undefined) return hit;
  let ok = true;
  const tpl = document.createElement('template');
  for (let i = 0; ok && i < data.offsets.length - 1; i++) {
    tpl.innerHTML = data.html.slice(data.offsets[i], data.offsets[i + 1]);
    let els = 0;
    for (const node of tpl.content.childNodes) {
      if (node.nodeType === 1) { if (++els > 1) { ok = false; break; } }
      else if (node.nodeType !== 3 || node.nodeValue.trim() !== '') { ok = false; break; }
    }
    if (els !== 1) ok = false;
  }
  alignedCache.set(data, ok);
  return ok;
}

// 增量重渲染：只有「两边都未逐块消毒、块与元素严格对齐、变化块数很少」
// 时才打补丁，否则交给整体重绘。不能只看 children.length === 块数：注释块(0 元素)
// 与多根元素 HTML 块可能互相抵消，让长度相等却与块号错位（实测会删错/重复块）。
// 支持块数变化（新增/删除块）：先找公共前缀/后缀，把中间的旧块替换为新块序列。
function patchRender(box, data, prev, sanitizePerChunk) {
  const inner = box.querySelector('#render-inner');
  if (!inner) return false;
  if (sanitizePerChunk || prev.perChunk !== false) return false;
  const nOld = prev.hashes.length;
  const nNew = data.hashes.length;
  // 块数差异已超过补丁上限时直接放弃，避免为完全换了一篇文档的新数据
  // 还要逐块做 blocksAreAligned（上万块时可能卡住数秒）。
  if (Math.abs(nOld - nNew) > PATCH_MAX_BLOCKS) return false;
  if (!blocksAreAligned(prev.ref || prev) || !blocksAreAligned(data)) return false;
  if (inner.children.length !== nOld) return false;
  let s = 0;
  while (s < nOld && s < nNew && prev.hashes[s] === data.hashes[s]) s++;
  let eOld = nOld - 1, eNew = nNew - 1;
  while (eOld >= s && eNew >= s && prev.hashes[eOld] === data.hashes[eNew]) { eOld--; eNew--; }
  const oldCount = eOld - s + 1;
  const newCount = eNew - s + 1;
  if (oldCount <= 0 && newCount <= 0) return true;   // 内容完全一致，什么都不用做
  if (oldCount > PATCH_MAX_BLOCKS || newCount > PATCH_MAX_BLOCKS) return false;

  let frag = null;
  if (newCount > 0) {
    let chunk = data.html.slice(data.offsets[s], data.offsets[s + newCount]);
    chunk = restoreTrustedHtml(chunk, data.trusted);
    // 先构造并校验片段（每个新块恰好一个元素 + 空白文本），通过后才动 DOM；
    // 校验失败时老 DOM 保持原样，调用方会降级为整页重绘。
    frag = document.createRange().createContextualFragment(chunk);
    let els = 0;
    for (const node of frag.childNodes) {
      if (node.nodeType === 1) els++;
      else if (node.nodeType !== 3 || node.nodeValue.trim() !== '') return false;
    }
    if (els !== newCount) return false;
  }

  const kids = inner.children;
  const anchor = (eOld + 1 < kids.length) ? kids[eOld + 1] : null;
  for (let k = 0; k < oldCount; k++) {
    const node = inner.children[s];
    if (node) inner.removeChild(node);
  }
  if (frag) inner.insertBefore(frag, anchor);
  return inner.children.length === nNew;
}

// ===== 虚拟滚动 =====

// 为什么需要：向同一个容器插入 N 块时，浏览器每次都要重算整棵子树（实测约 45ms 起），
// 所以「全量 DOM」在大文档上必然要几秒才能补齐；而且滚动帧只跟 DOM 节点数有关
// （实测 10 万节点 ≈ 200ms/帧，214 节点 ≈ 17ms/帧），与 content-visibility 无关。
// 虚拟滚动只让 DOM 里存在视口附近的几十块，滚动时替换窗口内容，DOM 规模恒定。
// 代价：滚动条总高度靠「已测块高 + 未测块均值」估算（实测偏小约 30%，原生 c-v 是 0%），
// 页内锚点跳转只能跳到已渲染窗口内。
// 设置项「大文件优化」是给用户的取舍开关：关掉后大文件滚动会变慢，但滚动条长度精确。
const VIRTUAL_KEY = 'mdnote.virtual.v1';
let virtualOn = readPrefBool(VIRTUAL_KEY, true);   // 默认开启（按阈值自动生效，小文档不受影响）
// 虚拟滚动阈值按「实测真正影响滚动帧率的规模」定：块数或元素节点数任一达到即生效。
// （旧阈值 20000 块永远达不到：20,000 行截断下顶层块最多约 10,000 个，大文件优化形同虚设）
const VIRTUAL_MIN_BLOCKS = 2000;
const VIRTUAL_MIN_NODES = 15000;
const VIRTUAL_WINDOW = 60;          // 窗口内块数
const VIRTUAL_BUFFER = 25;          // 视口上下各留多少块缓冲

function paintVirtual(box, data, sanitizePerChunk) {
  const { html, offsets } = data;
  const N = offsets.length - 1;
  const inner = document.createElement('div');
  inner.id = 'render-inner';
  const padTop = document.createElement('div');
  const body = document.createElement('div');
  const padBottom = document.createElement('div');
  padTop.className = 'rv-pad'; body.className = 'rv-body'; padBottom.className = 'rv-pad';
  inner.append(padTop, body, padBottom);
  // 先记下当前滚动位置：清空容器会把 scrollTop 归零。
  // 大文档是两阶段渲染——前缀先画首屏，全量回来后这里会被再调用一次；
  // 如果用户在这几百毫秒里滚过，窗口若从第 0 块开始画就会与恢复的 scrollTop 错位，
  // 表现为视口里一片空白。
  const initTop = box.scrollTop;
  box.textContent = '';
  mountNotice(box, data);
  box.appendChild(inner);

  // heights[i] = 0 表示还没量过；未测量的块用 avg 估算，avg 会随实测逐步校准，
  // 这样滚动条总高度从"偏小"慢慢逼近真实值，而不是一上来就差 20%。
  const heights = new Float32Array(N);
  const prefix = new Float64Array(N + 1);
  let avg = 60;
  let measuredCount = 0;
  let measuredSum = 0;
  let prefixDirty = true;
  const rebuildPrefix = () => {
    let acc = 0;
    for (let i = 0; i < N; i++) { prefix[i] = acc; acc += heights[i] || avg; }
    prefix[N] = acc;
    prefixDirty = false;
  };
  const ensurePrefix = () => { if (prefixDirty) rebuildPrefix(); };

  let winStart = -1, winEnd = -1;
  // 对齐文档（纯 Markdown、无 raw HTML/扩展）：整窗 HTML 插进 body，块 i 即 body.children[i]。
  // 否则（逐块消毒，或块与元素不严格对齐——注释块 0 元素、HTML 块多根元素）：
  // 每块套一个独立容器，保证「1 块 = 1 个可测量子元素」，否则 heights 会按 DOM 下标
  // 记到别的块上，滚动高度与窗口锚定都会错位。flow-root 隔离块内边距/外边距。
  const useWrappers = sanitizePerChunk || !blocksAreAligned(data);
  const paintWindow = (s, e) => {
    if (useWrappers) {
      body.textContent = '';
      for (let i = s; i < e; i++) {
        let b = html.slice(offsets[i], offsets[i + 1]);
        if (sanitizePerChunk) b = sanitizeHtml(b);
        b = restoreTrustedHtml(b, data.trusted);
        const w = document.createElement('div');
        w.className = 'rv-block';
        w.style.display = 'flow-root';
        w.innerHTML = b;
        body.appendChild(w);
      }
    } else {
      let chunk = '';
      for (let i = s; i < e; i++) chunk += html.slice(offsets[i], offsets[i + 1]);
      chunk = restoreTrustedHtml(chunk, data.trusted);
      body.innerHTML = chunk;
    }
    // 量「块占用的垂直推进量」而不是 height：块之间的外边距会折叠，
    // 单纯累加 height 会系统性偏小（实测低估一半，滚动条长度跟着错）。
    const kids = body.children;
    const rects = [];
    for (let i = 0; i < kids.length; i++) rects.push(kids[i].getBoundingClientRect());
    for (let i = 0; i < kids.length; i++) {
      let h;
      if (i + 1 < kids.length) h = rects[i + 1].top - rects[i].top;
      else {
        const cs = getComputedStyle(kids[i]);
        h = rects[i].height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
      }
      if (h > 0) {
        if (!heights[s + i]) { measuredCount++; measuredSum += h; }
        heights[s + i] = h;
      }
    }
    if (measuredCount > 8) avg = measuredSum / measuredCount;   // 用实测均值替代初始估算
    prefixDirty = true;
    ensurePrefix();
    padTop.style.height = prefix[s] + 'px';
    padBottom.style.height = Math.max(0, prefix[N] - prefix[e]) + 'px';
    winStart = s; winEnd = e;
  };

  // 二分查找：scrollTop 落在第几块
  const indexAt = (y) => {
    ensurePrefix();
    let lo = 0, hi = N - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (prefix[mid] <= y) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };

  // 初始窗口：没有历史滚动位置时从第 0 块开始；已有位置（前缀渲染后用户滚过）则按位置定位。
  if (initTop > 4) {
    const idx0 = Math.max(0, Math.min(N - 1, indexAt(initTop)));
    const s0 = Math.max(0, idx0 - VIRTUAL_BUFFER);
    paintWindow(s0, Math.min(N, s0 + VIRTUAL_WINDOW + VIRTUAL_BUFFER * 2));
    box.scrollTop = initTop;
  } else {
    paintWindow(0, Math.min(N, VIRTUAL_WINDOW + VIRTUAL_BUFFER));
  }

  let rafId = 0;
  const onScroll = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const top = box.scrollTop;
      const idx = indexAt(top);
      if (idx >= winStart + VIRTUAL_BUFFER && idx < winEnd - VIRTUAL_BUFFER) return;  // 当前窗口够用
      const intra = top - prefix[idx];
      const ns = Math.max(0, Math.min(N - 1, idx - VIRTUAL_BUFFER));
      const ne = Math.min(N, ns + VIRTUAL_WINDOW + VIRTUAL_BUFFER * 2);
      paintWindow(ns, ne);
      // 锚定：让原本视口顶部的块仍停在原处
      const maxTop = Math.max(0, prefix[N] - box.clientHeight);
      box.scrollTop = Math.max(0, Math.min(maxTop, prefix[idx] + intra));
    });
  };
  box.addEventListener('scroll', onScroll, { passive: true });

  // 窗口尺寸变化会让所有块重新折行，旧宽度下量到的块高全部失效。
  // 不失效的话 measuredSum 会把新旧宽度的测量值混在一起，
  // 滚动条估算与 scrollTop 锚定都会漂移。
  let resizeRaf = 0;
  const onResize = () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (!inner.isConnected) return;
      // 先按「失效前」的 prefix 取锚点，再清空重测；顺序反了会用均匀估算反推块号，位置跳到远处
      ensurePrefix();
      const oldTop = box.scrollTop;
      const idx = indexAt(oldTop);
      const intra = Math.max(0, oldTop - prefix[idx]);
      heights.fill(0); measuredCount = 0; measuredSum = 0; avg = 60; prefixDirty = true;
      const ns = Math.max(0, Math.min(N - 1, idx - VIRTUAL_BUFFER));
      paintWindow(ns, Math.min(N, ns + VIRTUAL_WINDOW + VIRTUAL_BUFFER * 2));
      const maxTop = Math.max(0, prefix[N] - box.clientHeight);
      // intra 是按旧块高算的：重测后块可能变矮，按新块高钳制，锚点才不会漂到后面的块
      const newH = idx < N ? prefix[idx + 1] - prefix[idx] : avg;
      box.scrollTop = Math.max(0, Math.min(maxTop, prefix[idx] + Math.min(intra, Math.max(0, newH - 1))));
    });
  };
  window.addEventListener('resize', onResize);
  const stopResize = () => {
    window.removeEventListener('resize', onResize);
    if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
  };

  return {
    cancel() { box.removeEventListener('scroll', onScroll); stopResize(); if (rafId) cancelAnimationFrame(rafId); },
    // 关闭渲染视图时调用：移除监听并把容器清空。
    // 非虚拟模式的 DOM 要留着给下次「增量补丁」用，虚拟模式则不留——
    // 它重建只要几十毫秒（解析结果有缓存），留着反而会带上 scroll 监听器与
    // 每份约 480KB 的高度数组，开关几十次就是十几 MB 的隐性增长；
    // 而且留着旧窗口再打开时 scrollTop 已被重置到 0，会看到一片空白。
    dispose() { box.removeEventListener('scroll', onScroll); stopResize(); if (rafId) cancelAnimationFrame(rafId); box.textContent = ''; },
    isDone() { return true; },              // 虚拟模式没有"补齐"过程
    blocks: N,
    virtual: true,
  };
}

let renderJob = null;
let lastJob = null;       // 最近一次渲染任务（关闭渲染视图后仍保留，用于判断能否增量补丁）
let renderToken = 0;
let renderCache = null;   // { key, plan }
let shownKey = null;      // 当前 DOM 里显示的是哪一份内容（用于「什么都没变」的极速返回）

async function doRenderLocal() {
  const box = $('render-content');
  const token = ++renderToken;
  // 注意：不再因为新请求到达就丢弃 worker——worker 里保存着增量解析缓存，
  // 过期请求由 token 丢弃即可，让旧请求解析完还能为下一次增量提供基线。
  const t0 = performance.now();
  window.__renderStats = {
    prefixMs: null, fullMs: null, blocks: null, cached: false, patched: false,
    incremental: false, parsedBlocks: null, virtual: false, nodes: null,
  };
  const text = getContent();
  const featuresKey = mdFeatureKey();
  const features = featureSnapshot();
  // 数学公式样式按需加载：在插入渲染结果前确保样式就绪，避免公式先裸奔再跳动
  if (features.math) {
    try { await ensureKatexStylesheet(); } catch (e) {}
    if (token !== renderToken) return;
  }
  // 安全门控只信原文、不信启发式：只要出现任何原始 HTML（含行内标签、注释、声明）就强制
  // 逐块消毒；不能只看 Worker 的 risky —— RISK_RE 是黑名单，无法穷举属性级危险写法。
  // 插件生成的受控 HTML（任务复选框/目录/公式占位符）不触发整篇消毒；公式在消毒后还原。
  const forceSanitize = sourceHasRawHtml(text);
  const cacheKey = featuresKey + ':' + text.length + ':' + fnv1a(text);

  // 统一走逐块消毒：offsets 由 Worker 按未消毒 html 计算，
  // 若这里整篇 sanitizeHtml 会把字符串改短却沿用旧 offsets，切点落进标签中间 → 渲染错乱。
  // 逐块消毒对每个顶层块单独 sanitize（块本身是完整 HTML 片段），安全性等价且偏移恒有效。
  const plan = (d) => ({ data: d, perChunk: !!d.risky || forceSanitize });

  // ④ 能否走增量：上次渲染完整存在、语法特性未变、且不含原始 HTML。
  // 注意必须「先判断再清空」：若在函数开头就 textContent=''，旧 DOM 被抹掉，补丁就无处可打。
  const prev = window.__lastRenderData;
  const canPatch = !!(prev && prev.hashes && prev.featureKey === featuresKey
    && lastJob && lastJob.isDone() && !lastJob.virtual && box.querySelector('#render-inner'));

  // ②a 屏幕上已经是这份内容且已画完 → 什么都不用做（编辑↔渲染来回切换时 0ms）
  if (shownKey === cacheKey && lastJob && lastJob.isDone() && box.querySelector('#render-inner')) {
    window.__renderStats.cached = true;
    window.__renderStats.fullMs = 0;
    window.__renderStats.blocks = lastJob.blocks;
    window.__renderStats.virtual = !!lastJob.virtual;
    return;
  }

  // ②b 缓存命中但 DOM 已不在（例如从未画过）→ 用缓存的解析结果重画
  if (renderCache && renderCache.key === cacheKey) {
    if (renderJob) { renderJob.cancel(); renderJob = null; }
    const c = renderCache.plan;
    renderJob = lastJob = paintRender(box, c.data, c.perChunk);
    window.__lastRenderData = {
      hashes: c.data.hashes, offsets: c.data.offsets, html: c.data.html,
      featureKey: featuresKey, perChunk: c.perChunk, risky: !!c.data.risky, ref: c.data,
    };
    shownKey = cacheKey;
    window.__renderStats.cached = true;
    window.__renderStats.fullMs = Math.round(performance.now() - t0);
    window.__renderStats.blocks = renderJob.blocks;
    window.__renderStats.nodes = c.data.nodes;
    window.__renderStats.virtual = !!renderJob.virtual;
    return;
  }

  // ① 首屏前缀（大文档）：先解析前 120 行，几十毫秒出内容。
  // 走增量补丁时不重绘首屏，避免"先闪一下再替换"。
  let painted = false;
  if (!canPatch && text.length > PREFIX_THRESHOLD && !workerBroken) {
    try {
      const head = await parseInWorker(text, { maxLines: PREFIX_LINES, timeoutMs: 3000 });
      if (token !== renderToken) return;
      if (renderJob) renderJob.cancel();
      const p = plan(head);
      renderJob = lastJob = paintRender(box, p.data, p.perChunk, true);   // 前缀=临时，全量回来即替换
      box.scrollTop = 0;
      window.__renderStats.prefixMs = Math.round(performance.now() - t0);
      painted = true;
    } catch (e) { if (token !== renderToken) return; /* 前缀失败就直接走全量 */ }
  }

  // 全量解析
  let data = null;
  try {
    data = await parseInWorker(text);
  } catch (e) {
    if (token !== renderToken) return;
    // 前缀已画出、worker 只是超时（并非不可用）时：既不静默返回，也不退回主线程硬解——
    // 静默返回会让视图停在「前 120 行」且毫无提示，用户以为文档只有这么短；
    // 主线程硬解则会把大文档的解析搬到 UI 线程上冻住界面。这里给出明确提示。
    // worker 不可用或文档不大时，仍按原设计退回主线程兜底。
    if (painted && !workerBroken) {
      // 大文档 + worker 仍可用：不退回主线程硬解（那会整窗冻结），直接给出与真实原因一致的提示
      const msg = String((e && e.message) || e);
      const tip = /timeout/i.test(msg)
        ? '全文渲染超时，当前仅显示开头部分，请稍后重试。'
        : '全文渲染失败（' + escapeHtml(msg) + '），当前仅显示开头部分；可切回编辑后重新打开渲染重试。';
      if (renderJob) { renderJob.cancel(); renderJob = null; }
      shownKey = null;
      box.insertAdjacentHTML('beforeend', '<blockquote class="render-error">⚠ ' + tip + '</blockquote>');
      return;
    }
    try { data = await parseSync(text); }
    catch (e2) {
      if (token !== renderToken) return;
      if (renderJob) { renderJob.cancel(); renderJob = null; }
      shownKey = null;
      box.innerHTML = '<div id="render-inner"><p class="render-error">' +
        escapeHtml(String((e2 && e2.message) || e2)) + '</p></div>';
      return;
    }
  }
  if (token !== renderToken) return;

  const s = plan(data);
  renderCache = { key: cacheKey, plan: s };

  // ④ 增量重渲染：只替换变化的块（含新增/删除块），滚动位置与其余块完全不动
  if (canPatch && patchRender(box, s.data, prev, s.perChunk)) {
    syncNotice(box, s.data);
    shownKey = cacheKey;
    window.__lastRenderData = {
      hashes: s.data.hashes, offsets: s.data.offsets, html: s.data.html,
      featureKey: featuresKey, perChunk: s.perChunk, risky: !!s.data.risky, ref: s.data,
    };
    window.__renderStats.patched = true;
    window.__renderStats.incremental = !!data.incremental;
    window.__renderStats.parsedBlocks = data.parsedBlocks != null ? data.parsedBlocks : null;
    window.__renderStats.fullMs = Math.round(performance.now() - t0);
    window.__renderStats.blocks = s.data.hashes.length;
    window.__renderStats.nodes = s.data.nodes;
    window.__renderStats.virtual = false;
    return;
  }

  const keepScroll = box.scrollTop;
  if (renderJob) renderJob.cancel();
  renderJob = lastJob = paintRender(box, s.data, s.perChunk);
  shownKey = cacheKey;
  if (painted) box.scrollTop = keepScroll;
  window.__lastRenderData = {
    hashes: s.data.hashes, offsets: s.data.offsets, html: s.data.html,
    featureKey: featuresKey, perChunk: s.perChunk, risky: !!s.data.risky, ref: s.data,
  };
  window.__renderStats.fullMs = Math.round(performance.now() - t0);
  window.__renderStats.blocks = renderJob.blocks;
  window.__renderStats.incremental = !!data.incremental;
  window.__renderStats.parsedBlocks = data.parsedBlocks != null ? data.parsedBlocks : null;
  window.__renderStats.nodes = s.data.nodes;
  window.__renderStats.virtual = !!renderJob.virtual;
}

// 语法特性开关：批量/单项更新，清渲染缓存、重建解析器，渲染视图打开时立即重渲染
async function setMdFeatures(partial) {
  const next = { ...mdFeatures };
  if (typeof partial === 'boolean') {
    for (const k of ['footnote', 'deflist', 'abbr', 'sub', 'sup']) next[k] = partial;
  } else if (partial && typeof partial === 'object') {
    for (const d of MD_FEATURE_DEFS) {
      if (Object.prototype.hasOwnProperty.call(partial, d.key)) next[d.key] = !!partial[d.key];
    }
  }
  if (mdFeatureKeyOf(next) === mdFeatureKey()) return;
  mdFeatures = next;
  writeMdFeatures();
  renderCache = null;
  window.__lastRenderData = null;
  shownKey = null;
  syncParser = null;
  syncParserKey = null;
  if (mdFeatures.math) {
    try { await ensureKatexStylesheet(); } catch (e) {}
  }
  if (renderOn) await doRenderLocal();
}
// 旧接口兼容：setMdExt(true/false) 等同批量切换 5 个非标准扩展
async function setMdExt(on) { return setMdFeatures(!!on); }
function mdExtState() {
  return !!(mdFeatures.footnote || mdFeatures.deflist || mdFeatures.abbr || mdFeatures.sub || mdFeatures.sup);
}

// 大文件优化开关（设置里叫「大文件优化（关闭后大文件渲染变慢）」）。
// 它是给用户的取舍开关：关掉后大文件滚动变慢，但滚动条长度精确；切换后需要重渲染才生效。
function setVirtual(on) {
  virtualOn = !!on;
  writePrefBool(VIRTUAL_KEY, virtualOn);
  renderCache = null;
  window.__lastRenderData = null;
  shownKey = null;
  if (lastJob && lastJob.virtual && lastJob.dispose) lastJob.dispose();
  if (renderOn) doRenderLocal();
}
function virtualState() { return virtualOn; }
// 渲染视图里的链接统一拦截，杜绝点击后整个 WebView 被导航走
// （未保存现场丢失、窗口变成网页/404）。规则：
//   - #锚点：页内滚动，保持拦截；
//   - 安全外链（http/https/mailto/tel）：交系统默认浏览器打开（后端 open_external）；
//   - 其余（相对路径 / 未知协议）：一律拦截，仅提示，绝不导航当前窗口。
function openExternalUrl(url) {
  // 后端用 ShellExecuteW（不经 shell）打开外链，&、% 与中文是合法 URL 内容，应放行。
  // 前端只做协议白名单 + 控制字符校验，与后端一致；拦截时给明确提示，不再静默丢弃。
  const u = String(url);
  if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(u) || /[\u0000-\u001f\u007f]/.test(u)) {
    toast('已拦截不安全的链接');
    return;
  }
  return invoke('open_external', { url: u }).catch(() => {});
}
// 中键(auxclick)与右键(contextmenu)同样会触发导航/新窗口，统一拦截。
function onRenderLinkClick(e) {
  const a = e.target && e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.type === 'contextmenu') return;  // 右键：拦截掉导航即可，不弹提示
  const raw = a.getAttribute('href') || '';
  const href = normalizeUrl(raw);
  if (!href) return;
  if (href.startsWith('#')) {
    // 页内锚点：尝试滚到目标元素，找不到也不导航
    let id = href.slice(1);
    // 非法百分号编码（如 #100%）会让 decodeURIComponent 抛 URIError，不能让它打断点击处理
    try { id = decodeURIComponent(id); } catch (e) { /* 按原样查找 */ }
    let target = document.getElementById(id);
    if (!target) {
      try {
        const sel = window.CSS && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
        target = document.querySelector('#render-inner [name="' + sel + '"]');
      } catch (e) { target = null; }
    }
    if (target && target.scrollIntoView) target.scrollIntoView({ block: 'start' });
    return;
  }
  if (SAFE_URI_SCHEME.test(href)) { openExternalUrl(href); return; }
  // 相对路径等：不导航、不开窗，保持当前编辑现场
  toast('已拦截相对路径链接，避免离开应用；可用系统浏览器打开原文件');
}
['click', 'auxclick', 'contextmenu'].forEach(ev =>
  $('render-content').addEventListener(ev, onRenderLinkClick));
async function openRender() {
  if (renderOn) { closeRender(); return; }
  if (focusOn) closeFocus();   // 专注态下进入渲染：先退出专注
  if (currentLang() !== 'md') { toast('仅 Markdown 文件支持渲染'); return; }
  $('main').classList.add('hidden');
  $('render-view').classList.remove('hidden');
  renderOn = true;
  // 编辑区已隐藏：状态栏不再显示编辑器的光标行列与选区统计
  $('sb-pos').textContent = '渲染视图';
  $('sb-sel').classList.add('hidden');
  // 渲染视图下隐藏「语法」按钮，避免插入到看不见的编辑器
  $('btn-snippet').classList.add('hidden');
  // 原「渲染」按钮原地变为「返回」，不额外占一栏
  const rb = $('btn-render');
  rb.textContent = '返回';
  rb.title = '返回编辑 (Ctrl+R / Esc)';
  rb.classList.add('is-back');
  $('render-content').scrollTop = 0;
  // 异步：先插首屏再让出线程补剩余，不阻塞按钮反馈
  await doRenderLocal();
}
function closeRender() {
  // 停止仍在分帧补块的渲染任务，避免关掉视图后还在后台插 DOM。
  // 虚拟模式直接销毁（含 DOM）：重建只要几十毫秒，留着会泄漏 scroll 监听与高度数组，
  // 且下次打开时 scrollTop 已归零、窗口若还在旧位置就会看到空白。
  // 非虚拟模式画完的不取消——DOM 留着，下次可走增量补丁。
  ++renderToken;
  // 编辑触发的 300ms 防抖渲染若还没执行，退出渲染视图时必须取消，
  // 否则它会在已隐藏的渲染页里继续解析/写 DOM（还会把状态统计清成半截）。
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  if (renderJob) {
    if (renderJob.dispose) renderJob.dispose();
    else if (!renderJob.isDone()) renderJob.cancel();
    renderJob = null;
  }
  $('render-view').classList.add('hidden');
  $('main').classList.remove('hidden');
  renderOn = false;
  // 按钮显隐交给 updateLangButtons 统一判定：
  // 此时 render-view 已隐藏，md 文件恢复显示、非 md 保持隐藏，避免两处逻辑打架。
  updateLangButtons();
  const rb = $('btn-render');
  rb.textContent = '渲染';
  rb.title = '渲染 / 返回 (Ctrl+R)';
  rb.classList.remove('is-back');
  applyTheme(); // 恢复编辑主题（渲染页可能改过 dataset）
  if (view) { updatePos(); view.focus(); }
}
window.__render = openRender;

// ===== 专注模式 =====

// 点击「专注」后原地变「返回」，只保留工具栏这一栏的返回按钮、编辑区与状态栏，
// 隐藏页签栏、大纲抽屉、字数框、顶部底部跳转及其余工具栏按钮。
function openFocus() {
  if (focusOn) { closeFocus(); return; }
  if (renderOn) closeRender();  // 与渲染互斥
  focusOn = true;
  document.documentElement.classList.add('focus-mode');
  if (outlineOpen) toggleOutline(false);
  const fb = $('btn-focus');
  fb.textContent = '返回';
  fb.title = '退出专注模式 (Esc)';
  fb.classList.add('is-back');
  if (view) view.focus();
}
function closeFocus() {
  if (!focusOn) return;
  focusOn = false;
  document.documentElement.classList.remove('focus-mode');
  const fb = $('btn-focus');
  fb.textContent = '专注';
  fb.title = '专注模式（隐藏干扰，仅留编辑区与状态栏）';
  fb.classList.remove('is-back');
  if (view) view.focus();
}
window.__focus = openFocus;
window.__closeFocus = closeFocus;
// 一键跳到顶部：编辑态把光标和视口移到文首；渲染态把渲染内容滚到顶
function jumpToTop() {
  if (renderOn) {
    const rc = $('render-content');
    if (rc) rc.scrollTop = 0;
    return;
  }
  if (!view) return;
  view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
  view.focus();
}
window.__jumpToTop = jumpToTop;
// 一键跳到底部：编辑态把光标和视口移到文末；渲染态把渲染内容滚到底
function jumpToBottom() {
  if (renderOn) {
    const rc = $('render-content');
    if (rc) rc.scrollTop = rc.scrollHeight;
    return;
  }
  if (!view) return;
  const end = view.state.doc.length;
  view.dispatch({ selection: { anchor: end }, scrollIntoView: true });
  view.focus();
}
window.__jumpToBottom = jumpToBottom;
// 编辑内容变化时若正在渲染，实时刷新渲染视图（防抖）
let renderTimer = null;
window.__onDocChanged = (u) => {
  onDocChangedWord(u);
  if (renderOn && currentLang() === 'md') {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(doRenderLocal, 300);
  }
};

// ===== 崩溃快照 =====

// 把当前所有脏页签写成一个快照；无脏页签则清理快照目录。
// onFail 可选：写入/清理失败时回调（用于回滚节流锚点）。
// 快照写盘 / 清理按调用顺序串行执行：后端命令已改为异步（不占主线程），
// 若不串行，关闭前的 clear_snapshots 可能与仍在途的 write_snapshot 交错，
// 让一份过期快照在清理之后落盘，下次启动凭空多出一次恢复询问。
let snapshotChain = Promise.resolve();
function enqueueSnapshot(fn) {
  const p = snapshotChain.then(fn, fn);
  snapshotChain = p.catch(() => {});
  return p;
}
function clearSnapshots() { return enqueueSnapshot(() => invoke('clear_snapshots')); }

function writeSnapshotNow(onFail) {
  // 先确保当前页签的最新内容同步回 cmState（与 onUpdate 双保险）
  if (view && tabs[activeTab]) tabs[activeTab].cmState = view.state;
  // 快照所有有未保存改动的页签，避免多页签时崩溃只恢复一个
  // 兜底：个别页签 cmState 异常时跳过而非抛错，保证其余页签仍被保护
  // 超大文档（>20MB）跳过快照：20MB 全文 JSON.stringify + 过 IPC + 每 30 秒写盘，
  // 会阻塞主线程上百毫秒并反复搬运全文。超大文档靠磁盘原文件保护，快照只覆盖中小文档。
  const SNAPSHOT_DOC_MAX = 20 * 1024 * 1024;
  // 单文档上限之外再加总量上限：所有脏页签的全文会一起序列化成一个 JSON 写盘，
  // 没有总量上限时「10 个 19MB 脏页签」= 每次快照约 190MB、磁盘保留 3 份约 570MB。
  const SNAPSHOT_TOTAL_MAX = 40 * 1024 * 1024;
  // 活动页签优先，其余按页签顺序填充预算
  const ordered = tabs.slice();
  const cur = ordered.splice(activeTab, 1)[0];
  if (cur) ordered.unshift(cur);
  const docs = [];
  let total = 0;
  for (const t of ordered) {
    if (!t || !t.dirty || !t.cmState || !t.cmState.doc) continue;
    const len = t.cmState.doc.length;
    if (len > SNAPSHOT_DOC_MAX || total + len > SNAPSHOT_TOTAL_MAX) {
      // 超大文档被跳过快照时给一次提示，避免用户误以为全都受保护
      if (!snapshotSkipWarned) { snapshotSkipWarned = true; toast('部分超大文档未纳入崩溃快照'); }
      continue;
    }
    total += len;
    docs.push({
      path: t.path || '', content: t.cmState.doc.toString(),
      encoding: t.encoding || 'utf-8', newline: t.newline || 'LF',
      // 未命名页签没有扩展名可推断，不带上它的话恢复后 Markdown 会退化成纯文本
      defaultExt: t.defaultExt || 'md',
    });
  }
  const p = docs.length ? enqueueSnapshot(() => invoke('write_snapshot', { docs })) : clearSnapshots();
  // 吞掉错误并回传 onFail：快照失败不该让已成功的主流程（保存/另存）报错，
  // 也不该变成未处理的 promise rejection。
  // 成功返回 true、失败返回 false；失败提示交给调用方的 onFail。
  return p.then(() => {
    const el = $('sb-snap'); if (el) el.classList.add('hidden');
    return true;
  }, (e) => {
    if (onFail) onFail(e);
    return false;
  });
}
// 快照失败提示：5 分钟内最多一次、时长加长，降低被后续 toast 覆盖的概率
let snapshotWarnedAt = 0;
function warnSnapshot(e) {
  const el = $('sb-snap');
  if (el) { el.title = '崩溃恢复快照写入失败：' + e; el.classList.remove('hidden'); }
  const now = Date.now();
  if (now - snapshotWarnedAt < 5 * 60 * 1000) return;
  snapshotWarnedAt = now;
  toast('崩溃恢复快照写入失败：' + e, 6000);
}
function scheduleSnapshot() {
  const now = Date.now();
  if (now - lastSnapshot < state.snapshotInterval * 1000) return;
  // 只在写入命令真正发出后才推进时间锚点；失败则回退，允许下一轮重试，
  // 避免写入失败后 30 秒内完全没有崩溃保护。
  const prev = lastSnapshot;
  lastSnapshot = now;
  writeSnapshotNow((e) => { lastSnapshot = prev; warnSnapshot(e); });
}

// ===== 配置 =====

async function saveConfig() {
  try {
    await invoke('write_config', { config: {
      theme: state.theme, fontFamily: state.fontFamily, fontSize: state.fontSize,
      newlineDefault: state.newline, encodingDefault: state.encoding, wordMode: state.wordMode,
      langMode: state.langMode, lineNumbers: state.lineNumbers, autoWrap: state.autoWrap,
      snapshotInterval: state.snapshotInterval, recentLimit: state.recentLimit,
      recentFiles: state.recentFiles, lastFile: state.path,
      windowState: { width: 0, height: 0, x: 0, y: 0, maximized: false },
      followSystem: state.followSystem,
    }});
  } catch (e) { /* 配置写入失败静默 */ }
}
// 把任意值安全地夹到 [min,max] 的整数，抵御损坏/篡改的配置
function clampInt(v, def, min, max) {
  // 缺失 / null / 空串 / 布尔不是数字：回退默认值，而不是被 Number() 悄悄变成 0 再夹到下限。
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return def;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def;
}
// 把配置对象应用到 state（拆出来是为了让 bootstrap 一次拿到的 config 也能复用同一份校验逻辑）
function applyConfigObject(c) {
  if (!c || typeof c !== 'object') return;   // 配置结构异常，整体回退默认
  {
    // recentFiles 必须是字符串数组，否则 addRecent 的 .filter 会抛错导致后续初始化中断
    const recent = Array.isArray(c.recentFiles)
      ? c.recentFiles.filter(p => typeof p === 'string')
      : [];
    const recentLimit = clampInt(c.recentLimit, 10, 0, 50);
    // 字体名会写进 CSS 自定义属性与设置下拉，限制长度并拒绝引号/反斜杠/控制字符，
    // 避免损坏或篡改的配置破坏 --editor-font 的引号配对。
    const rawFont = typeof c.fontFamily === 'string' ? c.fontFamily.trim() : '';
    const fontFamily = rawFont && rawFont.length <= 80 && !/[\u0000-\u001f\u007f"\\]/.test(rawFont)
      ? rawFont : 'Source Han Serif SC';
    Object.assign(state, {
      theme: THEME_NAMES[c.theme] ? c.theme : 'yellow',
      followSystem: c.followSystem !== false, // 缺省跟随系统（首次打开）
      fontFamily,
      fontSize: clampInt(c.fontSize, 14, 8, 40),
      wordMode: ['word','char','auto','auto-char'].includes(c.wordMode) ? c.wordMode : 'word',
      langMode: ['auto','md','text'].includes(c.langMode) ? c.langMode : 'auto',
      lineNumbers: c.lineNumbers !== false, autoWrap: c.autoWrap !== false,
      snapshotInterval: clampInt(c.snapshotInterval, 30, 5, 300),
      recentLimit,
      recentFiles: recent,
      // 编码/换行必须限定在后端认识的枚举内，否则保存时编码异常
      encoding: ['utf-8','utf-8-bom','gbk','utf-16le','utf-16be'].includes(c.encodingDefault) ? c.encodingDefault : 'utf-8',
      newline: ['LF','CRLF','CR'].includes(c.newlineDefault) ? c.newlineDefault : 'LF',
    });
    // 最近文件列表同样按 recentLimit 截断，不能用损坏配置里的超长数组撑爆菜单/配置。
    state.recentFiles = state.recentFiles.slice(0, recentLimit);
  }
}

async function loadConfig(c) {
  try {
    if (c === undefined) c = await invoke('read_config');
    applyConfigObject(c);
  } catch (e) { /* 配置损坏回退默认 */ }
}

// 启动数据：优先用后端 bootstrap（一次 IPC 拿齐 config + 启动文件 + 崩溃快照）；
// 二进制不支持该命令时自动退回三次独立调用，保证兼容。
async function loadBootstrapData() {
  try {
    const b = await invoke('bootstrap');
    if (b && typeof b === 'object' && b.config) {
      return { config: b.config, launchFile: b.launchFile || null, snapshot: b.snapshot || null, merged: true };
    }
  } catch (e) { /* 二进制不支持 bootstrap 命令 */ }
  let config = null, launchFile = null, snapshot = null;
  try { config = await invoke('read_config'); } catch (e) {}
  try { launchFile = await invoke('get_launch_file'); } catch (e) {}
  try { snapshot = await invoke('read_latest_snapshot'); } catch (e) {}
  return { config, launchFile, snapshot, merged: false };
}

// ===== 文件操作 =====

function addRecent(path) {
  if (!path || typeof path !== 'string') return;
  if (!Array.isArray(state.recentFiles)) state.recentFiles = []; // 兜底：结构异常也不崩溃
  state.recentFiles = [path, ...state.recentFiles.filter(p => typeof p === 'string' && p !== path)]
    .slice(0, Math.max(0, state.recentLimit));
  saveConfig();
}
function syncTabMeta() {
  const t = tabs[activeTab];
  if (!t) return;
  t.path = state.path; t.defaultExt = state.defaultExt; t.size = state.size;
  t.encoding = state.encoding; t.newline = state.newline; t.mtime = state.mtime;
}
function markCurrentStale() {
  state.wordStale = true;
  if (tabs[activeTab]) tabs[activeTab].wordStale = true;
  updateWordCountDisplay();
}
// 把文件信息载入到「当前页签」（覆盖式）。调用方需先处理当前页签是否有未保存内容。
function loadFileIntoTab(info) {
  if (!info || typeof info !== 'object') { toast('文件内容无效'); return; }
  if (renderOn) closeRender();  // 渲染态下打开/拖入文件要退回编辑视图
  if (focusOn) closeFocus();
  const path = typeof info.path === 'string' ? info.path : '';
  state.path = path; state.size = Number(info.size) || 0;
  state.mtime = Number(info.mtime) || 0;   // 记下打开时的磁盘 mtime
  const ext = (path.split('.').pop() || '').toLowerCase();
  state.defaultExt = ['md', 'markdown', 'mdown'].includes(ext) ? 'md' : 'txt';
  replaceDoc(typeof info.content === 'string' ? info.content : ''); setDirty(false); syncTabMeta();
  refreshStatus(info); refreshTitle(); renderTabs(); addRecent(path);
  markCurrentStale();
  if (window.__onFileOpen) window.__onFileOpen();
}
// 打开/拖放文件时，若当前页签有未保存内容，让用户选择如何处理，避免静默覆盖。
function askOpenTarget(info, sourceLabel) {
  return new Promise((resolve) => {
    const curName = tabName(tabs[activeTab]);
    const targetLabel = (typeof info.path === 'string' && info.path) ? info.path.split(/[\\/]/).pop() : sourceLabel;
    const m = ensureModal('open-target-panel', '打开文件',
      '<div class="modal-note">当前页签「' + escapeHtml(curName) + '」有未保存的修改。<br>' +
      '即将打开：<b>' + escapeHtml(targetLabel) + '</b></div>' +
      '<div class="modal-actions">' +
        '<button id="ot-newtab">在新页签打开</button>' +
        '<button id="ot-overwrite" class="btn-secondary">覆盖当前页签</button>' +
        '<button id="ot-cancel" class="btn-secondary">取消</button>' +
      '</div>');
    // ensureModal 复用旧节点时不更新 innerHTML，这里手动刷新文案，
    // 否则第二次遇"当前页签有未保存内容"时弹窗显示的还是第一次的文件名。
    m.querySelector('.modal-note').innerHTML = '当前页签「' + escapeHtml(curName) + '」有未保存的修改。<br>' +
      '即将打开：<b>' + escapeHtml(targetLabel) + '</b>';
    m.classList.remove('hidden');
    const done = (choice) => { m.classList.add('hidden'); resolve(choice); };
    $('ot-newtab').onclick = () => done('newtab');
    $('ot-overwrite').onclick = () => done('overwrite');
    $('ot-cancel').onclick = () => done('cancel');
    m.querySelector('.modal-x').onclick = () => done('cancel');
  });
}
async function openOrDropFile(info, sourceLabel) {
  if (!info || typeof info !== 'object') return;
  // 后端回包字段不可信：path 非字符串时按未命名处理，避免后续 split 抛错中断打开流程。
  const infoPath = typeof info.path === 'string' ? info.path : '';
  const baseName = infoPath.split(/[\\/]/).pop();
  const cur = tabs[activeTab];
  // 只看 dirty，不能再看 trim()：用户把内容删到只剩空白后 dirty 仍为真，
  // 旧条件会跳过确认直接覆盖（刚输入/刚清空的内容被静默丢弃）。
  if (cur && cur.dirty) {
    const choice = await askOpenTarget(info, sourceLabel);
    if (choice === 'cancel') return;
    if (choice === 'newtab') {
      saveActiveTab();
      const ext = (infoPath.split('.').pop() || '').toLowerCase();
      newTab(['md', 'markdown', 'mdown'].includes(ext) ? 'md' : 'txt');
      loadFileIntoTab(info);
      toast(`已在新页签打开：${baseName}`);
      return;
    }
    // overwrite：继续用当前页签
  }
  loadFileIntoTab(info);
  toast(`已打开：${baseName}`);
}
async function openFile() {
  try {
    const info = await invoke('open_file');
    await openOrDropFile(info, '新文件');
  } catch (e) { if (e !== '未选择文件') toast('打开失败：' + e); }
}
// ===== 最近文件菜单 =====
// 列表来自 state.recentFiles（配置持久化；bootstrap 时后端已把它们登记进白名单）。
// 路径可能已失效（文件被删除/改名），read_path 失败时 toast 提示，不崩溃。
function closeRecentMenu() {
  const m = $('recent-menu');
  if (m) m.classList.add('hidden');
}
function renderRecentMenu() {
  const m = $('recent-menu');
  if (!m) return;
  m.innerHTML = '';
  const list = Array.isArray(state.recentFiles) ? state.recentFiles.filter(p => typeof p === 'string' && p) : [];
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'recent-empty';
    d.textContent = '暂无最近文件';
    m.appendChild(d);
    return;
  }
  for (const p of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-item';
    btn.title = p;
    const nm = document.createElement('span');
    nm.className = 'recent-name';
    nm.textContent = p.split(/[\\/]/).pop() || p;
    const pt = document.createElement('span');
    pt.className = 'recent-path';
    pt.textContent = p;
    btn.appendChild(nm);
    btn.appendChild(pt);
    btn.onclick = () => { closeRecentMenu(); openRecentFile(p); };
    m.appendChild(btn);
  }
}
async function openRecentFile(path) {
  try {
    const info = await invoke('read_path', { path });
    await openOrDropFile(info, '最近文件');
  } catch (e) {
    toast('打开失败：' + e);
  }
}
function toggleRecentMenu() {
  const m = $('recent-menu');
  if (!m) return;
  if (!m.classList.contains('hidden')) { closeRecentMenu(); return; }
  renderRecentMenu();
  m.classList.remove('hidden');
}
// 保存前确认磁盘文件是否被外部改动。
// 返回 'overwrite'（继续覆盖）/ 'saveas'（另存为）/ 'cancel'（取消）；无法判断时不拦。
// path / mtime 由调用方在弹框前捕获：确认框不是模态遮罩，期间用户可能切页签。
async function confirmExternalChange(path, mtime) {
  if (!path || !mtime) return 'overwrite';   // 首次保存或无法判断时不拦
  let diskMtime;
  try { diskMtime = Number(await invoke('check_mtime', { path })) || 0; }
  catch (e) { return 'overwrite'; }   // 检查失败不阻断保存
  // 区分"文件不存在"(0)与"从未保存过"：已登记路径却 mtime=0 说明文件被外部删除
  if (!diskMtime && path) {
    return new Promise((resolve) => {
      const m = ensureModal('file-gone-panel', '文件已被删除',
        '<div class="modal-note">「' + escapeHtml(path.split(/[\\/]/).pop()) + '」在简记之外被删除。<br>继续保存将重新创建该文件。</div>' +
        '<div class="modal-actions"><button id="fg-create">仍要创建</button>' +
        '<button id="fg-saveas" class="btn-secondary">另存为</button>' +
        '<button id="fg-cancel" class="btn-secondary">取消</button></div>');
      // ensureModal 复用旧节点时不会更新 innerHTML，这里手动刷新文案节点，
      // 否则关闭时连续多个被删文件都显示第一个文件名。
      m.querySelector('.modal-note').innerHTML = '「' + escapeHtml(path.split(/[\\/]/).pop()) + '」在简记之外被删除。<br>继续保存将重新创建该文件。';
      m.classList.remove('hidden');
      const done = (v) => { m.classList.add('hidden'); resolve(v); };
      $('fg-create').onclick = () => done('overwrite');
      $('fg-saveas').onclick = () => done('saveas');
      $('fg-cancel').onclick = () => done('cancel');
      m.querySelector('.modal-x').onclick = () => done('cancel');
    });
  }
  if (diskMtime === mtime) return 'overwrite';
  return new Promise((resolve) => {
    const m = ensureModal('ext-change-panel', '文件已被外部修改',
      '<div class="modal-note">检测到「' + escapeHtml(path.split(/[\\/]/).pop()) +
      '」在简记之外被其他程序改动。<br>继续保存会覆盖磁盘上的改动。</div>' +
      '<div class="modal-actions">' +
        '<button id="ec-overwrite">仍然覆盖</button>' +
        '<button id="ec-saveas" class="btn-secondary">另存为</button>' +
        '<button id="ec-cancel" class="btn-secondary">取消</button>' +
      '</div>');
    // 复用弹窗时刷新文案，避免第二个被外部改的文件显示第一个文件名
    m.querySelector('.modal-note').innerHTML = '检测到「' + escapeHtml(path.split(/[\\/]/).pop()) +
      '」在简记之外被其他程序改动。<br>继续保存会覆盖磁盘上的改动。';
    m.classList.remove('hidden');
    const done = (v) => { m.classList.add('hidden'); resolve(v); };
    $('ec-overwrite').onclick = () => done('overwrite');
    $('ec-saveas').onclick = () => done('saveas');
    $('ec-cancel').onclick = () => done('cancel');
    m.querySelector('.modal-x').onclick = () => done('cancel');
  });
}
// 保存串行：save_file 已改为异步命令，两次重叠的保存可能乱序落盘（旧内容覆盖新内容）。
// 同一时间只跑一个保存任务；执行期间再来的请求按类型去重排队，当前任务结束后依次补跑——
// 补跑读到的是最新内容，不会让新输入丢在磁盘外；用户取消 / 保存失败时清空队列，避免重复弹框。
let saving = false;
const pendingSaveKinds = [];   // 保存进行中又来的请求（'file' | 'as'，去重保序）
let saveIdleWaiters = [];
let closing = false;           // 关闭确认框打开期间不再接受新的保存请求（避免与关闭保存并发写同一文件）
function requestSave(kind) {
  if (closing) return;
  if (saving) { if (!pendingSaveKinds.includes(kind)) pendingSaveKinds.push(kind); return; }
  saving = true;
  (async () => {
    try {
      await runSave(kind);
      while (pendingSaveKinds.length) await runSave(pendingSaveKinds.shift());
    } catch (e) {
      pendingSaveKinds.length = 0;
      toast('保存失败：' + e);
    } finally {
      saving = false;
      saveIdleWaiters.splice(0).forEach(r => r());
    }
  })();
}
async function runSave(kind) { if (kind === 'as') await saveAsFileInner(); else await saveFileInner(); }
function whenSaveIdle() {
  if (!saving) return Promise.resolve();
  return new Promise(res => saveIdleWaiters.push(res));
}
function saveFile() { requestSave('file'); }
async function saveFileInner() {
  // 先捕获保存对象再弹确认框：确认框不是模态遮罩，期间用户可能切页签 / 关页签
  const t = tabs[activeTab];
  const path = state.path;
  const mtime = state.mtime;
  const encoding = state.encoding, newline = state.newline;
  if (!path) return saveAsFileInner();
  const decision = await confirmExternalChange(path, mtime);
  if (decision === 'saveas') return saveAsFileInner();
  // 用户取消：清空排队中的保存，避免取消后立刻又弹一次
  if (decision !== 'overwrite') { pendingSaveKinds.length = 0; return; }
  // 确认框期间保存对象变了（切了页签 / 关了页签）：放弃这次保存，让用户重新发起
  if (!t || tabs[activeTab] !== t || state.path !== path) {
    pendingSaveKinds.length = 0;
    toast('保存对象已变更，请重新保存');
    return;
  }
  const docAtStart = view ? view.state.doc : null;
  try {
    const info = await invoke('save_file', { path, content: getContent(), encoding, newline });
    // 只有被保存的页签内容在保存期间没变过才清脏；期间继续输入则保持脏标记，由补跑的那次保存处理
    const unchanged = !!(t && t.cmState && t.cmState.doc === docAtStart);
    // 结果写回被保存的页签本身；用对象身份判断它是否仍是活动页签（期间关掉页签会让下标位移）
    if (t) {
      t.dirty = !unchanged;
      t.mtime = Number(info.mtime) || 0; t.size = info.size; t.encoding = info.encoding; t.newline = info.newline;
    }
    if (t && tabs[activeTab] === t) {
      state.mtime = Number(info.mtime) || 0;
      state.dirty = !unchanged;
      refreshStatus(info); syncTabMeta(); refreshTitle();
    }
    renderTabs();
    addRecent(path);
    toast('已保存');
    // 快照不阻塞保存反馈；失败时在状态栏留标记并提示一次
    writeSnapshotNow(warnSnapshot);
  } catch (e) { pendingSaveKinds.length = 0; toast('保存失败：' + e); }
}
function saveAsFile() { requestSave('as'); }
async function saveAsFileInner() {
  try {
    const ext = state.path ? (state.path.split('.').pop() || '').toLowerCase() : (state.defaultExt || 'md');
    const t = tabs[activeTab];
    const docAtStart = view ? view.state.doc : null;
    const info = await invoke('save_as_file', { content: getContent(), encoding: state.encoding, newline: state.newline, suggest_ext: ext });
    const name = info.path.split(/[\\/]/).pop();
    const unchanged = !!(t && t.cmState && t.cmState.doc === docAtStart);
    // 新路径写回被保存的页签本身（用对象身份判断它是否仍是活动页签）
    if (t) {
      t.path = info.path; t.mtime = Number(info.mtime) || 0; t.size = info.size;
      t.encoding = info.encoding; t.newline = info.newline; t.dirty = !unchanged;
    }
    if (t && tabs[activeTab] === t) {
      state.path = info.path; state.mtime = Number(info.mtime) || 0; state.dirty = !unchanged;
      refreshStatus(info); syncTabMeta(); refreshTitle();
    }
    renderTabs();
    addRecent(info.path);
    toast('已另存为：' + name);
    writeSnapshotNow(warnSnapshot);
  } catch (e) {
    pendingSaveKinds.length = 0;   // 取消另存 / 失败：不再补跑
    if (e !== '未选择保存位置') toast('另存失败：' + e);
  }
}
// 新建：弹对话框选类型，再开新页签（不动当前页签内容）
function newFile() {
  const m = ensureModal('new-panel', '新建文件', `
    <div class="modal-note">选择新文件的类型，将在新页签中打开，当前内容不会丢失。</div>
    <div class="new-type-list">
      <label class="new-type-item"><input type="radio" name="newtype" value="md" checked>
        <span><b>Markdown 文档</b> <small>(.md) — 可渲染排版</small></span></label>
      <label class="new-type-item"><input type="radio" name="newtype" value="txt">
        <span><b>纯文本</b> <small>(.txt) — 纯源码</small></span></label>
      <label class="new-type-item"><input type="radio" name="newtype" value="py">
        <span><b>Python 脚本</b> <small>(.py) — 纯源码，不渲染</small></span></label>
    </div>
    <div class="modal-actions"><button id="new-ok">新建</button><button id="new-cancel">取消</button></div>
  `);
  m.classList.remove('hidden');
  $('new-cancel').onclick = () => m.classList.add('hidden');
  $('new-ok').onclick = () => {
    const picked = (document.querySelector('input[name="newtype"]:checked') || {}).value || 'md';
    m.classList.add('hidden');
    newTab(picked);
  };
}

// ===== 设置与帮助 =====

function ensureModal(id, title, bodyHtml) {
  let m = $(id);
  if (!m) {
    m = document.createElement('div'); m.id = id; m.className = 'overlay hidden';
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    m.innerHTML = `<div class="modal-box"><div class="modal-head">${title}<span class="modal-x" role="button" aria-label="关闭" tabindex="0">×</span></div><div class="modal-body">${bodyHtml}</div></div>`;
    document.body.appendChild(m);
    m.querySelector('.modal-x').onclick = () => m.classList.add('hidden');
  }
  return m;
}
// 设置页主题区：8 个迷你窗口样式预览卡片（类似 Typora 的主题选择），点击即时预览
const THEME_PREVIEW_ORDER = ['follow', 'white', 'yellow', 'green', 'chinared', 'purple', 'black', 'inkgreen'];
function themeMiniWindowHtml() {
  return '<span class="tp-win">'
    + '<span class="tp-title"><i></i><i></i><i></i></span>'
    + '<span class="tp-toolbar"><u></u><u></u><u></u></span>'
    + '<span class="tp-tabs"><b></b><b class="on"></b></span>'
    + '<span class="tp-editor"><em class="l1"></em><em class="l2"></em><em class="l3"></em><em class="l4"></em><em class="l5"></em></span>'
    + '<span class="tp-status"></span>'
    + '</span>';
}
function themeCardHtml(v) {
  const label = v === 'follow' ? '跟随系统' : (THEME_NAMES[v] || v);
  const preview = v === 'follow'
    ? `<span class="theme-preview theme-preview-follow" aria-hidden="true">`
      + `<span class="tp-half" data-theme="white">${themeMiniWindowHtml()}</span>`
      + `<span class="tp-half" data-theme="black">${themeMiniWindowHtml()}</span></span>`
    : `<span class="theme-preview" data-theme="${v}" aria-hidden="true">${themeMiniWindowHtml()}</span>`;
  return `<button type="button" class="theme-card" data-v="${v}" title="${escapeHtml(label)}" aria-pressed="false">`
    + preview + `<span class="theme-card-name">${escapeHtml(label)}</span></button>`;
}

function openSettings() {
  // 记录进入时的主题原状，供「取消/×/Esc」回滚即时预览（不写 state、不动 paint 缓存）
  const themeOrig = { value: state.followSystem ? 'follow' : state.theme, follow: state.followSystem, theme: state.theme };
  const m = ensureModal('settings-panel', '设置', `
    <div class="set-sec">
      <div class="set-sec-title">外观</div>
      <div class="set-row set-row-theme"><span class="set-k">主题</span>
        <div class="theme-cards" id="theme-cards">
          ${THEME_PREVIEW_ORDER.map(themeCardHtml).join('')}
        </div>
        <input type="hidden" id="set-theme" value="follow">
      </div>
      <div class="modal-note" style="margin-top:4px">点选即预览 8 个窗口样式；点「保存设置」才生效，「取消」恢复原主题。</div>
      <label><span class="set-k">字体：</span><select id="set-font"></select></label>
      <label><span class="set-k">字号：</span><input id="set-size" type="number" min="8" max="40" value="14"> pt</label>
      <label class="set-check"><input id="set-linenum" type="checkbox"> 显示行号</label>
      <label class="set-check"><input id="set-wrap" type="checkbox"> 自动换行</label>
      <label class="set-check"><input id="set-syntax" type="checkbox"> Markdown 语法高亮（仅当前可见行）</label>
      <label class="set-check"><input id="set-selmatch" type="checkbox"> 选中文字时高亮相同文字</label>
      <div class="modal-note" style="margin-top:-4px">开启后，选中一个词或短语，编辑区会标出当前可见行里所有相同文字；默认关闭，不影响编辑性能。</div>
    </div>
    <div class="set-sec">
      <div class="set-sec-title">编辑</div>
      <label><span class="set-k">字数模式：</span><select id="set-wordmode"><option value="word">字数·手动（不含标点空格）</option><option value="char">字符数·手动（全部）</option><option value="auto">字数·自动实时（不含标点空格）</option><option value="auto-char">字符数·自动实时（全部）</option></select></label>
      <label><span class="set-k">新文件编码：</span><select id="set-encoding"><option value="utf-8">UTF-8</option><option value="utf-8-bom">UTF-8 BOM</option><option value="gbk">GBK</option><option value="utf-16le">UTF-16LE</option><option value="utf-16be">UTF-16BE</option></select></label>
      <label><span class="set-k">新文件换行：</span><select id="set-newline"><option value="LF">LF</option><option value="CRLF">CRLF</option><option value="CR">CR</option></select></label>
      <label><span class="set-k">文件类型：</span><select id="set-lang"><option value="auto">自动识别</option><option value="md">Markdown</option><option value="text">纯文本</option></select></label>
      <label><span class="set-k">快照间隔：</span><input id="set-snap" type="number" min="5" max="300" value="30"> 秒</label>
      <div class="set-row set-row-md"><span class="set-k">Markdown 语法</span>
        <div class="md-feature-grid" id="md-feature-grid">
          ${MD_FEATURE_DEFS.map(d =>
            `<label class="md-feature-item" title="${escapeHtml(d.hint)}">`
            + `<input type="checkbox" data-md-feature="${d.key}">`
            + `<span class="md-feature-name">${escapeHtml(d.label)}</span>`
            + `<span class="md-feature-hint">${escapeHtml(d.hint)}</span></label>`).join('')}
        </div>
      </div>
      <div class="modal-note set-note">每项可独立开关，只有开启时「渲染」才加载对应组件并解释该语法（不拖慢启动）；编辑区与保存内容不受影响。数学公式由本地 KaTeX 离线排版。</div>
      <label class="set-check"><input id="set-virtual" type="checkbox"> 大文件优化（关闭后大文件渲染变慢）</label>
      <div class="modal-note set-note">文档超过约 2,000 个块或 1.5 万个元素（通常约 2MB 以上）时生效：只渲染视口附近内容，滚动更顺；
        滚动条总长度是估算值，会略短于实际，属已知取舍。</div>
    </div>
    <div class="set-sec">
      <div class="set-sec-title">文件</div>
      <label><span class="set-k">最近文件数：</span><input id="set-recent" type="number" min="0" max="50" value="10"></label>
      <div class="assoc-row">
        <button id="set-assoc">关联打开方式</button>
        <button id="set-assoc-reset" class="btn-secondary">恢复系统默认</button>
      </div>
    </div>
    <div class="set-sec set-sec-danger">
      <div class="set-sec-title">数据（谨慎操作）</div>
      <div class="cleanup-section" style="margin-top:0;border-top:none;padding-top:0">
        <div class="cleanup-usage" id="set-cleanup-usage">正在统计缓存占用…</div>
        <div class="assoc-row">
          <button id="set-cleanup" class="btn-secondary">清理缓存数据</button>
          <button id="set-recent-clear" class="btn-secondary">清空最近文件记录</button>
        </div>
        <div class="modal-note">仅清理崩溃快照、遗留渲染缓存与写入临时文件；不会删除笔记文件、配置或窗口状态。有未保存内容时建议先保存再清理。</div>
      </div>
    </div>
    <details class="help-fold">
      <summary>帮助与关于（快捷键 / 版本）</summary>
      <h3>快捷键</h3>
      <table class="help-table">
        <tr><td>新建</td><td>Ctrl+N</td></tr>
        <tr><td>打开</td><td>Ctrl+O</td></tr>
        <tr><td>保存</td><td>Ctrl+S</td></tr>
        <tr><td>另存为</td><td>Ctrl+Shift+S</td></tr>
        <tr><td>关闭当前页签</td><td>Ctrl+W</td></tr>
        <tr><td>渲染</td><td>Ctrl+R</td></tr>
        <tr><td>查找</td><td>Ctrl+F</td></tr>
        <tr><td>替换</td><td>Ctrl+H</td></tr>
        <tr><td>大纲抽屉</td><td>Ctrl+Shift+O</td></tr>
      </table>
      <div class="modal-note">简记 v2027.1.2<br>技术栈：Tauri 2 + Rust + CodeMirror 6 + markdown-it<br>纯文本、UTF-8、完全离线</div>
    </details>
    <div class="modal-actions"><button id="set-save">保存设置</button><button id="set-cancel">取消</button></div>
  `);
  m.classList.remove('hidden');

  // === 主题窗口预览卡片：选中态回填 + 即时预览 ===
  // 即时预览只改 documentElement.dataset.theme 与状态栏文字，不写 state、不写 paint 缓存。
  // 因此取消/×/Esc 关闭时只要把 dataset.theme 恢复成进入时的值即可，无副作用。
  const themeHidden = $('set-theme');
  themeHidden.value = themeOrig.value;
  const themeCards = [...m.querySelectorAll('.theme-cards .theme-card')];
  const resolvedTheme = (v) => v === 'follow'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'black' : 'white')
    : v;
  const markThemeCard = (v) => {
    themeCards.forEach(b => {
      const on = b.dataset.v === v;
      b.classList.toggle('sel', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  };
  const paintPreview = (v) => {
    const t = resolvedTheme(v);
    document.documentElement.dataset.theme = t;
    $('sb-theme').textContent = v === 'follow' ? '跟随系统' : (THEME_NAMES[t] || t);
    themeHidden.value = v;
    markThemeCard(v);
  };
  themeCards.forEach(b => {
    b.onclick = () => paintPreview(b.dataset.v);
  });
  markThemeCard(themeOrig.value);
  // 关闭弹窗时把主题界面恢复原状（state 从未被预览改写，此处只动 DOM）
  m._restoreTheme = () => {
    document.documentElement.dataset.theme = resolvedTheme(themeOrig.value);
    $('sb-theme').textContent = themeOrig.value === 'follow' ? '跟随系统' : (THEME_NAMES[themeOrig.theme] || themeOrig.theme);
  };

  // 字体下拉：异步读取系统中文字体填充（过滤纯英文字体）
  const fontSel = $('set-font');
  fontSel.innerHTML = '<option value="' + escapeHtml(state.fontFamily) + '">' + escapeHtml(state.fontFamily) + '</option>';
  (async () => {
    try {
      let fonts = await invoke('list_system_fonts');
      if (!Array.isArray(fonts)) throw new Error('empty');
      fonts = fonts.filter(f => isCjkFont(f)); // 双保险：前端再过滤一次英文字体
      if (fonts.length === 0) throw new Error('empty');
      // 当前字体若不在列表中（旧配置残留的英文字体），移除其占位项
      const curInList = fonts.includes(state.fontFamily);
      if (!curInList) fontSel.innerHTML = '';
      const ordered = curInList
        ? [state.fontFamily, ...fonts.filter(f => f !== state.fontFamily)]
        : fonts;
      fontSel.innerHTML = ordered.map(f =>
        '<option value="' + escapeHtml(f) + '">' + escapeHtml(f) + '</option>').join('');
      // 选中当前字体；若已不在列表则退而选第一项中文字体
      fontSel.value = curInList ? state.fontFamily : fonts[0];
    } catch (e) {
      // 读取失败时保留占位项，不影响其它设置
    }
  })();
  $('set-size').value = state.fontSize;
  $('set-encoding').value = state.encoding; $('set-newline').value = state.newline;
  $('set-wordmode').value = state.wordMode; $('set-lang').value = state.langMode || 'auto';
  $('set-linenum').checked = state.lineNumbers; $('set-wrap').checked = state.autoWrap;
  $('set-syntax').checked = syntaxOn;
  $('set-selmatch').checked = selMatchOn;
  m.querySelectorAll('input[data-md-feature]').forEach(cb => {
    cb.checked = !!mdFeatures[cb.dataset.mdFeature];
  });
  $('set-virtual').checked = virtualOn;
  $('set-snap').value = state.snapshotInterval; $('set-recent').value = state.recentLimit;
  $('set-assoc').onclick = async () => {
    if (!confirm('确定要把 .md / .txt 等文档的打开方式关联到「简记」吗？')) return;
    try {
      const msg = await invoke('set_file_associations');
      toast(msg || '已关联打开方式');
    } catch (e) { toast('关联失败：' + e); }
  };
  $('set-assoc-reset').onclick = async () => {
    if (!confirm('确定要取消简记对所有文件类型的关联，恢复系统默认打开方式吗？')) return;
    try {
      const msg = await invoke('reset_file_associations');
      toast(msg || '已恢复系统默认关联');
    } catch (e) { toast('恢复失败：' + e); }
  };
  // ---- 数据清理入口 ----
  const usageEl = $('set-cleanup-usage');
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  const fillUsage = (u) => {
    if (!u || typeof u !== 'object') { usageEl.textContent = '缓存占用：统计失败'; return; }
    usageEl.textContent = '缓存占用：' + num(u.files) + ' 个文件 / ' + formatSize(num(u.bytes))
      + '（快照 ' + num(u.snapshots) + '、缓存 ' + num(u.caches) + '、临时 ' + num(u.temps) + '）';
  };
  // 打开设置时只读扫描一次占用预览（不删任何东西）
  (async () => {
    try { fillUsage(await invoke('data_usage')); }
    catch (e) { usageEl.textContent = '缓存占用：统计失败'; }
  })();
  $('set-cleanup').onclick = async () => {
    const dirty = tabs.filter(t => t.dirty).length;
    const warn = dirty ? '\n\n⚠ 当前有 ' + dirty + ' 个未保存页签，清理快照会失去崩溃恢复保护，建议先保存。' : '';
    if (!confirm('将删除程序数据目录内的崩溃快照、旧渲染缓存与写入临时文件。\n不会删除笔记文件、配置或窗口状态。' + warn + '\n\n确定清理吗？')) return;
    try {
      const r = await invoke('cleanup_data');
      fillUsage({ files: 0, bytes: 0, snapshots: 0, caches: 0, temps: 0 });
      toast('已清理 ' + num(r && r.files) + ' 个文件，释放 ' + formatSize(num(r && r.bytes)));
    } catch (e) { toast('清理失败：' + e); }
  };
  $('set-recent-clear').onclick = async () => {
    if (!Array.isArray(state.recentFiles) || state.recentFiles.length === 0) { toast('最近文件记录已经是空的'); return; }
    if (!confirm('确定清空最近文件记录（' + state.recentFiles.length + ' 条）吗？\n只清除列表记录，不会删除任何文件。')) return;
    state.recentFiles = [];
    await saveConfig();
    toast('最近文件记录已清空');
  };
  // 取消/×/Esc 关闭：先回滚即时预览的主题，再隐藏弹窗
  $('set-cancel').onclick = () => { m._restoreTheme(); m.classList.add('hidden'); };
  m.querySelector('.modal-x').onclick = () => { m._restoreTheme(); m.classList.add('hidden'); };
  $('set-save').onclick = async () => {
    const oldFont = state.fontFamily;
    state.theme = $('set-theme').value; state.followSystem = state.theme === 'follow';
    if (state.followSystem) state.theme = 'white';
    state.fontFamily = $('set-font').value || 'Source Han Serif SC';
    state.fontSize = clampInt($('set-size').value, 14, 8, 40);
    state.encoding = $('set-encoding').value; state.newline = $('set-newline').value;
    state.wordMode = $('set-wordmode').value; state.langMode = $('set-lang').value;
    state.lineNumbers = $('set-linenum').checked; state.autoWrap = $('set-wrap').checked;
    // 语法高亮是新增的纯前端偏好（后端 AppConfig 无此字段，避免改动 Rust 结构），
    // 存 localStorage：与 paint 缓存同一存储域，启动时由 setSyntax 读回。
    setSyntax($('set-syntax').checked);
    setSelMatch($('set-selmatch').checked);
    setVirtual($('set-virtual').checked);
    // Markdown 语法特性：逐项开关，保存时统一下发并清缓存；渲染视图打开时立即按新设置重渲染
    const wantFeatures = {};
    m.querySelectorAll('input[data-md-feature]').forEach(cb => {
      wantFeatures[cb.dataset.mdFeature] = cb.checked;
    });
    if (mdFeatureKeyOf({ ...mdFeatures, ...wantFeatures }) !== mdFeatureKey()) {
      try { await setMdFeatures(wantFeatures); }
      catch (e) { toast('语法扩展应用失败：' + e); }
    }
    state.snapshotInterval = clampInt($('set-snap').value, 30, 5, 300);
    state.recentLimit = clampInt($('set-recent').value, 10, 0, 50);
    applyTheme(); refreshStatus(); updateSelCount();
    // 保存设置绝不立即扫描字数。手动模式标记为「待更新」，等用户点「更新」；
    // 自动模式安排 3000ms 防抖后统计。切换模式时同样遵循此规则。
    if (isAutoMode()) {
      clearTimeout(wcTimer);
      wcTimer = setTimeout(computeWordCount, 3000);
    } else {
      markCurrentStale();
    }
    await saveConfig();
    m.classList.add('hidden');
    const fontChanged = state.fontFamily !== oldFont;
    toast(fontChanged ? '设置已保存，字体已实时应用（若未变化请重启软件）' : '设置已保存');
  };
}
window.__openSettings = openSettings;
// 帮助已并入「设置」弹窗，这里保留兼容入口：打开设置并展开帮助区
function openHelp() {
  openSettings();
  const fold = document.querySelector('#settings-panel .help-fold');
  if (fold) fold.open = true;
}
window.__openHelp = openHelp;

// ===== 工具栏绑定 =====

// 新建按钮在页签栏中动态生成，绑定在 renderTabs() 内完成
$('btn-open').onclick = openFile;
$('btn-recent').onclick = toggleRecentMenu;
document.addEventListener('mousedown', (e) => {
  const m = $('recent-menu');
  if (!m || m.classList.contains('hidden')) return;
  if (m.contains(e.target) || e.target === $('btn-recent')) return;
  closeRecentMenu();
});
$('btn-save').onclick = saveFile;
$('btn-new-file').onclick = newFile;
$('btn-focus').onclick = openFocus;
$('btn-render').onclick = openRender;
$('btn-top').onclick = jumpToTop;
$('btn-bottom').onclick = jumpToBottom;
$('btn-settings').onclick = openSettings;

// ===== 语法补全菜单 =====

// 点「语法」按钮弹出菜单，点选后在光标/选区处插入对应 Markdown 语法。
// 全部走 CodeMirror 6 的 dispatch 事务，Ctrl+Z 可正常撤销。
const SNIPPET_GROUPS = [
  { name: '行内格式', items: [
    { label: '加粗',     hint: '**文字**',   kind: 'wrap',  before: '**',  after: '**',   ph: '文字' },
    { label: '斜体',     hint: '*文字*',     kind: 'wrap',  before: '*',   after: '*',    ph: '文字' },
    { label: '行内代码', hint: '`代码`',     kind: 'wrap',  before: '`',   after: '`',    ph: '代码' },
    { label: '删除线',   hint: '~~文字~~',   kind: 'wrap',  before: '~~',  after: '~~',   ph: '文字' },
    { label: '链接',     hint: '[文字](url)', kind: 'wrap', before: '[',   after: '](url)', ph: '文字' },
    { label: '图片',     hint: '![说明](url)', kind: 'wrap',before: '![',  after: '](url)', ph: '说明' },
  ]},
  { name: '标题与列表', items: [
    { label: '标题 H1',  hint: '# ',   kind: 'line', prefix: '# ' },
    { label: '标题 H2',  hint: '## ',  kind: 'line', prefix: '## ' },
    { label: '标题 H3',  hint: '### ', kind: 'line', prefix: '### ' },
    { label: '引用',     hint: '> ',   kind: 'line', prefix: '> ' },
    { label: '无序列表', hint: '- ',   kind: 'line', prefix: '- ' },
    { label: '有序列表', hint: '1. ',  kind: 'line', prefix: '1. ' },
  ]},
  { name: '块级', items: [
    { label: '代码块', hint: '```',   kind: 'block', text: '```\n\n```', cursor: 4 },
    { label: '表格',   hint: '3×3',   kind: 'block', text: '| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n|  |  |  |\n', cursor: 2, phRange: [2, 4] },
    { label: '分隔线', hint: '---',   kind: 'rule' },
  ]},
];

function insertSnippet(item) {
  if (!view) return;
  const sel = view.state.selection.main;
  const from = sel.from, to = sel.to;
  if (item.kind === 'wrap') {
    // 有选区：包裹选中的文字；无选区：插入占位符并把占位符选中，直接打字即可替换
    const picked = view.state.sliceDoc(from, to);
    const core = picked.length ? picked : item.ph;
    const insert = item.before + core + item.after;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + item.before.length, head: from + item.before.length + core.length }
    });
  } else if (item.kind === 'line') {
    // 行首前缀：选了多行就每行都加
    const first = view.state.doc.lineAt(sel.from).number;
    // 选区末端正好落在下一行行首时，该行未选中任何字符，不应加前缀
    let last = view.state.doc.lineAt(sel.to).number;
    if (sel.to > sel.from && sel.to === view.state.doc.line(last).from) last--;
    const changes = [];
    for (let n = first; n <= last; n++) {
      changes.push({ from: view.state.doc.line(n).from, insert: item.prefix });
    }
    view.dispatch({ changes });
  } else if (item.kind === 'block') {
    // 有选区时优先把选中内容包进代码块，与"包裹型"语义一致
    if (from !== to && item.text.indexOf('```') === 0) {
      // 围栏必须独占整行：把选区扩展到行首/行尾再包裹，并在结尾补换行，
      // 否则行中间选区会生成 abc``` 这种非法围栏，且后续文本被吸进闭合行。
      // 结束边界：to 恰好落在下一行行首时退回上一行，避免多包一行；
      // 尾随 \n 只在文档真的没有换行时才补，否则原换行符还在，再补会多一个空行。
      const doc = view.state.doc;
      const sLine = doc.lineAt(from);
      const eLine = (to > sLine.from && doc.lineAt(to).from === to) ? doc.lineAt(to - 1) : doc.lineAt(to);
      const lineFrom = sLine.from, endPos = eLine.to;
      const picked = doc.sliceString(lineFrom, endPos);
      const atDocEnd = endPos === doc.length;
      view.dispatch({
        changes: { from: lineFrom, to: endPos, insert: '```\n' + picked + '\n```' + (atDocEnd ? '\n' : '') },
        selection: { anchor: lineFrom + 4 }
      });
      view.focus();
      return;
    }
    // 块级：当前行有内容就先换行，光标落到模板里该填字的位置
    const line = view.state.doc.lineAt(from);
    const lead = line.text.length ? '\n' : '';
    const base = line.from;
    // 模板若不以换行结尾（代码块模板就是），插在已有内容的行首时必须补一个换行，
    // 否则闭合围栏会和原行文字粘成一行（```hello），代码块失效。
    const tail = (lead && !item.text.endsWith('\n')) ? '\n' : '';
    const insert = lead + item.text + tail;
    // phRange 语义为 [start,end) 绝对下标：
    // cursor 只作默认光标，phRange 存在时 anchor/head 都用 lead+下标，
    // 不再把"结束下标"当长度累加（否则 [2,4] 会选中 `列1 |` 多吞一个分隔符）。
    const selPos = base + lead.length + (item.phRange ? item.phRange[0] : item.cursor);
    const selHead = item.phRange ? base + lead.length + item.phRange[1] : selPos;
    view.dispatch({
      changes: { from: base, insert },
      selection: { anchor: selPos, head: selHead }
    });
  } else if (item.kind === 'rule') {
    const line = view.state.doc.lineAt(from);
    const lead = line.text.length ? '\n' : '';
    const insert = lead + '---\n';
    view.dispatch({
      changes: { from: line.from, insert },
      selection: { anchor: line.from + insert.length }
    });
  }
  view.focus();
}

function buildSnippetMenu() {
  const menu = document.createElement('div');
  menu.id = 'snippet-menu';
  menu.className = 'snippet-menu hidden';
  for (const g of SNIPPET_GROUPS) {
    const h = document.createElement('div');
    h.className = 'snippet-group-title';
    h.textContent = g.name;
    menu.appendChild(h);
    for (const item of g.items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'snippet-item';
      const lab = document.createElement('span');
      lab.className = 'snip-label';
      lab.textContent = item.label;
      const hint = document.createElement('span');
      hint.className = 'snip-hint';
      hint.textContent = item.hint;
      btn.appendChild(lab);
      btn.appendChild(hint);
      btn.onclick = (e) => { e.stopPropagation(); insertSnippet(item); closeSnippetMenu(); };
      menu.appendChild(btn);
    }
  }
  document.body.appendChild(menu);
  return menu;
}
let snippetMenu = null;
function closeSnippetMenu() {
  if (snippetMenu) snippetMenu.classList.add('hidden');
}
function toggleSnippetMenu() {
  if (!snippetMenu) snippetMenu = buildSnippetMenu();
  if (!snippetMenu.classList.contains('hidden')) { closeSnippetMenu(); return; }
  const btn = $('btn-snippet');
  const r = btn.getBoundingClientRect();
  snippetMenu.style.top = (r.bottom + 4) + 'px';
  snippetMenu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 232)) + 'px';
  snippetMenu.classList.remove('hidden');
}
$('btn-snippet').onclick = (e) => { e.stopPropagation(); closeExportMenu(); toggleSnippetMenu(); };
document.addEventListener('click', (e) => {
  if (snippetMenu && !snippetMenu.classList.contains('hidden') &&
      !snippetMenu.contains(e.target) && e.target !== $('btn-snippet')) closeSnippetMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && exportMenu && !exportMenu.classList.contains('hidden')) {
    closeExportMenu();
    e.stopPropagation();
    return;
  }
  if (e.key === 'Escape' && snippetMenu && !snippetMenu.classList.contains('hidden')) {
    closeSnippetMenu();
    // 停止冒泡，避免冒泡阶段的处理器再次关闭渲染视图
    e.stopPropagation();
  }
}, true);

// ===== 导出 HTML / PDF 与打印 =====

// 导出件使用固定浅色纸面配色（与 render-view.css 的 @media print 一致），不跟随应用主题：
// 保证在浏览器打开、发给别人、打印出来都是白底深字的稳定观感。
const EXPORT_PAPER_VARS = [
  '--rv-bg:#ffffff', '--rv-fg:#1f2430', '--rv-h1:#111827', '--rv-border:#d8dfe8',
  '--rv-mark-bg:#ffe066', '--rv-mark-fg:#1a1a1a', '--rv-code-fg:#2f699e', '--rv-code-bg:#f0f4f8',
  '--rv-quote-bg:#f0f4f8', '--rv-quote-fg:#4a5568', '--rv-th-bg:#e8eef6', '--rv-link:#2f699e',
  '--accent:#2f699e', '--btn-pri-fg:#ffffff', '--gutter-fg:#5c6775',
].join(';');

const EXPORT_PAPER_CSS = `
:root { ${EXPORT_PAPER_VARS}; }
html, body { margin: 0; padding: 0; background: #ffffff; color: #1f2430; }
body { font-family: var(--editor-font, "Source Han Serif SC", "Noto Serif CJK SC", serif); }
#render-content { display: block; overflow: visible; width: auto; height: auto; background: var(--rv-bg); color: var(--rv-fg); }
#render-inner { max-width: 820px; margin: 0 auto; padding: 48px 40px 80px; }
#render-inner > * { content-visibility: visible; }
#render-content pre, #render-content blockquote, #render-content table, #render-content img, #render-content .katex-display { page-break-inside: avoid; break-inside: avoid; }
#render-content h1, #render-content h2, #render-content h3, #render-content h4 { page-break-after: avoid; break-after: avoid; }
@media print {
  @page { size: A4; margin: 18mm 16mm; }
  #render-inner { max-width: none; padding: 0; }
}
`;

// 解析当前全文并拼出完整、已消毒、公式已还原的正文 HTML（与渲染视图同一套解析/消毒口径）。
async function collectExportHtml(text) {
  let data = null;
  try { data = await parseInWorker(text); }
  catch (e) { data = await parseSync(text); }
  const sanitize = !!data.risky || sourceHasRawHtml(text);
  const n = data.offsets.length - 1;
  let html = '';
  for (let i = 0; i < n; i++) {
    let chunk = data.html.slice(data.offsets[i], data.offsets[i + 1]);
    if (sanitize) chunk = sanitizeHtml(chunk);
    chunk = restoreTrustedHtml(chunk, data.trusted);
    html += chunk;
  }
  return { html, notice: data.notice || '', truncated: !!data.truncated, truncatedBy: data.truncatedBy || '' };
}

// KaTeX 样式内联（字体转 data URL）：导出的单文件 HTML 离线打开也能正确排版公式。
let exportKatexCssCache = null;
async function getExportKatexCss() {
  if (exportKatexCssCache) return exportKatexCssCache;
  let css = await (await fetch('vendor/katex/katex.min.css')).text();
  const fontRe = /url\(["']?(fonts\/[^)"']+\.woff2)["']?\)/g;
  const names = Array.from(new Set(Array.from(css.matchAll(fontRe), m => m[1])));
  const dataMap = {};
  await Promise.all(names.map(async (rel) => {
    try {
      const buf = new Uint8Array(await (await fetch('vendor/katex/' + rel)).arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      }
      dataMap[rel] = 'data:font/woff2;base64,' + btoa(bin);
    } catch (e) { /* 单个字体失败保留原相对路径，浏览器跳过缺失字体 */ }
  }));
  css = css.replace(fontRe, (m, rel) => dataMap[rel] ? 'url(' + dataMap[rel] + ')' : m);
  exportKatexCssCache = css;
  return css;
}

function toFileUrl(p) {
  const norm = String(p).replace(/\\/g, '/');
  let out = 'file:///';
  for (const b of new TextEncoder().encode(norm)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-_.~\/:]/.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}
function exportBaseName() {
  if (state.path) {
    const file = state.path.split(/[\\/]/).pop() || '';
    const dot = file.lastIndexOf('.');
    return (dot > 0 ? file.slice(0, dot) : file) || '文档';
  }
  const t = tabs[activeTab];
  const n = t ? tabName(t) : '未命名';
  return n.replace(/\.(md|markdown|mdown)$/i, '') || '未命名';
}
function exportDir() {
  if (!state.path) return null;
  const i = Math.max(state.path.lastIndexOf('\\'), state.path.lastIndexOf('/'));
  return i > 0 ? state.path.slice(0, i) : null;
}

// 生成完整单文件 HTML 文档（导出 HTML 与导出 PDF 共用）。
async function buildExportDocument() {
  const text = getContent();
  const r = await collectExportHtml(text);
  const title = exportBaseName();
  let css = '';
  try { css += await (await fetch('render-view.css')).text() + '\n'; } catch (e) {}
  if (/class="katex/.test(r.html)) {
    try { css += await getExportKatexCss() + '\n'; } catch (e) {}
  }
  const family = String(state.fontFamily || 'Source Han Serif SC').replace(/["\\;\r\n<>]/g, '');
  const fontRule = `:root { --editor-font: "${family}", "Noto Serif CJK SC", "Source Han Serif SC", serif; }\n`;
  const dir = exportDir();
  const base = dir ? `<base href="${escapeHtml(toFileUrl(dir + (dir.includes('\\') ? '\\' : '/')))}">\n` : '';
  const doc = '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n'
    + '<title>' + escapeHtml(title) + '</title>\n' + base
    + '<style>\n' + fontRule + css + EXPORT_PAPER_CSS + '</style>\n</head>\n<body>\n'
    + '<article id="render-content"><div id="render-inner">' + (r.notice || '') + r.html + '</div></article>\n'
    + '</body>\n</html>\n';
  return { doc, truncated: r.truncated };
}

async function runExport(kind) {
  if (exportBusy) return;
  if (currentLang() !== 'md') { toast('仅 Markdown 文件支持导出'); return; }
  exportBusy = true;
  try {
    toast(kind === 'pdf' ? '正在生成 PDF…' : '正在生成 HTML…', 60000);
    const built = await buildExportDocument();
    const path = await invoke(kind === 'pdf' ? 'export_pdf' : 'export_html', {
      defaultName: exportBaseName() + (kind === 'pdf' ? '.pdf' : '.html'),
      dir: exportDir(),
      html: built.doc,
    });
    toast('已导出：' + path);
    if (built.truncated) toast('文档超出渲染上限，导出内容为前段预览：' + path, 6000);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (!/未选择保存位置|取消/.test(msg)) toast('导出失败：' + msg, 5000);
  } finally {
    exportBusy = false;
  }
}

// 打印：临时把完整静态正文放进渲染容器（虚拟模式平时只有视口块，直接打会缺内容），
// 打完再重建可交互渲染视图；打印样式见 render-view.css 的 @media print。
async function printDocument() {
  if (printBusy) return;
  if (currentLang() !== 'md') { toast('仅 Markdown 文件支持打印'); return; }
  printBusy = true;
  const box = $('render-content');
  const enteredHere = !renderOn;
  try {
    if (enteredHere) await openRender();
    const r = await collectExportHtml(getContent());
    if (r.truncated) toast('文档超出渲染上限，打印内容为前段预览', 5000);
    ++renderToken;
    if (renderJob) {
      if (renderJob.dispose) renderJob.dispose();
      else if (renderJob.cancel) renderJob.cancel();
      renderJob = null;
    }
    lastJob = null; shownKey = null; window.__lastRenderData = null;
    box.innerHTML = '<div id="render-inner">' + (r.notice || '') + r.html + '</div>';
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    window.print();
  } catch (e) {
    toast('打印失败：' + ((e && e.message) || e), 5000);
  } finally {
    printBusy = false;
    try {
      if (enteredHere) closeRender();
      else if (renderOn) await doRenderLocal();
    } catch (e) {}
  }
}

let exportBusy = false;
let printBusy = false;
let exportMenu = null;
function buildExportMenu() {
  const menu = document.createElement('div');
  menu.id = 'export-menu';
  menu.className = 'snippet-menu hidden';
  const items = [
    { label: '导出 HTML', hint: '单文件网页', run: () => runExport('html') },
    { label: '导出 PDF', hint: '无头打印', run: () => runExport('pdf') },
    { label: '打印', hint: 'Ctrl+P', run: () => printDocument() },
  ];
  for (const it of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'snippet-item';
    const lab = document.createElement('span');
    lab.className = 'snip-label';
    lab.textContent = it.label;
    const hint = document.createElement('span');
    hint.className = 'snip-hint';
    hint.textContent = it.hint;
    btn.appendChild(lab);
    btn.appendChild(hint);
    btn.onclick = (e) => { e.stopPropagation(); closeExportMenu(); it.run(); };
    menu.appendChild(btn);
  }
  document.body.appendChild(menu);
  return menu;
}
function closeExportMenu() {
  if (exportMenu) exportMenu.classList.add('hidden');
}
function toggleExportMenu() {
  if (!exportMenu) exportMenu = buildExportMenu();
  if (!exportMenu.classList.contains('hidden')) { closeExportMenu(); return; }
  const btn = $('btn-export');
  const r = btn.getBoundingClientRect();
  exportMenu.style.top = (r.bottom + 4) + 'px';
  exportMenu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 232)) + 'px';
  exportMenu.classList.remove('hidden');
}
$('btn-export').onclick = (e) => { e.stopPropagation(); closeSnippetMenu(); toggleExportMenu(); };
document.addEventListener('click', (e) => {
  if (exportMenu && !exportMenu.classList.contains('hidden') &&
      !exportMenu.contains(e.target) && e.target !== $('btn-export')) closeExportMenu();
});

$('btn-wordcount').onclick = onWordCountClick;

// 弹窗右上角关闭按钮可聚焦后，用 Enter/空格也能触发（所有模态窗共用）
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.classList && e.target.classList.contains('modal-x')) {
    e.preventDefault();
    e.target.click();
  }
}, true);

// ===== 快捷键 =====

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    { const rm = $('recent-menu'); if (rm && !rm.classList.contains('hidden')) { closeRecentMenu(); return; } }
    if (!$('find-panel').classList.contains('hidden')) { closeFind(); return; }
    // 关闭纯展示类弹窗（关闭确认 / 打开选择等流程弹窗涉及状态，不在此处理）
    for (const id of ['settings-panel', 'new-panel']) {
      const el = $(id);
      if (el && !el.classList.contains('hidden')) {
        if (el._restoreTheme) el._restoreTheme(); // 回滚主题即时预览
        el.classList.add('hidden'); return;
      }
    }
    if (renderOn) { closeRender(); return; }
    if (focusOn) { closeFocus(); return; }
    return;
  }
  // F9：专注模式开关（与工具栏「专注」按钮一致；有弹窗打开时不响应）
  if (e.key === 'F9' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (document.querySelector('.overlay:not(.hidden)')) return;
    e.preventDefault();
    openFocus();
    return;
  }
  const ctrl = e.ctrlKey || e.metaKey;
  if (!ctrl) return;
  const k = e.key.toLowerCase();
  // 渲染视图下只拦会抢焦点的查找/替换与换页签类快捷键；
  // Ctrl+S 放行：进入渲染视图前的未保存修改仍需能保存。
  if (renderOn && (k === 'f' || k === 'h' || k === 'o' || k === 'n')) { e.preventDefault(); return; }
  if (k === 'o' && e.shiftKey) { e.preventDefault(); toggleOutline(); }
  else if (k === 'o') { e.preventDefault(); openFile(); }
  else if (k === 's' && e.shiftKey) { e.preventDefault(); saveAsFile(); }
  else if (k === 's') { e.preventDefault(); saveFile(); }
  else if (k === 'n') { e.preventDefault(); newFile(); }
  else if (k === 'w') { e.preventDefault(); closeTab(activeTab); }
  else if (k === 'r') { e.preventDefault(); openRender(); }
  else if (k === 'p') { e.preventDefault(); printDocument(); }
  else if (k === 'f') { e.preventDefault(); openFind(false); }
  else if (k === 'h') { e.preventDefault(); openFind(true); }
});

// ===== 拖放打开 =====

// Tauri 2 默认在原生层拦截文件拖放（tauri.conf.json 未关闭 dragDropEnabled），
// Windows 上页面里的 HTML5 drop 事件不会触发，真正的拖放走 tauri://drag-drop 事件。
// 两条路径都挂：原生事件（生产环境主路径）+ HTML5（配置关闭或浏览器开发环境兜底）。
async function openDroppedPaths(paths) {
  // 遍历全部拖入文件，逐个读取打开。
  // 第一个沿用 openOrDropFile（保留当前页签的覆盖/新页签交互）；
  // 其余直接开新页签加载——否则 openOrDropFile 会反复覆盖已变干净的当前页签，
  // 拖 5 个文件最终只剩最后一个。
  const list = Array.isArray(paths) ? paths.filter(p => typeof p === 'string' && p) : [];
  if (!list.length) return;
  let failed = 0, firstErr = '';
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    try {
      // 用拖放专用命令：后端内部校验"本次拖放已登记"再读。
      const info = await invoke('read_dropped', { path: p });
      if (i === 0) {
        await openOrDropFile(info, p.split(/[\\/]/).pop());
      } else {
        // newTab 内部已 saveActiveTab，无需重复调用；新页签为空，不再弹 askOpenTarget
        const ext = (p.split('.').pop() || '').toLowerCase();
        newTab(['md', 'markdown', 'mdown'].includes(ext) ? 'md' : 'txt');
        loadFileIntoTab(info);
      }
    } catch (err) { failed++; if (!firstErr) firstErr = String(err); }
  }
  // 失败汇总成一条，避免拖 20 个失败刷 20 条 toast
  if (failed) toast(`${failed} 个文件打开失败：${firstErr}`);
}
try {
  const listen = window.__TAURI__?.event?.listen;
  if (listen) {
    listen('tauri://drag-drop', (ev) => {
      const paths = ev && ev.payload && ev.payload.paths;
      if (Array.isArray(paths) && paths.length) openDroppedPaths(paths);
    });
  }
} catch (e) { /* event API 不可用时仍有 HTML5 兜底 */ }
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  const fp = f && typeof f.path === 'string' ? f.path : '';
  if (!fp) return;   // WebView2 不提供 File.path；空路径交给原生事件路径处理
  await openDroppedPaths([fp]);
});

// ===== 关闭窗口流程 =====

// beforeunload 在 Tauri 原生窗口关闭时不可靠，改用 Tauri 的 onCloseRequested。
let handlingClose = false;
let closeToken = 0;   // 关闭流程的取消令牌：每次发起 / 取消都自增，挂起的流程据此判断是否继续

async function saveTabsBeforeClose(dirtyTabs, shouldStop) {
  for (const t of dirtyTabs) {
    // 用户在「保存并关闭」过程中点了取消：不再继续写后面的页签（当前这份已在途，无法撤回）。
    if (shouldStop && shouldStop()) return;
    const content = t.cmState ? t.cmState.doc.toString() : '';
    // 后端回包是编码/换行/修改时间的权威值，和 saveAsFileInner 一样写回页签，
    // 否则关闭保存后页签元数据仍停留在旧值（尤其 save_as 换了路径/编码时）。
    const keepMeta = (info) => {
      t.mtime = Number(info.mtime) || 0;
      t.encoding = info.encoding || t.encoding;
      t.newline = info.newline || t.newline;
    };
    // 活动页签保存成功后同步 state 镜像（path/dirty/size/mtime/编码/换行）。
    // 关闭保存失败时窗口还开着：不把 state.dirty 清掉，下一次输入会被 onUpdate 当成
    // 已脏而跳过 setDirty(true)，新修改不标脏、再次关闭不提示保存。
    const syncActive = () => {
      if (tabs[activeTab] !== t) return;
      state.path = t.path; state.dirty = false; state.size = t.size;
      state.mtime = t.mtime; state.encoding = t.encoding; state.newline = t.newline;
      refreshTitle(); refreshStatus();
    };
    if (t.path) {
      // 关闭保存同样要走外部改动检测，避免覆盖磁盘上新内容
      const decision = await confirmExternalChange(t.path, t.mtime);
      if (decision === 'cancel') throw new Error('用户取消关闭时的覆盖保存');
      if (decision === 'saveas') {
        const info = await invoke('save_as_file', { content, encoding: t.encoding, newline: t.newline, suggest_ext: t.defaultExt || 'md' });
        t.path = info.path; t.dirty = false; t.size = info.size;
        keepMeta(info);
        syncActive();
        continue;
      }
      const info = await invoke('save_file', { path: t.path, content, encoding: t.encoding, newline: t.newline });
      t.dirty = false; t.size = info.size; keepMeta(info);
      syncActive();
    } else {
      const info = await invoke('save_as_file', { content, encoding: t.encoding, newline: t.newline, suggest_ext: t.defaultExt || 'md' });
      t.path = info.path; t.dirty = false; t.size = info.size;
      keepMeta(info);
      syncActive();
    }
  }
}

async function destroyWindow() {
  // 首选 Rust 命令强制关闭（不受前端 ACL 权限限制，最可靠）
  try { await invoke('force_close'); return true; } catch (e) {}
  // 兜底：直接用前端 window API
  try {
    const api = window.__TAURI__?.window || window.__TAURI__?.webviewWindow;
    if (api && api.getCurrentWindow) { await api.getCurrentWindow().destroy(); return true; }
  } catch (e) {}
  return false;
}

async function handleCloseRequest() {
  if (handlingClose) return;
  handlingClose = true;
  closing = true;   // 关闭确认框打开期间不再接受新的保存请求
  saveActiveTab();
  const dirtyTabs = tabs.filter(t => t.dirty);
  if (dirtyTabs.length === 0) {
    // 没有未保存内容也要看关闭是否真的成功：两种关闭方式都失败时必须复位，
    // 否则 handlingClose 永远为真，之后再点关闭毫无反应。
    const ok = await destroyWindow();
    if (!ok) { closing = false; handlingClose = false; toast('无法关闭窗口，请重试'); }
    return;
  }

  const names = dirtyTabs.map(t => tabName(t)).join('、');
  const m = ensureModal('close-panel', '关闭 简记',
    '<div class="modal-note">以下文档有未保存的修改：<br><b>' + escapeHtml(names) + '</b></div>' +
    '<div class="modal-actions">' +
      '<button id="close-save">保存并关闭</button>' +
      '<button id="close-discard" class="btn-secondary">不保存，直接关闭</button>' +
      '<button id="close-cancel" class="btn-secondary">取消，返回编辑</button>' +
    '</div>');
  m.classList.remove('hidden');
  const cancel = () => {
    closeToken++;
    closing = false; handlingClose = false;
    $('close-save').disabled = false;   // 在途的保存流程会看到 token 变化后自行退出
    m.classList.add('hidden');
  };
  m.querySelector('.modal-x').onclick = cancel;
  $('close-cancel').onclick = cancel;
  $('close-discard').onclick = async () => {
    closeToken++;
    m.classList.add('hidden');
    try { await clearSnapshots(); } catch (e) {}
    const ok = await destroyWindow();
    if (!ok) {
      // 两种关闭方式都抛错：复位关闭标志，恢复保存/再次关闭的能力
      closing = false; handlingClose = false;
      toast('无法关闭窗口，请重试');
    }
  };
  $('close-save').onclick = async () => {
    $('close-save').disabled = true;
    const my = ++closeToken;
    try {
      await whenSaveIdle();
      if (my !== closeToken) { $('close-save').disabled = false; return; }
      await saveTabsBeforeClose(dirtyTabs, () => my !== closeToken);
      if (my !== closeToken) { $('close-save').disabled = false; return; }
      renderTabs();
      try { await clearSnapshots(); } catch (e) {}
      if (my !== closeToken) { $('close-save').disabled = false; return; }
      m.classList.add('hidden');
      const ok = await destroyWindow();
      if (!ok) {
        // 文件已保存但窗口没关掉：复位并提示，否则这次关闭流程会永久卡死
        closing = false; handlingClose = false; $('close-save').disabled = false;
        toast('无法关闭窗口，请重试');
      }
    } catch (e) {
      // 保存失败必须复位关闭标志，否则此后保存/关闭永久失效
      closing = false;
      handlingClose = false;
      $('close-save').disabled = false;
      toast('保存失败：' + e + '（可点「不保存，直接关闭」或「取消」）');
    }
  };
}

async function setupCloseHandler() {
  // withGlobalTauri 暴露的 window 模块在 __TAURI__.window（不是 webviewWindow）
  const api = window.__TAURI__?.window || window.__TAURI__?.webviewWindow;
  if (!api || !api.getCurrentWindow) {
    console.warn('[简记] window API 不可用，关闭拦截未注册');
    return;
  }
  try {
    const win = api.getCurrentWindow();
    if (!win.onCloseRequested) {
      // 极老版本 API 没有 onCloseRequested：退回监听原生事件
      const listen = window.__TAURI__?.event?.listen;
      if (listen) {
        await listen('tauri://close-requested', () => handleCloseRequest());
      }
      return;
    }
    await win.onCloseRequested((event) => {
      if (event.preventDefault) event.preventDefault();
      handleCloseRequest();
    });
    console.log('[简记] 关闭拦截已注册');
  } catch (e) {
    console.warn('[简记] 关闭拦截注册失败:', e);
  }
}

// 浏览器兜底（真实 Tauri 里由 onCloseRequested 处理；此处仅防纯浏览器环境误关）
window.addEventListener('beforeunload', (e) => {
  saveActiveTab();
  if (tabs.some(t => t.dirty)) { e.preventDefault(); e.returnValue = ''; }
});

// ===== 启动 =====

// 窗口「亮出来」的时机归前端控制：
// 窗口创建时是 visible:false，等主题/排版/编辑区都就位后再让后端 show()。
// 这样用户看到的第一帧就是成品外观，不会再出现「WebView2 白底 → 浅色界面 → 暗色界面」。
// 后端另有 1.5s 看门狗兜底，前端异常也不会出现「有进程没窗口」。
let windowShown = false;
function notifyReady() {
  if (windowShown) return;
  windowShown = true;
  try { invoke('frontend_ready').catch(() => {}); } catch (e) {}
}
// init 若在 notifyReady 之前抛异常，窗口只能等 1.5s 看门狗。
// 这里加一层兜底：任何未捕获脚本错误都触发一次 notifyReady（幂等），让窗口立刻可操作。
window.addEventListener('error', () => { try { notifyReady(); } catch (e) {} });
(async function init() {
  createView('');   // 尽早创建编辑器，不依赖 async
  tabs = [makeTab('md')];   // 第一个页签
  activeTab = 0;
  window.__mdnote = {
    state, view: () => view, getContent, setContent, toast, refreshStatus, refreshTitle, applyTheme,
    tabs: () => tabs, activeTab: () => activeTab, switchTab, newTab, closeTab,
    tabName, saveActiveTab, applyTab, handleCloseRequest, saveTabsBeforeClose,
    // 供自测/自动化观察渲染进度与切换语法高亮（不影响正常功能）
    renderInfo: () => (renderJob ? { done: renderJob.isDone(), blocks: renderJob.blocks } : null),
    setSyntax: (v) => setSyntax(v),
    syntaxOn: () => syntaxOn,
    setSelMatch: (v) => setSelMatch(v),
    selMatchOn: () => selMatchOn,
    setMdExt: (v) => setMdExt(v),
    mdExtOn: () => mdExtState(),
    setMdFeatures: (v) => setMdFeatures(v),
    mdFeatures: () => featureSnapshot(),
    setVirtual: (v) => setVirtual(v),
    virtualOn: () => virtualState(),
  };
  // 顺序调整：先读配置（主题/行号/换行都依赖它），把关闭拦截的注册挪到首屏之后。
  // 顺序：先读配置（主题/行号/换行都依赖它），关闭拦截的注册挪到首屏之后。
  // 若在 loadConfig 之前 await setupCloseHandler（一次 IPC），那段时间界面只能用默认护眼米黄画着，暗色主题用户会看到整屏翻色。
  const boot = await loadBootstrapData();   // 一次 IPC 拿齐启动数据（二进制不支持时自动退回三次调用）
  await loadConfig(boot.config);
  // 首个页签在 loadConfig 之前已按默认编码创建，需同步配置里的默认编码/换行，
  // 否则随后的 applyTab(0) 会用旧值把刚读回的配置覆盖掉。
  if (tabs[0]) { tabs[0].encoding = state.encoding; tabs[0].newline = state.newline; }
  applyTheme();          // 关键：加载配置后必须应用主题（否则一直是默认护眼色）
  applyTab(0);           // 默认空白页签，除非下面检测到双击打开的文件
  // 主题与排版已落到 <html>，第一次布局即可用正确外观完成 → 可以亮窗口了。
  // 必须在弹任何 confirm（崩溃恢复询问）之前亮，否则对话框会悬在不可见窗口上。
  notifyReady();
  // 首帧布局是在窗口隐藏状态下算的，显示后可视尺寸才真正生效：
  // 亮出窗口后让 CodeMirror 重新量一次（行号栏宽度、滚动条、折行都依赖实测尺寸）。
  setTimeout(() => { try { if (view) view.requestMeasure(); } catch (e) {} }, 60);

  await setupCloseHandler();   // 用 Tauri 原生拦截关闭，保证改过的内容会提示保存

  // 双击文件 / 命令行带路径打开：系统把路径作为启动参数传入，直接打开它
  let openedByLaunch = false;
  try {
    const launch = boot.launchFile;
    if (launch) {
      const info = await invoke('read_path', { path: launch });
      state.path = info.path; state.size = info.size; state.mtime = Number(info.mtime) || 0;
      state.encoding = info.encoding || state.encoding; state.newline = info.newline || state.newline;
      const ext = (info.path.split('.').pop() || '').toLowerCase();
      state.defaultExt = ['md', 'markdown', 'mdown'].includes(ext) ? 'md' : 'txt';
      replaceDoc(info.content); setDirty(false); syncTabMeta();
      refreshStatus(info); refreshTitle(); renderTabs(); addRecent(info.path);
      openedByLaunch = true;
      if (window.__onFileOpen) window.__onFileOpen();
      toast('已打开：' + info.path.split(/[\\/]/).pop());
    }
  } catch (e) { toast('打开失败：' + e); }

  // 崩溃恢复：必须经用户同意才恢复，取消则完全不执行。
  // 双击打开文件时跳过恢复询问，避免干扰；但快照仍清除。
  if (!openedByLaunch) {
    try {
      const snap = boot.snapshot;
      // 新格式：docs 数组（多页签）；旧格式：单文档 path/content
      const rawDocs = (snap && Array.isArray(snap.docs) && snap.docs.length) ? snap.docs
        : (snap && typeof snap.content === 'string' && snap.content
            ? [{ path: snap.path, content: snap.content, encoding: snap.encoding, newline: snap.newline }] : []);
      // 快照文件可能损坏 / 被截断 / 被手改：逐条校验并丢弃坏条目，
      // 别让一个 content 非字符串的条目中途抛错，导致后面的文档全部恢复失败。
      const ENCODINGS = ['utf-8', 'utf-8-bom', 'gbk', 'utf-16le', 'utf-16be'];
      const NEWLINES = ['LF', 'CRLF', 'CR'];
      const docs = [];
      for (const d of rawDocs) {
        if (!d || typeof d !== 'object' || typeof d.content !== 'string') continue;
        docs.push({
          path: typeof d.path === 'string' ? d.path : '',
          content: d.content,
          encoding: typeof d.encoding === 'string' ? d.encoding : '',
          newline: typeof d.newline === 'string' ? d.newline : '',
          defaultExt: ['md', 'txt', 'py'].includes(d.defaultExt) ? d.defaultExt : '',
        });
      }
      if (docs.length) {
        const names = docs.map(d => d.path ? d.path.split(/[\\/]/).pop() : '未命名').join('、');
        if (confirm('检测到上次未保存的内容（' + names + '），是否恢复？\n\n点「确定」从原路径恢复，点「取消」丢弃。')) {
          // 第一个文档恢复到当前页签，其余各开新页签
          for (let di = 0; di < docs.length; di++) {
            const d = docs[di];
            if (di > 0) newTab('md');
            let info = null;
            // 原文件不可读（被删除/失去权限）时不静默吞错：正文仍从快照恢复，并明确告知用户。
            // 同时清空 path：保留已登记但读不到的路径会让 Ctrl+S 走 save_file 被拒、只弹“保存失败”；
            // 清空后保存自然进入另存为流程，与提示一致。
            let restoredPath = d.path || '';
            if (restoredPath) {
              try { info = await invoke('read_path', { path: restoredPath }); }
              catch (e) {
                toast('原文件当前不可读，已按快照内容恢复；保存时将另存为新文件：' + restoredPath.split(/[\\/]/).pop());
                restoredPath = '';
              }
            }
            state.path = restoredPath;
            state.size = info ? info.size : 0;
            state.mtime = info ? (Number(info.mtime) || 0) : 0;
            // 编码/换行必须在后端认识的枚举内：非法值会让保存回显与实写不一致。
            // 优先快照记录，其次磁盘原文件，最后回退配置默认值。
            state.encoding = ENCODINGS.includes(d.encoding) ? d.encoding
              : (info && ENCODINGS.includes(info.encoding) ? info.encoding
                : (ENCODINGS.includes(state.encoding) ? state.encoding : 'utf-8'));
            state.newline = NEWLINES.includes(d.newline) ? d.newline
              : (info && NEWLINES.includes(info.newline) ? info.newline
                : (NEWLINES.includes(state.newline) ? state.newline : 'LF'));
            // defaultExt：新快照直接带（未命名页签才能保住 Markdown 类型）；
            // 旧快照没有该字段 → 按路径推断，未命名默认 md（与启动页签/新建默认一致）。
            const extSrc = restoredPath || d.path;
            const ext = (extSrc.split('.').pop() || '').toLowerCase();
            state.defaultExt = d.defaultExt
              || (extSrc ? (['md', 'markdown', 'mdown'].includes(ext) ? 'md' : 'txt') : 'md');
            replaceDoc(d.content); setDirty(true); syncTabMeta();
            refreshStatus(info); refreshTitle(); renderTabs();
            if (window.__onFileOpen) window.__onFileOpen();
          }
          applyTab(0);  // 回到第一个恢复的页签
          toast('已恢复 ' + docs.length + ' 个未保存文档');
        }
        // 取消：什么都不做，保持空白页签
      }
    } catch (e) {}
  }

  // 无论哪种启动方式（双击打开 / 普通启动 / 同意或取消恢复），都清除快照，
  // 这样处理过一次后就不再反复出现。
  try { await clearSnapshots(); } catch (e) {}
})();
