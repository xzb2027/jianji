/** 任务列表复选框 —— token 层实现
 *
 * 在 markdown-it token 流上只处理「列表项的首个文本节点」，把开头的 [ ] / [x] / [X] 换成
 * 只读复选框并摘掉标记。不能对渲染后的 HTML 字符串做全局正则：会误伤代码块/正文里的
 * 字面量 [x]，且 \s* 可能跨行吞掉相邻内容。代码块没有 inline children、正文段落的父节点
 * 不是 list_item_open，因此天然不受影响；只替换节点开头，不动换行。
 *
 * UMD：Worker 里 self.MDTASK.install，主线程 window.MDTASK.install，Node 下 module.exports。
 */
(function (g) {
  'use strict';
  function install(md) {
    md.core.ruler.after('inline', 'task-lists', function (state) {
      var t = state.tokens;
      for (var i = 2; i < t.length; i++) {
        if (t[i].type !== 'inline') continue;
        // markdown-it 的列表项结构：list_item_open → paragraph_open → inline
        if (!t[i - 1] || t[i - 1].type !== 'paragraph_open') continue;
        if (!t[i - 2] || t[i - 2].type !== 'list_item_open') continue;
        var k = t[i].children || [];
        if (!k.length || k[0].type !== 'text') continue;
        // 只匹配节点开头的 [ ] / [x] / [X]，避免命中段中的字面量。
        // \s* 允许 [x] 后无空格（中文常写「- [x]完成」）或空任务「- [x]」；
        // 换行是独立 softbreak token、不在 text 节点里，故 \s* 不会吞掉列表项内换行。
        var m = /^\[([ xX])\]\s*/.exec(k[0].content);
        if (!m) continue;
        k[0].content = k[0].content.slice(m[0].length);
        // 给所在列表项加 class，让 CSS 隐藏原生圆点，避免「圆点 + 复选框」并排
        for (var j = i - 2; j >= 0 && j >= i - 4; j--) {
          if (t[j].type === 'list_item_open') {
            t[j].attrJoin('class', 'task-list-item');
            t[j].attrJoin('class', (m[1] === ' ') ? 'task-unchecked' : 'task-checked');
            break;
          }
        }
        var box = new state.Token('html_inline', '', 0);
        box.content = '<input type="checkbox" disabled' + (m[1] === ' ' ? '' : ' checked') + '> ';
        k.unshift(box);
      }
    });
  }
  if (typeof module === 'object' && module.exports) module.exports = install;
  else g.MDTASK = { install: install };
})(typeof self !== 'undefined' ? self : this);
