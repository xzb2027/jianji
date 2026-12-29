// MDNote2 CodeMirror 6 聚合入口 —— 打包成 IIFE 暴露全局 MDCM
// 只导出 app.js 实际使用的符号（不挂 CM 搜索面板）。
// 语法高亮用「视口装饰」（Decoration + ViewPlugin）在 app.js 内实现，
// 因此不引入 @codemirror/lang-markdown / @lezer，也不需要为高亮做全文语法解析。
export { EditorState, Compartment } from '@codemirror/state';
export {
  EditorView, lineNumbers, highlightActiveLineGutter, highlightSpecialChars,
  dropCursor, rectangularSelection, crosshairCursor, highlightActiveLine,
  keymap, Decoration, ViewPlugin,
} from '@codemirror/view';
export { history, historyKeymap, defaultKeymap } from '@codemirror/commands';
export {
  foldGutter, foldKeymap, indentOnInput, syntaxHighlighting,
  defaultHighlightStyle, bracketMatching,
} from '@codemirror/language';
// 不导出 highlightSelectionMatches：app.js 不使用它，导出会把整个 @codemirror/search
// 及 .cm-selectionMatch 样式带进启动产物。
