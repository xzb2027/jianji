// 可选语法包：数学公式（KaTeX）—— 仅在设置中开启「数学公式」时按需加载。
// 输出通过占位符交给主线程在消毒后还原，避免消毒器剥掉 KaTeX 依赖的内联 style / SVG；
// 公式 HTML 由本地 KaTeX 生成（trust:false），不引入用户 HTML。
import katex from 'katex';
import mathPluginModule from '@vscode/markdown-it-katex';
// @vscode/markdown-it-katex 是 TS 编译出的 CJS 包（exports.default = 插件函数），
// 不同 bundler 对默认导入的取法不一致，这里显式拆包，保证拿到可调用的函数。
const mathPlugin = (mathPluginModule && typeof mathPluginModule === 'object' && typeof mathPluginModule.default === 'function')
  ? mathPluginModule.default
  : mathPluginModule;

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTex(tex, displayMode) {
  try {
    return katex.renderToString(String(tex), {
      displayMode: !!displayMode,
      throwOnError: false,
      trust: false,
      strict: 'ignore',
      output: 'html',
    });
  } catch (e) {
    return '<span class="katex-error">' + esc(String(e && e.message || e)) + '</span>';
  }
}

function pushTrusted(env, html) {
  const store = env.__kx || (env.__kx = []);
  const id = store.length;
  store.push(html);
  return id;
}

export function install(md) {
  // 先安装官方插件获得解析规则（$...$ / $$...$$），再覆盖渲染规则为占位符。
  md.use(mathPlugin, { katex, throwOnError: false, trust: false, strict: 'ignore', output: 'html' });

  md.renderer.rules.math_inline = function (tokens, idx, options, env) {
    let content = tokens[idx].content;
    if (content.length > 2 && content[0] === '`' && content[content.length - 1] === '`') content = content.slice(1, -1);
    const displayMode = /\\begin\{(align|equation|gather|cd|alignat)\}/i.test(content);
    const id = pushTrusted(env, renderTex(content, displayMode));
    return '<span class="kx-inline" data-kx="' + id + '"></span>';
  };
  const blockRenderer = function (tokens, idx, options, env) {
    const id = pushTrusted(env, '<div class="katex-block">' + renderTex(tokens[idx].content, true) + '</div>');
    return '<div class="kx-block" data-kx="' + id + '"></div>\n';
  };
  md.renderer.rules.math_inline_block = blockRenderer;
  md.renderer.rules.math_inline_bare_block = blockRenderer;
  md.renderer.rules.math_block = blockRenderer;
}
export const VERSION = '2027.1.2';