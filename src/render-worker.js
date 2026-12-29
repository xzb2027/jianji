/** 渲染 Worker —— 把 markdown 解析与切片挪出 UI 线程
 *
 * 分工：
 *   本 Worker 只负责「解析 + 切片」（纯计算，无 DOM）；
 *   主线程只负责「插首屏 + 按帧预算补剩余 + 增量补丁」。
 *
 * 输出结构：
 *   { id, ok:true, html, offsets:Int32Array, hashes, notice, risky, truncated, truncatedBy, nodes, trusted }
 *   html    —— 整篇渲染好的 HTML（未消毒，块序列）
 *   offsets —— 顶层块边界在 html 里的字符偏移，与块严格一一对应（不含 notice）
 *   notice  —— 截断提示 HTML，独立于块序列，主线程放在 #render-inner 之外
 *   risky   —— html 里是否出现需要消毒的危险特征（主线程据此决定是否逐块消毒）
 *   nodes   —— 估算的元素节点数，主线程用于决定是否启用虚拟滚动
 *   trusted —— KaTeX 生成的可信 HTML（html 里只留下 kx-inline / kx-block 占位符）
 *
 * 增量解析（方案 C）：
 *   缓存上一次完整解析的 fullText + 各顶层块源码范围 / HTML / hash；
 *   文档编辑后先在完整文本上找公共前后缀，只对受影响块（含前后各一块缓冲）
 *   所在切片重新调用 markdown-it 解析/渲染，其余块直接复用。
 *   遇到全局性语法（脚注 / 缩写 / 目录 / 数学 / 引用定义 / 原始 HTML / 未闭合围栏）
 *   或改动范围过大时自动退回全量解析，保证结果与全量解析一致。
 */
'use strict';

importScripts('vendor/markdown-it.min.js');

var MAX_RENDER_BYTES = 5 * 1024 * 1024;   // UTF-8 字节上限（不是 UTF-16 码元长度）
var MAX_RENDER_LINES = 20000;

