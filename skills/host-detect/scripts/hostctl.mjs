#!/usr/bin/env node
// 设备名册解析与自检。设备事实的唯一消费入口：优先用它代替手抄 IP / 猜 SSH 别名。
//   hostctl self              我是哪台设备（含判定依据与状态）
//   hostctl resolve <名称>     目标设备是哪个、怎么连（支持 id / display_name / 别名）
//   hostctl project [名称]     项目名 → 项目根（登记表 privacy.projects；不带名称列出已登记项）
//   hostctl doctor            名册与本机身份的自检，报告冲突
//   hostctl list              列出全部已登记设备
// 退出码：0 正常；1 解析失败/有冲突；2 参数错误。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';

const here=path.dirname(fileURLToPath(import.meta.url));
// 名册在仓库根 knowledge/ 下。脚本位置 skills/host-detect/scripts → 上溯三级 = 仓库根。
// 公开 hub 与公司/私有知识仓分离时，共享名册可用本机配置 paths.devices-registry
// 或环境变量 AGENT_DEVICES_REGISTRY 指向独立仓库里的 devices.json；优先级：环境变量 > 本机配置 > 仓库内候选。
// 本机配置统一走 tools/lib/config.mjs（AGENT_LOCAL_CONFIG / AGENT_TOOL_PATHS / 旧 tool-paths.json 回退同口径）。
function configKernelFile(){
  const candidates=[
    path.resolve(here,'..','..','..','tools','lib','config.mjs'),
    path.join(os.homedir(),'.agents','tools','lib','config.mjs'),
  ];
  return candidates.find(p=>fs.existsSync(p))||null;
}
function configuredInventory(){
  const env=process.env.AGENT_DEVICES_REGISTRY;
  if(env&&String(env).trim()) return path.resolve(String(env).trim());
  const kernel=configKernelFile();
  if(!kernel) return null;
  try{
    const value=createRequire(import.meta.url)(kernel).getConfig('paths.devices-registry',{home:os.homedir()});
    if(typeof value==='string'&&value.trim()) return path.resolve(value.trim());
  }catch{}
  return null;
}
function findInventory(){
  const configured=configuredInventory();
  const candidates=[
    ...(configured?[configured]:[]),
    path.resolve(here,'..','..','..','knowledge','infrastructure','devices.json'),
    path.resolve(here,'..','..','knowledge','infrastructure','devices.json'),
    path.join(os.homedir(),'.agents','knowledge','infrastructure','devices.json'),
  ];
  return candidates.find(p=>fs.existsSync(p))||candidates[0];
}
const INVENTORY=findInventory();
const NODE_FILE=path.join(os.homedir(),'.agents','config','node.json');
// 本机私有名册：只在这台机器上存在的设备写这里（git 外），与仓库 devices.json 合并使用。
const LOCAL_INVENTORY=process.env.AGENT_DEVICES_LOCAL||path.join(os.homedir(),'.agents','config','devices.local.json');
const DETECT=path.join(here,'detect_host.mjs');
// 项目根解析与设备名册解析是同一类问题（「这个名字对应哪个真实位置」），共用一处内核。
// 登记表是配置键 privacy.projects：只认登记名，不按目录名相似度猜，不扫描盘符。
function projectKernelFile(){
  const candidates=[
    path.resolve(here,'..','..','..','tools','lib','project-root.mjs'),
    path.join(os.homedir(),'.agents','tools','lib','project-root.mjs'),
  ];
  return candidates.find(p=>fs.existsSync(p))||null;
}
async function projectKernel(){
  const f=projectKernelFile();
  if(!f) return null;
  try{return await import(`file://${f}`);}catch{return null;}
}

const argv=process.argv.slice(2);
const cmd=argv[0];
const json=argv.includes('--json');

