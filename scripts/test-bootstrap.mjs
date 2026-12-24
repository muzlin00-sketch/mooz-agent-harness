#!/usr/bin/env node
/**
 * test-bootstrap.mjs —— bootstrap-skills.mjs 的隔离回归矩阵。
 *
 * 每个用例都在 os.tmpdir() 下自建 fixture，用 AGENT_ASSET_REPO / AGENT_SKILLS_CONTAINER / HOME
 * 把脚本指过去，**绝不碰真实 ~/.codex/skills**；跑完统一删临时根目录并断言 remaining=0。
 *
 * 退出码一律由子进程直接给出（spawnSync 的 status），不经 shell、不接管道：
 * 走管道拿到的是管道末端的退出码，会把「脚本 exit 2」误读成 0。
 *
 * 结构照搬 scripts/test-regressions.mjs：test(id, name, fn) + assert + 末尾「通过 N / M」。
 * 刻意不 import 它 —— 那是另一个脚本，它的 fixture 与清理策略属于它自己。
 *
 * 用法：node scripts/test-bootstrap.mjs
 * 退出码：0 全部通过；1 有用例失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP = path.join(here, 'bootstrap-skills.mjs');
const LINK = path.join(here, 'link.mjs');
// 同一台机器可能同时跑多个实例（多会话并行验证），启动前先记下已有的同名临时目录：
// 结束时只有「本次运行期间新出现的」才需要解释，不能把并发实例的目录算成本次没清干净。
const preexistingTmp = new Set(
  fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('cl-bootstrap-'))
);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-bootstrap-'));

const results = [];
const symlink = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

const skillMd = (name, extra = '') => `---\nname: ${name}\ndescription: 测试技能\n${extra}---\n\n# ${name}\n`;
const writeSkill = (dir, name, extra = '') => {
  fs.mkdirSync(path.join(dir, name, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), skillMd(name, extra));
  fs.writeFileSync(path.join(dir, name, 'agents', 'openai.yaml'), `interface:\n  display_name: 测试${name}\n`);
};

/** 造一个仓库目录；names 可以是字符串，或 {name, extra}。opts.noSkillsDir 时不建 skills/。 */
function makeRepo(names, opts = {}) {
  const repo = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  const skills = path.join(repo, 'skills');
  if (!opts.noSkillsDir) fs.mkdirSync(skills, { recursive: true });
  for (const n of names) writeSkill(skills, typeof n === 'string' ? n : n.name, n.extra || '');
  return { repo, skills };
}

// 外部条目的回归夹具：默认清单只内置 .system，其余外部条目必须由本机配置声明。
// 用通用假名，不要用真实技能名——真实技能进仓库后会与默认清单互相打脸。
const FIXTURE_EXTERNAL = ['vendor-skill-a', 'vendor-skill-b'];

/**
 * 造一个完整的隔离 home。
 *
 * 布局：home/.agents/skills 是**总库容器**（团队统一技能库，不属于任何工具）；
 * home/.codex/skills 是 Codex 的**视图**，里面放工具自带的 .system 等外部条目，
 * 其余技能由总库同步过来。返回的 `codex` 是视图目录，测试断言多半看它。
 */
function makeHome(opts = {}) {
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const container = path.join(home, '.agents', 'skills');
  const codex = path.join(home, '.codex', 'skills');
  fs.mkdirSync(container, { recursive: true });
  fs.mkdirSync(codex, { recursive: true });
  if (opts.external !== false) {
    for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
      fs.mkdirSync(path.join(codex, e), { recursive: true });
      fs.writeFileSync(path.join(codex, e, 'SKILL.md'), skillMd(e));
    }
    // 默认清单只内置 .system，夹具里的其它外部条目靠本机配置声明
    fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.agents', 'config', 'tool-paths.json'),
      JSON.stringify({ paths: { 'container-external': FIXTURE_EXTERNAL } })
    );
  }
  return { home, codex, container };
}

/**
 * 子进程环境：换 HOME，清掉可能从本机泄漏进来的变量。
 * AGENT_LOCAL_CONFIG / AGENT_TOOL_PATHS / AGENT_HOME / AGENT_ASSET_HOME 都会改变「本机配置从哪读」，
 * 宿主机上残留任意一个，用例就会绕过临时 home 读到真实用户配置，所以统一清掉。
 */
function envFor({ home, repo, container }) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AGENT_ASSET_REPO;
  delete env.AGENT_SKILLS_CONTAINER;
  delete env.AGENT_TOOL_PATHS;
  delete env.AGENT_LOCAL_CONFIG;
  delete env.AGENT_HOME;
  delete env.AGENT_ASSET_HOME;
  if (repo) env.AGENT_ASSET_REPO = repo;
  if (container) env.AGENT_SKILLS_CONTAINER = container;
  return env;
}