// 可选语法扩展：默认都不加载；设置里开启哪项才 importScripts 对应脚本。
var FEATURE_SCRIPTS = {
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
var FEATURE_GLOBALS = {
  mark: 'markdownitMark',
  task: 'MDTASK',
  footnote: 'MDFEAT_FOOTNOTE',
  deflist: 'MDFEAT_DEFLIST',
  abbr: 'MDFEAT_ABBR',
  sub: 'MDFEAT_SUB',
  sup: 'MDFEAT_SUP',
  toc: 'MDFEAT_TOC',
  math: 'MDFEAT_KATEX',
};
var DEFAULT_FEATURES = {
  table: true, strikethrough: true, mark: true, task: true,
  toc: false, footnote: false, deflist: false, abbr: false, sub: false, sup: false, math: false,
};
var loadedScripts = Object.create(null);
function ensureScript(file) {
  if (!loadedScripts[file]) {
    importScripts(file);
    loadedScripts[file] = true;
  }
}

function normalizeFeatures(input) {
  var out = {};
  for (var k in DEFAULT_FEATURES) out[k] = DEFAULT_FEATURES[k];
  if (input === true) {
    // 旧版单一 mdExt 开关的兼容：开启它等于开启 5 个非标准扩展
    out.footnote = out.deflist = out.abbr = out.sub = out.sup = true;
  } else if (input && typeof input === 'object') {
    for (var key in out) {
      if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = !!input[key];
    }
  }
  return out;
}
function featureKey(f) {
  // 固定顺序拼接，缓存 key 稳定
  var keys = ['table', 'strikethrough', 'mark', 'task', 'toc', 'footnote', 'deflist', 'abbr', 'sub', 'sup', 'math'];
  var s = '';
  for (var i = 0; i < keys.length; i++) s += f[keys[i]] ? '1' : '0';
  return s;
}

var parsers = Object.create(null);
function getParser(features) {
  var key = featureKey(features);
  if (parsers[key]) return parsers[key];
  var p = self.markdownit({ html: true, linkify: true, breaks: false });
  if (!features.table) { try { p.disable('table'); } catch (e) {} }
  if (!features.strikethrough) { try { p.disable('strikethrough'); } catch (e) {} }
  if (features.mark) {
    try {
      ensureScript(FEATURE_SCRIPTS.mark);
      if (self[FEATURE_GLOBALS.mark]) p.use(self[FEATURE_GLOBALS.mark]);
    } catch (e) {}
  }
  if (features.task) {
    try {
      ensureScript(FEATURE_SCRIPTS.task);
      if (self[FEATURE_GLOBALS.task] && self[FEATURE_GLOBALS.task].install) p.use(self[FEATURE_GLOBALS.task].install);
    } catch (e) {}
  }
  var optional = ['footnote', 'deflist', 'abbr', 'sub', 'sup', 'toc', 'math'];
  for (var i = 0; i < optional.length; i++) {
    var name = optional[i];
    if (!features[name]) continue;
    try {
      ensureScript(FEATURE_SCRIPTS[name]);
      var mod = self[FEATURE_GLOBALS[name]];
      if (mod && mod.install) p.use(mod.install);
      else if (typeof mod === 'function') p.use(mod);
    } catch (e) { /* 单个扩展加载失败时降级，不影响主渲染 */ }
  }
  parsers[key] = p;
  return p;
}

// TextEncoder 得到真实 UTF-8 字节数；不可用时逐码点计数兜底（与 TextEncoder 口径一致）。
var _enc = (typeof TextEncoder !== 'undefined') ? new TextEncoder() : null;
function utf8Bytes(s) {
  if (_enc) return _enc.encode(s).length;
  var bytes = 0;
  for (var c = 0; c < s.length; c++) {
    var cp = s.codePointAt(c);
    bytes += cp <= 0x7F ? 1 : cp <= 0x7FF ? 2 : cp <= 0xFFFF ? 3 : 4;
    if (cp > 0xFFFF) c++;
  }
  return bytes;
}
function utf8SliceIndex(s, maxBytes) {
  var used = 0, i = 0;
  while (i < s.length) {
    var cp = s.codePointAt(i);
    var need = cp <= 0x7F ? 1 : cp <= 0x7FF ? 2 : cp <= 0xFFFF ? 3 : 4;
    if (used + need > maxBytes) break;
    used += need;
    i += (cp > 0xFFFF ? 2 : 1);
  }
  return i;
}
var RISK_RE = /<(?:script|iframe|object|embed|svg|math|form|link|meta|base|style|applet|template|noscript|frame|frameset|video|audio|source|track)\b|<[a-z][^>]*[\s"'\/]on[a-z]+\s*=|(?:javascript|vbscript|data)\s*:/i;
var RAW_HTML_SRC_RE = /<(?:!--|!|\?|\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]))/;
var REF_DEF_RE = /^ {0,3}\[[^\]\n]+\]:/m;
var TRUSTED_TASKLIST_HTML = /^<input type="checkbox" disabled( checked)?> $/;

function containsRawHtml(tokens) {
  for (var i = 0; i < tokens.length; i++) {
    var tk = tokens[i];
    if (tk.type === 'html_block') return true;
    if (tk.type === 'html_inline') {
      if (TRUSTED_TASKLIST_HTML.test(tk.content)) continue;
      return true;
    }
    if (tk.children && containsRawHtml(tk.children)) return true;
  }
  return false;
}

function fnv1a(str) {
  var h = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}
