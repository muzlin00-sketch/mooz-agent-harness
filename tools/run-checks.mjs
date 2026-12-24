#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const checks=[
 [process.execPath,['tools/check-system.mjs']],
 [process.execPath,['tools/knowledge.mjs','check']],
 [process.execPath,['tools/test-cli-safety.mjs']],
 [process.execPath,['tools/tests/test-tool-args.mjs']],
 [process.execPath,['tools/tests/test-config-core.mjs']],
 [process.execPath,['tools/tests/test-project-root.mjs']],
 [process.execPath,['tools/tests/test-skill-classify.mjs']],
 [process.execPath,['tools/tests/test-content-profiles.mjs']],
 [process.execPath,['tools/tests/test-session-log.mjs']],
 [process.execPath,['tools/tests/test-private-bundle.mjs']],
 [process.execPath,['tools/tests/test-model-catalog.mjs']],
 [process.execPath,['tools/tests/test-model-evidence-refresh.mjs']],
 [process.execPath,['tools/tests/test-image-call.mjs']],
 [process.execPath,['tools/tests/test-hy3d-call.mjs']],
 [process.execPath,['tools/tests/test-credential-store.mjs']],
 [process.execPath,['skills/upstream-model-pricing/scripts/test_offline.mjs']],
 [process.execPath,['skills/host-detect/scripts/tests/device-identity.test.mjs']],
 [process.execPath,['scripts/test-link-agents.mjs']],
 [process.execPath,['scripts/test-bootstrap.mjs']],
 [process.execPath,['scripts/test-hub-maintenance.mjs']],
 [process.execPath,['scripts/test-hub-auto-sync.mjs']],
 // hub 运行态体检、经验信号收件层与采集插件的离线回归。
 [process.execPath,['scripts/test-hub-doctor.mjs']],
 [process.execPath,['scripts/test-hub-evolution.mjs']],
 [process.execPath,['dsh/plugins/evolution-collector/test/collector.test.mjs']],
 // 布局判据与容器迁移的回归：曾漏在本清单外，导致「verify 全绿但实际 9 条失败」。
 [process.execPath,['scripts/test-regressions.mjs']],
  // 校验本机真实状态的检查放在最后，避免它们因为别人还没重跑脚本而挡住离线套件。
  // 私有信息守卫：无本机 privacy.* 配置时仅告警、退出码仍为 0；有配置时拦截共享库中的私人标识。
  [process.execPath,['knowledge/tools/check.mjs','--private-guard']],
  [process.execPath,['scripts/check-links.mjs']]
];
for(const [command,args] of checks){
 console.log(`CHECK ${args.join(' ')}`);
 const r=spawnSync(command,args,{cwd:root,stdio:'inherit'});
 if(r.error){console.error(r.error.message);process.exit(1);}
 if(r.status!==0)process.exit(r.status||1);
}
console.log('PASS all offline regression suites');