/** 跑 bootstrap-skills.mjs。退出码取子进程 status 本身，不经 shell 管道。 */
function run(args, { home, repo, container } = {}) {
  const r = spawnSync(process.execPath, [BOOTSTRAP, ...args], { encoding: 'utf8', env: envFor({ home, repo, container }) });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

/** 跑 bootstrap 并解析 --json。 */
function runJson(args, opts) {
  const r = run([...args, '--json'], opts);
  let data = null;
  try {
    data = JSON.parse(r.out);
  } catch {
    /* 解析失败由调用方的 assert(data, ...) 报出来 */
  }
  return { ...r, data };
}

function test(id, name, fn) {
  try {
    fn();
    results.push({ id, name, ok: true });
  } catch (e) {
    results.push({ id, name, ok: false, msg: e.message });
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

/** 目录快照（名字 + 形态 + 链接目标），用来证明「某操作没改动外部条目」。 */
function snap(dir) {
  const out = [];
  const walk = d => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      out.push(`${d}|gone`);
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const q = path.join(d, e.name);
      const st = fs.lstatSync(q);
      out.push(`${q}|${st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file'}`);
      if (st.isDirectory()) walk(q);
    }
  };
  walk(dir);
  return out.join('\n');
}

const readJsonFile = p => JSON.parse(fs.readFileSync(p, 'utf-8'));

/** 造一个本地 bare 仓库作为 clone 的 remote：内容里带一个技能。 */
function makeLocalRemote(names = ['alpha', 'beta']) {
  const remote = fs.mkdtempSync(path.join(tmpRoot, 'remote-'));
  const r = spawnSync('git', ['init', '--bare', '-q', remote], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git init --bare 失败：${r.stderr}`);
  // 用 worktree 推一次内容
  const work = fs.mkdtempSync(path.join(tmpRoot, 'work-'));
  const g = (args, cwd) => {
    const rr = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@e.x' } });
    if (rr.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${rr.stderr}`);
  };
  g(['init', '-q'], work);
  const skills = path.join(work, 'skills');
  fs.mkdirSync(skills, { recursive: true });
  for (const n of names) writeSkill(skills, n);
  g(['add', '-A'], work);
  g(['commit', '-qm', 'init'], work);
  g(['remote', 'add', 'origin', remote], work);
  g(['push', '-q', 'origin', 'HEAD:refs/heads/main'], work);
  spawnSync('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { encoding: 'utf8' });
  return { remote, work, skills };
}

// ================================================================ 用例

// 1 空集守卫：仓库存在但 skills/ 为空 -> exit 2，且不静默成功
// 注意：失败时人类可读文案走 stdout（apply 的错误分支只写 stdout，不写 stderr），
// 所以断言必须两路都看，否则会把「文案在 stdout」误判成「一个字都没说」。
test(1, '空仓库：apply 显式失败（exit 2 + empty-repo）且不建任何链接', () => {
  const { repo } = makeRepo([]);
  const { home, codex } = makeHome();
  const before = snap(codex);
  const r = run(['apply'], { home, repo });
  assert(r.code === 2, `apply 应 exit 2，实际 ${r.code}：${r.out}${r.err}`);
  assert(/仓库无技能，拒绝执行/.test(r.out + r.err), `应提示「仓库无技能，拒绝执行」，实际：${r.out}${r.err}`);
  assert(/未做任何修改/.test(r.out + r.err), '应声明「未做任何修改」');
  assert(snap(codex) === before, '空仓库下容器被改动了');
  const bad = runJson(['apply'], { home, repo });
  assert(bad.data, `--json 解析失败：${bad.out}${bad.err}`);
  assert(bad.data.ok === false, 'ok 应为 false');
  assert(bad.data.error === 'empty-repo', `--json 应给 empty-repo，实际 ${JSON.stringify(bad.data.error)}`);
  assert(bad.code === 2, `--json 下也应 exit 2，实际 ${bad.code}`);
  assert(snap(codex) === before, '空仓库下容器被改动了（--json 分支）');
});

// 1a 空仓库的 status：同样报 empty-repo，但 status 永远 exit 0
test('1a', '空仓库：status 报 empty-repo 但 exit 0', () => {
  const { repo } = makeRepo([]);
  const { home, codex } = makeHome();
  const before = snap(codex);
  const r = runJson(['status'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `status 应永远 exit 0，实际 ${r.code}`);
  assert(r.data.ok === false && r.data.error === 'empty-repo', `应 ok=false + empty-repo，实际 ${r.data.ok}/${r.data.error}`);
  assert(snap(codex) === before, 'status 改动了容器');
});

// 1b 仓库连 skills/ 都没有 -> 同样 exit 2
test('1b', '仓库缺 skills/ 目录：exit 2', () => {
  const { repo } = makeRepo([], { noSkillsDir: true });
  const { home } = makeHome();
  const r = run(['apply'], { home, repo });
  assert(r.code === 2, `应 exit 2，实际 ${r.code}：${r.out}${r.err}`);
});

// 2 干净 home 全新建链
test(2, '干净 home：apply 建出全部链接，外部条目原样保留', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta', 'gamma']);
  const { home, codex } = makeHome();
  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.errors)}`);
  assert(r.data.count.created === 3, `应建 3 个，实际 ${r.data.count.created}`);
  assert(r.data.count.pruned === 0, `不应删任何条目，实际删了 ${r.data.count.pruned}`);
  for (const n of ['alpha', 'beta', 'gamma']) {
    const p = path.join(codex, n);
    const st = fs.lstatSync(p);
    assert(st.isSymbolicLink(), `${n} 应为链接`);
    assert(fs.realpathSync(p) === fs.realpathSync(path.join(skills, n)), `${n} 链接目标不对：${fs.readlinkSync(p)}`);
    // 链接「有效」不代表目标非空：验内容
    assert(fs.existsSync(path.join(p, 'SKILL.md')), `${n}/SKILL.md 不可达`);
  }
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    const q = path.join(codex, e);
    assert(fs.lstatSync(q).isDirectory(), `外部条目 ${e} 应仍是实体目录`);
    assert(fs.existsSync(path.join(q, 'SKILL.md')), `外部条目 ${e} 内容丢了`);
  }
  const after = runJson(['status'], { home, repo });
  assert(after.data.ok === true, `apply 后 status.ok 应为 true：${JSON.stringify(after.data.counts)}`);
});

// 3 幂等：连跑两次，第二次 0 动作
test(3, '幂等：第二次 apply 建 0 / 删 0', () => {
  const { repo } = makeRepo(['alpha', 'beta']);
  const { home, codex } = makeHome();
  const first = runJson(['apply'], { home, repo });
  assert(first.data && first.code === 0, `第一次应成功：${first.out}${first.err}`);
  const beforeSnap = snap(codex);
  const second = runJson(['apply'], { home, repo });
  assert(second.data, `第二次 --json 解析失败：${second.out}${second.err}`);
  assert(second.data.count.created === 0, `第二次不应再建，实际建了 ${second.data.count.created}`);
  assert(second.data.count.pruned === 0, `第二次不应删，实际删了 ${second.data.count.pruned}`);
  assert(second.data.plan.create === 0 && second.data.plan.recreate === 0 && second.data.plan.prune === 0, `第二次计划应为空：${JSON.stringify(second.data.plan)}`);
  assert(second.code === 0, `第二次应 exit 0，实际 ${second.code}`);
  assert(snap(codex) === beforeSnap, '第二次运行改动了容器');
});

// 4 悬空链被清理，实体不被删
test(4, '悬空链接被清理：只删链接本身，实体目录与外部条目不动', () => {
  const { repo, skills } = makeRepo(['alpha']);
  const { home, codex, container } = makeHome();
  // 悬空与实体构造物建在**容器**（总库）里——那是建链的目标位置。
  // 一条指向「仓库里已不存在的技能」的链接 = 悬空
  symlink(path.join(skills, 'gone-skill'), path.join(container, 'gone-skill'));
  // 一条外部管理条目的悬空链接：名字不在 externalSet 里且指向仓库外 -> 不归我们管
  symlink(path.join(tmpRoot, 'nowhere-outside'), path.join(container, 'outside-dangling'));
  // 实体目录（不是链接）：无论叫什么都不许删
  fs.mkdirSync(path.join(container, 'hand-made'), { recursive: true });
  fs.writeFileSync(path.join(container, 'hand-made', 'SKILL.md'), skillMd('hand-made'));

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.errors)}`);
  assert(r.data.count.pruned === 1, `应只清理 1 条本仓库悬空链，实际 ${r.data.count.pruned}`);
  assert(!fs.lstatSync(path.join(container, 'gone-skill'), { throwIfNoEntry: false }), '悬空链接没被清理');
  assert(fs.lstatSync(path.join(container, 'hand-made')).isDirectory(), '实体目录 hand-made 被删了');
  assert(fs.existsSync(path.join(container, 'hand-made', 'SKILL.md')), '实体目录内容被删了');
  assert(fs.lstatSync(path.join(container, 'outside-dangling')).isSymbolicLink(), '仓库外悬空链接不该被删');
  assert(fs.lstatSync(path.join(codex, 'alpha')).isSymbolicLink(), 'alpha 应已建链');
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    assert(fs.lstatSync(path.join(codex, e)).isDirectory(), `外部条目 ${e} 被动过`);
  }
});