function countHtmlElements(html) {
  var n = 0, i = 0, len = html.length;
  while ((i = html.indexOf('<', i)) >= 0) {
    var c = html.charCodeAt(i + 1);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) n++;
    i++;
  }
  return n;
}
function formatInt(n) {
  var s = String(Math.max(0, Math.round(n)));
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function formatBytes(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

// 把整篇 html 切成「顶层块」：只在 nesting 深度回到 0 时开新块。
// 每个分组附带该块对应的源码行范围 [startLine, endLine)（来自 token.map，供增量解析定位）。
function splitBlockGroups(tokens) {
  var groups = [], cur = [], curStart = Infinity, curEnd = -1, depth = 0;
  function flush() {
    if (cur.length) {
      groups.push({
        tokens: cur,
        lineStart: isFinite(curStart) ? curStart : -1,
        lineEnd: curEnd >= 0 ? curEnd : -1,
      });
      cur = []; curStart = Infinity; curEnd = -1;
    }
  }
  for (var i = 0; i < tokens.length; i++) {
    var tk = tokens[i];
    if (depth === 0 && cur.length) flush();
    cur.push(tk);
    if (tk.map && tk.map.length >= 2) {
      if (tk.map[0] < curStart) curStart = tk.map[0];
      if (tk.map[1] > curEnd) curEnd = tk.map[1];
    }
    depth += tk.nesting || 0;
    if (depth < 0) depth = 0;
  }
  flush();
  return groups;
}

// 在解析结果行号区间与源码偏移之间换算
function buildLineStarts(text) {
  var starts = [0];
  var i = 0, len = text.length;
  while (i < len) {
    var c = text.charCodeAt(i);
    if (c === 10) { starts.push(i + 1); i++; }
    else if (c === 13) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 10) i += 2;
      else i++;
      starts.push(i);
    } else i++;
  }
  return starts;
}
function lineAtOffset(starts, offset) {
  var lo = 0, hi = starts.length - 1, ans = 0;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function indexAfterLines(src, n) {
  if (!(n > 0)) return 0;
  var len = src.length, pos = 0;
  if (src.indexOf('\r') < 0) {
    for (var k = 0; k < n; k++) {
      var nl = src.indexOf('\n', pos);
      if (nl < 0) return -1;
      pos = nl + 1;
    }
    return pos;
  }
  var i = 0, lines = 0;
  while (i < len) {
    var c = src.charCodeAt(i);
    if (c === 10) { i++; lines++; }
    else if (c === 13) {
      i++;
      if (i < len && src.charCodeAt(i) === 10) i++;
      lines++;
    } else i++;
    if (lines >= n) return i;
  }
  return -1;
}
function countLines(src) {
  var lines = 0, i = 0, len = src.length;
  while (i < len) {
    var c = src.charCodeAt(i);
    if (c === 10) { lines++; i++; }
    else if (c === 13) {
      lines++; i++;
      if (i < len && src.charCodeAt(i) === 10) i++;
    } else i++;
  }
  // 末尾没有换行时最后一行也算一行
  if (len > 0 && src.charCodeAt(len - 1) !== 10 && src.charCodeAt(len - 1) !== 13) lines++;
  return lines;
}
function splitLineRecords(src) {
  var lines = [], start = 0, i = 0, len = src.length;
  while (i < len) {
    var ch = src.charCodeAt(i);
    if (ch === 10 || ch === 13) {
      var end = i + 1;
      if (ch === 13 && end < len && src.charCodeAt(end) === 10) end++;
      lines.push({ start: start, text: src.slice(start, i) });
      i = end;
      start = end;
    } else i++;
  }
  if (start < len) lines.push({ start: start, text: src.slice(start, len) });
  return lines;
}
function isBlankLineText(text) { return /^[ \t]*$/.test(text); }
function findUnclosedFence(lines) {
  var open = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].text;
    if (!open) {
      var m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!m) continue;
      if (m[1].charAt(0) === '`' && m[2].indexOf('`') >= 0) continue;
      open = { ch: m[1].charAt(0), len: m[1].length, index: i };
    } else {
      var c = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (c && c[1].charAt(0) === open.ch && c[1].length >= open.len) open = null;
    }
  }
  return open;
}
function backToSafeBoundary(src) {
  var lines = splitLineRecords(src);
  if (!lines.length) return src;
  var fence = findUnclosedFence(lines);
  if (fence) return src.slice(0, lines[fence.index].start);
  var last = lines.length - 1;
  while (last >= 0 && isBlankLineText(lines[last].text)) last--;
  if (last < 0 || last < lines.length - 1) return src;
  for (var i = last - 1; i > 0; i--) {
    if (isBlankLineText(lines[i].text)) return src.slice(0, lines[i].start);
  }
  return src;
}

