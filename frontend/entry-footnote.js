// 可选语法包：脚注（markdown-it-footnote）—— 仅在设置中开启「脚注」时按需加载。
import footnote from 'markdown-it-footnote';

export function install(md) {
  md.use(footnote);
}
export const VERSION = '2027.1.2';