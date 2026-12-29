/** 简记 —— 首屏防闪烁（FOUC）引导脚本
 *
 * 为什么需要它：
 *   主题（data-theme）与排版开关（data-linenum / data-wrap）、编辑器字体字号
 *   原本只在 app.js 的 applyTheme() 里写入，而 applyTheme 必须等
 *   `await loadConfig()`（一次 IPC 往返）之后才能拿到配置。
 *   于是启动时序是：HTML 首帧用 :root 默认的「护眼米黄」画一遍
 *   → 配置回来 → 整屏翻成用户真正的主题（暗色主题最明显：亮黄闪一下变黑）。
 *
 * 本脚本的职责：
 *   在样式表解析之前、同步地（不 defer、不 async）把 <html> 上的
 *   data-theme / data-linenum / data-wrap 与 --editor-font / --editor-size
 *   设成「上一次运行保存的主题」，使第一帧就是最终外观。
 *   数据来自 localStorage 中 app.js applyTheme() 写入的 paint 缓存（同步读、零 IPC）。
 *
 * 约束：
 *   - 必须是外链脚本（tauri.conf.json 的 CSP 为 script-src 'self'，禁止内联脚本）；
 *   - 必须极小、无依赖、绝不抛错（整体 try/catch），否则会拖慢首屏或让启动失败；
 *   - 与 app.js 的 PAINT_CACHE_KEY / 缓存字段保持严格一致。
 */
(function () {
  var KEY = 'mdnote.paint.v1';
  var DEF = {
    theme: 'yellow', followSystem: true,
    lineNumbers: true, autoWrap: true,
    fontFamily: 'Source Han Serif SC', fontSize: 14,
  };
  var root = document.documentElement;
  var c = DEF;

  // 1) 读 paint 缓存。任何异常（localStorage 被禁用、内容损坏）都退回默认值。
  try {
    var raw = localStorage.getItem(KEY);
    if (raw) {
      var o = JSON.parse(raw);
      if (o && typeof o === 'object') {
        c = {
          theme: typeof o.theme === 'string' ? o.theme : DEF.theme,
          followSystem: o.followSystem !== false,
          lineNumbers: o.lineNumbers !== false,
          autoWrap: o.autoWrap !== false,
          fontFamily: typeof o.fontFamily === 'string' && o.fontFamily ? o.fontFamily : DEF.fontFamily,
          fontSize: Number(o.fontSize) > 0 ? Number(o.fontSize) : DEF.fontSize,
        };
      }
    }
  } catch (e) {}

  // 2) 解析出真正要画的主题：跟随系统时用 prefers-color-scheme 现算，
  //    这样即使缓存是几十天前写的，也不会画错成另一种明暗。
  var theme = c.theme;
  try {
    if (c.followSystem) {
      theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'black' : 'white';
    }
  } catch (e) { theme = 'yellow'; }
  // 只接受小写字母、数字、下划线、连字符组成的 3–20 字符主题名，其余回退默认黄色，
  // 避免把任意字符串写进 data-theme。
  if (!/^[a-z0-9_-]{3,20}$/.test(String(theme))) theme = 'yellow';

  // 3) 写根属性。字体名去掉引号/分号，避免拼进 CSS 值时逃逸或注入额外声明。
  var font = String(c.fontFamily).replace(/["';\r\n]/g, '') || DEF.fontFamily;
  var size = Number(c.fontSize) > 0 ? Number(c.fontSize) : DEF.fontSize;
  try {
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-linenum', c.lineNumbers ? '1' : '0');
    root.setAttribute('data-wrap', c.autoWrap ? '1' : '0');
    root.style.setProperty('--editor-font', '"' + font + '", "Noto Serif CJK SC", serif');
    root.style.setProperty('--editor-size', size + 'pt');
  } catch (e) {}

  // 4) 暗色由 styles.css 按 [data-theme] 直接声明 color-scheme（见那边注释），
  //    这里不再额外写一份，避免两处状态不一致。
})();