function prepare(text, maxLines) {
  var src = String(text);
  if (maxLines && maxLines > 0) {
    var end = indexAfterLines(src, maxLines);
    if (end < 0 || end >= src.length) return { src: src, truncated: false, truncatedBy: '', prefix: true };
    var head = backToSafeBoundary(src.slice(0, end));
    return { src: head, truncated: false, truncatedBy: '', prefix: true };
  }
  var byBytes = -1;
  // UTF-8 字节数 >= UTF-16 码元数，且至多 3 倍；小文档不必每次 encode 全文。
  if (src.length * 3 > MAX_RENDER_BYTES) {
    if (utf8Bytes(src) > MAX_RENDER_BYTES) byBytes = utf8SliceIndex(src, MAX_RENDER_BYTES);
  }
  var lineEnd = indexAfterLines(src, MAX_RENDER_LINES);
  var byLines = (lineEnd >= 0 && lineEnd < src.length) ? lineEnd : -1;
  var cut = -1, truncatedBy = '';
  if (byBytes >= 0 && byLines >= 0) {
    cut = Math.min(byBytes, byLines);
    truncatedBy = (byBytes <= byLines) ? 'bytes' : 'lines';
  } else if (byBytes >= 0) { cut = byBytes; truncatedBy = 'bytes'; }
  else if (byLines >= 0) { cut = byLines; truncatedBy = 'lines'; }
  if (cut > 0 && cut < src.length) {
    var fullBytes = utf8Bytes(src);
    return {
      src: src.slice(0, cut), truncated: true, truncatedBy: truncatedBy, prefix: false,
      totalLines: countLines(src), totalBytes: fullBytes,
    };
  }
  return { src: src, truncated: false, truncatedBy: '', prefix: false, totalLines: countLines(src), totalBytes: 0 };
}

function makeNotice(prep) {
  if (!prep.truncated) return '';
  var lines = prep.totalLines || 0;
  var bytes = prep.totalBytes ? ' / ' + formatBytes(prep.totalBytes) : '';
  if (prep.truncatedBy === 'bytes') {
    return '<blockquote class="render-notice">⚠ 内容过大，仅预览前 ' + Math.round(MAX_RENDER_BYTES / 1048576)
      + ' MB（全文 ' + formatInt(lines) + ' 行' + bytes + '）；编辑与保存不受影响，全文仍完整保留。</blockquote>';
  }
  return '<blockquote class="render-notice">⚠ 文件较大，仅预览前 ' + formatInt(MAX_RENDER_LINES)
    + ' 行（全文 ' + formatInt(lines) + ' 行' + bytes + '）；编辑与保存不受影响，全文仍完整保留。</blockquote>';
}

// 解析 token 流并把每个顶层块渲染为 html/hash；同时记录源码行范围。
// lineStarts 对应被解析的 source 文本（完整文本或切片），baseLine/baseChar 用于把切片坐标映射回全文。
function renderGroups(md, tokens, env, lineStarts, baseLine, baseChar, srcLen) {
  var groups = splitBlockGroups(tokens);
  var blocks = new Array(groups.length);
  var rangesOk = true;
  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    var h = md.renderer.render(g.tokens, md.options, env);
    var ls = g.lineStart >= 0 ? baseLine + g.lineStart : -1;
    var le = g.lineEnd >= 0 ? baseLine + g.lineEnd : -1;
    var ss = -1, se = -1;
    if (g.lineStart >= 0 && g.lineEnd >= 0 && g.lineEnd >= g.lineStart) {
      var relS = g.lineStart < lineStarts.length ? lineStarts[g.lineStart] : srcLen;
      var relE = g.lineEnd < lineStarts.length ? lineStarts[g.lineEnd] : srcLen;
      if (relS < 0) relS = 0;
      if (relE > srcLen) relE = srcLen;
      ss = baseChar + relS;
      se = baseChar + Math.max(relS, relE);
    } else {
      rangesOk = false;
    }
    blocks[i] = {
      part: h, hash: fnv1a(h),
      lineStart: ls, lineEnd: le, srcStart: ss, srcEnd: se,
    };
  }
  // 块应按源码顺序排列且范围有效；任何异常都放弃增量缓存（仍可正常全量渲染）
  for (var j = 0; j < blocks.length && rangesOk; j++) {
    var b = blocks[j];
    if (b.lineStart < 0 || b.lineEnd < b.lineStart || b.srcStart < 0 || b.srcEnd < b.srcStart) { rangesOk = false; break; }
    if (j > 0 && (b.lineStart < blocks[j - 1].lineStart || b.srcStart < blocks[j - 1].srcStart)) { rangesOk = false; break; }
  }
  return { blocks: blocks, rangesOk: rangesOk };
}

