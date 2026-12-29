// 可选语法包：下标（markdown-it-sub）—— 仅在设置中开启「下标」时按需加载。
import sub from 'markdown-it-sub';

export function install(md) {
  md.use(sub);
}
export const VERSION = '2027.1.1';