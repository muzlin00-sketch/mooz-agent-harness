#!/usr/bin/env node
// Local facts only; no remote probes or role inference from open ports.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';
// CLI 契约：--help 必须 0 退出并含「用法」；未知参数/多余位置参数必须给可读错误并以 1 退出（不抛 Node 堆栈）。
let values;
try{
  ({values}=parseArgs({options:{json:{type:'boolean'},quiet:{type:'boolean'},help:{type:'boolean',short:'h'},ports:{type:'string'},project:{type:'string'}}}));
}catch(e){
  if(e.code==='ERR_PARSE_ARGS_UNKNOWN_OPTION'||e.code==='ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL'){
    const bad=(e.message.match(/'([^']*)'/)||[])[1]||'';
    console.error(`未知参数: ${bad}（可用 --json / --quiet / --ports <p1,p2> / --project <项目名> / --help）`);
    process.exit(1);
  }
  throw e;
}
if(values.help){console.log('用法: node detect_host.mjs [--json|--quiet] [--ports 19387,9876] [--project <项目名>]\nLocal facts only. 可选：AGENT_PROJECT_ROOT 指定项目根，--project 按本机登记表 privacy.projects 解析项目根；角色与运行时路径读本机配置（host.role / tools.python / tools.pwsh / runtime.codex-home），环境变量 AGENT_HOST_ROLE / AGENT_PYTHON / AGENT_PWSH 仍优先。');process.exit(0);}
function runtime(command,args){try{return {path:command,version:execFileSync(command,args,{encoding:'utf8',timeout:3000,stdio:['ignore','pipe','pipe']}).trim()};}catch(e){return {path:command,version:null,error:e.code||e.message.split('\n')[0]};}}
function localPort(port){return new Promise(resolve=>{const s=new net.Socket();let done=false;const finish=reachable=>{if(done)return;done=true;s.destroy();resolve({host:'127.0.0.1',port,reachable,identityVerified:false});};s.setTimeout(400);s.once('connect',()=>finish(true));s.once('timeout',()=>finish(false));s.once('error',()=>finish(false));s.connect(port,'127.0.0.1');});}
const ports=values.ports?values.ports.split(',').map(Number):[];
if(ports.length>20||ports.some(p=>!Number.isInteger(p)||p<1||p>65535)){console.error('--ports requires up to 20 explicit local port numbers, 1..65535');process.exit(2);}
const home=os.homedir();
const bundled=path.join(home,'.dsh','dsh-runtimes','dsh-primary-runtime','dependencies','python','python.exe');
const project=resolveProjectRoot();

// ── 设备身份反查 ─────────────────────────────────────────────
// 身份不靠人填：读本机 node.json 的登记 ID + 网络指纹，去仓库设备名册 devices.json 反查。
// 配置与观测不一致时报 conflict（绝不静默接受错误的 host.role）。
const skillsRootDir=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
// 与 hostctl 一致：公开 hub 与公司/私有知识仓分离时，优先读本机配置/环境变量指定的共享名册。
// 本机配置统一走 tools/lib/config.mjs（AGENT_LOCAL_CONFIG / AGENT_TOOL_PATHS / 旧 tool-paths.json 回退同口径）。
function configuredInventory(){
  const env=process.env.AGENT_DEVICES_REGISTRY;
  if(env&&String(env).trim()) return path.resolve(String(env).trim());
  const configured=configValue('paths.devices-registry');
  if(configured) return path.resolve(configured.trim());
  return null;
}
function findInventory(){
  const configured=configuredInventory();
  const candidates=[
    ...(configured?[configured]:[]),
    path.resolve(skillsRootDir,'..','knowledge','infrastructure','devices.json'),
    path.resolve(skillsRootDir,'knowledge','infrastructure','devices.json'),
    path.join(home,'.agents','knowledge','infrastructure','devices.json'),
  ];
  return candidates.find(p=>fs.existsSync(p))||candidates[0];
}
const INVENTORY=findInventory();
const NODE_FILE=path.join(home,'.agents','config','node.json');
// 本机私有名册：只在这台机器上存在的设备（例如操作者自己的个人机）写这里，不进仓库。
// 与仓库 devices.json 合并后参与反查；结构相同，用同一份 schema。
const LOCAL_INVENTORY=process.env.AGENT_DEVICES_LOCAL||path.join(home,'.agents','config','devices.local.json');