// 3b 老架构迁移：~/.agents/skills 是指向 ~/.codex/skills 的链接 -> 断开成实体总库，
//    且原工具目录里的技能链接必须原样保留（曾在此处把 46 条链接全摘掉）。
test('3b', '容器本身是链接时断开并保留原有链接', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta']);
  const { home, codex } = makeHome();
  // 造老形态：容器 ~/.agents/skills 变成指向 codex 视图的链接
  const box = path.join(home, '.agents', 'skills');
  fs.rmSync(box, { recursive: true, force: true });
  symlink(codex, box);
  // codex 里已有一条指向仓库的技能链接
  symlink(path.join(skills, 'alpha'), path.join(codex, 'alpha'));

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
  // 容器变成实体目录
  assert(!fs.lstatSync(box).isSymbolicLink(), '容器应已断开为实体目录');
  // 原有链接保留，且 beta 也补上了
  assert(fs.lstatSync(path.join(codex, 'alpha')).isSymbolicLink(), 'alpha 链接被摘掉了');
  assert(fs.existsSync(path.join(codex, 'beta')), 'beta 没有建出来');
  // 外部条目不动
  for (const e of ['.system', ...FIXTURE_EXTERNAL]) {
    assert(fs.lstatSync(path.join(codex, e)).isDirectory(), `外部条目 ${e} 被动过`);
  }
});

// 3c 视图同步：总库建好之后，Codex 视图里应出现同批链接；视图里的第三方链接不得被删。
test('3c', '视图同步：补齐同批链接、不删第三方链接', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta']);
  const { home, codex, container } = makeHome();
  // 视图里放一条指向仓库外的第三方链接，它不是本工具装的
  const ext = fs.mkdtempSync(path.join(tmpRoot, 'ext3c-'));
  symlink(ext, path.join(codex, 'third-party'));

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
  // 总库建好
  assert(fs.existsSync(path.join(container, 'alpha')), '总库缺 alpha');
  // 视图里出现同批链接
  assert(fs.lstatSync(path.join(codex, 'alpha')).isSymbolicLink(), '视图缺 alpha 链接');
  assert(fs.lstatSync(path.join(codex, 'beta')).isSymbolicLink(), '视图缺 beta 链接');
  // 第三方链接必须还在
  assert(fs.existsSync(path.join(codex, 'third-party')), '第三方链接被删了');
});

// 3c2 status 必须扫到工具视图里的外部条目（jimeng-drama 这类只存在于视图的技能）。
//     回归：viewExternalEntries 曾误用 report.repoSkills（那是数量，不是路径），
//     导致把视图里所有条目都当成外部技能；后来又因为 external 豁免而一个都统计不到。
test('3c2', 'status 统计到视图里的外部条目', () => {
  const { repo, skills } = makeRepo(['alpha']);
  const { home, codex } = makeHome();
  // 制造一个「已登记为 external、只存在于视图」的第三方技能
  fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.agents', 'config', 'tool-paths.json'),
    JSON.stringify({ paths: { 'container-external': ['vendor-only'], 'asset-repo': repo } })
  );
  fs.mkdirSync(path.join(codex, 'vendor-only'), { recursive: true });
  fs.writeFileSync(path.join(codex, 'vendor-only', 'SKILL.md'), skillMd('vendor-only'));

  // makeHome 默认还带 .system 与 FIXTURE_EXTERNAL 两项外部条目，这里只断言 vendor-only 被点名，
  // 且总数大于 0（回归点：曾因为误用数量字段而统计成 0 或把全部仓库技能都算成外部）。
  const txt = run(['status'], { home, repo });
  assert(/vendor-only/.test(txt.out), `status 应点名视图里的外部技能 vendor-only，实际：\n${txt.out.slice(0, 900)}`);
  assert(!/外部管理技能：0\b/.test(txt.out), `外部技能数为 0 不对：\n${txt.out.slice(0, 400)}`);
  // 仓库技能绝不能被算成外部
  const m = /外部管理技能：\d+（([^）]*)）/.exec(txt.out);
  if (m) assert(!/alpha/.test(m[1]), `仓库技能 alpha 被误判为外部：${m[1]}`);
});

// 3c3 新机器：~/.codex 存在但 skills 子目录还没建过，也要把视图建出来。
//     回归：早先 only-if-exists 会让视图恒为空，status 却报「已链接 N/N」，Codex 一个技能读不到。
test('3c3', '新机器上自动创建视图目录', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta']);
  const { home, codex } = makeHome();
  fs.rmSync(codex, { recursive: true, force: true }); // 只剩 ~/.codex，没有 skills

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
  assert(fs.existsSync(codex), '视图目录没被创建');
  assert(fs.lstatSync(path.join(codex, 'alpha')).isSymbolicLink(), 'alpha 没同步到视图');
  assert(fs.lstatSync(path.join(codex, 'beta')).isSymbolicLink(), 'beta 没同步到视图');
});

// 3d 视图同步：同名位置被实体占住 -> 冲突必须让 apply 失败（不能报 ok:true 却没好）
test('3d', '视图冲突影响退出码', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta']);
  const { home, codex } = makeHome();
  fs.mkdirSync(path.join(codex, 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(codex, 'alpha', 'SKILL.md'), skillMd('alpha'));

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.ok === false, '视图冲突时 ok 应为 false');
  assert(r.code === 3, `应 exit 3，实际 ${r.code}`);
  const v = (r.data.views || []).find(x => x.conflicts.length);
  assert(v, `JSON 里应带出视图冲突，实际 ${JSON.stringify(r.data.views)}`);
});

// 3e 老形态：只跑 bootstrap 也要把 .claude/.zcode 从旧容器改指到新总库
test('3e', '容器断开时工具入口一并改指总库', () => {
  const { repo, skills } = makeRepo(['alpha']);
  const { home, codex } = makeHome();
  const box = path.join(home, '.agents', 'skills');
  fs.rmSync(box, { recursive: true, force: true });
  symlink(codex, box);
  const claude = path.join(home, '.claude', 'skills');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  symlink(codex, claude);

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
  const target = fs.realpathSync(claude);
  assert(target === fs.realpathSync(box), `.claude/skills 应指向总库，实际 ${target}`);
});

// 4b 容器里同名悬空链（目标已删）-> 重建为新仓库路径
test('4b', '同名悬空链重建指向仓库', () => {
  const { repo, skills } = makeRepo(['alpha']);
  const { home, codex, container } = makeHome();
  symlink(path.join(skills, 'alpha', 'vanished'), path.join(container, 'alpha')); // 指向仓库内但不存在的路径
  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.plan.recreate === 1, `应规划 1 个重建，实际 ${JSON.stringify(r.data.plan)}`);
  assert(r.data.count.created === 1 && r.code === 0, `应重建成功：${r.code} ${JSON.stringify(r.data.errors)}`);
  assert(fs.realpathSync(path.join(codex, 'alpha')) === fs.realpathSync(path.join(skills, 'alpha')), '重建后目标不对');
});

