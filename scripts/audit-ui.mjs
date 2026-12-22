/**
 * UI 交互静态审计 —— 开发期一键检查「按钮 → 界面」是否接得通。
 *
 * 目的：把「每个按钮都该有反应、每个导航项都该有对应界面」变成可自动验证的约束，
 *      避免每次靠人工点或让模型通读源码来发现死按钮 / 悬空跳转（省时间也省 token）。
 *
 * 用法：npm run audit:ui
 * 无第三方依赖，纯静态扫描；任何一项不通过即以退出码 1 结束。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const R = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const rendererTsx = [];
(function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) walk(p);
    else if (/\.tsx$/.test(f.name)) rendererTsx.push(p);
  }
})(path.join(ROOT, 'src/renderer'));

const files = rendererTsx.map((p) => ({ rel: path.relative(ROOT, p).replace(/\\/g, '/'), src: fs.readFileSync(p, 'utf8') }));
const store = R('src/renderer/state/store.tsx');
const app = R('src/renderer/App.tsx');
const sidebar = R('src/renderer/components/Sidebar.tsx');
const settings = R('src/renderer/components/Settings.tsx');
const icon = R('src/renderer/components/Icon.tsx');
const css = fs.readdirSync(path.join(ROOT, 'src/renderer/styles')).map((f) => R(`src/renderer/styles/${f}`)).join('\n');

const uniq = (a) => [...new Set(a)];
const all = (s, re) => uniq([...s.matchAll(re)].map((m) => m[1]));
const block = (s, startRe, endRe) => {
  const a = s.search(startRe);
  if (a < 0) return '';
  const rest = s.slice(a);
  const b = rest.search(endRe);
  return b < 0 ? rest : rest.slice(0, b);
};
const issues = [];
const check = (name, ok, detail) => {
  if (ok) console.log(`PASS  ${name}${detail ? '  —  ' + detail : ''}`);
  else {
    console.log(`FAIL  ${name}\n      ${detail}`);
    issues.push(name);
  }
};
const diff = (a, b) => a.filter((x) => !b.includes(x));

/* 1. 按钮必须有 type 与事件处理，且不能嵌套（HTML 非法 → 点击行为不可预期） */
/** 从 <button 起读到真正的 '>'；跳过 {} / () / 字符串里的 '>'（箭头函数 => 不会误截断） */
function readOpenTag(src, start) {
  let braces = 0, parens = 0, quote = '';
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote && src[i - 1] !== '\\') quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') braces++;
    else if (c === '}') braces--;
    else if (c === '(') parens++;
    else if (c === ')') parens--;
    else if (c === '>' && braces === 0 && parens === 0) return { attrs: src.slice(start, i), end: i + 1 };
  }
  return { attrs: src.slice(start, start + 200), end: start + 200 };
}
const dead = [], noType = [], nested = [];
for (const f of files) {
  const re = /<button\b/g;
  let m;
  while ((m = re.exec(f.src))) {
    const line = f.src.slice(0, m.index).split('\n').length;
    const at = `${f.rel}:${line}`;
    const { attrs, end } = readOpenTag(f.src, re.lastIndex);
    if (!/\btype=/.test(attrs)) noType.push(at);
    if (!/\bon(?:Click|MouseDown|PointerDown|Change|Submit|KeyDown)\b|type="submit"/.test(attrs)) dead.push(at);
    if (!/\/\s*$/.test(attrs)) {
      const after = f.src.slice(end);
      const selfClose = after.search(/\/>/);
      const close = after.indexOf('</button>');
      if (!(selfClose >= 0 && (close < 0 || selfClose < close))) {
        const inner = close < 0 ? '' : after.slice(0, close);
        if (/<button\b/.test(inner)) nested.push(at);
      }
    }
    re.lastIndex = end;
  }
}
const buttonCount = files.reduce((n, f) => n + (f.src.match(/<button\b/g) || []).length, 0);
check(`按钮接线（共 ${buttonCount} 个）`, dead.length === 0 && noType.length === 0 && nested.length === 0,
  [dead.length && `无事件处理：${dead.join(', ')}`, noType.length && `缺 type：${noType.join(', ')}`, nested.length && `嵌套 button：${nested.join(', ')}`].filter(Boolean).join('；') || '全部有 type 与 handler');

