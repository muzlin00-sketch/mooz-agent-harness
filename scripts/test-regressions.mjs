#!/usr/bin/env node
/**
 * 回归矩阵：用隔离 home 逐个复现对抗审查提出的 12 个问题，断言修复后行为正确。
 * 只读地构造 fixture（fixture 建在 os.tmpdir()，跑完自删），不碰真实 ~/.codex。
 *
 * 用法：node scripts/test-regressions.mjs
 * 退出码：0 全部通过；1 有用例失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(here, 'check-links.mjs');
const LINK = path.join(here, 'link.mjs');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-regress-'));

const results = [];
const symlink = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

const skillMd = (name, extra = '') => `---\nname: ${name}\ndescription: 测试技能\n${extra}---\n\n# ${name}\n`;
const writeSkill = (dir, name, extra = '') => {
  fs.mkdirSync(path.join(dir, name, 'agents'), {recursive: true});
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), skillMd(name, extra));
  fs.writeFileSync(path.join(dir, name, 'agents', 'openai.yaml'), `interface:\n  display_name: 测试${name}\n`);
};

// 外部管理条目的测试夹具：默认清单只内置 .system，其余外部条目由本机配置声明，
// 因此夹具必须同时写 tool-paths.json，否则 check-links 会把它们当未登记的实体技能。
// 用通用假名而不是真实技能名——真实技能一旦进仓库，夹具就会和默认清单互相打脸。
const FIXTURE_EXTERNAL = ['vendor-skill-a', 'vendor-skill-b'];

/** 在 fixture home 里声明外部条目（默认清单不含具体技能名，必须靠本机配置）。 */
function declareFixtureExternals(home) {
  fs.mkdirSync(path.join(home, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(path.join(home, '.agents', 'config', 'tool-paths.json'),
    JSON.stringify({paths: {'container-external': FIXTURE_EXTERNAL}}));
}

/** 造一个仓库目录。 */
function makeRepo(names, opts = {}) {
  const repo = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  const skills = path.join(repo, 'skills');
  fs.mkdirSync(skills, {recursive: true});
  for (const n of names) writeSkill(skills, typeof n === 'string' ? n : n.name, n.extra || '');
  return {repo, skills};
}

/** 造一个容器布局 home。 */
function makeContainerHome(repoSkills, names, opts = {}) {
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(codex, {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  // 现行架构：~/.agents/skills 是实体总库（逐技能链到仓库），~/.codex/skills 是它的视图。
  const master = path.join(home, '.agents', 'skills');
  fs.mkdirSync(master, {recursive: true});
  for (const n of names) symlink(path.join(repoSkills, n), path.join(master, n));
  if (opts.external !== false) {
    for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
      fs.mkdirSync(path.join(codex, e), {recursive: true});
      fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
    }
    declareFixtureExternals(home);
  }
  for (const n of names) symlink(path.join(repoSkills, n), path.join(codex, n));
  return {home, codex, master};
}

function run(script, args, opts = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {...process.env, ...(opts.env || {})}});
  // 注意：不接管道，直接取 spawn 的 status，避免拿到 shell 管道末端的退出码。
  return {code: r.status, out: r.stdout || '', err: r.stderr || ''};
}
const check = (args) => run(CHECK, args);
const checkJson = (args) => {
  const r = check([...args, '--json']);
  let data = null;
  try { data = JSON.parse(r.out); } catch { /* JSON 解析失败下面报错 */ }
  return {...r, data};
};

function test(id, name, fn) {
  try {
    fn();
    results.push({id, name, ok: true});
  } catch (e) {
    // 用例自己判定「本平台造不出这个前置条件」时抛 SkipCase，记 skipped 而不是 failed：
    // 平台差异（Windows 的 chmod 不碰 ACL）不等于脚本有缺陷，但也不能静默通过。
    if (e instanceof SkipCase) results.push({id, name, ok: true, skipped: e.message});
    else results.push({id, name, ok: false, msg: e.message});
  }
}
class SkipCase extends Error {}
const skip = (id, why) => { throw new SkipCase(why); };

/** 真能造出「stat 成功但读不了」吗？造不出返回 false，让用例显式 skip 而不是假失败。 */
function canMakeUnreadable(file) {
  const mode = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, 0o000);
  try {
    fs.readFileSync(file);
    return false;
  } catch (e) {
    return e.code === 'EACCES' || e.code === 'EPERM';
  } finally {
    fs.chmodSync(file, mode);
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

// ---------------------------------------------------------------- 用例

// 1+2：真源布局 —— ~/.agents/skills 是实体技能目录，~/.codex/skills 里残留一条指向仓库的链接，
//      再加一个正常技能。旧版会判成容器布局并报「合法的机器坏了」。
test(1, '真源布局残留 .codex 链接不得误判为容器布局', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const agents = path.join(home, '.agents', 'skills');
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(agents, {recursive: true});
  fs.mkdirSync(codex, {recursive: true});
  for (const n of ['alpha', 'beta']) writeSkill(agents, n);
  symlink(path.join(skills, 'beta'), path.join(codex, 'beta'));
  fs.rmSync(path.join(agents, 'beta'), {recursive: true}); // beta 只在仓库里，本机残留一条指向它的旧链接
  fs.mkdirSync(path.join(codex, '.system'), {recursive: true});
  fs.writeFileSync(path.join(codex, '.system', 'SKILL.md'), skillMd('.system'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  // 真源目录与容器链接并存 = 迁移中途，必须报「两套并存」并 exit 1，而不是硬挑了容器布局
  // 把合法的真源目录报成「布局不符 + 未建链」。
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  const msgs = r.data.problems.map(p => p.message).join('\n');
  assert(/两套并存/.test(msgs), `应报两套并存，实际：${msgs}`);
  assert(!/应为链接，实际是实体目录/.test(msgs), `不应把合法的真源目录报成布局不符：${msgs}`);
  assert(!/未建链/.test(msgs), `不应凭空报未建链：${msgs}`);
});

test('1b', '纯真源布局且无残留链接时判 source 并 exit 0', () => {
  const {skills} = makeRepo(['alpha']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const agents = path.join(home, '.agents', 'skills');
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(agents, {recursive: true});
  fs.mkdirSync(path.join(codex, '.system'), {recursive: true});
  fs.writeFileSync(path.join(codex, '.system', 'SKILL.md'), skillMd('.system'));
  writeSkill(agents, 'alpha');
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data.layout === 'source', `布局应为 source，实际 ${r.data.layout}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.problems)}`);
});

// 3：--warn-as-error 文案不得自称「不影响退出码」
test(3, '--warn-as-error 下警告文案与实际退出码一致', () => {
  const {skills} = makeRepo([{name: 'dep', extra: 'metadata:\n  requires:\n    bins: [definitely-not-a-real-bin-xyz]\n'}]);
  const {home} = makeContainerHome(skills, ['dep']);
  const r = check(['--home-root', home, '--repo-skills', skills]);
  assert(r.code === 0, `不加开关时应 exit 0，实际 ${r.code}`);
  const r2 = check(['--home-root', home, '--repo-skills', skills, '--warn-as-error']);
  assert(r2.code === 1, `加 --warn-as-error 应 exit 1，实际 ${r2.code}`);
  assert(!/不影响退出码/.test(r2.out), '文案仍写着「不影响退出码」，与退出码 1 矛盾');
  assert(/升级为错误/.test(r2.out), '文案未说明已升级为错误');
});

// 3b：--json 下 ok 与 problems 不自相矛盾
test('3b', '--warn-as-error 时 --json 给出 failedByWarnings', () => {
  const {skills} = makeRepo([{name: 'dep', extra: 'metadata:\n  requires:\n    bins: [definitely-not-a-real-bin-xyz]\n'}]);
  const {home} = makeContainerHome(skills, ['dep']);
  const r = checkJson(['--home-root', home, '--repo-skills', skills, '--warn-as-error']);
  assert(r.data, 'JSON 解析失败');
  assert(r.data.ok === false, 'ok 应为 false');
  assert(r.data.problems.length === 0, 'problems 应为空');
  assert(r.data.failedByWarnings === true, 'failedByWarnings 应为 true（否则 ok=false 无法复现）');
});

// 4：--strict 在容器布局下也要生效
test(4, '--strict 在容器布局下对未装技能生效', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const {home} = makeContainerHome(skills, ['alpha']);
  const r = check(['--home-root', home, '--repo-skills', skills]);
  assert(r.code === 1, `容器布局缺链本来就是错误，应 exit 1，实际 ${r.code}`);
  const r2 = check(['--home-root', home, '--repo-skills', skills, '--strict', '--json']);
  const d = JSON.parse(r2.out);
  assert(d.ok === false, '--strict 下 ok 应为 false');
});

// 4b：--strict 在真源布局下把未装升级为错误
test('4b', '真源布局 --strict 把未装技能升级为错误', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const agents = path.join(home, '.agents', 'skills');
  fs.mkdirSync(agents, {recursive: true});
  writeSkill(agents, 'alpha');
  const r1 = check(['--home-root', home, '--repo-skills', skills]);
  assert(r1.code === 0, `不加 --strict 应 exit 0（可裁剪），实际 ${r1.code}`);
  const r2 = check(['--home-root', home, '--repo-skills', skills, '--strict']);
  assert(r2.code === 1, `加 --strict 应 exit 1，实际 ${r2.code}`);
});

// 5：仓库里缺 SKILL.md 的技能目录必须报出来（旧版是死代码，静默通过）
test(5, '仓库缺 SKILL.md 的技能目录必须报错', () => {
  const {repo, skills} = makeRepo(['beta']);
  fs.mkdirSync(path.join(skills, 'alpha'), {recursive: true}); // 只有目录，没有 SKILL.md
  const {home} = makeContainerHome(skills, ['beta']);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  assert(r.data.problems.some(p => /缺 SKILL\.md/.test(p.message) && /alpha/.test(p.message)), `未报出 alpha 缺 SKILL.md：${JSON.stringify(r.data.problems)}`);
});

// 6：requires 的行尾注释 / 折叠块 / tab
test(6, 'parseRequires 正确处理行尾注释与折叠块', () => {
  for (const [label, extra, expectWarn] of [
    ['行尾注释', 'metadata:\n  requires:\n    bins: [git, curl]   # 两个都需要\n', false],
    // 依赖用 git：shebang 的 sh 在 Windows 上不存在（开发主机实测），fixture 会随宿主漂移。
    ['块列表带注释', 'metadata:\n  requires:\n    bins:\n      - git  # 版本控制\n', false],
    ['折叠块（认不出）', 'metadata:\n  requires:\n    bins: >\n      git\n', true],
    ['多行 flow（认不出）', 'metadata:\n  requires:\n    bins: [\n      git\n    ]\n', true]
  ]) {
    const {skills} = makeRepo([{name: 's', extra}]);
    const {home} = makeContainerHome(skills, ['s']);
    const r = checkJson(['--home-root', home, '--repo-skills', skills]);
    const reqWarns = r.data.warnings.filter(w => w.kind === 'requires');
    if (expectWarn) {
      assert(reqWarns.length > 0, `${label}：认不出的写法必须报「依赖无法判定」，实际没有警告`);
      assert(/无法判定/.test(reqWarns[0].message), `${label}：警告文案应说明无法判定，实际「${reqWarns[0].message}」`);
    } else {
      assert(reqWarns.length === 0, `${label}：应无 requires 警告，实际 ${JSON.stringify(reqWarns)}`);
    }
  }
});

// 7：容器里外部管理条目是链接形态时也要进 nonManaged
test(7, '外部管理条目用链接形态时仍记入 nonManaged', () => {
  const {skills} = makeRepo(['alpha']);
  const {home, codex} = makeContainerHome(skills, ['alpha']);
  const ext = fs.mkdtempSync(path.join(tmpRoot, 'ext-'));
  const extName = FIXTURE_EXTERNAL[0];
  writeSkill(ext, extName);
  fs.rmSync(path.join(codex, extName), {recursive: true});
  symlink(path.join(ext, extName), path.join(codex, extName));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, 'JSON 解析失败');
  assert(r.data.nonManaged.includes(extName), `nonManaged 应含 ${extName}，实际 ${JSON.stringify(r.data.nonManaged)}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
});

// 8：paths.container-external 配置覆盖必须被 check-links 读到（与 link.mjs 同源）
test(8, 'paths.container-external 覆盖对 check-links 生效', () => {
  const {skills} = makeRepo(['alpha']);
  const {home, codex} = makeContainerHome(skills, ['alpha']);
  fs.mkdirSync(path.join(home, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(
    path.join(home, '.agents', 'config', 'tool-paths.json'),
    JSON.stringify({paths: {'container-external': ['my-vendor-tool', ...FIXTURE_EXTERNAL]}})
  );
  writeSkill(codex, 'my-vendor-tool');
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data.nonManaged.includes('my-vendor-tool'), `配置指定的外部条目应进 nonManaged，实际 ${JSON.stringify(r.data.nonManaged)}`);
  assert(r.data.warnings.length === 0, `不应把它当未登记技能，实际警告 ${JSON.stringify(r.data.warnings)}`);
});

// 9：~/.codex/skills 是链接时不得判成容器布局
// 9：S2 修正后的口径 —— `~/.codex/skills` 是链接时按**解析结果**判容器布局（不再是「一律无法判定」）。
// 旧断言（担心链接容器被误判）与 S2 直接冲突，且新 fixture 里解析后就是仓库 skills/ 本体，属容器语义。
test(9, '~/.codex/skills 是链接时按解析结果判定', () => {
  const {skills} = makeRepo(['alpha']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  fs.mkdirSync(path.join(home, '.codex'), {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  symlink(skills, path.join(home, '.codex', 'skills'));
  symlink(path.join(home, '.codex', 'skills'), path.join(home, '.agents', 'skills'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.layout === 'container', `应按解析结果判容器布局，实际 ${r.data.layout}`);
  assert(!/无法判定布局/.test(JSON.stringify(r.data.problems)), `不得报无法判定布局：${JSON.stringify(r.data.problems)}`);
});

// 10：--repo-skills 不能把后一个选项当取值
test(10, '选项缺取值必须报错而非静默吞掉下一个选项', () => {
  const r = check(['--repo-skills', '--json']);
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  assert(/缺少取值/.test(r.err + r.out), `应提示缺少取值，实际「${r.err}${r.out}」`);
  const r2 = check(['--home-root', '--json']);
  assert(r2.code === 1, `--home-root 同理应 exit 1，实际 ${r2.code}`);
});

// 11：.agents/skills 悬空必须进 problems
test(11, '.agents/skills 悬空时进 problems', () => {
  const {skills} = makeRepo(['alpha']);
  const {home, codex} = makeContainerHome(skills, ['alpha']);
  // 总库里某条技能链接悬空 → 必须报出来（总库是实体目录，悬空的是里面的条目）
  fs.rmSync(path.join(home, '.agents', 'skills', 'alpha'));
  symlink(path.join(home, 'nowhere'), path.join(home, '.agents', 'skills', 'alpha'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data.problems.some(p => /dangling|悬空/.test(p.kind + p.message)), `应报总库技能悬空，实际 ${JSON.stringify(r.data.problems)}`);
});

// 12：容器布局正常时 exit 0（防回归：别把好机器判坏）
test(12, '干净的容器布局必须 exit 0', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const {home} = makeContainerHome(skills, ['alpha', 'beta']);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.problems)}`);
  assert(r.data.layout === 'container', `布局应为 container，实际 ${r.data.layout}`);
  assert(r.data.nonManaged.length === 3, `nonManaged 应为 3，实际 ${JSON.stringify(r.data.nonManaged)}`);
});

