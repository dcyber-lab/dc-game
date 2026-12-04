#!/usr/bin/env node
// 可选的单文件构建：把游戏打成一个 HTML（脚本和样式都内联），
// 可以直接双击打开，也可以整份放到任何静态托管或内嵌页面里。
//
// 日常开发和游玩不需要它——源码是原生 ES 模块，`npm start` 就能跑。
// 用法：npm install && npm run build            → dist/dc-game.html
//       node tools/build-single.mjs out/x.html  → 指定输出位置

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const outFile = resolve(process.cwd(), process.argv[2] ?? resolve(root, 'dist/dc-game.html'));

let esbuild;
try {
  esbuild = await import('esbuild');
} catch {
  console.error('没有找到 esbuild。请先在项目根目录运行 `npm install`，再运行 `npm run build`。');
  process.exit(1);
}

const STYLE_TAG = '<link rel="stylesheet" href="src/ui/styles.css">';
const SCRIPT_TAG = '<script type="module" src="src/main.js"></script>';

const page = await readFile(resolve(root, 'index.html'), 'utf8');
for (const tag of [STYLE_TAG, SCRIPT_TAG]) {
  if (page.split(tag).length !== 2) {
    console.error(`index.html 里应当恰好有一处 ${tag}，构建脚本靠它定位要内联的位置。`);
    process.exit(1);
  }
}

const bundle = await esbuild.build({
  entryPoints: [resolve(root, 'src/main.js')],
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  legalComments: 'eof', // 保留 Preact / htm 的版权声明
  charset: 'utf8',
  write: false,
  logLevel: 'warning',
});

const style = await esbuild.transform(await readFile(resolve(root, 'src/ui/styles.css'), 'utf8'), {
  loader: 'css',
  minify: true,
  charset: 'utf8',
  logLevel: 'warning',
});

// 内联进 HTML 之后，脚本和样式里不能出现会被当成结束标签或注释开头的字符序列
const js = bundle.outputFiles[0].text.trim().replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
const css = style.code.trim().replace(/<\/(style)/gi, '<\\/$1');

const NOTICE = '<!-- DC Game 单文件构建，由 tools/build-single.mjs 生成，请勿手改。'
  + '内含 Preact（MIT，© 2015-present Jason Miller）与 htm（Apache-2.0，© Google Inc.）。 -->';

const html = page
  .replace(STYLE_TAG, () => `<style>\n${css}\n</style>`)
  .replace(SCRIPT_TAG, () => `<script>\n${js}\n</script>`)
  .replace('<head>', () => `<head>\n${NOTICE}`);

await mkdir(dirname(outFile), { recursive: true });
await writeFile(outFile, html);

const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
console.log(`已生成 ${relative(process.cwd(), outFile) || outFile}（共 ${kb(Buffer.byteLength(html))}：脚本 ${kb(Buffer.byteLength(js))}，样式 ${kb(Buffer.byteLength(css))}）`);
