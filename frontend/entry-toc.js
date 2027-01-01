// 可选语法包：目录 [TOC] —— 仅在设置中开启「目录」时按需加载。
// 统一在核心规则里为全文标题生成唯一 id，并把标题列表挂到每个 toc_block token 上；
// 渲染结果为单一 <nav> 根元素，保证顶层块与 DOM 子元素一一对应（增量补丁依赖该约定）。
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inlineText(inline) {
  if (!inline || !inline.children) return '';
  let out = '';
  for (const c of inline.children) {
    if (c.type === 'text' || c.type === 'code_inline' || c.type === 'math_inline') out += c.content;
    else if (c.type === 'softbreak' || c.type === 'hardbreak') out += ' ';
    else if (c.type === 'image') {
      const alt = c.children ? inlineText(c) : '';
      out += alt;
    } else if (c.children) out += inlineText(c);
  }
  return out.replace(/\s+/g, ' ').trim();
}

function slugify(text, used) {
  let base = String(text || '')
    .toLowerCase()
    .replace(/[`*_~[\]()#!>]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
  if (!base) base = 'section';
  let id = base;
  let n = 1;
  while (used[id]) id = base + '-' + (n++);
  used[id] = true;
  return id;
}

export function install(md) {
  md.block.ruler.before('paragraph', 'toc_block', function (state, startLine, endLine, silent) {
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    const max = state.eMarks[startLine];
    const line = state.src.slice(pos, max).trim();
    if (!/^\[toc\]$/i.test(line)) return false;
    if (silent) return true;
    state.line = startLine + 1;
    const token = state.push('toc_block', 'nav', 0);
    token.block = true;
    token.map = [startLine, state.line];
    token.markup = '[TOC]';
    return true;
  }, { alt: ['paragraph', 'reference'] });

  md.core.ruler.after('block', 'toc_collect', function (state) {
    const tokens = state.tokens;
    const headings = [];
    const used = Object.create(null);
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (tk.type !== 'heading_open') continue;
      const inline = tokens[i + 1] && tokens[i + 1].type === 'inline' ? tokens[i + 1] : null;
      const text = inlineText(inline) || '未命名标题';
      const id = slugify(text, used);
      tk.attrSet('id', id);
      headings.push({ level: parseInt(tk.tag.slice(1), 10) || 1, text, id });
    }
    for (const tk of tokens) {
      if (tk.type === 'toc_block') tk.meta = { headings };
    }
  });

  md.renderer.rules.toc_block = function (tokens, idx) {
    const hs = (tokens[idx].meta && tokens[idx].meta.headings) || [];
    if (!hs.length) return '<nav class="md-toc"><div class="md-toc-empty">暂无标题</div></nav>\n';
    const min = Math.min.apply(null, hs.map((h) => h.level));
    let html = '<nav class="md-toc"><div class="md-toc-title">目录</div><ul>';
    for (const h of hs) {
      const lvl = Math.max(0, Math.min(5, h.level - min));
      html += '<li class="md-toc-l' + (lvl + 1) + '"><a href="#' + escapeHtml(h.id) + '">' + escapeHtml(h.text) + '</a></li>';
    }
    html += '</ul></nav>\n';
    return html;
  };
}
export const VERSION = '2027.1.2';