function resultFromBlocks(id, blocks, meta, extra) {
  var n = blocks.length;
  var offsets = new Int32Array(n + 1);
  var hashes = new Uint32Array(n);
  var parts = new Array(n);
  var at = 0;
  for (var i = 0; i < n; i++) {
    var b = blocks[i];
    offsets[i] = at;
    hashes[i] = b.hash;
    parts[i] = b.part;
    at += b.part.length;
  }
  offsets[n] = at;
  var html = parts.join('');
  var msg = {
    id: id, ok: true, html: html, offsets: offsets, hashes: hashes,
    notice: meta.notice || '', risky: !!meta.risky, truncated: !!meta.truncated,
    truncatedBy: meta.truncatedBy || '', nodes: countHtmlElements(html),
    trusted: meta.trusted || [],
  };
  if (extra) for (var k in extra) msg[k] = extra[k];
  self.postMessage(msg, [offsets.buffer, hashes.buffer]);
}

// ===== 全量解析 + 缓存 =====
var cache = null;   // 最近一次完整（非 prefix）解析结果，供增量解析复用

function fullParse(id, text, md, features, fkey) {
  var prep = prepare(text, null);
  var env = {};
  var tokens = md.parse(prep.src, env);
  // 行起点只扫描实际参与解析的可见前缀（未截断时即全文），截断的大文件不再白扫几十万行；
  // 增量解析只复用可见前缀内的旧块范围，新文本的行起点在 tryIncremental 里按需全量重建。
  var starts = buildLineStarts(prep.src);
  var rendered = renderGroups(md, tokens, env, starts, 0, 0, prep.src.length);
  var trusted = env.__kx || [];
  var notice = makeNotice(prep);
  var risky = containsRawHtml(tokens);
  if (!risky) {
    for (var ri = 0; ri < rendered.blocks.length; ri++) {
      if (RISK_RE.test(rendered.blocks[ri].part)) { risky = true; break; }
    }
  }
  var state = {
    fullText: text, featureKey: fkey, features: features, prep: prep, fullStarts: starts,
    blocks: rendered.blocks, rangesOk: rendered.rangesOk, risky: risky, trusted: trusted, notice: notice,
    truncated: !!prep.truncated, truncatedBy: prep.truncatedBy || '',
    hasGlobalSyntax: RAW_HTML_SRC_RE.test(prep.src) || (prep.src.indexOf(']:') >= 0 && REF_DEF_RE.test(prep.src)),
  };
  cache = state;
  resultFromBlocks(id, rendered.blocks, state, { incremental: false, parsedBlocks: rendered.blocks.length });
}

