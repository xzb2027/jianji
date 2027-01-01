// 可选语法包：缩写（markdown-it-abbr）—— 仅在设置中开启「缩写」时按需加载。
import abbr from 'markdown-it-abbr';

export function install(md) {
  md.use(abbr);
}
export const VERSION = '2027.1.2';