function readJson(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){return null;}}
// 仓库名册 + 本机私有名册。私有条目只在本机可见，不随仓库同步到别的机器。
function loadInventory(){
  const repoInv=readJson(INVENTORY);
  const localInv=readJson(LOCAL_INVENTORY);
  const repoDevices=(repoInv&&Array.isArray(repoInv.devices))?repoInv.devices:[];
  const localDevices=(localInv&&Array.isArray(localInv.devices))?localInv.devices:[];
  if(!repoDevices.length&&!localDevices.length) return null;
  return {
    version:(repoInv&&repoInv.version?String(repoInv.version):'-')+(localDevices.length?'+local':''),
    devices:[...repoDevices,...localDevices],
    local_count:localDevices.length,
  };
}
function localFingerprint(){
  const ips=[],macs=[];
  for(const [,addrs] of Object.entries(os.networkInterfaces())){
    for(const x of (addrs||[])){
      if(x.internal) continue;
      if(x.family==='IPv4') ips.push(x.address);
      if(x.mac && x.mac!=='00:00:00:00:00:00') macs.push(x.mac.toLowerCase());
    }
  }
  return {ips,macs,hostname:os.hostname()};
}
function deviceMatches(device,fp){
  const m=(device&&device.match)||{};
  const ipHit=(m.ips||[]).find(ip=>fp.ips.includes(ip));
  if(ipHit) return `ip:${ipHit}`;
  const macHit=(m.macs||[]).map(x=>x.toLowerCase()).find(x=>fp.macs.includes(x));
  if(macHit) return `mac:${macHit}`;
  const hnHit=(m.hostnames||[]).find(h=>h&&h.toLowerCase()===fp.hostname.toLowerCase());
  if(hnHit) return `hostname:${hnHit}`;
  return null;
}
function resolveIdentity(configuredRole){
  const fp=localFingerprint();
  const inventory=loadInventory();
  const node=readJson(NODE_FILE);
  if(!inventory||!Array.isArray(inventory.devices)){
    return {device_id:null,display_name:null,status:'no-inventory',evidence:null,inventory_version:null,note:`未找到设备名册 ${INVENTORY}`};
  }
  // 1) 网络指纹反查（权威）
  let byFingerprint=null,evidence=null;
  for(const d of inventory.devices){
    const hit=deviceMatches(d,fp);
    if(hit){byFingerprint=d;evidence=hit;break;}
  }
  // 2) 本机登记的 node_id
  const registeredId=(node&&node.node_id)||null;
  const byNodeId=registeredId?inventory.devices.find(d=>d.id===registeredId)||null:null;
  // 3) 判定
  let device=byFingerprint||byNodeId||null;
  let status='unknown';
  if(byFingerprint&&byNodeId&&byFingerprint.id!==byNodeId.id){
    status='conflict';device=byFingerprint;
    evidence=`pc 指纹指向 ${byFingerprint.id}，但 node.json 登记为 ${byNodeId.id}`;
  }else if(byFingerprint){
    status='verified';
  }else if(byNodeId){
    status='node-registered-only';   // 登记了 ID 但网络指纹没对上（VPN/DHCP 或换了网卡）
  }else{
    status='unknown';
  }
  // 4) 与 host.role 交叉校验
  // host.role 有两个合法用法：本机角色（personal / work，scope 裁剪用）或设备 id（dev-host / dev-mac）。
  // 直接拿 'personal' 和 'dev-host' 比会误报，所以先看取值属于哪一类：
  //   设备 id → 和指纹结果对账，不一致才算冲突（写错设备名会被抓出来）；
  //   已知角色 → 属 scope 口径，跳过身份比对；
  //   两者都不是 → 多半是写错，报冲突。
  const scopeRoles = ['personal', 'work'];
  let roleConflict = null;
  if (device && configuredRole && configuredRole !== 'unknown') {
    const isDeviceId = inventory.devices.some((d) => d.id === configuredRole);
    const isScopeRole = scopeRoles.includes(configuredRole);
    if (isDeviceId && configuredRole !== device.id) {
      roleConflict = `host.role='${configuredRole}' 与检测到的设备 '${device.id}' 不一致，应以检测结果为准`;
    } else if (!isDeviceId && !isScopeRole) {
      roleConflict = `host.role='${configuredRole}' 既不是已登记设备 id，也不是已知本机角色（${scopeRoles.join(' / ')}）`;
    }
    if (roleConflict && status === 'verified') status = 'conflict';
  }
  return {
    device_id:device?device.id:null,
    display_name:device?device.display_name:null,
    status,
    confidence:byFingerprint?'fingerprint':(byNodeId?'registered-id':null),
    evidence:roleConflict?`${evidence||''}${evidence?'；':''}${roleConflict}`:evidence,
    configured_role:configuredRole||null,
    inventory_version:inventory.version||null
  };
}
// 角色解析走统一内核（tools/lib/config.mjs）：本地模块与 ~/.agents/scripts 里的副本都能用，
// 仓库根 scripts/ 也是同一份。环境变量 AGENT_HOST_ROLE → 本机配置 host.role → unknown。
// 自己再解析一遍会让「谁是开发主机」出现两个答案，所以这里不重写优先级。
function configModule(){
  const here=path.dirname(fileURLToPath(import.meta.url));
  for(const rel of ['lib/config.mjs','../../tools/lib/config.mjs','../../../tools/lib/config.mjs']){
    const candidate=path.resolve(here,rel);
    if(fs.existsSync(candidate)) return candidate;
  }
  return null;
}
function resolveProjectRoot(){
  const fromConfig=configValue('paths.project-root');
  const v=fromConfig||process.env.AGENT_PROJECT_ROOT;
  return v?path.resolve(v):null;
}
// --project <名称>：按本机登记表 privacy.projects 解析项目根，和 hostctl project 共用一处内核。
// 解析不出来就警告并保持 project=null——宁可显式落空，也不要退回「猜一个像的目录」。
function resolveProjectByName(name){
  const here=path.dirname(fileURLToPath(import.meta.url));
  const candidates=[path.resolve(here,'..','..','..','tools','lib','project-root.mjs'),path.join(home,'.agents','tools','lib','project-root.mjs')];
  const file=candidates.find(p=>fs.existsSync(p));
  if(!file){console.error(`找不到项目根解析内核：${candidates[0]}`);return null;}
  try{
    const r=createRequire(import.meta.url)(file).resolveProject(name);
    if(r.status==='ok') return r;
    console.error(`项目「${name}」解析失败（${r.status}）：${r.reason||''}${r.hint?`；${r.hint}`:''}`);
    return null;
  }catch(e){
    console.error(`项目「${name}」解析出错：${e.message}`);
    return null;
  }
}
function resolveRole(){
  const mod=configModule();
  if(!mod) return {role:'unknown',source:'unconfigured'};
  try{
    const info=explainRole(mod);
    return {role:info.value||'unknown',source:info.source==='unset'?'unconfigured':info.source};
  }catch(e){
    return {role:'unknown',source:'unconfigured'};
  }
}
function explainRole(mod){
  const loaded=createRequire(import.meta.url)(mod);
  return loaded.explainConfig('host.role',{home});
}
// 运行时路径同样走内核：环境变量（AGENT_PYTHON / AGENT_PWSH）> 本机配置（tools.python / tools.pwsh）> 下面给的内置探测顺序。
function configValue(key){
  const mod=configModule();
  if(!mod) return undefined;
  try{
    const value=createRequire(import.meta.url)(mod).getConfig(key,{home});
    return typeof value==='string'&&value.trim()?value:undefined;
  }catch(e){
    return undefined;
  }
}
const roleInfo=resolveRole();
const namedProject=values.project?resolveProjectByName(values.project):null;
const pwshPath=configValue('tools.pwsh')||'pwsh';
const bundledPython=fs.existsSync(bundled)?bundled:(process.platform==='win32'?'python':'python3');
const pythonPath=configValue('tools.python')||bundledPython;
// 角色缺省不猜：未配置时不把 host.role 的 enum 当默认值回填，保持「未配置」这个事实本身。
const roleSourceName=typeof roleInfo.source==='string'?roleInfo.source:'unconfigured';
const facts={hostname:os.hostname(),platform:process.platform,arch:process.arch,role:roleInfo.role,roleSource:roleSourceName==='registry-default'?'unconfigured':roleSourceName,device:resolveIdentity(roleInfo.role),home,cwd:process.cwd(),skillsRoot:path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),codexHome:configValue('runtime.codex-home')||path.join(home,'.codex'),interfaces:Object.entries(os.networkInterfaces()).flatMap(([name,addrs])=>(addrs||[]).filter(x=>!x.internal&&x.family==='IPv4').map(x=>({name,address:x.address}))),runtimes:{node:{path:process.execPath,version:process.version},pwsh:runtime(pwshPath,['-NoProfile','-Command','$PSVersionTable.PSVersion.ToString()']),python:runtime(pythonPath,['--version'])},project:namedProject?{status:'resolved',name:namedProject.name,path:namedProject.path,exists:namedProject.exists,hasGitMarker:fs.existsSync(path.join(namedProject.path,'.git')),copies:namedProject.copies}:project?{path:project,exists:fs.existsSync(project),hasGitMarker:fs.existsSync(path.join(project,'.git'))}:null,localEndpoints:await Promise.all(ports.map(localPort))};
if(values.json)console.log(JSON.stringify(facts,null,2));else if(values.quiet){const d=facts.device;console.log(`${facts.hostname} | ${facts.platform} | ${d.display_name||'未登记设备'}(${d.device_id||'?'}) | 身份=${d.status} | ${facts.skillsRoot}`);}else{console.log(JSON.stringify(facts,null,2));console.log('Endpoint reachability does not identify a service. Unknown role does not prevent known-platform work.');}
// 身份冲突必须显式告警，否则错误配置会被静默沿用。
if(facts.device.status==='conflict'&&!values.quiet){
  console.error(`设备身份冲突: ${facts.device.evidence}（修 node.json 或 host.role，检测结果 ${facts.device.device_id} 为准）`);
}