// 13：全新机器 / 空仓库显式失败，不静默通过
test(13, '空仓库与无法判定的机器必须显式失败', () => {
  const {repo, skills} = makeRepo([]);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  fs.mkdirSync(path.join(home, '.codex'), {recursive: true});
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
});

// 14：只读 —— 跑两遍前后 home 与仓库快照不变
test(14, '脚本只读：前后快照一致', () => {
  const {skills} = makeRepo(['alpha']);
  const {home} = makeContainerHome(skills, ['alpha']);
  const snap = p => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, {withFileTypes: true})) {
        const q = path.join(d, e.name);
        let st;
        try { st = fs.lstatSync(q); } catch { out.push(`${q}|gone`); continue; }
        out.push(`${q}|${st.mode}|${st.size}|${st.mtimeMs}`);
        if (st.isDirectory()) walk(q);
      }
    };
    walk(p);
    return out.join('\n');
  };
  const before = snap(home) + snap(path.dirname(skills));
  check(['--home-root', home, '--repo-skills', skills]);
  check(['--home-root', home, '--repo-skills', skills, '--json']);
  const after = snap(home) + snap(path.dirname(skills));
  assert(before === after, '脚本修改了文件系统');
});

// ---------------------------------------------------------------- 第二轮审查（S1/S2/M1/M5/M8/L2）
// S1a：全新机器——入口都建好了（容器是空实体目录），但一条链接都还没建。必须判容器布局并报「未建链」，
//      而不是「无法判定布局」exit 1 且把用户引回废弃的真源布局。
test('S1a', '新机器已建入口零链接：判容器布局', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(codex, {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  symlink(codex, path.join(home, '.agents', 'skills'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.layout === 'container', `应判容器布局，实际 ${r.data.layout}`);
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  const msgs = r.data.problems.map(p => p.message).join('\n');
  assert(/未建链/.test(msgs), `应报未建链：${msgs}`);
  assert(!/无法判定布局/.test(msgs), `不应报无法判定布局：${msgs}`);
  assert(!/把技能放回 ~\/\.agents\/skills/.test(msgs), `文案不得把人引回废弃的真源布局：${msgs}`);
});

// S1b：仓库搬迁——所有链接都指向一个已经不存在的旧路径。必须仍判容器布局并报悬空。
test('S1b', '仓库搬迁后全部悬空：判容器布局', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(codex, {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  for (const n of ['alpha', 'beta']) symlink(path.join(tmpRoot, 'gone-repo', 'skills', n), path.join(codex, n));
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    fs.mkdirSync(path.join(codex, e), {recursive: true});
    fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
  }
  declareFixtureExternals(home);
  symlink(codex, path.join(home, '.agents', 'skills'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.layout === 'container', `应判容器布局，实际 ${r.data.layout}`);
  const msgs = r.data.problems.map(p => p.message).join('\n');
  assert(/悬空链接/.test(msgs), `应报悬空：${msgs}`);
  assert(!/无法判定布局/.test(msgs), `不应报无法判定布局：${msgs}`);
});

// S1c / M1：所有技能 requires 都不满足 → 正常裁剪，不算问题（旧版会 exit 1，CI 永久红）。
test('S1c', 'requires 全不满足属正常裁剪不算错误', () => {
  const {skills} = makeRepo([
    {name: 'alpha', extra: 'metadata:\n  requires:\n    bins: [not-a-real-bin-aaa]\n'},
    {name: 'beta', extra: 'metadata:\n  requires:\n    bins: [not-a-real-bin-bbb]\n'}
  ]);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(codex, {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    fs.mkdirSync(path.join(codex, e), {recursive: true});
    fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
  }
  declareFixtureExternals(home);
  symlink(codex, path.join(home, '.agents', 'skills'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.skippedRequires.length === 2, `应记 2 个 skippedRequires，实际 ${JSON.stringify(r.data.skippedRequires)}`);
  assert(r.code === 0, `依赖不满足不算错误，应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.problems)}`);
});

// S2：~/.codex/skills 本身是链、且链到仓库本身（外层多一层 skills）——容器语义按解析结果算。
test('S2', '~/.codex/skills 是链时按解析结果判容器', () => {
  const {repo, skills} = makeRepo(['alpha']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  fs.mkdirSync(path.join(home, '.codex'), {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  symlink(repo, path.join(home, '.codex', 'skills'));
  symlink(path.join(home, '.codex', 'skills'), path.join(home, '.agents', 'skills'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.layout === 'container', `应判容器布局，实际 ${r.data.layout}`);
  const msgs = r.data.problems.map(p => p.message).join('\n');
  assert(!/两套并存/.test(msgs), `不得报两套并存（.agents 只是镜像）：${msgs}`);
});

// M5：单个 SKILL.md 不可读必须报「不可读」，不能静默 exit 0（假阴性）。
test('M5', 'SKILL.md 权限不足必须报出来而不是静默通过', () => {
  const {skills} = makeRepo(['alpha']);
  const {home} = makeContainerHome(skills, ['alpha']);
  const f = path.join(skills, 'alpha', 'SKILL.md');
  if (!canMakeUnreadable(f)) {
    // Windows 上 chmod 只动只读位、不碰 ACL，造不出「读得到 stat 读不到内容」，
    // 「不可读」分支在本平台不可达——这是平台差异，不是脚本没实现。
    skip('M5', '本平台无法造出不可读文件（Windows 的 chmod 不修改 ACL）');
    return;
  }
  fs.chmodSync(f, 0o000);
  try {
    const r = checkJson(['--home-root', home, '--repo-skills', skills]);
    assert(r.data, `--json 解析失败：${r.out}${r.err}`);
    assert(r.code === 1, `不可读应 exit 1，实际 ${r.code}`);
    assert(/不可读/.test(JSON.stringify(r.data.problems)), `应报不可读：${JSON.stringify(r.data.problems)}`);
  } finally {
    fs.chmodSync(f, 0o644);
  }
});

// M8：带 BOM 的 SKILL.md 与**顶层** requires 都必须能读到（link.mjs 两者都认）。
test('M8', '带 BOM 与顶层 requires 依赖可被识别', () => {
  const {skills} = makeRepo(['alpha']);
  fs.writeFileSync(path.join(skills, 'alpha', 'SKILL.md'), '\uFEFF---\nname: alpha\nrequires:\n  bins:\n    - definitely-not-a-real-bin-bom\n---\n');
  const {home} = makeContainerHome(skills, ['alpha']);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  const reqWarns = r.data.warnings.filter(w => w.kind === 'requires');
  assert(reqWarns.length > 0, `顶层 requires 的缺失依赖必须报出来，实际无警告：${JSON.stringify(r.data.warnings)}`);
  assert(/definitely-not-a-real-bin-bom/.test(reqWarns[0].message), `应点名缺失的 bin：${reqWarns[0].message}`);
});

// ---------------------------------------------------------------- 第三轮（P1/P2/P3/P4/P11）
// 造「迁移中途」fixture：containerForm = 'real' | 'link'，agentsForm = 'real' | 'link'。
// 两边都放得下 a/b 两份实体副本、容器里还链着 a/b/c → 两套并存。
function makeMixedHome(repoSkills, containerForm, agentsForm) {
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  fs.mkdirSync(path.join(home, '.codex'), {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  let container;
  if (containerForm === 'real') {
    container = path.join(home, '.codex', 'skills');
    fs.mkdirSync(container, {recursive: true});
  } else {
    container = path.join(home, '.codex', 'real');
    fs.mkdirSync(container, {recursive: true});
    symlink(container, path.join(home, '.codex', 'skills'));
  }
  for (const n of ['a', 'b', 'c']) symlink(path.join(repoSkills, n), path.join(container, n));
  if (agentsForm === 'real') {
    const ag = path.join(home, '.agents', 'skills');
    fs.mkdirSync(ag, {recursive: true});
    writeSkill(ag, 'a');
    writeSkill(ag, 'b');
  } else {
    const src = path.join(home, '.agents-real');
    fs.mkdirSync(src, {recursive: true});
    writeSkill(src, 'a');
    writeSkill(src, 'b');
    symlink(src, path.join(home, '.agents', 'skills'));
  }
  return {home, container};
}

// P1：四种形态（容器 实体/链接 × .agents 实体/链接）都必须识别「两套并存」。
// 旧版：容器是链接时数不到容器里的仓库链接（readdir 只看链接字面），`mixed` 走不到；
// 且 `.agents/skills` 是链接时直接判容器布局、只报一条「.agents/skills 应为链接」。
for (const containerForm of ['real', 'link']) {
  for (const agentsForm of ['real', 'link']) {
    test(`P1-${containerForm}-${agentsForm}`, `两套并存（容器=${containerForm}，.agents=${agentsForm}）必须报出`, () => {
      const {skills} = makeRepo(['a', 'b', 'c']);
      const {home} = makeMixedHome(skills, containerForm, agentsForm);
      const r = checkJson(['--home-root', home, '--repo-skills', skills]);
      assert(r.data, `--json 解析失败：${r.out}${r.err}`);
      assert(r.code === 1, `两套并存应 exit 1，实际 ${r.code}`);
      const msgs = r.data.problems.map(p => p.message).join('\n');
      assert(/两套并存/.test(msgs), `应报两套并存，实际：${msgs}`);
      // 旧版正是在这里失败：报「.agents/skills 应为链接」而非两套并存。
      assert(!/应为链接，实际是实体目录/.test(msgs), `不得只报「.agents/skills 应为链接」：${msgs}`);
      // 必须点名还留在 .agents 侧的实体副本，用户才知道要移走谁。
      assert(/仍是另一份 2 个技能的实体副本（a, b）/.test(msgs), `应点名 .agents 侧副本：${msgs}`);
      // 布局名必须是「两套并存」而不是「无法判定」：mixed 是已判定的迁移中途态，
      // 说成无法判定会让用户以为工具没看懂，而它其实已经给出了二选一路径。
      assert(r.data.layout === 'mixed', `layout 应为 mixed，实际 ${r.data.layout}`);
      assert(/两套并存（迁移中途/.test(String(r.data.layoutLabel)), `布局标签应说明是迁移中途，实际 ${r.data.layoutLabel}`);
    });
  }
}

// P1 对照：干净容器（两种容器形态）+ .agents 镜像不得误报两套并存。
for (const containerForm of ['real', 'link']) {
  test(`P1-ok-${containerForm}`, `干净容器（容器=${containerForm}）不得误报两套并存`, () => {
    const {skills} = makeRepo(['a', 'b']);
    const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
    fs.mkdirSync(path.join(home, '.codex'), {recursive: true});
    fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
    let codex;
    if (containerForm === 'real') {
      codex = path.join(home, '.codex', 'skills');
      fs.mkdirSync(codex, {recursive: true});
    } else {
      codex = path.join(home, '.codex', 'real');
      fs.mkdirSync(codex, {recursive: true});
      symlink(codex, path.join(home, '.codex', 'skills'));
    }
    for (const n of ['a', 'b']) symlink(path.join(skills, n), path.join(codex, n));
    for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
      fs.mkdirSync(path.join(codex, e), {recursive: true});
      fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
    }
    declareFixtureExternals(home);
    symlink(path.join(home, '.codex', 'skills'), path.join(home, '.agents', 'skills'));
    const r = checkJson(['--home-root', home, '--repo-skills', skills]);
    assert(r.data, `--json 解析失败：${r.out}${r.err}`);
    const msgs = r.data.problems.map(p => p.message).join('\n');
    assert(!/两套并存/.test(msgs), `不得报两套并存：${msgs}`);
    assert(r.code === 0, `干净容器应 exit 0，实际 ${r.code}：${msgs}`);
  });
}

// P2：容器里指向容器外的同名技能必须报 duplicate（点名真实目标），且不进 nonManaged。
test('P2', '容器外同名链接报 duplicate 且不进 nonManaged', () => {
  const {skills} = makeRepo(['a', 'b']);
  const {home, codex} = makeContainerHome(skills, ['a', 'b']);
  const outside = path.join(home, 'outside-drift');
  writeSkill(outside, 'a');
  fs.rmSync(path.join(codex, 'a'));
  symlink(path.join(outside, 'a'), path.join(codex, 'a'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  const dup = r.data.problems.filter(p => p.kind === 'duplicate');
  assert(dup.length === 1, `应恰好 1 条 duplicate，实际 ${JSON.stringify(r.data.problems)}`);
  assert(/outside-drift/.test(dup[0].message), `duplicate 必须点名真实目标路径：${dup[0].message}`);
  assert(/不接管|不自动处理|不删/.test(dup[0].message), `文案必须说明本工具不自动处理：${dup[0].message}`);
  assert(!r.data.nonManaged.includes('a'), `duplicate 条目不得进 nonManaged：${JSON.stringify(r.data.nonManaged)}`);
  assert(!r.data.problems.some(p => p.kind === 'mislinked' && /skills\/a /.test(p.message)), `不应再报成 mislinked 改链即可`);
});

// P3：requires 的 skills / siblings 必须被识别；解析不出（未知子键/块标量）不得判「正常裁剪」。
test('P3', 'requires 的 skills/siblings 与解析不出的内容都必须被识别', () => {
  const {skills} = makeRepo([
    {name: 'alpha', extra: 'metadata:\n  requires:\n    skills: [no-such-skill-zzz]\n'},
    {name: 'beta', extra: 'metadata:\n  requires:\n    siblings: [no-such-sibling-zzz]\n'},
    {name: 'gamma', extra: 'metadata:\n  requires:\n    commands: [whatever]\n'},
    {name: 'delta', extra: 'metadata:\n  requires:\n    bins: >\n      not-evaluated\n'}
  ]);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(codex, {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    fs.mkdirSync(path.join(codex, e), {recursive: true});
    fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
  }
  declareFixtureExternals(home);
  symlink(codex, path.join(home, '.agents', 'skills'));
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  // alpha（skills 缺）/ beta（siblings 缺）→ 正常裁剪。
  assert(r.data.skippedRequires.includes('alpha'), `skills 不满足应记 skippedRequires：${JSON.stringify(r.data.skippedRequires)}`);
  assert(r.data.skippedRequires.includes('beta'), `siblings 不满足应记 skippedRequires：${JSON.stringify(r.data.skippedRequires)}`);
  // gamma（未知子键）/ delta（块标量）→ 解析不出内容，绝不能判正常裁剪。
  assert(!r.data.skippedRequires.includes('gamma'), `未知子键不得判正常裁剪：${JSON.stringify(r.data.skippedRequires)}`);
  assert(!r.data.skippedRequires.includes('delta'), `块标量不得判正常裁剪：${JSON.stringify(r.data.skippedRequires)}`);
  const msgs = r.data.problems.map(p => p.message).join('\n');
  assert(/requires 无法解析/.test(msgs), `应报 requires 无法解析：${msgs}`);
  assert(r.code === 1, `解析不出内容应 exit 1，实际 ${r.code}`);
});

// P4：--strict 必须真的把「依赖不满足、按正常裁剪未装」升级为问题（帮助文案承诺过）。
test('P4', '--strict 把正常裁剪升级为错误（默认不算错误）', () => {
  const {skills} = makeRepo([{name: 'alpha', extra: 'metadata:\n  requires:\n    bins: [not-a-real-bin-strict]\n'}]);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(codex, {recursive: true});
  fs.mkdirSync(path.join(home, '.agents'), {recursive: true});
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    fs.mkdirSync(path.join(codex, e), {recursive: true});
    fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
  }
  declareFixtureExternals(home);
  symlink(codex, path.join(home, '.agents', 'skills'));
  const plain = checkJson(['--home-root', home, '--repo-skills', skills]);
  const strict = checkJson(['--home-root', home, '--repo-skills', skills, '--strict']);
  assert(plain.code === 0, `不带 --strict 应 exit 0，实际 ${plain.code}：${JSON.stringify(plain.data && plain.data.problems)}`);
  assert(strict.code === 1, `带 --strict 应 exit 1，实际 ${strict.code}`);
  assert(strict.data.problems.some(p => p.kind === 'skip-requires'), `--strict 下应报 skip-requires 问题：${JSON.stringify(strict.data.problems)}`);
});

// P11：agents/openai.yaml 不可读必须报 unreadable，不能报成「缺 agents/openai.yaml」。
test('P11', 'agents/openai.yaml 不可读归入 unreadable 而非缺文件', () => {
  const {skills} = makeRepo(['alpha']);
  const {home} = makeContainerHome(skills, ['alpha']);
  const f = path.join(skills, 'alpha', 'agents', 'openai.yaml');
  if (!canMakeUnreadable(f)) {
    skip('P11', '本平台无法造出不可读文件（Windows 的 chmod 不修改 ACL）');
    return;
  }
  fs.chmodSync(f, 0o000);
  try {
    const r = checkJson(['--home-root', home, '--repo-skills', skills]);
    assert(r.data, `--json 解析失败：${r.out}${r.err}`);
    const all = JSON.stringify(r.data.problems);
    assert(r.data.problems.some(p => p.kind === 'unreadable' && /openai\.yaml/.test(p.message)), `应报 unreadable：${all}`);
    assert(!r.data.problems.some(p => p.kind === 'missing' && /缺 agents\/openai\.yaml/.test(p.message)), `不得报成缺文件：${all}`);
    assert(r.code === 1, `不可读应 exit 1，实际 ${r.code}`);
  } finally {
    fs.chmodSync(f, 0o644);
  }
});

// P12：容器里残留的生成器产物（迁移前 README.md 直接生成在容器）必须给出可执行处置文案。
// 它是**仓库文件**（<repo>/skills/README.md）的旧副本，不是技能；报成「非仓库实体条目」会让人以为
// 容器里有个来路不明的技能，真实处置是「移出容器」。
test('P12', '容器里的生成器产物 README.md 报为非技能文件且不算失败', () => {
  const {skills} = makeRepo(['alpha']);
  const {home, codex} = makeContainerHome(skills, ['alpha']);
  fs.writeFileSync(path.join(skills, 'README.md'), '# 共享技能目录\n');
  fs.writeFileSync(path.join(codex, 'README.md'), '# 共享技能目录（迁移前的旧产物）\n');
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  // warnings 是独立数组（不入 problems、不影响退出码），所以两处都要查：
  // 在警告里必须有一条指名这不是技能文件；在 problems 里必须**没有**它。
  const hits = r.data.warnings.filter(p => /README\.md/.test(p.message));
  assert(hits.length === 1, `应恰好 1 条 README 警告，实际 ${JSON.stringify(r.data.warnings)}`);
  assert(/非技能文件/.test(hits[0].message), `文案应指出它不是技能文件：${hits[0].message}`);
  assert(/移出容器/.test(hits[0].message), `文案应给出可执行处置：${hits[0].message}`);
  assert(!r.data.problems.some(p => /README\.md/.test(p.message)), `生成器产物不得进 problems：${JSON.stringify(r.data.problems)}`);
  assert(r.code === 0, `只有这类残留时 exit 0，实际 ${r.code}`);
});

// R21：requires.files —— 声明了必需产物但本机没有，必须按「正常裁剪」跳过，
// 而不是当成「无要求」强行链接（那会把依赖缺产物、一跑就崩的技能装到所有机器上）。
test('R21', 'requires.files 缺产物时按正常裁剪跳过而非强行链接', () => {
  const {skills} = makeRepo([{name: 'alpha', extra: 'metadata:\n  requires:\n    files:\n      - "tools/nope.bin"\n'}]);
  const {home} = makeContainerHome(skills, []);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.skippedRequires.includes('alpha'), `缺 files 应记 skippedRequires：${JSON.stringify(r.data.skippedRequires)}`);
  assert(r.code === 0, `依赖不满足不算错误，应 exit 0，实际 ${r.code}`);
  const deps = (r.data.skippedSkillDeps || {}).alpha || [];
  assert(deps.some(d => /nope\.bin/.test(d)), `应指出缺哪个文件：${JSON.stringify(deps)}`);
});

// R22：requires.when_platform —— 平台不符的技能在别的平台按正常裁剪跳过。
// 两个平台名各造一个，保证「当前平台」与「非当前平台」两条分支都被覆盖。
test('R22', 'requires.when_platform 不符平台时按正常裁剪跳过', () => {
  const other = process.platform === 'win32' ? 'darwin' : 'windows';
  const {skills} = makeRepo([
    {name: 'here', extra: `metadata:\n  requires:\n    when_platform: "${process.platform}"\n`},
    {name: 'there', extra: `metadata:\n  requires:\n    when_platform: "${other}"\n`}
  ]);
  const {home} = makeContainerHome(skills, []);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.skippedRequires.includes('there'), `平台不符应记 skippedRequires：${JSON.stringify(r.data.skippedRequires)}`);
  // 「平台相符」只说明不该被跳过 → 它应当作为**未建链**报出来（这才是本轮要区分的结果）。
  const problems = JSON.stringify(r.data.problems);
  assert(/here/.test(problems), `平台相符的技能应进入未建链问题：${problems}`);
  assert(!/there/.test(problems), `平台不符的技能只算裁剪，不应进问题：${problems}`);
});

// R23：files 的取值是相对**技能目录**的路径；产物真的在时不得误判为缺失。
// 这条是 R21 的反向验证——只测「缺了会跳」会让人无法区分「判定生效」与「永远判缺」。
test('R23', 'requires.files 产物确实存在时不跳过', () => {
  const {skills} = makeRepo([{name: 'alpha', extra: 'metadata:\n  requires:\n    files:\n      - "tools/yes.bin"\n'}]);
  fs.mkdirSync(path.join(skills, 'alpha', 'tools'), {recursive: true});
  fs.writeFileSync(path.join(skills, 'alpha', 'tools', 'yes.bin'), 'x');
  const {home} = makeContainerHome(skills, []);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(!r.data.skippedRequires.includes('alpha'), `产物存在不得跳过：${JSON.stringify(r.data.skippedRequires)}`);
  // skills 是仓库技能计数（数字），这里只校验它被识别出来了，不当成数组用。
  assert(r.data.skills === 1, `应识别 1 个仓库技能，实际 ${r.data.skills}`);
  assert(/alpha/.test(JSON.stringify(r.data.problems)), '未建链时应报出 alpha');
});

// R30：scope 不是合法值时必须是**警告**（能看见但不阻断），且真的被打印出来。
// 只写进 JSON 不打印是本工具踩过的坑：警告算了却看不到，等于没报。
test('R30', 'scope 非法值报警告且可见，不影响退出码', () => {
  const {skills} = makeRepo([{name: 'alpha', extra: 'scope: Personal!\n'}]);
  // 已链接，避免「未建链」这条与 scope 无关的问题把退出码一起顶上去。
  const {home} = makeContainerHome(skills, ['alpha']);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  const hit = r.data.warnings.filter(w => w.kind === 'scope');
  assert(hit.length === 1, `应恰好 1 条 scope 警告：${JSON.stringify(r.data.warnings)}`);
  assert(/Personal!/.test(hit[0].message), `警告要指出原值：${hit[0].message}`);
  assert(r.code === 0, `声明类问题不算错误，应 exit 0，实际 ${r.code}`);
  const text = check(['--home-root', home, '--repo-skills', skills]);
  assert(/作用域标记/.test(text.out), `人读输出必须包含这条警告：${text.out}`);
  const strict = checkJson(['--home-root', home, '--repo-skills', skills, '--warn-as-error']);
  assert(strict.code === 1, `--warn-as-error 下应 exit 1，实际 ${strict.code}`);
});

// R31：合法 scope 不得误报——校验只认 SCOPES 里那三个值，别把正常声明的技能也报成问题。
test('R31', 'scope 合法值（含大小写变体）不报警告', () => {
  const {skills} = makeRepo([{name: 'alpha', extra: 'scope: personal\n'}]);
  const {home} = makeContainerHome(skills, ['alpha']);
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  // 合法值不该报「不是合法值」；personal 装在工作角色机器上报的是**越界**，那是另一回事，
  // 属正常提示（默认只警告、退出码仍为 0）。
  assert(!r.data.warnings.some(w => w.kind === 'scope' && /不是合法值/.test(w.message)), `合法 scope 不得报非法值：${JSON.stringify(r.data.warnings)}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
});

// R32：设了 profile 时，「已装但越界」必须是警告——机器角色改了以后旧链接留在原地，
// 不报出来就等于设了 profile 也看不出任何变化。默认只警告不动手（清理要显式 --prune-out-of-scope）。
test('R32', '设了 profile 时越界已装报 scope 警告，不设则不报', () => {
  const {skills} = makeRepo([{name: 'alpha', extra: 'scope: personal\n'}]);
  const {home} = makeContainerHome(skills, ['alpha']);
  // host.role 的注册表默认值就是 work（工作电脑是普遍情况，私人机才需显式声明），
  // 所以「没写本机配置」等价于工作角色，越界警告本来就该出现。
  const off = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(off.data, `--json 解析失败：${off.out}${off.err}`);
  assert(off.data.warnings.some(w => w.kind === 'scope' && /越界/.test(w.message)), `未配置时按默认角色 work，应报越界：${JSON.stringify(off.data.warnings)}`);

  const on = checkJson(['--home-root', home, '--repo-skills', skills, '--profile', 'work']);
  assert(on.data, `--json 解析失败：${on.out}${on.err}`);
  const hit = on.data.warnings.filter(w => w.kind === 'scope' && /越界/.test(w.message));
  assert(hit.length === 1, `应恰好 1 条越界警告：${JSON.stringify(on.data.warnings)}`);
  assert(/alpha/.test(hit[0].message) && /prune-out-of-scope/.test(hit[0].message), `警告要指名技能并给出解法：${hit[0].message}`);
  assert(on.code === 0, `越界属声明类问题，应 exit 0，实际 ${on.code}`);
  const strict = checkJson(['--home-root', home, '--repo-skills', skills, '--profile', 'work', '--warn-as-error']);
  assert(strict.code === 1, `--warn-as-error 下应 exit 1，实际 ${strict.code}`);
  // personal 角色装全部：同一台机器换个角色就不该再报越界。
  const mine = checkJson(['--home-root', home, '--repo-skills', skills, '--profile', 'personal']);
  assert(!mine.data.warnings.some(w => w.kind === 'scope' && /越界/.test(w.message)), `personal 角色不得报越界：${JSON.stringify(mine.data.warnings)}`);
});

// R33：机器没有 ~/.codex（未装 Codex）时，不要求 Codex 视图存在；总库完整就应通过。
test('R33', '没有 ~/.codex 时，总库链接完整即可 exit 0', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const master = path.join(home, '.agents', 'skills');
  fs.mkdirSync(master, {recursive: true});
  for (const n of ['alpha', 'beta']) symlink(path.join(skills, n), path.join(master, n));
  assert(!fs.existsSync(path.join(home, '.codex')), '夹具不应预建 .codex');
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `没有 .codex 但总库完整应 exit 0，实际 ${r.code}：${r.out}${r.err}`);
  assert(r.data.ok === true, `ok 应为 true：${JSON.stringify(r.data.problems)}`);
  assert(r.data.layout === 'container', `应识别为容器布局，实际 ${r.data.layout}`);
  assert(r.data.problems.length === 0, `不应有问题：${JSON.stringify(r.data.problems)}`);
});

// R34：没有 ~/.codex 时也不能跳过检查——总库缺链接必须报出该技能并非零退出。
test('R34', '没有 ~/.codex 但总库缺一个链接时非零退出并点名', () => {
  const {skills} = makeRepo(['alpha', 'beta']);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const master = path.join(home, '.agents', 'skills');
  fs.mkdirSync(master, {recursive: true});
  symlink(path.join(skills, 'alpha'), path.join(master, 'alpha'));
  assert(!fs.existsSync(path.join(home, '.codex')), '夹具不应预建 .codex');
  const r = checkJson(['--home-root', home, '--repo-skills', skills]);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code !== 0, `总库缺 beta 应非零退出，实际 ${r.code}`);
  assert(r.data.ok === false, 'ok 应为 false');
  assert(
    r.data.problems.some(p => /beta/.test(p.message)),
    `问题里应点名 beta：${JSON.stringify(r.data.problems)}`
  );
  assert(
    !r.data.problems.some(p => /\.codex\/skills/.test(p.message)),
    `不得把缺 Codex 视图报成问题：${JSON.stringify(r.data.problems)}`
  );
});

// ---------------------------------------------------------------- 汇总
fs.rmSync(tmpRoot, {recursive: true, force: true});
const failed = results.filter(r => !r.ok);
const skipped = results.filter(r => r.skipped);
for (const r of results) {
  const mark = r.skipped ? '⏭️ ' : r.ok ? '✅' : '❌';
  const note = r.skipped ? `\n      跳过：${r.skipped}` : r.ok ? '' : `\n      ${r.msg}`;
  console.log(`${mark} [${r.id}] ${r.name}${note}`);
}
console.log('');
const passed = results.filter(r => r.ok && !r.skipped).length;
console.log(`通过 ${passed} / ${results.length - skipped.length}${skipped.length ? `（另有 ${skipped.length} 条因本平台前置条件不成立跳过）` : ''}`);
process.exitCode = failed.length ? 1 : 0;