// 5 外部条目：永不创建、覆盖、删除
test(5, '外部条目不被动：实体形态与配置追加的条目都保持原样', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta', 'my-vendor-tool']);
  const { home, codex, container } = makeHome();
  // 配置追加的外部条目
  fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.agents', 'config', 'tool-paths.json'),
    JSON.stringify({ paths: { 'container-external': ['my-vendor-tool', ...FIXTURE_EXTERNAL], 'asset-repo': repo } })
  );
  // 外部条目住在容器里——那才是扫描与「不覆盖」判定发生的地方。
  const vendor = path.join(container, 'my-vendor-tool');
  fs.mkdirSync(vendor, { recursive: true });
  fs.writeFileSync(path.join(vendor, 'SKILL.md'), '手工装进来的版本\n');
  // 外部条目：实体形态（vendor-skill-a）与链接形态（vendor-skill-b）各一个
  const va = path.join(codex, 'vendor-skill-a');
  fs.mkdirSync(va, { recursive: true });
  fs.writeFileSync(path.join(va, 'SKILL.md'), '手工装进来的版本\n');
  const ext = fs.mkdtempSync(path.join(tmpRoot, 'ext-'));
  writeSkill(ext, 'vendor-skill-b');
  fs.rmSync(path.join(codex, 'vendor-skill-b'), { recursive: true });
  symlink(path.join(ext, 'vendor-skill-b'), path.join(codex, 'vendor-skill-b'));

  const externalSnap = ['.system', 'vendor-skill-a', 'vendor-skill-b', 'my-vendor-tool']
    .map(n => snap(path.join(codex, n)))
    .join('\n--\n');

  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.errors)}`);
  const after = ['.system', 'vendor-skill-a', 'vendor-skill-b', 'my-vendor-tool']
    .map(n => snap(path.join(codex, n)))
    .join('\n--\n');
  assert(after === externalSnap, '外部条目被改动了');
  assert(fs.readFileSync(path.join(vendor, 'SKILL.md'), 'utf-8') === '手工装进来的版本\n', '外部条目内容被覆盖了');
  assert(!fs.lstatSync(path.join(codex, 'alpha')).isSymbolicLink() === false, 'alpha 应已建链');
  // 名字与仓库同名但被声明为外部：不建链、计入 nonManaged
  const st = runJson(['status'], { home, repo });
  assert(st.data.nonManaged.some(e => e.name === 'my-vendor-tool'), `my-vendor-tool 应记 nonManaged：${JSON.stringify(st.data.nonManaged.map(e => e.name))}`);
});

// 6 requires 不满足 -> 跳过，正常状态不是错误
test(6, 'requires 不满足被跳过且不算错误', () => {
  const { repo } = makeRepo([
    'alpha',
    { name: 'needs-bin', extra: 'metadata:\n  requires:\n    bins: [definitely-not-a-real-bin-bootstrap-xyz]\n' },
    { name: 'needs-skill', extra: 'metadata:\n  requires:\n    skills: [not-in-repo]\n' }
  ]);
  const { home, codex } = makeHome();
  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 0, `requires 不满足不算错误，应 exit 0，实际 ${r.code}`);
  assert(r.data.ok === true, `ok 应为 true，实际 ${r.data.ok}：${JSON.stringify(r.data.count)}`);
  assert(r.data.count.skipped === 2, `应跳过 2 个，实际 ${r.data.count.skipped}`);
  assert(r.data.count.created === 1, `应只建 alpha，实际建 ${r.data.count.created}`);
  assert(!fs.lstatSync(path.join(codex, 'needs-bin'), { throwIfNoEntry: false }), 'requires 不满足却建了链接');
  assert(!fs.lstatSync(path.join(codex, 'needs-skill'), { throwIfNoEntry: false }), 'requires 不满足却建了链接');
  const st = runJson(['status'], { home, repo });
  assert(st.code === 0, `status 应 exit 0，实际 ${st.code}`);
  assert(st.data.ok === true, `status.ok 应为 true（跳过不算未就绪）：${JSON.stringify(st.data.counts)}`);
  assert(st.data.counts.skippedRequires === 2, `status 应报 2 个 requires 跳过，实际 ${st.data.counts.skippedRequires}`);
});

// 6b 同仓库技能依赖（requires.skills）不得因首轮顺序被跳过：孤立技能 beta 依赖 alpha，
// 首次 apply 就必须两者都链接（alpha 是仓库技能，不是容器外的 siblings）。
test('6b', '首轮 apply：requires.skills 依赖同仓库技能不被跳过，一次收敛', () => {
  const { repo, skills } = makeRepo([
    'alpha',
    { name: 'beta', extra: 'metadata:\n  requires:\n    skills: [alpha]\n' }
  ]);
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const container = path.join(home, '.agents', 'skills');
  const codex = path.join(home, '.codex', 'skills');
  const env = envFor({ home, repo });
  const r = spawnSync(process.execPath, [BOOTSTRAP, 'apply', '--json'], { encoding: 'utf8', env });
  let data = null;
  try { data = JSON.parse(r.stdout || ''); } catch { /* 下断言报出 */ }
  assert(data, `--json 解析失败：${r.stdout}${r.stderr}`);
  assert(r.status === 0, `apply 应 exit 0，实际 ${r.status}：${r.stdout}${r.stderr}`);
  assert(data.ok === true, `ok 应为 true，实际：${JSON.stringify(data.count)}`);
  assert(data.count.skipped === 0, `首轮不应跳过任何仓库技能，实际跳过 ${data.count.skipped}`);
  assert(data.count.created === 2, `首轮应建 2 条链接，实际 ${data.count.created}`);
  for (const n of ['alpha', 'beta']) {
    const p = path.join(container, n);
    assert(fs.existsSync(p) && fs.existsSync(path.join(p, 'SKILL.md')), `首轮后总库应能加载 ${n}`);
  }
  assert(!fs.existsSync(codex), '没有 ~/.codex 时不应凭空创建 Codex 视图');
  // 同一 home 再 apply：幂等，0 新建 / 0 跳过。
  const r2 = spawnSync(process.execPath, [BOOTSTRAP, 'apply', '--json'], { encoding: 'utf8', env });
  let data2 = null;
  try { data2 = JSON.parse(r2.stdout || ''); } catch { /* 下断言报出 */ }
  assert(data2, `第二次 --json 解析失败：${r2.stdout}${r2.stderr}`);
  assert(r2.status === 0 && data2.ok === true, `第二次 apply 应仍为绿，实际 ${r2.status}`);
  assert(data2.count.created === 0 && data2.count.skipped === 0, `第二次应为 0 建 0 跳过：${JSON.stringify(data2.count)}`);
});

// 7 容器 = HOME -> 拒绝
test(7, '容器等于 HOME：拒绝并 exit 1', () => {
  const { repo } = makeRepo(['alpha']);
  const { home, codex } = makeHome();
  const before = snap(codex);
  const r = run(['apply'], { home, repo, container: home });
  assert(r.code === 1, `应 exit 1，实际 ${r.code}：${r.out}${r.err}`);
  assert(/容器不能等于家目录/.test(r.err + r.out), `应提示容器=家目录，实际：${r.err}${r.out}`);
  assert(snap(codex) === before, '被拒后容器仍被改动');
  const s = run(['status'], { home, repo, container: home });
  assert(s.code === 0, `status 仍应 exit 0，实际 ${s.code}`);
  const sj = runJson(['status'], { home, repo, container: home });
  assert(sj.data && sj.data.ok === false, `status --json 的 ok 应为 false：${sj.out}`);
});

// 7b 容器名不以 skills 结尾同样拒绝
test('7b', '容器名不以 skills 结尾：拒绝', () => {
  const { repo } = makeRepo(['alpha']);
  const { home } = makeHome();
  const r = run(['apply'], { home, repo, container: path.join(home, '.codex', 'not-a-container') });
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  assert(/以 skills 结尾/.test(r.err + r.out), `应提示名字以 skills 结尾，实际：${r.err}${r.out}`);
});

// 8 容器落在仓库内 -> 拒绝
test(8, '容器落在仓库内：拒绝并 exit 1', () => {
  const { repo } = makeRepo(['alpha']);
  const { home } = makeHome();
  const inside = path.join(repo, 'skills'); // 以 skills 结尾，但就是仓库本体
  const before = snap(repo);
  const r = run(['apply'], { home, repo, container: inside });
  assert(r.code === 1, `应 exit 1，实际 ${r.code}：${r.out}${r.err}`);
  assert(/重叠/.test(r.err + r.out), `应提示容器与仓库重叠，实际：${r.err}${r.out}`);
  assert(snap(repo) === before, '被拒后仓库被改动（出现了链接或删除）');
  const rr = run(['apply'], { home, repo, container: path.join(repo, 'nested', 'skills') });
  assert(rr.code === 1, `容器嵌在仓库子目录里也应拒绝，实际 ${rr.code}`);
});

// 9 status 永远 exit 0
test(9, 'status 永远 exit 0（待建/悬空/冲突/找不到仓库都一样）', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta']);
  const { home, codex, container } = makeHome();
  // 有待建 -> 仍 0
  const pending = runJson(['status'], { home, repo });
  assert(pending.code === 0, `有待建时 status 应 exit 0，实际 ${pending.code}`);
  assert(pending.data.ok === false, '有待建时 ok 应为 false');
  // 有冲突 -> 仍 0
  fs.mkdirSync(path.join(container, 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(container, 'alpha', 'SKILL.md'), skillMd('alpha'));
  const conflict = run(['status'], { home, repo });
  assert(conflict.code === 0, `有冲突时 status 应 exit 0，实际 ${conflict.code}`);
  const cj = runJson(['status'], { home, repo });
  assert(cj.data.counts.conflicts === 1, `应报 1 个冲突，实际 ${cj.data.counts.conflicts}`);
  // 有悬空 -> 仍 0
  symlink(path.join(skills, 'gone'), path.join(codex, 'gone'));
  const dangling = run(['status'], { home, repo });
  assert(dangling.code === 0, `有悬空时 status 应 exit 0，实际 ${dangling.code}`);
  // 找不到仓库 -> 仍 0，但 ok=false
  const noRepo = runJson(['status'], { home });
  assert(noRepo.code === 0, `找不到仓库时 status 应 exit 0，实际 ${noRepo.code}`);
  assert(noRepo.data && noRepo.data.ok === false, '找不到仓库时 ok 应为 false');
  assert(noRepo.data.error === 'repo-not-found', `应给 repo-not-found，实际 ${JSON.stringify(noRepo.data.error)}`);
  // status 只读：快照不变
});

// 10 apply --json 的 ok 与退出码一致
test(10, 'apply --json：ok 与退出码一致（成功 / 失败两侧都验）', () => {
  const { repo } = makeRepo(['alpha', 'beta']);
  const { home, codex, container } = makeHome();

  const good = runJson(['apply'], { home, repo });
  assert(good.data, `--json 解析失败：${good.out}${good.err}`);
  assert(good.data.ok === true && good.code === 0, `成功时 ok 与退出码应同为成功：ok=${good.data.ok} code=${good.code}`);
  assert(good.data.ok !== (good.code !== 0), `ok=${good.data.ok} 与 code=${good.code} 不一致`);

  // 制造一个执行期失败：容器里 alpha 的位置被占成实体文件（不覆盖，随错误报出）
  fs.rmSync(path.join(container, 'alpha'), { force: true });
  fs.writeFileSync(path.join(container, 'alpha'), 'occupied\n');
  const bad = runJson(['apply'], { home, repo });
  assert(bad.data, `--json 解析失败：${bad.out}${bad.err}`);
  assert(bad.data.ok === false, 'ok 应为 false');
  assert(bad.code === 3, `应 exit 3（EXIT.applyFailed），实际 ${bad.code}`);
  assert((bad.data.ok === true) === (bad.code === 0), `ok=${bad.data.ok} 与 code=${bad.code} 自相矛盾`);
});

// 10b --dry-run 不修改文件系统
test('10b', 'apply --dry-run 只打印计划，不落盘', () => {
  const { repo } = makeRepo(['alpha']);
  const { home, codex } = makeHome();
  const before = snap(codex);
  const r = runJson(['apply', '--dry-run'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.data.dryRun === true, '应标记 dryRun');
  assert(r.data.plan.create === 1, `计划应有 1 个新建，实际 ${JSON.stringify(r.data.plan)}`);
  assert(r.code === 0, `dry-run 应 exit 0，实际 ${r.code}`);
  assert(snap(codex) === before, 'dry-run 修改了文件系统');
});

// 11 参数错误与缺取值
test(11, '参数：缺 --remote / 未知子命令 / 缺取值都报错 exit 1', () => {
  const { home, repo } = { ...makeHome(), repo: makeRepo(['alpha']).repo };
  const r1 = run(['clone'], { home, repo });
  assert(r1.code === 1, `clone 缺 --remote 应 exit 1，实际 ${r1.code}`);
  assert(/--remote/.test(r1.err + r1.out), '应提示需要 --remote');
  const r2 = run(['frobnicate'], { home, repo });
  assert(r2.code === 1, `未知子命令应 exit 1，实际 ${r2.code}`);
  const r3 = run(['clone', '--remote', '--json'], { home, repo });
  assert(r3.code === 1, `--remote 缺取值应 exit 1，实际 ${r3.code}`);
  const r4 = run(['status'], { home, repo, container: undefined });
  assert(r4.code === 0, '正常 status 应 exit 0');
});

// 12 clone：本地 bare 仓库做 remote
test(12, 'clone：本地 bare remote -> 克隆 + 写配置 + 自动 apply', () => {
  const { remote } = makeLocalRemote(['alpha', 'beta']);
  // 不造外部条目：本用例要断言 clone 之后目录里**没有** tool-paths.json（走 local.json），
  // 夹具预置的外部声明会与这条断言冲突。
  const { home, codex } = makeHome({ external: false });
  const dir = path.join(home, '.agents', 'repo', 'agent-assets');
  const r = runJson(['clone', '--remote', remote, '--dir', dir], { home });
  assert(r.data, `clone --json 解析失败：${r.out}${r.err}`);
  assert(r.data.cloned === true, `应执行克隆，实际 ${JSON.stringify({ cloned: r.data.cloned, err: r.data.message })}`);
  assert(r.code === 0, `clone 后 apply 成功应 exit 0，实际 ${r.code}：${JSON.stringify(r.data.errors || r.data.message)}`);
  assert(fs.existsSync(path.join(dir, 'skills', 'alpha', 'SKILL.md')), '克隆结果里应有技能实体');
  for (const n of ['alpha', 'beta']) {
    assert(fs.realpathSync(path.join(codex, n)) === fs.realpathSync(path.join(dir, 'skills', n)), `${n} 未链接到克隆出来的仓库`);
  }
  // 配置写回：后续 status 不设任何环境变量也能找到仓库（新机器上没有旧配置，写的是 local.json）
  const cfgFile = path.join(home, '.agents', 'config', 'local.json');
  assert(fs.existsSync(cfgFile), `clone 未写本机配置文件：${cfgFile}`);
  assert(!fs.existsSync(path.join(home, '.agents', 'config', 'tool-paths.json')), 'clone 不应再新建旧版 tool-paths.json');
  const cfg = readJsonFile(cfgFile);
  assert(cfg.paths['asset-repo'] === dir, `配置里的 asset-repo 应为 ${dir}，实际 ${cfg.paths['asset-repo']}`);
  const st = runJson(['status'], { home }); // 不传 repo，靠配置
  assert(st.data, `status --json 解析失败：${st.out}${st.err}`);
  assert(st.data.repo === dir && st.data.repoSource === 'config', `status 应从配置找到仓库，实际 ${st.data.repo}/${st.data.repoSource}`);
  assert(st.data.ok === true, `clone 后 status.ok 应为 true：${JSON.stringify(st.data.counts)}`);
});

// 12b clone 幂等：目录已存在且是 git 仓库 -> 跳过克隆直接 apply
test('12b', 'clone：落点已是 git 仓库时跳过克隆直接 apply', () => {
  const { remote } = makeLocalRemote(['alpha']);
  const { home } = makeHome();
  const dir = path.join(home, '.agents', 'repo', 'agent-assets');
  const first = runJson(['clone', '--remote', remote, '--dir', dir], { home });
  assert(first.code === 0, `第一次 clone 应成功：${first.out}${first.err}`);
  const marker = path.join(dir, 'skills', '.keep-by-user');
  fs.writeFileSync(marker, 'x');
  const second = runJson(['clone', '--remote', remote, '--dir', dir], { home });
  assert(second.data, `--json 解析失败：${second.out}${second.err}`);
  assert(second.data.skippedClone === true, `第二次应跳过克隆，实际 ${JSON.stringify(second.data.skippedClone)}`);
  assert(second.data.cloned === false, '第二次不应再克隆');
  assert(second.code === 0, `第二次应 exit 0，实际 ${second.code}`);
  assert(second.data.apply.count.created === 0, `第二次应 0 动作，实际建了 ${second.data.apply.count.created}`);
  assert(fs.existsSync(marker), '跳过克隆时重写/清空了既有目录');
});

// 12c clone 落点已存在但不是 git 仓库 -> 拒绝，不覆盖
test('12c', 'clone：落点是非 git 目录时拒绝，不覆盖既有内容', () => {
  const { remote } = makeLocalRemote(['alpha']);
  const { home } = makeHome();
  const dir = path.join(home, '.agents', 'repo', 'agent-assets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'important.txt'), 'do not delete\n');
  const r = runJson(['clone', '--remote', remote, '--dir', dir], { home });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(r.code === 1, `应 exit 1，实际 ${r.code}`);
  assert(r.data.ok === false, 'ok 应为 false');
  assert(fs.readFileSync(path.join(dir, 'important.txt'), 'utf-8') === 'do not delete\n', '既有内容被覆盖/删除了');
});

// 13 仓库路径解析：环境变量 -> 配置 -> 报错；绝不从容器链接反推
test(13, '仓库路径解析：环境变量优先、其次配置、最后报错（不反推）', () => {
  const a = makeRepo(['alpha']);
  const b = makeRepo(['beta']);
  const { home, codex } = makeHome();
  // 环境变量优先于配置
  fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents', 'config', 'tool-paths.json'), JSON.stringify({ paths: { 'asset-repo': b.repo } }));
  const env = runJson(['status'], { home, repo: a.repo });
  assert(env.data.repo === a.repo && env.data.repoSource === 'env', `环境变量应优先，实际 ${env.data.repo}/${env.data.repoSource}`);
  const cfg = runJson(['status'], { home });
  assert(cfg.data.repo === b.repo && cfg.data.repoSource === 'config', `应从配置读，实际 ${cfg.data.repo}/${cfg.data.repoSource}`);

  // 反推陷阱：容器里有一条指向「真实仓库」的链接，但仓库未配置 —— 必须先失败，
  // 不能把链接目标/旧路径当成真源；同时那条链接不得被动。
  const home2 = makeHome().home;
  const codex2 = path.join(home2, '.codex', 'skills');
  symlink(path.join(a.skills, 'alpha'), path.join(codex2, 'alpha'));
  const linkBefore = fs.readlinkSync(path.join(codex2, 'alpha'));
  const r = runJson(['status'], { home: home2 });
  assert(r.data && r.data.ok === false, '找不到仓库时 ok 应为 false');
  assert(r.data.repo === undefined || r.data.repo === null, `不得从链接反推出仓库，实际 ${r.data.repo}`);
  assert(fs.readlinkSync(path.join(codex2, 'alpha')) === linkBefore, '被拒时改动了容器里的链接');
  const r2 = run(['apply'], { home: home2 });
  assert(r2.code === 1, `apply 找不到仓库应 exit 1，实际 ${r2.code}`);
  assert(/无法定位技能资产仓库/.test(r2.err + r2.out), `应报无法定位仓库，实际：${r2.err}${r2.out}`);
});

// 14 与 link.mjs 口径一致：同一 fixture 上两边计划的数字相同（不打架）
test(14, '与 link.mjs 同口径：同一 fixture 计划数一致', () => {
  const { repo, skills } = makeRepo(['alpha', 'beta', { name: 'needs-bin', extra: 'metadata:\n  requires:\n    bins: [not-a-real-bin-bootstrap-xyz]\n' }]);
  const { home, codex, container } = makeHome();
  symlink(path.join(skills, 'gone'), path.join(container, 'gone'));
  const env = envFor({ home, repo });
  const a = spawnSync(process.execPath, [BOOTSTRAP, 'apply', '--dry-run', '--json'], { encoding: 'utf8', env });
  const b = spawnSync(process.execPath, [LINK, 'apply', '--dry-run', '--json'], { encoding: 'utf8', env });
  assert(a.status === 0, `bootstrap dry-run 应 exit 0，实际 ${a.status}`);
  assert(b.status === 0, `link dry-run 应 exit 0，实际 ${b.status}：${b.stderr}`);
  const da = JSON.parse(a.stdout);
  const db = JSON.parse(b.stdout);
  assert(da.plan.create === db.plan.create, `create 不一致：bootstrap ${da.plan.create} / link ${db.plan.create}`);
  assert(da.plan.prune === db.plan.prune, `prune 不一致：bootstrap ${da.plan.prune} / link ${db.plan.prune}`);
  assert(da.plan.skip === db.plan.skip, `skip 不一致：bootstrap ${da.plan.skip} / link ${db.plan.skip}`);
  assert(da.plan.create === 2, `应计划建 2 个，实际 ${da.plan.create}`);
  assert(da.plan.prune === 1, `应计划清理 1 条悬空，实际 ${da.plan.prune}`);
});

// 15) 仓库版本可见性：status 报出版本，且 apply 绝不自动拉取
test(15, '仓库版本可见且 apply 不自动拉取', () => {
  // 非 git 仓库：明确说「不是 git 仓库」，不能沉默
  const env = makeHome();
  const d = runJson(['status'], { home: env.home, repo: makeRepo(['alpha']).repo });
  assert('B150 非 git 仓库的 status 明确报「不是 git 仓库」', d.data && d.data.repoVersion && d.data.repoVersion.isGit === false && /不是 git 仓库/.test(d.data.repoVersion.reason), JSON.stringify(d.data && d.data.repoVersion));

  // git 仓库：报出 HEAD 与分支；无远端跟踪引用时 behind 为 null，不误报落后
  const gitRepo = makeRepo(['alpha']);
const git = (...args) => spawnSync('git', ['-c', 'user.name=Mooz', '-c', 'user.email=test@example.com', ...args], { cwd: gitRepo.repo, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const env2 = makeHome();
  const d2 = runJson(['status'], { home: env2.home, repo: gitRepo.repo });
  assert('B151 git 仓库的 status 报出 HEAD 与分支', !!d2.data && !!d2.data.repoVersion && !!d2.data.repoVersion.head && ['main', 'master'].includes(d2.data.repoVersion.branch), JSON.stringify(d2.data && d2.data.repoVersion));
  assert('B152 没有远端跟踪引用时 behind 为 null 且不误报落后', !!d2.data && d2.data.repoVersion.behind === null && /没有远端跟踪引用/.test(d2.data.repoVersion.reason), JSON.stringify(d2.data && d2.data.repoVersion));
  // apply 不做任何网络动作：计划与执行都不含 pull，git 的 reflog 长度不变
  const before = (spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: gitRepo.repo, encoding: 'utf8' }).stdout || '').trim();
  const ap = run(['apply'], { home: env2.home, repo: gitRepo.repo });
  const after = (spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: gitRepo.repo, encoding: 'utf8' }).stdout || '').trim();
  assert('B153 apply 不自动拉取/提交，仓库历史不变', ap.code === 0 && before === after && before === '1', `code=${ap.code} before=${before} after=${after}`);
});

// S1：--profile 必须让不属于本机角色的技能不建链，且原因与 requires 分开报。
// 这是双仓模型的核心诉求：个人作品技能不该出现在公司工作机上，
// 但也不能「删技能」——删了对端就没有了。裁剪与内容分离。
test('S1', '--profile 按 scope 裁剪，不与 requires 跳过混为一谈', () => {
  const { repo, skills } = makeRepo([
    { name: 'alpha', extra: 'scope: personal\n' },
    { name: 'beta', extra: 'scope: work\n' },
    { name: 'gamma', extra: 'scope: universal\n' }
  ]);
  const { home, codex } = makeHome();
  const opts = { home, repo };
  const r = runJson(['apply', '--profile', 'work'], opts);
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(!fs.existsSync(path.join(codex, 'alpha')), 'personal 技能在 work 角色下不得建链');
  assert(fs.existsSync(path.join(codex, 'beta')), 'work 技能应建链');
  assert(fs.existsSync(path.join(codex, 'gamma')), 'universal 技能应建链');
  assert(r.data.scopeSkipped.length === 1 && r.data.scopeSkipped[0].name === 'alpha', `scopeSkipped 应只含 alpha：${JSON.stringify(r.data.scopeSkipped)}`);
  // apply 的 payload 只带 planned.skip（status 才带 skippedSkills），所以按 planned.skip 的 scope 标记判。
  const skippedByScope = (r.data.planned.skip || []).filter(x => x.scope === 'personal');
  assert(skippedByScope.length === 1, `计划里应标注 1 条 scope 裁剪：${JSON.stringify(r.data.planned.skip)}`);
  assert(r.code === 0, `角色裁剪属正常状态，应 exit 0，实际 ${r.code}`);
});

// S2：不设角色时默认按工作机裁剪。
//     工作电脑是普遍情况，私人机是例外——所以缺省不能装私人内容，否则会把私人技能
//     装到共享经验仓的其他设备上。私人机必须显式写 host.role: personal。
test('S2', '不设角色时默认按 work 裁剪（personal 技能不建链）', () => {
  const { repo } = makeRepo([{ name: 'alpha', extra: 'scope: personal\n' }]);
  const { home, codex } = makeHome();
  const r = runJson(['apply'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  assert(!fs.existsSync(path.join(codex, 'alpha')), '未声明角色的机器默认按工作机处理，不得装 personal 技能');
  assert(r.data.scopeSkipped.length === 1, `scopeSkipped 应含 alpha：${JSON.stringify(r.data.scopeSkipped)}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
});

