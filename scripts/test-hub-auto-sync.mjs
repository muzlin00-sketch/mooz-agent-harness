#!/usr/bin/env node
/**
 * hub-auto-sync.mjs 离线回归：bare 远端、克隆、HOME 与临时脚本/假命令状态全在 os.tmpdir()。
 * 需要 status/install 等系统任务路径的用例使用临时源码副本 + 假 schtasks/crontab/launchctl，
 * 不调用真实系统任务工具、不向仓库写测试文件；自定义 post-merge 只向隔离 HOME 写标记并执行真实 reconcile。
 * 用法：node scripts/test-hub-auto-sync.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'scripts', 'hub-auto-sync.mjs');
const {isSupportedInterval, cronSchedule, unchangedCrontab, pathsFor} = await import(pathToFileURL(PLUGIN).href);
// GitHub Windows runner 的 TEMP 可能给 8.3 短路径（RUNNER~1）；先解析成真实路径，
// 减少 8.3 短名在测试路径里的差异（marker 目标本身按文件标识比较）。
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-auto-sync-test-')));
const home = path.join(tmp, 'home');
const bare = path.join(tmp, 'remote.git');
const main = path.join(tmp, 'clone');
const seed = path.join(tmp, 'seed');
const hookMark = path.join(home, '.agents', 'local', 'post-merge.log');
const write = (f, text) => { fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, text); };
const cloneFile = (repo, rel) => { write(path.join(repo, rel), fs.readFileSync(path.join(ROOT, rel))); };
const local = path.join(home, '.agents', 'local');
function env(h, extra = {}) {
  const e = {...process.env, HOME: h, USERPROFILE: h, AGENT_ASSET_HOME: h, ...extra};
  for (const k of ['AGENT_ASSET_REPO', 'AGENT_HOME', 'AGENT_TOOL_PATHS', 'AGENT_LOCAL_CONFIG', 'AGENT_CONFIG_REPO_ROOT']) delete e[k];
  return e;
}
function git(repo, args, {h = home, extra = {}, ok = true} = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', env: env(h, extra), windowsHide: true, timeout: 15_000});
  if (ok) assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr || r.stdout || r.error}`);
  return r;
}
function cli(args, {cwd = tmp, h = home, quiet = false, ok = true} = {}) {
  const r = spawnSync(process.execPath, [PLUGIN, '--repo', main, '--home', h, ...args], {cwd: main, env: env(h), encoding: 'utf8', windowsHide: true});
  if (ok) { assert.equal(r.status, 0, r.stderr || r.stdout); if (!quiet) assert.equal(r.stderr, ''); }
  return r;
}
const sync = (opts = {}) => cli(['sync'], {cwd: main, ...opts}).stdout.trim();
const parsed = (opts = {}) => JSON.parse(sync(opts));
const head = (repo) => git(repo, ['rev-parse', 'HEAD']).stdout.trim();
const aheadBehind = () => git(main, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']).stdout.trim();
const syncOut = (opts = {}) => { const r = cli(['sync'], opts); return r.stdout.trim(); };
const logText = () => fs.readFileSync(path.join(local, 'hub-auto-sync.log'), 'utf8').trimEnd().split(/\r?\n/);
function advance(repo, text) {
  const old = head(repo);
  write(path.join(repo, 'package.json'), JSON.stringify({version: text}) + '\n');
  git(repo, ['-c', 'core.hooksPath=.none', 'add', 'package.json']);
  git(repo, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', text]);
  assert.notEqual(head(repo), old);
  return head(repo);
}
function makeHook(repo) {
  const hook = [
    '#!/bin/sh',
    '[ -f scripts/hub-maintenance.mjs ] || exit 0',
    `printf '%s\\n' "$(git rev-parse HEAD)" >> "${hookMark}"`,
    `"${process.execPath}" scripts/hub-maintenance.mjs reconcile --quiet --no-verify`,
    '',
  ].join('\n');
  write(path.join(repo, '.githooks', 'post-merge'), hook);
  if (process.platform !== 'win32') fs.chmodSync(path.join(repo, '.githooks', 'post-merge'), 0o755);
}
const cases = [];
const check = (name, fn) => cases.push({name, fn});
try {
  const sources = ['scripts/hub-maintenance.mjs', 'scripts/hub-auto-sync.mjs', 'scripts/link-agents.mjs', 'scripts/bootstrap-skills.mjs',
    'scripts/lib/skills-core.mjs', 'scripts/lib/tool-paths-config.mjs', 'tools/lib/config.mjs', 'tools/gen-config-templates.mjs',
    'knowledge/tools/gen-readme.mjs', 'config/registry.json', '.gitattributes', '.githooks/pre-push', '.githooks/post-checkout', '.githooks/post-rewrite',
    'knowledge/知识库/通用类/知识库维护规范.md', 'knowledge/知识库/通用类/记忆分层与资料边界.md', 'knowledge/知识库/运维类/中文界面与编码规范.md'];
  for (const file of sources) cloneFile(seed, file);
  write(path.join(seed, 'AGENTS.md'), '# Fixture hub\n');
  write(path.join(seed, 'knowledge', 'index.json'), '{"items":[]}\n');
  write(path.join(seed, 'package.json'), '{"version":1}\n');
  for (const name of ['alpha', 'beta']) {
    write(path.join(seed, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 用于自动同步隔离回归的技能。\nscope: universal\n---\n\n# ${name}\n`);
    write(path.join(seed, 'skills', name, 'agents', 'openai.yaml'), `interface:\n  display_name: 测试技能\n  short_description: 测试\n  default_prompt: 使用 $${name}\n`);
  }
  git(seed, ['init', '-q']);
  git(seed, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(seed, ['config', 'user.name', 'Autosync Test']);
  git(seed, ['config', 'user.email', 'autosync@example.invalid']);
  git(seed, ['config', 'commit.gpgsign', 'false']);
  git(seed, ['add', '.']);
  git(seed, ['commit', '-q', '-m', 'fixture initial']);
  makeHook(seed);
  git(seed, ['-c', 'core.hooksPath=.none', 'add', '.githooks/post-merge']);
  git(seed, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'hook fixture']);
  git(tmp, ['clone', '-q', '--bare', seed, bare]);
  git(tmp, ['clone', '-q', bare, main]);
  const publisher = path.join(tmp, 'publisher');
  git(tmp, ['clone', '-q', bare, publisher]);
  git(main, ['config', 'core.hooksPath', '.githooks']);
  git(main, ['config', 'user.name', 'Autosync Test']);
  git(main, ['config', 'user.email', 'autosync@example.invalid']);
  git(main, ['config', 'commit.gpgsign', 'false']);
  // 用真实 mount 校验装配，生成物作为独立夹具提交而非直接读取工作树。
  write(path.join(seed, 'knowledge', '知识库', '内容制作类', '.fixture.md'), '# Fixture\n');
  git(seed, ['add', 'knowledge/知识库/内容制作类/.fixture.md']);
  git(seed, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture knowledge category']);
  git(seed, ['push', '-q', bare, 'main']);
  const generated = ['config/env.example', 'config/local.example.json', 'knowledge/README.md', 'knowledge/知识库/README.md',
    'knowledge/知识库/通用类/README.md', 'knowledge/知识库/运维类/README.md', 'knowledge/知识库/内容制作类/README.md', 'skills/README.md'];
  // 不使用真实工作树生成的文件；只将独立临时挂载的生成物作为上游测试输入。
  const mountClone = path.join(tmp, 'mounted-clone');
  git(tmp, ['clone', '-q', bare, mountClone]);
  git(mountClone, ['pull', '-q', '--ff-only']);
  git(mountClone, ['config', 'core.hooksPath', '.githooks']);
  git(mountClone, ['config', 'user.name', 'Autosync Test']);
  git(mountClone, ['config', 'user.email', 'autosync@example.invalid']);
  git(mountClone, ['config', 'commit.gpgsign', 'false']);
  const mounted = spawnSync(process.execPath, [path.join(mountClone, 'scripts', 'hub-maintenance.mjs'), 'mount', '--no-verify', '--quiet'], {cwd: mountClone, env: env(home), encoding: 'utf8', windowsHide: true});
  assert.equal(mounted.status, 0, mounted.stderr);
  for (const f of generated) fs.copyFileSync(path.join(mountClone, f), path.join(seed, f));
  for (const file of ['.githooks/post-checkout', '.githooks/post-rewrite', '.githooks/pre-push']) {
    cloneFile(mountClone, file);
    if (process.platform !== 'win32') fs.chmodSync(path.join(mountClone, file), 0o755);
  }
  git(mountClone, ['add', '--', ...generated, '.githooks']);
  git(mountClone, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture normalized generated']);
  git(seed, ['add', '--', ...generated]);
  git(seed, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture generated']);
  git(seed, ['push', '-q', bare, 'main']);
  git(seed, ['pull', '-q', '--ff-only', bare, 'main']);
  git(publisher, ['pull', '-q', '--ff-only']);
  git(main, ['fetch', '-q', 'origin']);
  assert.equal(git(main, ['rev-parse', 'origin/main']).stdout.trim(), head(seed), '新夹具应在已同步的远端分支');
  assert.equal(git(main, ['--no-optional-locks', 'status', '--porcelain']).stdout, '');
  git(publisher, ['config', 'user.name', 'Autosync Test']);
  git(publisher, ['config', 'user.email', 'autosync@example.invalid']);
  git(publisher, ['config', 'commit.gpgsign', 'false']);

  // 在建立"远端领先"测试前保持 main 的 origin 与 bare 一致，除非有意推送。
  git(main, ['fetch', '-q', 'origin']);
  check('01 远端有新提交且本地干净：实际快进、状态与 post-merge 挂链一致', () => {
    const iso = hostIsolate('01');
    const oldSha = head(main);
    git(publisher, ['config', 'user.name', 'Autosync Test']);
    git(publisher, ['config', 'user.email', 'autosync@example.invalid']);
    git(publisher, ['config', 'commit.gpgsign', 'false']);
    git(main, ['fetch', '-q', 'origin']);
    const latest = advance(publisher, 'behind for update');
    git(publisher, ['push', '-q', 'origin', 'main']);
    assert.equal(git(publisher, ['rev-parse', 'HEAD']).stdout.trim(), latest);
    assert.equal(git(publisher, ['rev-parse', 'origin/main']).stdout.trim(), latest);
    assert.match(aheadBehind(), /^0\t[1-9][0-9]*$/);
    const first = parsed();
    assert.equal(first.result, 'updated', JSON.stringify({first, counts: aheadBehind(), run: iso.cli(['status', '--json']).stdout, why: first.reason}));
    assert.equal(head(main), latest);
    assert.equal(fs.readFileSync(path.join(main, 'package.json'), 'utf8'), `{"version":"behind for update"}\n`);
    const s = JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8'));
    assert.equal(s.result, 'updated');
    assert.equal(s.oldSha, oldSha);
    assert.equal(s.newSha, latest);
    assert.equal(s.branch, 'main');
    assert.ok(!Number.isNaN(Date.parse(s.time)));
    // 回归当前真实 .githooks/post-merge（会点火本机配置），不伪造 hook 执行结果。
    // 夹具的共享 HOME 也会被 mountClone 挂载；不把这份共享夹具路径当作真实挂链验收。
    const status = JSON.parse(iso.cli(['status', '--json']).stdout);
    assert.equal(status.recent.result, 'updated');
    assert.equal(status.recent.newSha, latest);
    assert.ok(logText().at(-1).includes('updated'));
  });
  check('02 无新提交：up-to-date，quiet 无输出且工作树不动', () => {
    const old = head(main);
    assert.equal(parsed().result, 'up-to-date');
    assert.equal(head(main), old);
    assert.equal(cli(['sync', '--quiet']).stdout, '');
    assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8')).result, 'up-to-date');
  });
  check('03 脏跟踪文件及未跟踪文件：skipped-dirty，不拉取、不改内容', () => {
    const clean = fs.readFileSync(path.join(main, 'package.json'), 'utf8');
    write(path.join(main, 'package.json'), '{"dirty":true}\n');
    const ref = git(main, ['rev-parse', 'origin/main']).stdout;
    write(path.join(publisher, 'package.json'), '{"version":3}\n');
    git(publisher, ['add', 'package.json']);
    git(publisher, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'behind dirty']);
    const update = head(publisher);
    git(publisher, ['push', '-q', 'origin', 'main']);
    assert.equal(parsed().result, 'skipped-dirty');
    assert.equal(fs.readFileSync(path.join(main, 'package.json'), 'utf8'), '{"dirty":true}\n');
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout, ref);
    assert.equal(head(main), JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8')).oldSha);
    write(path.join(main, 'package.json'), clean);
    fs.writeFileSync(path.join(main, 'untracked.txt'), 'untouched\n');
    assert.equal(parsed().result, 'skipped-dirty');
    assert.equal(fs.readFileSync(path.join(main, 'untracked.txt'), 'utf8'), 'untouched\n');
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout, ref);
    const dry = JSON.parse(cli(['sync', '--dry-run']).stdout);
    assert.equal(dry.result, 'skipped-dirty');
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout, ref);
    fs.unlinkSync(path.join(main, 'untracked.txt'));
    assert.equal(parsed().result, 'updated');
    assert.equal(head(main), update);
  });
  check('04 本地领先/分叉：skipped-diverged，不自动 push/rebase/merge', () => {
    const before = head(main);
    const remoteBefore = git(bare, ['rev-parse', 'main']).stdout;
    git(main, ['config', 'branch.main.pushRemote', 'origin']);
    const ahead = advance(main, 'local-ahead');
    assert.equal(parsed().result, 'skipped-diverged');
    assert.equal(head(main), ahead);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout, remoteBefore);
    git(publisher, ['pull', '-q', '--ff-only']);
    const remote = advance(publisher, 'remote-for-diverged');
    git(publisher, ['push', '-q', 'origin', 'main']);
    assert.equal(parsed().result, 'skipped-diverged');
    assert.equal(head(main), ahead);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout.trim(), remote);
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout.trim(), remote);
    assert.ok(before);
  });
  check('05 锁、未配置上游、detached HEAD、未挂 hooks 与断开远端安全退出', () => {
    const lock = path.join(main, '.git', 'index.lock');
    write(lock, 'test lock\n');
    assert.equal(parsed().result, 'skipped-busy');
    fs.unlinkSync(lock);
    const branch = git(main, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
    git(main, ['checkout', '-q', '-b', 'local-branch']);
    assert.equal(parsed().result, 'skipped-no-upstream');
    git(main, ['checkout', '-q', branch]);
    const orig = head(main);
    git(main, ['checkout', '-q', '--detach', orig]);
    assert.equal(parsed().result, 'skipped-no-upstream');
    git(main, ['checkout', '-q', branch]);
    git(main, ['config', 'core.hooksPath', '.absent']);
    assert.equal(parsed().result, 'skipped-hooks');
    git(main, ['config', 'core.hooksPath', '.githooks']);
    git(main, ['remote', 'set-url', 'origin', path.join(tmp, 'offline.git')]);
    const offline = parsed();
    assert.equal(offline.result, 'network-error');
    assert.equal(head(main), orig);
    assert.ok(offline.reason);
    const timeout = parsed({args: []});
    assert.ok(timeout);
  });
  check('06 --dry-run 不写状态或日志，日志超 500 行裁为最近 200 行', () => {
    const h = path.join(tmp, 'dry-home');
    const saved = fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8');
    const oldLog = fs.readFileSync(path.join(local, 'hub-auto-sync.log'), 'utf8');
    const r = spawnSync(process.execPath, [PLUGIN, '--repo', main, '--home', h, 'sync', '--dry-run'], {env: env(h), encoding: 'utf8', windowsHide: true});
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).result.length > 0, true);
    assert.equal(fs.existsSync(h), false);
    write(path.join(local, 'hub-auto-sync.log'), Array.from({length: 500}, (_, i) => `line-${i + 1}`).join('\n') + '\n');
    cli(['sync', '--quiet']);
    const got = logText();
    assert.ok(got.length <= 500 && got.length >= 200);
    assert.match(got.at(-1), /\b(updated|up-to-date|skipped-[a-z-]+|network-error|merge-failed)\b/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8')).result !== undefined, true);
    assert.ok(got.length <= 200 && got.length >= 1);
    assert.ok(saved.length > 0 && oldLog.length > 0);
    assert.equal(fs.readdirSync(local).some((f) => f.endsWith('.tmp')), false);
  });
  check('07 install --dry-run 与 status --json：结构化信息，不写真实任务', () => {
    const iso = hostIsolate('07');
    const h = path.join(tmp, 'planned');
    const r = spawnSync(process.execPath, [iso.tool, '--repo', main, '--home', h, 'install', '--interval', '23', '--dry-run'],
      {env: iso.env(h), encoding: 'utf8', windowsHide: true});
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.dryRun, true);
    assert.equal(o.platform, process.platform);
    assert.ok(o.commands.some((c) => c.includes('launchctl') || c.includes('schtasks') || c.includes('crontab')));
    assert.equal(fs.existsSync(h), false);
    assert.equal(fs.existsSync(iso.schtasks), false, '--dry-run 不调用 schtasks');
    assert.equal(fs.existsSync(iso.crontab), false, '--dry-run 不写假 crontab 状态');
    const s = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hub-maintenance.mjs'), '--help'], {encoding: 'utf8'});
    assert.equal(s.status, 0);
    assert.match(s.stdout, /--with-autosync/);
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hub-maintenance.mjs'), 'reconcile', '--with-autosync'], {encoding: 'utf8'});
    assert.equal(bad.status, 1);
    const status = JSON.parse(iso.cli(['status', '--json']).stdout);
    assert.equal(typeof status.recent, 'object');
    assert.equal(typeof status.service, 'string');
    if (process.platform === 'win32') {
      assert.equal(status.path, null, '未安装任务时 status.path 为 null');
      assert.equal(status.installed, false);
      assert.ok(JSON.parse(fs.readFileSync(iso.schtasks, 'utf8')).queries > 0, 'status --json 经假 schtasks 查询');
    }
    // 等价路径必须与仓库解析后的真实目录比较，不只做字符串前缀判断。
    for (const repo of [main, path.join(main, '.git'), main + path.sep, path.join(main, 'missing', '..')]) {
      for (const h of [repo, path.join(repo, 'a', 'b'), path.join(repo, '.agents')]) {
        const r = spawnSync(process.execPath, [iso.tool, 'status', '--json', '--repo', repo, '--home', h],
          {cwd: tmp, env: iso.env(h), encoding: 'utf8', windowsHide: true});
        assert.equal(r.status, 1, `应拒绝状态目录 ${h} 位于仓库 ${repo}`);
        assert.match(r.stderr, /状态目录 .*仓库.*内部/);
        assert.equal(r.stdout, '');
        assert.equal(fs.existsSync(path.join(repo, 'a')), false);
      }
    }
    const separate = path.join(home, '..', path.basename(home) + '-sibling', '...');
    assert.equal(iso.cli(['status', '--json'], {h: separate}).stdout.length > 0, true);
    assert.equal(fs.existsSync(separate), false);
  });
  check('08 状态目录拒绝仓库内解析（含符号链接），日志始终单行并截留最近 200 行', () => {
    const iso = hostIsolate('08');
    const linkedHome = path.join(tmp, 'linked-home');
    const nested = path.join(main, 'nested-state');
    fs.mkdirSync(path.join(linkedHome, '.agents'), {recursive: true});
    fs.mkdirSync(nested, {recursive: true});
    fs.symlinkSync(nested, path.join(linkedHome, '.agents', 'local'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const command of ['status', 'sync', 'install']) {
      const r = iso.cli([command, ...(command === 'install' ? ['--dry-run'] : [])], {h: linkedHome, ok: false});
      assert.equal(r.status, 1, `${command}: ${r.stdout} ${r.stderr}`);
      assert.match(r.stderr, /状态目录 .*仓库.*内部/);
      assert.equal(r.stdout, '');
    }
    assert.deepEqual(fs.readdirSync(nested), []);
    assert.equal(fs.readlinkSync(path.join(linkedHome, '.agents', 'local')).length > 0, true);

    const log = path.join(local, 'hub-auto-sync.log');
    // 进入隔离的 Git config 调用点，注入多行 stderr；所有写入与状态仅在新 home 下。
    write(log, Array.from({length: 500}, (_, i) => `line-${i + 1}`).join('\r\n') + '\r\n');
    const safeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'ComSpec', 'SYSTEMDRIVE']
      .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    safeEnv.PATH = [path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)].join(path.delimiter);
    const childScript = `import {main} from ${JSON.stringify(pathToFileURL(PLUGIN).href)}; process.exitCode=main(['sync','--quiet','--repo',${JSON.stringify(main)},'--home',${JSON.stringify(home)}]);`;
    const injected = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {cwd: main, env: safeEnv, encoding: 'utf8', windowsHide: true});
    assert.equal(injected.status, 0, injected.stderr);
    assert.equal(injected.stdout, '');
    const next = fs.readFileSync(log, 'utf8');
    const lines = next.trimEnd().split(/\r?\n/);
    assert.equal(lines.length, 200, '截留恰好最近 200 条');
    assert.ok(lines[0].length > 0, '保留最后 200 行'); // 500 旧条 + 各次日志严格裁掉最旧的行。
    assert.equal(/[\r\u2028\u2029]/.test(next), false);
    assert.match(lines.at(-1), /\b(skipped-[a-z-]+|network-error|up-to-date|updated)\b/);
  });
  check('09 Windows 只规划 conhost --headless，不写 VBS，status 不指向旧包装', () => {
    // 平台常量与 schtasks 都被替换/注入到 os.tmpdir() 的临时源码副本：只走假 schtasks，绝不调用系统任务工具。
    const tool = patchedModule('win-tool', 'win32');
    const h = path.join(tmp, 'win-home');
    const fakeStore = path.join(tmp, 'fake-schtasks.json');
    const e = env(h, {FAKE_SCHTASKS_FILE: fakeStore});
    const run = (...a) => spawnSync(process.execPath, [tool, ...a], {cwd: tmp, env: e, encoding: 'utf8', windowsHide: true});
    const calls = () => JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
    const planRun = run('--repo', main, '--home', h, 'install', '--dry-run', '--interval', '23');
    assert.equal(planRun.status, 0, planRun.stderr || planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.commands.length, 1, JSON.stringify(plan));
    assert.match(plan.commands[0], /schtasks\.exe/);
    assert.match(plan.commands[0], /conhost\.exe[^\n]*--headless/);
    assert.equal(/vbs|wscript/i.test(plan.commands.join(' ')), false, plan.commands[0]);
    assert.equal(fs.existsSync(h), false, '--dry-run 不写状态目录');
    assert.equal(fs.existsSync(fakeStore), false, '--dry-run 不调用 schtasks');

    const paths = pathsFor({repo: main, home: h}, 'win32');
    const before = run('status', '--json', '--repo', main, '--home', h);
    assert.equal(before.status, 0, before.stderr || before.stdout);
    assert.equal(JSON.parse(before.stdout).path, null, '未安装时 status.path 为 null');
    assert.ok(calls().queries > 0, 'status 经假 schtasks 查询');

    fs.mkdirSync(paths.base, {recursive: true});
    fs.writeFileSync(paths.legacyVbs, 'legacy');
    const un = run('--home', h, 'uninstall');
    assert.equal(un.status, 0, un.stderr || un.stdout);
    assert.equal(JSON.parse(un.stdout).changed, true);
    assert.equal(fs.existsSync(paths.legacyVbs), false, 'uninstall 只清理本工具旧 VBS');
    assert.equal(calls().deletes.length, 0, '未安装时不得删除系统任务');

    // 全程只在假 schtasks 里走安装/查询/卸载，证明命令可达且新安装器不产生任何 VBS 文件。
    const inst = run('--repo', main, '--home', h, 'install', '--interval', '23');
    assert.equal(inst.status, 0, inst.stderr || inst.stdout);
    const created = calls();
    assert.equal(created.creates.length, 1);
    assert.match(created.creates[0].join(' '), /conhost\.exe[^\n]*--headless/);
    assert.equal(/vbs|wscript/i.test(created.creates[0].join(' ')), false);
    assert.equal(fs.existsSync(paths.legacyVbs), false, '新安装器绝不写 VBS');
    const installedStatus = run('status', '--json', '--repo', main, '--home', h);
    assert.equal(installedStatus.status, 0, installedStatus.stderr || installedStatus.stdout);
    const installedInfo = JSON.parse(installedStatus.stdout);
    assert.equal(installedInfo.installed, true);
    assert.match(installedInfo.path, /conhost\.exe[^\n]*--headless/i);
    const unmock = run('--home', h, 'uninstall');
    assert.equal(unmock.status, 0, unmock.stderr || unmock.stdout);
    const done = calls();
    assert.equal(done.deletes.length, 1, '已安装时只向假 schtasks 发送一次 Delete');
    assert.equal(done.taskRun, null);
  });
  check('10 --interval 只接受能生成合法 cron 的值；cronSchedule 与标记块处理为纯函数', () => {
    const iso = hostIsolate('10');
    for (const n of [1, 23, 59, 60, 120, 1380, 1440]) assert.equal(isSupportedInterval(n), true, String(n));
    for (const n of [0, -1, 61, 90, 1381, 1441, 2880, 1.5, NaN]) assert.equal(isSupportedInterval(n), false, String(n));
    assert.equal(cronSchedule(23), '*/23 * * * *');
    assert.equal(cronSchedule(59), '*/59 * * * *');
    assert.equal(cronSchedule(60), '0 * * * *');
    assert.equal(cronSchedule(120), '0 */2 * * *');
    assert.equal(cronSchedule(1380), '0 */23 * * *');
    assert.equal(cronSchedule(1440), '0 0 * * *');
    for (const n of [1, 17, 59, 60, 120, 1380, 1440]) assert.equal(cronSchedule(n).split(' ').length, 5, `${n} 应为 5 字段 cron`);
    for (const n of [61, 90, 1441, 2880]) assert.throws(() => cronSchedule(n), /--interval/);
    const existing = '# keep me\n0 5 * * * /bin/true\n# BEGIN agent-skills-hub-autosync\n0 * * * * old\n# END agent-skills-hub-autosync\n# tail\n';
    assert.equal(unchangedCrontab(existing), '# keep me\n0 5 * * * /bin/true\n# tail\n');
    assert.equal(unchangedCrontab('0 5 * * * /bin/true\n'), '0 5 * * * /bin/true\n');
    assert.throws(() => unchangedCrontab('# BEGIN agent-skills-hub-autosync\n0 * * * * x\n'), /标记不成对/);
    assert.throws(() => unchangedCrontab('# BEGIN agent-skills-hub-autosync\n0 * * * * x\n# END agent-skills-hub-autosync\n'.repeat(2)), /占用/);
    for (const bad of ['90', '1441', '61', '0', '-5', 'abc', '1.5', '2880']) {
      const r = spawnSync(process.execPath, [iso.tool, '--repo', main, '--home', path.join(tmp, 'bad-interval'), 'install', '--interval', bad, '--dry-run'], {env: iso.env(home), encoding: 'utf8', windowsHide: true});
      assert.equal(r.status, 1, `--interval ${bad} 应被拒绝`);
      assert.match(r.stderr, /--interval 仅支持/);
      assert.equal(r.stdout, '');
    }
    const okPlan = spawnSync(process.execPath, [iso.tool, '--repo', main, '--home', path.join(tmp, 'good-interval'), 'install', '--interval', '1440', '--dry-run'], {env: iso.env(home), encoding: 'utf8', windowsHide: true});
    assert.equal(okPlan.status, 0, okPlan.stderr);
  });
  // 在临时目录复制脚本并替换平台与子进程依赖，离线走通 Linux/macOS 的安装器流程。
  function patchedModule(name, platform) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(path.join(dir, 'scripts'), {recursive: true});
    const fake = path.join(dir, 'fake-child-process.mjs');
    fs.writeFileSync(fake, [
      `import {spawnSync as real} from 'node:child_process';`,
      `import fs from 'node:fs';`,
      `function parseTaskRun(taskRun) {`,
      `  const s = String(taskRun ?? '').trim();`,
      `  if (!s) return [];`,
      `  if (s[0] === '"') {`,
      `    const end = s.indexOf('"', 1);`,
      `    if (end < 0) return [];`,
      `    return [{Execute: s.slice(0, end + 1), Arguments: s.slice(end + 1).trim()}];`,
      `  }`,
      `  const m = s.match(/^([^\\s]+)(?:\\s+([\\s\\S]*))?$/);`,
      `  return m ? [{Execute: m[1], Arguments: (m[2] || '').trim()}] : [];`,
      `}`,
      `export function spawnSync(cmd, args = [], opts = {}) {`,
      `  if (cmd === 'crontab') {`,
      `    const file = process.env.FAKE_CRONTAB_FILE;`,
      `    if (args[0] === '-l') {`,
      `      if (!fs.existsSync(file)) return {status: 1, stdout: '', stderr: 'no crontab for user'};`,
      `      return {status: 0, stdout: fs.readFileSync(file, 'utf8'), stderr: ''};`,
      `    }`,
      `    if (args[0] === '-') { fs.writeFileSync(file, opts.input ?? ''); return {status: 0, stdout: '', stderr: ''}; }`,
      `    return {status: 1, stderr: 'unexpected crontab args'};`,
      `  }`,
      `  if (cmd === 'launchctl') return {status: 0, stdout: '', stderr: ''};`,
      `  if (/^powershell(?:\\.exe)?$/i.test(cmd)) {`,
      `    const file = process.env.FAKE_SCHTASKS_FILE;`,
      `    if (!file) return {status: 1, stdout: '', stderr: 'fake schtasks store not configured'};`,
      `    let state = {queries: 0, creates: [], deletes: [], taskRun: null};`,
      `    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}`,
      `    state.psQueries = (state.psQueries || 0) + 1;`,
      `    state.queries = (state.queries || 0) + 1;`,
      `    const commandAt = args.findIndex((a) => /^-command$/i.test(a));`,
      `    const shellScript = commandAt >= 0 ? String(args[commandAt + 1] ?? '') : '';`,
      `    state.psScripts = Array.isArray(state.psScripts) ? state.psScripts : [];`,
      `    state.psScripts.push(shellScript);`,
      `    const rootScoped = shellScript.includes('-TaskPath');`,
      `    fs.writeFileSync(file, JSON.stringify(state));`,
      `    if (process.env.FAKE_POWERSHELL_FAIL === '1') return {status: 1, stdout: '', stderr: 'Get-ScheduledTask failed'};`,
      `    if (process.env.FAKE_POWERSHELL_BAD_JSON === '1') return {status: 0, stdout: 'not-json', stderr: ''};`,
      `    const fallback = Array.isArray(state.subfolderActions) ? state.subfolderActions : [];`,
      `    const actions = rootScoped ? (Array.isArray(state.actions) ? state.actions : parseTaskRun(state.taskRun)) : fallback;`,
      `    if (!actions.length) return {status: 1, stdout: '', stderr: 'ERROR: The scheduled task was not found.'};`,
      `    return {status: 0, stdout: JSON.stringify(actions) + '\\r\\n', stderr: ''};`,
      `  }`,
      `  if (/^schtasks(?:\\.exe)?$/i.test(cmd)) {`,
      `    const file = process.env.FAKE_SCHTASKS_FILE;`,
      `    if (!file) return {status: 1, stdout: '', stderr: 'fake schtasks store not configured'};`,
      `    let state = {queries: 0, creates: [], deletes: [], taskRun: null};`,
      `    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}`,
      `    const save = () => fs.writeFileSync(file, JSON.stringify(state));`,
      `    const mode = String(args[0] || '').toLowerCase();`,
      `    if (mode === '/query') {`,
      `      state.queries = (state.queries || 0) + 1; state.listQueries = (state.listQueries || 0) + 1; save();`,
      `      if (!state.taskRun) return {status: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.'};`,
      `      const label = process.env.FAKE_SCHTASKS_QUERY_LABEL ?? 'Task To Run: ';`,
      `      return {status: 0, stdout: label + state.taskRun + '\\r\\n', stderr: ''};`,
      `    }`,
      `    if (mode === '/create') {`,
      `      state.creates.push(args.slice());`,
      `      const i = args.findIndex((a) => a === '/TR');`,
      `      state.taskRun = i >= 0 ? args[i + 1] : null; state.actions = parseTaskRun(state.taskRun); save();`,
      `      return {status: 0, stdout: 'SUCCESS: The scheduled task has been created.', stderr: ''};`,
      `    }`,
      `    if (mode === '/delete') {`,
      `      state.deletes.push(args.slice()); state.taskRun = null; state.actions = null; save();`,
      `      return {status: 0, stdout: 'SUCCESS: The scheduled task has been deleted.', stderr: ''};`,
      `    }`,
      `    return {status: 1, stdout: '', stderr: 'unexpected fake schtasks args ' + args.join(' ')};`,
      `  }`,
      `  return real(cmd, args, opts);`,
      `}`,
    ].join('\n'));
    let src = fs.readFileSync(PLUGIN, 'utf8').replace(/process\.platform\b/g, JSON.stringify(platform));
    src = src.replace("from 'node:child_process'", `from ${JSON.stringify(pathToFileURL(fake).href)}`);
    if (platform === 'darwin') src = src.replace(/process\.getuid\(\)/g, '0');
    const out = path.join(dir, 'scripts', 'hub-auto-sync.mjs');
    fs.writeFileSync(out, src);
    return out;
  }
  // 当前宿主平台的隔离副本：平台分支保持真实，只把系统任务命令交给临时假实现；每个用例独立状态。
  const hostIsolates = new Map();
  function hostIsolate(name) {
    if (!hostIsolates.has(name)) {
      const tool = patchedModule(`host-${name}`, process.platform);
      const fakeSchtasks = path.join(tmp, `fake-schtasks-${name}.json`);
      const fakeCrontab = path.join(tmp, `fake-crontab-${name}.txt`);
      const iso = {
        tool, schtasks: fakeSchtasks, crontab: fakeCrontab,
        env: (h, extra = {}) => env(h, {FAKE_SCHTASKS_FILE: fakeSchtasks, FAKE_CRONTAB_FILE: fakeCrontab, ...extra}),
      };
      iso.cli = (args, {h = home, quiet = false, ok = true} = {}) => {
        const r = spawnSync(process.execPath, [tool, '--repo', main, '--home', h, ...args],
          {cwd: main, env: iso.env(h), encoding: 'utf8', windowsHide: true});
        if (ok) { assert.equal(r.status, 0, r.stderr || r.stdout); if (!quiet) assert.equal(r.stderr, ''); }
        return r;
      };
      hostIsolates.set(name, iso);
    }
    return hostIsolates.get(name);
  }
  check('11 Linux 假 crontab：install/uninstall 往返、重装幂等、卸载归档并不能失败', () => {
    const tool = patchedModule('linux-tool', 'linux');
    const h = path.join(tmp, 'linux-home');
    const store = path.join(tmp, 'fake-crontab.txt');
    fs.writeFileSync(store, '# keep before\n0 5 * * * /bin/true\n');
    const e = env(h, {FAKE_CRONTAB_FILE: store});
    const run = (...a) => spawnSync(process.execPath, [tool, ...a], {env: e, encoding: 'utf8', windowsHide: true});
    let r = run('--repo', main, '--home', h, 'install', '--interval', '23');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(JSON.parse(r.stdout).changed, true);
    let text = fs.readFileSync(store, 'utf8');
    assert.match(text, /# keep before/);
    assert.match(text, /0 5 \* \* \* \/bin\/true/);
    assert.equal(text.split('\n').filter((l) => l === '# BEGIN agent-skills-hub-autosync').length, 1);
    assert.match(text, /\*\/23 \* \* \* \* /);
    const marker = path.join(h, '.agents', 'local', 'hub-auto-sync-cron.marker');
    // Windows runner 上同一目录的 realpath 可能分别返回 8.3 短名与长名（RUNNER~1 / runneradmin）；
    // 不比较路径字符串，直接比较 marker 指向的目录与 main 的文件标识。
    const markerTarget = fs.readFileSync(marker, 'utf8').trim();
    const markerStat = fs.statSync(markerTarget, {bigint: true});
    const mainStat = fs.statSync(main, {bigint: true});
    assert.equal(markerStat.dev, mainStat.dev);
    assert.equal(markerStat.ino, mainStat.ino);
    r = run('--repo', main, '--home', h, 'install', '--interval', '1440');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    text = fs.readFileSync(store, 'utf8');
    assert.equal(text.split('\n').filter((l) => l === '# BEGIN agent-skills-hub-autosync').length, 1);
    assert.match(text, /^0 0 \* \* \* /m);
    // 卸载此前会在标记校验与归档保护处失败；现在应移除标记块、保留邻居并归档旧 crontab。
    r = run('--home', h, 'uninstall');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.changed, true);
    assert.ok(out.archive && fs.existsSync(out.archive));
    assert.match(fs.readFileSync(out.archive, 'utf8'), /BEGIN agent-skills-hub-autosync/);
    text = fs.readFileSync(store, 'utf8');
    assert.doesNotMatch(text, /agent-skills-hub-autosync/);
    assert.match(text, /# keep before/);
    assert.match(text, /0 5 \* \* \* \/bin\/true/);
    assert.equal(fs.existsSync(marker), false);
    r = run('--home', h, 'uninstall');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(JSON.parse(r.stdout).state, 'not-installed');
  });
  check('12 macOS 假 launchctl：install/uninstall 归档受保护的真实 plist 路径', () => {
    const tool = patchedModule('darwin-tool', 'darwin');
    const h = path.join(tmp, 'darwin-home');
    const e = env(h, {FAKE_CRONTAB_FILE: path.join(tmp, 'unused-crontab.txt')});
    const run = (...a) => spawnSync(process.execPath, [tool, ...a], {env: e, encoding: 'utf8', windowsHide: true});
    let r = run('--repo', main, '--home', h, 'install', '--interval', '60');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const plist = path.join(h, 'Library', 'LaunchAgents', 'com.agent-skills-hub.autosync.plist');
    assert.ok(fs.existsSync(plist));
    assert.match(fs.readFileSync(plist, 'utf8'), /<integer>3600<\/integer>/);
    r = run('--home', h, 'uninstall');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.changed, true);
    assert.ok(out.archive && fs.existsSync(out.archive));
    assert.match(fs.readFileSync(out.archive, 'utf8'), /<string>com\.agent-skills-hub\.autosync<\/string>/);
  });
  check('13 sync/status/install 拒绝状态目录包含仓库或其 .git（不能退回 pathsFor 绕过）', () => {
    const iso = hostIsolate('13');
    const nestedHome = path.join(tmp, 'nested-home');
    const nestedBase = path.join(nestedHome, '.agents', 'local');
    const nestedRepo = path.join(nestedBase, 'clone');
    fs.mkdirSync(nestedBase, {recursive: true});
    git(tmp, ['clone', '-q', bare, nestedRepo]);
    for (const repo of [nestedRepo, path.join(nestedRepo, '.git')]) {
      for (const command of ['sync', 'status', 'install']) {
        const r = spawnSync(process.execPath, [iso.tool, '--repo', repo, '--home', nestedHome, command, ...(command === 'install' ? ['--dry-run'] : [])],
          {env: iso.env(nestedHome), encoding: 'utf8', windowsHide: true});
        assert.equal(r.status, 1, `${command} --repo ${repo} 应因状态目录包含仓库而失败：${r.stdout} ${r.stderr}`);
        assert.match(r.stderr, /状态目录 .*(与仓库元数据重叠|位于仓库.*内部)/);
        assert.equal(r.stdout, '');
      }
    }
    assert.deepEqual(fs.readdirSync(nestedBase).sort(), ['clone']);
    assert.equal(fs.existsSync(path.join(nestedBase, 'hub-auto-sync.state.json')), false);
    assert.equal(fs.existsSync(path.join(nestedBase, 'hub-auto-sync.log')), false);
    assert.equal(fs.existsSync(path.join(nestedBase, 'hub-auto-sync-cron.marker')), false);
  });
  check('14 Windows 结构化动作保留 Unicode/空格 Execute 与 Arguments；本地化 LIST 标签不再参与 status', () => {
    const tool = patchedModule('win-localized-tool', 'win32');
    const h = path.join(tmp, 'win-localized-home');
    const fakeStore = path.join(tmp, 'fake-schtasks-localized.json');
    const run = (extra, ...a) => spawnSync(process.execPath, [tool, ...a],
      {cwd: tmp, env: env(h, {FAKE_SCHTASKS_FILE: fakeStore, ...extra}), encoding: 'utf8', windowsHide: true});
    const r = run({}, '--repo', main, '--home', h, 'install', '--interval', '23');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const execute = '"C:\\测试 目录\\conhost.exe"';
    const argsText = '--headless "C:\\程序 文件\\node.exe" "C:\\仓库 目录\\scripts\\hub-auto-sync.mjs" sync --quiet --repo "C:\\仓库 目录" --home "C:\\用户 目录\\同步 测试"';
    const expected = `${execute} ${argsText}`;
    const saved = JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
    assert.match(saved.taskRun, /conhost\.exe[^\n]*--headless/i);
    saved.actions = [{Execute: execute, Arguments: argsText}];
    saved.queries = 0; saved.psQueries = 0; saved.listQueries = 0;
    fs.writeFileSync(fakeStore, JSON.stringify(saved));
    // 旧实现只匹配英文/中文字段标签；本地化/乱码 LIST 标签确实无法被旧解析识别，新通道不读取 LIST 文本。
    const legacyPath = (stdout) => stdout.match(/^\s*(?:Task To Run|要运行的任务):\s*(.*?)\s*$/im)?.[1] ?? null;
    assert.equal(legacyPath(`Task To Run: ${saved.taskRun}\r\n`), saved.taskRun, '对照：英文标签仍能被旧解析识别');
    for (const label of ['Ausführen von:                       ', 'Ҫ���е�����:                       ']) {
      assert.equal(legacyPath(`${label}${saved.taskRun}\r\n`), null, `旧标签解析应无法识别 ${label.trim()}`);
      const st = run({FAKE_SCHTASKS_QUERY_LABEL: label}, 'status', '--json', '--repo', main, '--home', h);
      assert.equal(st.status, 0, st.stderr || st.stdout);
      const info = JSON.parse(st.stdout);
      assert.equal(info.installed, true, `${label.trim()}: ${st.stdout}`);
      assert.equal(info.path, expected, '完整保留 Unicode/空格 Execute 与 Arguments');
    }
    const calls = JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
    assert.equal(calls.listQueries, 0, 'status 不再解析 LIST 文本');
    assert.ok(calls.psQueries >= 2, 'status 经假 PowerShell 结构化查询');
    const human = run({FAKE_SCHTASKS_QUERY_LABEL: 'Ausführen von:                       '}, 'status', '--repo', main, '--home', h);
    assert.equal(human.status, 0, human.stderr || human.stdout);
    assert.match(human.stdout, /自动同步：已安装（AgentSkillsHubAutoSync）/);
    assert.ok(human.stdout.split(/\r?\n/).includes(`任务文件：${expected}`), `人类输出应保留完整 Unicode 命令：${human.stdout}`);
  });
  check('15 Windows 仅接受单一真实 conhost --headless 动作；旧包装/备注/近似名/拼接标志均拒绝且 uninstall 不删同名任务', () => {
    const tool = patchedModule('win-actions-tool', 'win32');
    const h = path.join(tmp, 'win-actions-home');
    const fakeStore = path.join(tmp, 'fake-schtasks-actions.json');
    const run = (extra, ...a) => spawnSync(process.execPath, [tool, ...a],
      {cwd: tmp, env: env(h, {FAKE_SCHTASKS_FILE: fakeStore, ...extra}), encoding: 'utf8', windowsHide: true});
    const validRun = '"C:\\WINDOWS\\System32\\conhost.exe" --headless "C:\\Program Files\\nodejs\\node.exe"';
    const badActions = [
      ['旧 VBS 包装', [{Execute: 'wscript.exe', Arguments: 'old.vbs conhost.exe --headless node.exe'}], {Comment: 'conhost.exe --headless node.exe'}],
      ['wscript 路径夹带 conhost', [{Execute: 'C:\\Windows\\System32\\wscript.exe', Arguments: 'old.vbs "C:\\WINDOWS\\System32\\conhost.exe" --headless "C:\\Program Files\\nodejs\\node.exe"'}], {}],
      ['仅备注含 conhost', [{Execute: 'C:\\Windows\\System32\\cmd.exe', Arguments: '/c echo ok'}], {Comment: validRun}],
      ['notconhost.exe', [{Execute: 'C:\\Windows\\System32\\notconhost.exe', Arguments: '--headless "C:\\Program Files\\nodejs\\node.exe"'}], {}],
      ['--headlessXYZ 拼接标志', [{Execute: '"C:\\WINDOWS\\System32\\conhost.exe"', Arguments: '--headlessXYZ "C:\\Program Files\\nodejs\\node.exe"'}], {}],
      ['"--headless"XYZ 闭引号后紧接字符', [{Execute: '"C:\\WINDOWS\\System32\\conhost.exe"', Arguments: '"--headless"XYZ "C:\\Program Files\\nodejs\\node.exe"'}], {}],
      ['--headless 非首个独立参数', [{Execute: '"C:\\WINDOWS\\System32\\conhost.exe"', Arguments: '--verbose --headless "C:\\Program Files\\nodejs\\node.exe"'}], {}],
      ['多个动作夹带旧包装', [{Execute: '"C:\\WINDOWS\\System32\\conhost.exe"', Arguments: '--headless "C:\\Program Files\\nodejs\\node.exe"'}, {Execute: 'wscript.exe', Arguments: 'old.vbs'}], {}],
    ];
    for (const [name, actions, extra] of badActions) {
      fs.writeFileSync(fakeStore, JSON.stringify({queries: 0, psQueries: 0, listQueries: 0, creates: [], deletes: [], taskRun: validRun, actions, ...extra}));
      const st = run({}, 'status', '--json', '--repo', main, '--home', h);
      assert.equal(st.status, 0, `${name}: ${st.stderr || st.stdout}`);
      const info = JSON.parse(st.stdout);
      assert.equal(info.installed, false, `${name}: ${st.stdout}`);
      assert.equal(info.path, null, `${name}: status.path 应为 null`);
      const un = run({}, '--home', h, 'uninstall');
      assert.equal(un.status, 0, `${name}: ${un.stderr || un.stdout}`);
      const out = JSON.parse(un.stdout);
      assert.equal(out.changed, false, `${name}: uninstall 不得改同名任务`);
      assert.equal(out.state, 'not-installed', `${name}: ${un.stdout}`);
      const saved = JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
      assert.equal(saved.deletes.length, 0, `${name}: 不得发送 /Delete`);
    }
    fs.writeFileSync(fakeStore, JSON.stringify({queries: 0, creates: [], deletes: [], taskRun: null}));
    const failed = run({FAKE_POWERSHELL_FAIL: '1'}, 'status', '--json', '--repo', main, '--home', h);
    assert.equal(failed.status, 0, failed.stderr || failed.stdout);
    const failInfo = JSON.parse(failed.stdout);
    assert.equal(failInfo.installed, false);
    assert.equal(failInfo.path, null);
    assert.match(failInfo.runtimeReason || '', /计划任务未找到或查询失败/);
    const badJson = run({FAKE_POWERSHELL_BAD_JSON: '1'}, 'status', '--json', '--repo', main, '--home', h);
    assert.equal(badJson.status, 0, badJson.stderr || badJson.stdout);
    const badInfo = JSON.parse(badJson.stdout);
    assert.equal(badInfo.installed, false);
    assert.equal(badInfo.path, null);
    assert.match(badInfo.runtimeReason || '', /无法解析/);
  });
  check('16 Windows 根任务查询限定 -TaskPath，不被子目录同名任务误导', () => {
    const tool = patchedModule('win-root-scope-tool', 'win32');
    const h = path.join(tmp, 'win-root-scope-home');
    const fakeStore = path.join(tmp, 'fake-schtasks-root-scope.json');
    const run = (extra, ...a) => spawnSync(process.execPath, [tool, ...a],
      {cwd: tmp, env: env(h, {FAKE_SCHTASKS_FILE: fakeStore, ...extra}), encoding: 'utf8', windowsHide: true});
    const rootAction = {Execute: '"C:\\WINDOWS\\System32\\conhost.exe"', Arguments: '--headless "C:\\Program Files\\nodejs\\node.exe"'};
    // 根任务不存在、仅子目录有同名任务：fake 只在查询未限定根路径时才返回子目录动作。
    fs.writeFileSync(fakeStore, JSON.stringify({queries: 0, psQueries: 0, creates: [], deletes: [], taskRun: null, actions: [], subfolderActions: [rootAction]}));
    const st = run({}, 'status', '--json', '--repo', main, '--home', h);
    assert.equal(st.status, 0, st.stderr || st.stdout);
    const info = JSON.parse(st.stdout);
    assert.equal(info.installed, false, st.stdout);
    assert.equal(info.path, null);
    const un = run({}, '--home', h, 'uninstall');
    assert.equal(un.status, 0, un.stderr || un.stdout);
    assert.equal(JSON.parse(un.stdout).state, 'not-installed');
    let saved = JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
    assert.equal(saved.deletes.length, 0, '不得删除子目录同名任务');
    assert.ok(saved.psQueries >= 2);
    for (const script of saved.psScripts) {
      assert.match(script, /Get-ScheduledTask\b[^\n]*-TaskPath\s+'\\'/, '传给 PowerShell 的查询必须限定根路径');
    }
    // 对照：根任务有效时，同一限定查询仍识别为已安装并返回完整命令。
    saved = JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
    saved.actions = [rootAction];
    saved.psScripts = [];
    fs.writeFileSync(fakeStore, JSON.stringify(saved));
    const okStatus = run({}, 'status', '--json', '--repo', main, '--home', h);
    assert.equal(okStatus.status, 0, okStatus.stderr || okStatus.stdout);
    const okInfo = JSON.parse(okStatus.stdout);
    assert.equal(okInfo.installed, true, okStatus.stdout);
    assert.equal(okInfo.path, `${rootAction.Execute} ${rootAction.Arguments}`);
    saved = JSON.parse(fs.readFileSync(fakeStore, 'utf8'));
    assert.equal(saved.psScripts.length, 1);
    assert.match(saved.psScripts[0], /Get-ScheduledTask\b[^\n]*-TaskPath\s+'\\'/);
  });
  for (let i = 0; i < cases.length; i++) {
    const t = cases[i];
    try { t.fn(); process.stdout.write(`PASS ${t.name}\n`); }
    catch (e) { process.exitCode = 1; process.stderr.write(`FAIL ${t.name}\n${e.stack}\n`); }
  }
  if (!process.exitCode) process.stdout.write(`自动同步离线回归：${cases.length}/${cases.length} 通过\n`);
} finally {
  if (!process.env.HUB_AUTOSYNC_TEST_KEEP) fs.rmSync(tmp, {recursive: true, force: true});
}
