// 可选语法包：定义列表（markdown-it-deflist）—— 仅在设置中开启「定义列表」时按需加载。
import deflist from 'markdown-it-deflist';

export function install(md) {
  md.use(deflist);
}
export const VERSION = '2027.1.2';