/* 2. 导航项 → 视图：每个 NAV 项都要有 View 类型成员与 App.tsx 里的渲染分支 */
const views = all(block(store, /export type View =/, /;/), /'([a-z]+)'/g);
const navBlock = block(sidebar, /const NAV:/, /];/);
const navKeys = all(navBlock, /key: '([a-z]+)'/g);
const renderedViews = all(app, /view === '([a-z]+)'/g);
const setViewTargets = uniq(files.flatMap((f) => all(f.src, /setView\('([a-z]+)'\)/g)));
check('导航项都有对应界面', diff(navKeys, renderedViews).length === 0 && diff(navKeys, views).length === 0,
  `NAV=[${navKeys}] 已渲染=[${renderedViews}] 未覆盖=[${diff(navKeys, renderedViews)}]`);
check('setView 目标都有效', diff(setViewTargets, renderedViews).length === 0 && diff(setViewTargets, views).length === 0,
  `跳转目标=[${setViewTargets}] 无效=[${diff(setViewTargets, renderedViews)}]`);
check('View 联合没有多余成员', diff(views, renderedViews).length === 0,
  `类型=[${views}] 无界面=[${diff(views, renderedViews)}]`);

/* 3. 设置页分组按钮 → 对应面板：GROUPS 每项都要有渲染分支与描述 */
const groupsBlock = block(settings, /const GROUPS/, /^\];/m);
const groupIds = all(groupsBlock, /id: '([a-z]+)'/g);
const renderedGroups = all(settings, /group === '([a-z]+)'/g);
const descBlock = block(settings, /const GROUP_DESC/, /};/);
const descKeys = all(descBlock, /^\s*([a-z]+):/gm);
check('设置分组按钮都有面板', groupIds.length > 0 && diff(groupIds, renderedGroups).length === 0 && diff(groupIds, descKeys).length === 0,
  `分组=[${groupIds}] 无面板=[${diff(groupIds, renderedGroups)}] 无描述=[${diff(groupIds, descKeys)}]`);

/* 4. actions.xxx 调用必须在 StoreActions 接口里声明（否则点了运行时报错） */
const actionsBlock = block(store, /export interface StoreActions \{/, /\n\}/);
const declared = all(actionsBlock, /^\s{2}([A-Za-z][\w]*)\(/gm);
const used = uniq(files.flatMap((f) => all(f.src, /\bactions\.([A-Za-z][\w]*)/g)));
check('actions 调用无悬空', diff(used, declared).length === 0,
  `调用 ${used.length} 个，未声明=[${diff(used, declared)}]`);

/* 5. 图标名必须存在（图标缺失 → 按钮只剩文字或空白） */
const iconNames = all(block(icon, /export type IconName =/, /;/), /'([a-z]+)'/g);
const iconUsed = uniq(files.flatMap((f) => [...all(f.src, /<Icon name="([a-z]+)"/g), ...all(f.src, /icon: '([a-z]+)'/g)]));
check('图标引用都有效', diff(iconUsed, iconNames).length === 0, `使用 ${iconUsed.length} 个，缺失=[${diff(iconUsed, iconNames)}]`);

/* 6. 弹窗层级：更新弹窗必须盖在设置页之上（旧版交互缺陷回归） */
const zOf = (sel) => {
  const re = new RegExp(`${sel.replace('.', '\\.')}[^{}]*\\{([^{}]*)\\}`);
  const m = css.match(re);
  const z = m && m[1].match(/z-index:\s*(\d+)/);
  return z ? Number(z[1]) : null;
};
const zOverlay = zOf('.overlay'), zSettings = zOf('.settings-overlay');
check('弹窗层级高于设置页', zOverlay !== null && zSettings !== null && zOverlay > zSettings,
  `.overlay z=${zOverlay} > .settings-overlay z=${zSettings}`);

console.log('');
if (issues.length) {
  console.log(`UI AUDIT FAILED  ${issues.length} 项`);
  process.exit(1);
}
console.log('UI AUDIT PASS');