// ===== 增量解析（方案 C） =====
// 返回 true 表示已处理并 postMessage；false 表示需退回全量解析。
function tryIncremental(id, text, md, features, fkey) {
  var c = cache;
  if (!c || c.featureKey !== fkey) return false;
  if (!c.rangesOk || c.risky || c.hasGlobalSyntax === undefined) return false;
  // 全局性扩展（脚注编号 / 缩写定义 / 目录 / 数学）跨块依赖，增量不安全 → 全量
  if (features.footnote || features.abbr || features.toc || features.math) return false;
  // 旧文档含原始 HTML / 引用定义 → 保守全量
  if (c.hasGlobalSyntax) return false;

  var oldText = c.fullText;
  var prepNew = prepare(text, null);
  var newLen = text.length, oldLen = oldText.length;

  // 可见前缀完全一致（例如只改了被截断的尾部）→ 直接复用全部块
  if (prepNew.src === c.prep.src && prepNew.truncated === c.prep.truncated &&
      prepNew.truncatedBy === c.prep.truncatedBy) {
    var starts0 = buildLineStarts(text);
    c.fullText = text; c.fullStarts = starts0; c.prep = prepNew; c.notice = makeNotice(prepNew);
    c.hasGlobalSyntax = RAW_HTML_SRC_RE.test(prepNew.src) || (prepNew.src.indexOf(']:') >= 0 && REF_DEF_RE.test(prepNew.src));
    resultFromBlocks(id, c.blocks, c, { incremental: true, parsedBlocks: 0, unchangedVisible: true });
    return true;
  }
  // 新文档出现原始 HTML / 引用定义 → 全量
  if (RAW_HTML_SRC_RE.test(text) || (text.indexOf(']:') >= 0 && REF_DEF_RE.test(text))) return false;

  // 1) 完整文本上的公共前缀 / 后缀
  var p = 0, maxP = Math.min(oldLen, newLen);
  while (p < maxP && oldText.charCodeAt(p) === text.charCodeAt(p)) p++;
  var s = 0, maxS = Math.min(oldLen - p, newLen - p);
  while (s < maxS && oldText.charCodeAt(oldLen - 1 - s) === text.charCodeAt(newLen - 1 - s)) s++;
  var oStart = p, oEnd = oldLen - s, nStart = p, nEnd = newLen - s;
  if (oEnd < oStart || nEnd < nStart) return false;

  // 改动过大时直接全量（避免移动超大切片却收益有限）
  if ((oEnd - oStart) > 512 * 1024 || (nEnd - nStart) > 512 * 1024) return false;

  var oldStarts = c.fullStarts;
  if (!oldStarts || oldStarts.length === 0) return false;
  var newStarts = buildLineStarts(text);

  // 2) 找出受影响的旧块（源码区间与改动区间相交），并在前后各带一块缓冲
  var blocks = c.blocks, nb = blocks.length;
  if (!nb) return false;
  var first = -1, last = -1;
  if (oEnd > oStart) {
    for (var i = 0; i < nb; i++) {
      if (blocks[i].srcEnd > oStart && blocks[i].srcStart < oEnd) { first = i; break; }
    }
    if (first >= 0) {
      for (var j = nb - 1; j >= first; j--) {
        if (blocks[j].srcStart < oEnd && blocks[j].srcEnd > oStart) { last = j; break; }
      }
    }
  }
  if (first < 0) {
    // 纯插入或改动落在块间空白：取插入点前后的相邻块一起解析（缓冲块也会包含它们）
    var next = -1, prev = -1;
    for (var k = 0; k < nb; k++) {
      if (blocks[k].srcStart >= oStart) { next = k; break; }
      if (blocks[k].srcStart < oStart) prev = k;
    }
    // 插入点位于某块内部时（k 循环里 prev 是包含插入点的块），也要以该块为准
    if (prev >= 0 && blocks[prev].srcEnd > oStart) next = prev;
    if (prev < 0 && next < 0) return false;
    first = prev >= 0 ? prev : next;
    last = next >= 0 ? next : prev;
  }
  if (first < 0 || last < 0) return false;
  var f = Math.max(0, first - 1);
  var l = Math.min(nb - 1, last + 1);
  if (l - f + 1 > 400) return false;

  // 3) 旧切片边界（对齐到完整块的行起点/行终点）并映射到新文本坐标
  var sliceStartLine = blocks[f].lineStart;
  var sliceEndLine = blocks[l].lineEnd;
  if (sliceStartLine < 0 || sliceEndLine < sliceStartLine) return false;
  var oldStartChar = oldStarts[sliceStartLine];
  var oldEndChar = sliceEndLine < oldStarts.length ? oldStarts[sliceEndLine] : oldLen;
  if (oldStartChar === undefined || oldEndChar < oldStartChar) return false;
  // 截断文档只有 prep.src 里的前缀生成了块；终点按旧可见前缀与全文双重钳制
  var oldVisibleLen = c.prep && typeof c.prep.src.length === 'number' ? c.prep.src.length : oldLen;
  oldEndChar = Math.min(oldEndChar, oldLen, oldVisibleLen);
  if (oldEndChar < oldStartChar) return false;
  if (oldEndChar - oldStartChar > 1024 * 1024) return false;

  var deltaLen = newLen - oldLen;
  var newStartChar, newEndChar;
  if (oldStartChar <= oStart) newStartChar = oldStartChar;
  else if (oldStartChar >= oEnd) newStartChar = oldStartChar + deltaLen;
  else newStartChar = newStarts[lineAtOffset(newStarts, nStart)];

  if (oldEndChar >= oEnd) newEndChar = oldEndChar + deltaLen;
  else if (oldEndChar <= oStart) newEndChar = oldEndChar;
  else {
    var endLine = lineAtOffset(newStarts, nEnd);
    newEndChar = endLine + 1 < newStarts.length ? newStarts[endLine + 1] : newLen;
  }

  var newSrcLen = prepNew.src.length;
  if (newStartChar < 0) newStartChar = 0;
  if (newStartChar > newSrcLen) newStartChar = newSrcLen;
  if (newEndChar < 0) newEndChar = 0;
  if (newEndChar > newSrcLen) newEndChar = newSrcLen;
  if (newEndChar < newStartChar) newEndChar = newStartChar;

  // 切片起点必须位于行首；不满足就保守全量
  if (newStartChar > 0 && newStartChar < newStarts.length && newStarts[lineAtOffset(newStarts, newStartChar)] !== newStartChar) {
    return false;
  }

  // 4) 解析新切片
  var sliceText = text.slice(newStartChar, newEndChar);
  if (findUnclosedFence(splitLineRecords(sliceText))) return false;
  var sliceLineStarts = buildLineStarts(sliceText);
  var sliceBaseLine = lineAtOffset(newStarts, newStartChar);
  var env = {};
  var sliceTokens;
  try { sliceTokens = md.parse(sliceText, env); } catch (e) { return false; }
  if (containsRawHtml(sliceTokens)) return false;
  var middle = renderGroups(md, sliceTokens, env, sliceLineStarts, sliceBaseLine, newStartChar, sliceText.length);
  if (!middle.rangesOk) return false;
  // 新增公式占位（虽然增量在 math 开启时不会走到这里，兜底保持为空）
  if (env.__kx && env.__kx.length) return false;

  // 5) 拼接：切片前的旧块不动；切片后的旧块按字符位移映射，只保留仍落在新可见范围内的
  var before = blocks.slice(0, f);
  var after = [];
  if (oldEndChar >= oEnd) {
    for (var ai = l + 1; ai < nb; ai++) {
      var ob = blocks[ai];
      var ns = ob.srcStart + deltaLen;
      var ne = ob.srcEnd + deltaLen;
      if (ne > newSrcLen || ne < 0) break;
      if (ns > newLen) break;
      var nls = lineAtOffset(newStarts, ns);
      var nle = ne >= newLen ? newStarts.length : lineAtOffset(newStarts, Math.max(ns, ne));
      after.push({
        part: ob.part, hash: ob.hash,
        lineStart: nls, lineEnd: nle, srcStart: ns, srcEnd: ne,
      });
    }
  }
  var assembled = before.concat(middle.blocks, after);

  // 6) 尾部：截断边界/字节切点附近可能只剩不足一块或跨块的残余，重新解析剩余可见尾部
  var tailStart = assembled.length ? assembled[assembled.length - 1].srcEnd : 0;
  var tailBlocks = [];
  if (tailStart < newSrcLen) {
    // 若中间切片为空（例如纯空白插入），tailStart 可能小于 newStartChar；从新切片起点开始解析
    if (assembled.length === 0) tailStart = 0;
    var tailLen = newSrcLen - tailStart;
    if (tailLen > 1024 * 1024) return false;
    var tailText = text.slice(tailStart, newSrcLen);
    if (findUnclosedFence(splitLineRecords(tailText))) return false;
    var tailStarts = buildLineStarts(tailText);
    var tailEnv = {};
    var tailTokens;
    try { tailTokens = md.parse(tailText, tailEnv); } catch (e) { return false; }
    if (containsRawHtml(tailTokens)) return false;
    if (tailEnv.__kx && tailEnv.__kx.length) return false;
    var tailRendered = renderGroups(md, tailTokens, tailEnv, tailStarts,
      lineAtOffset(newStarts, tailStart), tailStart, tailText.length);
    if (!tailRendered.rangesOk) return false;
    if (tailRendered.blocks.length > 400) return false;
    tailBlocks = tailRendered.blocks;
  }
  var finalBlocks = assembled.concat(tailBlocks);
  if (!finalBlocks.length) return false;

  // 检查最终块序列连续、无重叠、无逆序（保守校验，异常则全量）
  for (var ci = 0; ci < finalBlocks.length; ci++) {
    var cb = finalBlocks[ci];
    if (cb.srcStart < 0 || cb.srcEnd < cb.srcStart || cb.srcEnd > newSrcLen) return false;
    if (ci > 0 && (cb.srcStart < finalBlocks[ci - 1].srcStart || cb.lineStart < finalBlocks[ci - 1].lineStart)) return false;
  }

  var htmlAll = '';
  for (var hi = 0; hi < finalBlocks.length; hi++) htmlAll += finalBlocks[hi].part;
  var newState = {
    fullText: text, featureKey: fkey, features: features, prep: prepNew, fullStarts: newStarts,
    blocks: finalBlocks, rangesOk: true, risky: RISK_RE.test(htmlAll), trusted: [],
    notice: makeNotice(prepNew),
    truncated: !!prepNew.truncated, truncatedBy: prepNew.truncatedBy || '',
    hasGlobalSyntax: false,
  };
  cache = newState;
  resultFromBlocks(id, finalBlocks, newState, {
    incremental: true,
    parsedBlocks: middle.blocks.length + tailBlocks.length,
    keptBlocks: before.length + after.length,
  });
  return true;
}