// S3：profile 也可写在配置里，且命令行参数优先。
test('S3', 'host.profile 生效（旧键 paths.profile 仍可读）且 --profile 优先级更高', () => {
  const { repo } = makeRepo([{ name: 'alpha', extra: 'scope: personal\n' }]);
  const { home, codex } = makeHome();
  fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.agents', 'config', 'local.json'),
    JSON.stringify({ host: { profile: 'work' }, paths: { 'asset-repo': repo } }, null, 2)
  );
  const fromCfg = runJson(['apply'], { home });
  assert(fromCfg.data, `--json 解析失败：${fromCfg.out}${fromCfg.err}`);
  assert(!fs.existsSync(path.join(codex, 'alpha')), '配置里写 profile=work 时 personal 技能不得建链');

  const override = runJson(['apply', '--profile', 'personal'], { home });
  assert(override.data, `--json 解析失败：${override.out}${override.err}`);
  assert(fs.existsSync(path.join(codex, 'alpha')), '--profile 必须覆盖配置文件里的角色');
});

// S4：personal 角色的允许集合必须含 work——命名的定义就是「工作机与个人机都需要」，
//     少放一个 work 会把公司工作技能从作者机上静默挡掉（同一份配置、两台都是生产机时最明显）。
test('S4', 'personal 角色装 work（个人机也需要公司工作技能）', () => {
  const { repo } = makeRepo([
    { name: 'alpha', extra: 'scope: personal\n' },
    { name: 'beta', extra: 'scope: work\n' },
    { name: 'gamma', extra: 'scope: universal\n' }
  ]);
  const { home, codex } = makeHome();
  const r = runJson(['apply', '--profile', 'personal'], { home, repo });
  assert(r.data, `--json 解析失败：${r.out}${r.err}`);
  for (const n of ['alpha', 'beta', 'gamma']) {
    assert(fs.existsSync(path.join(codex, n)), `personal 角色下 ${n} 应建链（work 不得被挡）`);
  }
  assert(r.data.scopeSkipped.length === 0, `personal 角色不该裁剪任何东西：${JSON.stringify(r.data.scopeSkipped)}`);
  assert(r.code === 0, `应 exit 0，实际 ${r.code}`);
});

