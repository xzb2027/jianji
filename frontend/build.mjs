// 构建脚本：CodeMirror 核心 + 按需加载的 Markdown 语法扩展包。
// 所有产物随仓库提交、不要手改；入口与产物路径按本文件位置解析，可从任意 cwd 运行。
import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');
const out = (rel) => path.join(srcDir, rel);

const common = {
  bundle: true,
  format: 'iife',
  minify: true,
  target: ['chrome100'],
  legalComments: 'none',
};

// 1) 启动必需：编辑器核心
await esbuild.build({ ...common, entryPoints: [path.join(here, 'entry.js')], globalName: 'MDCM', outfile: out('bundle.js') });

// 2) 可选语法扩展：每个特性单独成包，只在设置中开启时才由 Worker / 兜底路径按需加载
const features = [
  ['footnote', 'MDFEAT_FOOTNOTE'],
  ['deflist', 'MDFEAT_DEFLIST'],
  ['abbr', 'MDFEAT_ABBR'],
  ['sub', 'MDFEAT_SUB'],
  ['sup', 'MDFEAT_SUP'],
  ['toc', 'MDFEAT_TOC'],
  ['katex', 'MDFEAT_KATEX'],
];
for (const [name, globalName] of features) {
  await esbuild.build({
    ...common,
    entryPoints: [path.join(here, 'entry-' + name + '.js')],
    globalName,
    outfile: out('vendor/md-' + name + '.min.js'),
  });
}

// 3) KaTeX 样式与字体（仅在开启数学公式时动态引入样式表）
const katexDist = path.join(here, 'node_modules', 'katex', 'dist');
const katexOut = out('vendor/katex');
const katexFontsOut = path.join(katexOut, 'fonts');
fs.mkdirSync(katexFontsOut, { recursive: true });
fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(katexOut, 'katex.min.css'));
for (const f of fs.readdirSync(path.join(katexDist, 'fonts'))) {
  if (f.endsWith('.woff2')) fs.copyFileSync(path.join(katexDist, 'fonts', f), path.join(katexFontsOut, f));
}

const outputs = [out('bundle.js'), ...features.map(([n]) => out('vendor/md-' + n + '.min.js'))];
for (const f of outputs) {
  const size = fs.statSync(f).size;
  console.log(path.relative(srcDir, f).replace(/\\/g, '/'), '打包完成:', size, 'bytes =', (size / 1024).toFixed(1), 'KB');
}