function readJson(f){try{return JSON.parse(fs.readFileSync(f,'utf8'));}catch{return null;}}
// 仓库名册 + 本机私有名册。私有条目只在本机可见，不随仓库同步到别的机器。
function loadInventory(){
  const repoInv=readJson(INVENTORY);
  const localInv=readJson(LOCAL_INVENTORY);
  const repoDevices=(repoInv&&Array.isArray(repoInv.devices))?repoInv.devices:[];
  const localDevices=(localInv&&Array.isArray(localInv.devices))?localInv.devices:[];
  if(!repoDevices.length&&!localDevices.length) return null;
  return {
    version:(repoInv&&repoInv.version?String(repoInv.version):'-')+(localDevices.length?'+local':''),
    known_not:(repoInv&&repoInv.known_not)||[],
    local_count:localDevices.length,
    devices:[
      ...repoDevices.map(d=>({...d,_source:'repo'})),
      ...localDevices.map(d=>({...d,_source:'local'})),
    ],
  };
}
function inventory(){
  const inv=loadInventory();
  if(!inv||!Array.isArray(inv.devices)||!inv.devices.length){
    console.error(`设备名册缺失或损坏: ${INVENTORY}${fs.existsSync(LOCAL_INVENTORY)?' / '+LOCAL_INVENTORY:''}`);
    process.exit(1);
  }
  return inv;
}
function self(){
  try{
    const out=execFileSync(process.execPath,[DETECT,'--json'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
    return JSON.parse(out).device||null;
  }catch(e){
    // detect 在冲突时向 stderr 告警但仍输出 JSON
    try{return JSON.parse(e.stdout||'{}').device||null;}catch{return null;}
  }
}
function norm(s){return String(s||'').trim().toLowerCase();}
function resolveTarget(name){
  const inv=inventory();
  const q=norm(name);
  const hits=inv.devices.filter(d=>{
    const keys=[d.id,d.display_name,...(d.aliases||[])].map(norm);
    return keys.includes(q);
  });
  if(hits.length===1){
    const d=hits[0];
    return {status:'resolved',device_id:d.id,display_name:d.display_name,
      endpoint:d.endpoint,os:d.os,description:d.description};
  }
  if(hits.length>1){
    return {status:'ambiguous',query:name,candidates:hits.map(d=>d.id)};
  }
  // 未命中：检查是否在 known_not（有意排除的地址）
  const kn=(inv.known_not||[]).find(k=>norm(k.address)===q||norm(k.ssh_alias)===q);
  if(kn) return {status:'not-a-registered-device',query:name,why:kn.why};
  return {status:'unknown',query:name,
    hint:'名称未登记。查 hostctl list 看已登记设备；若确需新增，改 devices.json 后重试。'};
}
function doctor(){
  const inv=inventory();
  const me=self();
  const issues=[];
  // 1. 名册结构
  const ids=new Set();
  for(const d of inv.devices){
    if(!d.id) issues.push({level:'error',msg:`设备缺少 id: ${JSON.stringify(d).slice(0,60)}`});
    if(ids.has(d.id)) issues.push({level:'error',msg:`设备 id 重复: ${d.id}（仓库名册与本机私有名册不能重名）`});
    ids.add(d.id);
    if(!d.endpoint||!d.endpoint.ip) issues.push({level:'error',msg:`${d.id} 缺少 endpoint.ip`});
    if(!d.match||!((d.match.ips||[]).length+(d.match.macs||[]).length+(d.match.hostnames||[]).length))
      issues.push({level:'warn',msg:`${d.id} 没有 match 规则，无法自动识别`});
  }
  // 2. 名称/别名冲突
  const seen=new Map();
  for(const d of inv.devices){
    for(const k of [d.id,d.display_name,...(d.aliases||[])]){
      const key=norm(k);
      if(!key) continue;
      if(seen.has(key)&&seen.get(key)!==d.id)
        issues.push({level:'error',msg:`名称冲突: "${k}" 同时指 ${seen.get(key)} 与 ${d.id}`});
      else seen.set(key,d.id);
    }
  }
  // 3. 本机身份
  if(!me) issues.push({level:'error',msg:'host-detect 无法返回设备身份'});
  else if(me.status==='conflict') issues.push({level:'error',msg:`本机身份冲突: ${me.evidence}`});
  else if(me.status==='unknown') issues.push({level:'warn',msg:'本机身份未登记（node.json 缺失或无 match 命中）'});
  else if(me.status==='no-inventory') issues.push({level:'error',msg:'找不到设备名册'});

  // 3. 项目登记表：登记了就必须真的指得到项目根，否则「按名找项目」会静默落空
  const kernelFile=projectKernelFile();
  if(kernelFile){
    try{
      const lib=createRequire(import.meta.url)(kernelFile);
      // 登记坏了是 error；只声明名字没登记根是 warn——按名解析确实会落空，但不代表已有登记不可用。
      for(const p of lib.auditProjects()) issues.push({level:'error',msg:`项目登记：${p}`});
      for(const n of lib.unregisteredNames()) issues.push({level:'warn',msg:`项目登记：${n} 声明了名字但没有登记根（hostctl project add）`});
    }catch(e){
      issues.push({level:'warn',msg:`项目登记表无法校验：${e.message}`});
    }
  }else{
    issues.push({level:'warn',msg:'找不到 tools/lib/project-root.mjs，项目登记表未校验'});
  }

  const ok=!issues.some(i=>i.level==='error');
  return {status:ok?'ok':'needs-attention',inventory_version:inv.version||null,
    device_count:inv.devices.length,local_count:inv.local_count||0,self:me,issues};
}

function out(obj){
  if(json) console.log(JSON.stringify(obj,null,2));
  else print(obj);
}
function print(o){
  if(o.status==='resolved'&&o.device_id){
    console.log(`${o.display_name} (${o.device_id})`);
    console.log(`  OS        : ${o.os||'-'}`);
    console.log(`  IP        : ${o.endpoint?.ip||'-'}`);
    console.log(`  SSH 用户  : ${o.endpoint?.ssh_user||'-'}`);
    console.log(`  别名      : ${o.endpoint?.ssh_alias||'(无)'}`);
    console.log(`  说明      : ${o.description||'-'}`);
  }else if(o.path&&!o.device_id&&!o.issues){
    console.log(`项目「${o.name||''}」→ ${o.path}`);
    for(const c of o.copies||[]) console.log(`  副本      : ${c.path}${c.note?`（${c.note}）`:''}`);
    if(o.note) console.log(`  说明      : ${o.note}`);
  }else if(o.status==='ok'&&o.removed){
    console.log(`已摘除项目「${o.name}」`);
    if(o.backup) console.log(`  备份      : ${o.backup}`);
  }else if(o.status==='ok'&&o.backup!==undefined&&!o.removed){
    console.log(`${o.updated?'已更新':'已登记'}项目「${o.name}」→ ${o.path||''}`);
    if(o.backup) console.log(`  备份      : ${o.backup}`);
  }else if(o.status==='rejected'){
    console.log('拒绝登记/写入：');
    for(const e of o.errors||[]) console.log(`  - ${e}`);
  }else if(o.status==='not-found'){
    console.log(`没有登记名为「${o.name}」的项目`);
  }else if(o.projects){
    if(!o.projects.length) console.log('本机没有登记任何项目（配置键 privacy.projects）');
    for(const p of o.projects) console.log(`${p.name.padEnd(12)} ${p.path||'(缺 path)'}  副本 ${p.copies.length} 个`);
  }else if(o.status==='unregistered'){
    console.log(`${o.reason||'未登记项目'}${o.names?.length?`\n  已登记：${o.names.join('、')}`:''}`);
    if(o.hint) console.log(`  ${o.hint}`);
  }else if(o.status==='missing'||o.status==='misconfigured'){
    console.log(`项目「${o.name||''}」不可用：${o.reason||o.status}`);
    if(o.hint) console.log(`  ${o.hint}`);
  }else if(o.status==='ambiguous'&&o.names){
    console.log(`项目名有歧义：${o.reason}`);
  }else if(o.status==='ambiguous'){
    console.log(`名称 "${o.query}" 有歧义，候选: ${o.candidates.join(', ')}`);
  }else if(o.status==='not-a-registered-device'){
    console.log(`${o.query} 不是已登记设备。${o.why}`);
  }else if(o.status==='unknown'&&o.query){
    console.log(`未找到设备 "${o.query}"。${o.hint}`);
  }else if(o.status==='no-inventory'){
    console.log(`找不到设备名册：${o.note||INVENTORY}。先确认共享技能仓库已克隆。`);
  }else if(o.issues){
    console.log(`设备名册自检: ${o.status}（${o.device_count} 台，名册版本 ${o.inventory_version||'-'}）`);
    if(o.self) console.log(`  本机: ${o.self.display_name||'未登记'} (${o.self.device_id||'?'}) 状态=${o.self.status}`);
    for(const i of o.issues) console.log(`  [${i.level}] ${i.msg}`);
    if(!o.issues.length) console.log('  未发现问题');
  }else if(Array.isArray(o.devices)){
    for(const d of o.devices) console.log(`${d.id.padEnd(14)} ${(d.display_name||'').padEnd(10)} ${(d.endpoint?.ip||'-').padEnd(16)}${d.source==='local'?' 本机私有':''}`);
  }else{
    console.log(JSON.stringify(o,null,2));
  }
}

if(cmd==='self'){
  const me=self();
  out(me||{status:'unknown'});
  process.exit(me&&me.status!=='conflict'?0:1);
}else if(cmd==='resolve'){
  if(!argv[1]){console.error('用法: hostctl resolve <设备名|别名|ID> [--json]');process.exit(2);}
  const r=resolveTarget(argv[1]);
  out(r);
  process.exit(r.status==='resolved'?0:1);
}else if(cmd==='doctor'){
  const r=doctor();
  out(r);
  process.exit(r.status==='ok'?0:1);
}else if(cmd==='list'){
  out({devices:inventory().devices.map(d=>({id:d.id,display_name:d.display_name,endpoint:d.endpoint,source:d._source}))});
}else if(cmd==='project'){
  const lib=await projectKernel();
  if(!lib){
    console.error('找不到项目根解析内核 tools/lib/project-root.mjs（检查共享仓库部署）');
    process.exit(1);
  }
  const sub=argv[1]==='add'||argv[1]==='rm'?argv[1]:null;
  if(sub==='add'){
    const name=argv[2];
    const target=argv.slice(3).filter(a=>!a.startsWith('-')).join(' ').trim();
    if(!name||!target){
      console.error('用法: hostctl project add <项目名> <项目根路径>\n  目录必须含 AGENTS.md；登记前会校验，写盘前自动备份本机配置。');
      process.exit(2);
    }
    const r=lib.registerProject(name,target);
    out(r);
    if(r.status!=='ok'){
      for(const e of r.errors||[]) console.error(`拒绝登记：${e}`);
      process.exit(1);
    }
    process.exit(0);
  }
  if(sub==='rm'){
    const name=argv[2];
    if(!name){console.error('用法: hostctl project rm <项目名>');process.exit(2);}
    const r=lib.unregisterProject(name);
    out(r);
    if(r.status!=='ok'){
      console.error(r.status==='not-found'?`没有登记名为「${name}」的项目`:'摘除失败');
      process.exit(1);
    }
    process.exit(0);
  }
  const q=argv.slice(1).filter(a=>!a.startsWith('-')).join(' ').trim();
  if(!q){
    out({projects:lib.listProjects()});
    process.exit(0);
  }
  const r=lib.resolveProject(q);
  out(r);
  process.exit(r.status==='ok'?0:1);
}else{
  console.log(`用法:
  hostctl self                本机是哪台设备
  hostctl resolve <名称>       目标设备与连接方式
  hostctl project [名称]       项目名 → 项目根（不带名称则列出本机已登记项目）
  hostctl project add <名称> <路径>   登记项目根（目录须含 AGENTS.md）
  hostctl project rm <名称>         摘除登记
  hostctl doctor              名册与身份自检
  hostctl list                列出已登记设备
选项: --json`);
  process.exit(cmd?-2:0);
}