self.onmessage = function (e) {
  var msg = e.data || {};
  var id = msg.id;
  try {
    var features = normalizeFeatures(msg.features !== undefined ? msg.features : msg.ext);
    var fkey = featureKey(features);
    var md = getParser(features);

    // 前缀首屏（仅渲染前 N 行）不走缓存、不做增量
    if (msg.maxLines && msg.maxLines > 0) {
      var prep = prepare(msg.text, msg.maxLines);
      var env = {};
      var tokens = md.parse(prep.src, env);
      var starts = buildLineStarts(prep.src);
      var rendered = renderGroups(md, tokens, env, starts, 0, 0, prep.src.length);
      var html = '';
      for (var i = 0; i < rendered.blocks.length; i++) html += rendered.blocks[i].part;
      resultFromBlocks(id, rendered.blocks, {
        notice: '', risky: containsRawHtml(tokens) || RISK_RE.test(html),
        truncated: false, truncatedBy: '', trusted: env.__kx || [],
      }, { incremental: false, parsedBlocks: rendered.blocks.length, prefix: true });
      return;
    }

    var text = String(msg.text);
    if (msg.incremental !== false && tryIncremental(id, text, md, features, fkey)) return;
    fullParse(id, text, md, features, fkey);
  } catch (err) {
    self.postMessage({ id: id, ok: false, error: String(err && err.message || err) });
  }
};