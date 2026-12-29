// 可选语法包：上标（markdown-it-sup）—— 仅在设置中开启「上标」时按需加载。
import sup from 'markdown-it-sup';

export function install(md) {
  md.use(sup);
}
export const VERSION = '2027.1.1';