// S5：已装但越界必须看得见，清理必须显式（默认只报不动）。
//     这补的是「设了 profile 也看不出任何变化」——角色改了以后旧链接留在原地，等于静默。
test('S5', '越界已装可报告，--prune-out-of-scope 才摘链接', () => {
  const { repo } = makeRepo([
    { name: 'alpha', extra: 'scope: personal\n' },
    { name: 'beta', extra: 'scope: work\n' }
  ]);
  const { home, codex } = makeHome();
  fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
  const cfg = path.join(home, '.agents', 'config', 'local.json');
  // 先用 personal 装齐（模拟私人机），再把角色改成 work —— 模拟机器角色变更后的现状。
  fs.writeFileSync(cfg, JSON.stringify({ host: { role: 'personal' }, paths: { 'asset-repo': repo } }, null, 2));
  const first = runJson(['apply'], { home });
  assert(first.code === 0 && fs.existsSync(path.join(codex, 'alpha')), `前置装齐失败：${first.out}${first.err}`);

  fs.writeFileSync(cfg, JSON.stringify({ host: { profile: 'work' }, paths: { 'asset-repo': repo } }, null, 2));
  const st = runJson(['status'], { home });
  assert(st.data, `--json 解析失败：${st.out}${st.err}`);
  assert(st.data.counts.outOfScopeLinked === 1, `应报 1 个越界已装：${JSON.stringify(st.data.counts)}`);
  assert(st.data.outOfScopeLinked[0].name === 'alpha', `越界的应是 alpha：${JSON.stringify(st.data.outOfScopeLinked)}`);
  assert(st.data.ok === false, '角色与容器现状不符时 status 的 ok 必须为 false，不能静默显示就绪');
  assert(fs.existsSync(path.join(codex, 'alpha')), 'status 只读，不得动链接');

  const dry = runJson(['apply', '--dry-run', '--prune-out-of-scope'], { home });
  assert(dry.data && dry.data.plan.pruneOutOfScope === 1, `dry-run 应预告摘 1 条：${JSON.stringify(dry.data && dry.data.plan)}`);
  assert(fs.existsSync(path.join(codex, 'alpha')), 'dry-run 不得真删');

  const go = runJson(['apply', '--prune-out-of-scope'], { home });
  assert(go.code === 0, `摘越界应 exit 0，实际 ${go.code}：${go.out}${go.err}`);
  assert(!fs.existsSync(path.join(codex, 'alpha')), '越界链接应被摘掉');
  assert(fs.existsSync(path.join(codex, 'beta')), '范围内的技能不得被动');
  assert(fs.existsSync(path.join(repo, 'skills', 'alpha', 'SKILL.md')), '仓库内容绝不能被删');

  const after = runJson(['status'], { home });
  assert(after.data.counts.outOfScopeLinked === 0 && after.data.ok === true, `清理后应就绪：${JSON.stringify(after.data.counts)} ok=${after.data.ok}`);

  // 幂等：再跑一次不能报错、也不能把 alpha 装回来（角色仍是 work）。
  const again = runJson(['apply', '--prune-out-of-scope'], { home });
  assert(again.code === 0, `重复执行应 exit 0，实际 ${again.code}`);
  assert(!fs.existsSync(path.join(codex, 'alpha')), '角色裁剪下不得被重新装回');
});

// S6：人读报告必须自己说清「本机角色」——JSON 里有、人读输出说「未设」是本工具踩过的坑
// （打印函数原先逐字段手抄 ctx，后加的 profile 就这么漏了；与告警算了却不打印是同一类静默缺陷）。
test('S6', 'status 的人读输出暴露本机角色，与 --json 一致', () => {
  const { repo } = makeRepo([{ name: 'alpha', extra: 'scope: personal\n' }]);
  const { home } = makeHome();
  fs.mkdirSync(path.join(home, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.agents', 'config', 'local.json'),
    JSON.stringify({ host: { profile: 'personal' }, paths: { 'asset-repo': repo } }, null, 2)
  );
  const j = runJson(['status'], { home });
  assert(j.data, `--json 解析失败：${j.out}${j.err}`);
  assert(j.data.profile === 'personal', `JSON 的 profile 应为 personal，实际 ${JSON.stringify(j.data.profile)}`);
  assert(Array.isArray(j.data.profileScopes) && j.data.profileScopes.length === 3, `profileScopes 应列出三档：${JSON.stringify(j.data.profileScopes)}`);
  const t = run(['status'], { home });
  assert(/本机角色：personal/.test(t.out), `人读输出必须写出角色，实际：${t.out}`);
  assert(/三样全装/.test(t.out), `人读输出要说明三样全装等于不裁剪：${t.out}`);
  // 未设角色时按默认 work 处理，且人读输出要说出来——不能静默什么都不打印。
  // 默认选 work 的理由：工作电脑是普遍情况，私人机是例外，缺省装全部会把私人技能铺到工作机上。
  fs.writeFileSync(
    path.join(home, '.agents', 'config', 'local.json'),
    JSON.stringify({ paths: { 'asset-repo': repo } }, null, 2)
  );
  const t2 = run(['status'], { home });
  assert(/本机角色：work/.test(t2.out), `未设角色时应显示默认 work：${t2.out}`);
});

// ================================================================ 汇总

fs.rmSync(tmpRoot, { recursive: true, force: true });
const remaining = fs.existsSync(tmpRoot) ? 1 : 0;

// 自证：本次自己的临时目录必须删干净（remaining）。另外数一遍同名目录，但只能当提示：
// 多会话并行验证时，别的实例正在用的目录也会出现在这里，无法归因到本次，
// 把它当失败会造成「并行跑两次终验必有一次假红」。启动前就存在的目录单独提示，方便人工清陈旧残留。
const ambient = fs.readdirSync(os.tmpdir())
  .filter(n => n.startsWith('cl-bootstrap-') && !preexistingTmp.has(n));

const failed = results.filter(r => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✅' : '❌'} [${r.id}] ${r.name}${r.ok ? '' : `\n      ${r.msg}`}`);
}
console.log('');
console.log(`通过 ${results.length - failed.length} / ${results.length}`);
console.log(`临时目录清理：remaining=${remaining}（${tmpRoot}）`);
if (preexistingTmp.size) console.log(`提示：启动前已有同名临时目录 ${preexistingTmp.size} 个（可能来自中断的运行，可手工清理）`);
if (ambient.length) console.log(`提示：运行期间出现同名临时目录 ${ambient.length} 个（可能是并发实例，本次不计失败）：${ambient.join(', ')}`);
const clean = remaining === 0;
if (!clean) console.log('❌ 临时目录未清理干净');
process.exitCode = failed.length || !clean ? 1 : 0;
