#!/usr/bin/env node
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// ai12_video_call.mjs - 云端视频子代理（通道 2）：调用 12AI 平台统一异步视频任务接口出片
// 接口: POST {AI12_BASE_URL}/v1/task/submit   { model, input: {...} }  -> { id, status }
//      -> GET  {AI12_BASE_URL}/v1/task/{id}   -> { status, outputs:[url], error }
// 文档: https://doc.12ai.org/docs/api/async-video （模型页 .../minimax-h3、.../seedance-2-0 等）
// 与 grs_h3_call.mjs 的关系：两者都是云端出片通道，本脚本是 12AI 侧入口，CLI 形态刻意对齐，
// 便于把 GRS 的命令原样换成 12AI（-m 换模型名）。本机出片走 h3_call.mjs。

import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { resolve, join, extname } from 'path';
import { parseArgs } from 'util';
import { randomUUID } from 'crypto';
import { getCredential } from '../../../tools/lib/credential_store.mjs';
import { PLATFORMS, runtimeEnvPaths, readKeyFromEnvFiles } from '../../../tools/lib/platform.mjs';
import { getConfig } from '../../../tools/lib/config.mjs';
import { requireToolPath, toolPath } from '../../../tools/lib/tool-paths.mjs';

const CONFIG = {
  baseUrl: PLATFORMS.ai12.baseUrl(),
  directBaseUrl: PLATFORMS.ai12.directBaseUrl,
  timeoutSec: Number(process.env.AI12_VIDEO_TIMEOUT_SEC || 3600),
  maxDownloadBytes: Number(process.env.AI12_VIDEO_MAX_DOWNLOAD_MB || 800) * 1024 * 1024,
  // 下载目录只来自配置键 outputs.video（compat env AI12_VIDEO_OUT_DIR / 标准 env GRS_VIDEO_OUT_DIR 由内核认）。
  // 脚本里不写任何机器的盘符；未配置时到真正下载那步才报带引导的错。
  get outDir() { return requireToolPath('outputs.video'); },
  // prompt 硬上限：12AI 文档写明「最多 5000 个字符」（GRS 是 10000，别混用）
  promptMaxChars: Number(process.env.AI12_VIDEO_PROMPT_MAX || 5000),
  // 候选文件只来自配置键 runtime.env-file（规范名 APP_RUNTIME_ENV，历史名在注册表 envAliases 里），
  // 脚本里不再抄一遍变量名。未设置则该回退整体跳过。
  get runtimeEnvPaths() {
    return runtimeEnvPaths(getConfig('runtime.env-file', {fallback: null}));
  },
  // 模型表来源：12AI 文档 /docs/api/async-video 总表 + 各模型页（2026-10-15 核对）。
  // ratios/resolutions 为 null = 该模型页未核到固定集合，脚本不本地校验、交给平台报错。
  models: {
    'MiniMax-H3': {
      durationMin: 4, durationMax: 15,
      resolutions: ['768P', '2K'],
      ratios: ['21:9', '16:9', '4:3', '3:2', '2:3', '1:1', '3:4', '9:16'],
      defaultResolution: '768P', defaultRatio: '16:9',
      refs: { images: 9, videos: 3, audios: 3 },
      promptEnhance: true,
      note: '多参考素材或 2K 输出；与 GRS 同一底座（768P 16:9 = 1376x768）',
      online: true, // 2026-10-16 实测：在 /v1/models 中且通道可用
    },
    'seedance-2.0': {
      durationMin: 4, durationMax: 15,
      resolutions: ['720p'],
      ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 9, videos: 3, audios: 3 },
      audioField: true, audioDefault: true,
      note: '质量优先；不支持首尾帧；seed 会被忽略',
      online: true, // 2026-10-16 实测
    },
    'seedance-2.0-fast': {
      durationMin: 4, durationMax: 15,
      resolutions: ['480p', '720p'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 9, videos: 3, audios: 3 },
      audioField: true, audioDefault: true,
      note: '速度优先；支持首尾帧',
      online: false, // 2026-10-16 实测：当前账号 503 No available channel
    },
    'seedance-2.5': {
      durationMin: 4, durationMax: 30,
      resolutions: ['480p', '720p', '1080p'],
      ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 30, videos: 10, audios: 3 },
      audioField: true, audioDefault: true,
      note: '更长成片（最长 30s）、更多参考素材；支持首尾帧',
      online: true, // 2026-12-23 实测：/api/pricing 与 /v1/models 均已开通
    },
    'seedance-2.5-flash': {
      durationMin: 4, durationMax: 30,
      resolutions: ['480p', '720p'],
      ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 30, videos: 10, audios: 3 },
      audioField: true, audioDefault: true,
      note: '2.5 快速版（最长 30s）',
      online: true, // 2026-12-23 实测：已开通
    },
    'seedance-2.6': {
      durationMin: 4, durationMax: 30,
      resolutions: ['720p', '1080p', '4k'],
      ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 30, videos: 10, audios: 3 },
      audioField: true, audioDefault: true,
      note: '最新旗舰（720p起跳，最高4K 10bit，取消480p与样片模式，高动态与指令遵循更稳）',
      online: true, // 2026-12-23 实测：/api/pricing 与 /v1/models 均已开通
    },
    'veo-3.1-generate-preview': {
      durationSet: [4, 6, 8],
      resolutions: ['720p', '1080p'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 3, videos: 0, audios: 0 },
      note: 'Veo 质量优先；参考图最多 3 张或成对首尾帧',
      online: false, // 2026-10-16 实测：当前账号 503 No available channel
    },
    'veo-3.1-fast-generate-preview': {
      durationSet: [4, 6, 8],
      resolutions: ['720p', '1080p'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 0, videos: 0, audios: 0 },
      note: 'Veo 速度优先；仅文本或成对首尾帧，不支持普通参考图',
      online: false, // 2026-10-16 实测：当前账号 503 No available channel
    },
    'kling-3.0-turbo': {
      durationMin: 3, durationMax: 15,
      resolutions: ['720p', '1080p'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 1, videos: 0, audios: 0 },
      note: '快速文生视频或 1 张首帧图生视频',
      online: false, // 2026-10-16 实测：当前账号 503 No available channel
    },
    'grok-imagine-1.5': {
      durationMin: 3, durationMax: 15,
      resolutions: ['480p', '720p'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 1, videos: 0, audios: 0 },
      requireImage: true,
      note: '必须提供 1 张首帧图',
      online: false, // 2026-10-16 实测：当前账号 503 No available channel
    },
    'happy-horse-1.1': {
      durationMin: 3, durationMax: 15,
      resolutions: ['720p', '1080p'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 9, videos: 0, audios: 0 },
      note: '多人物/多产品/多风格参考',
      online: false, // 2026-10-16 实测：当前账号 503 No available channel
    },
    'gemini-omni-1.1-flash': {
      durationMin: 3, durationMax: 10,
      resolutions: ['360p', '720p', '1080p', '4k'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 10, videos: 3, audios: 0 },
      note: '多素材参考短视频；参考视频每段不超过 10s',
      online: true, // 2026-10-16 实测：在 /v1/models 中
    },
    'gemini-omni-flash-preview': {
      durationMin: 3, durationMax: 10,
      resolutions: ['360p', '720p', '1080p', '4k'],
      ratios: null,
      defaultResolution: '720p', defaultRatio: '16:9',
      refs: { images: 10, videos: 3, audios: 0 },
      note: '同上（preview 渠道）',
      online: true, // 2026-10-16 实测：在 /v1/models 中
    },
  },
};

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
};

const USAGE = `云端视频子代理（通道 2）- 12AI 统一异步视频任务

用法:
  node ai12_video_call.mjs [选项]

选项:
  -p, --prompt <text>      提示词（内联文本，≤${CONFIG.promptMaxChars} 字符）
  -f, --prompt-file <path> 从 UTF-8 文件读取提示词（长提示词推荐）
      --stdin              从标准输入读取提示词
  -m, --model <name>       模型（默认 MiniMax-H3；--list-models 看全表）
  -L, --duration <sec>     时长（MiniMax-H3/seedance 4~15s，seedance-2.5 到 30s，veo 仅 4/6/8）
  -r, --ratio <ratio>      画面比例（MiniMax-H3 支持 21:9/16:9/4:3/3:2/2:3/1:1/3:4/9:16）
  -z, --resolution <res>   清晰度（MiniMax-H3: 768P|2K；seedance: 720p；veo: 720p|1080p）
  -i, --image <path|url>   参考图（可多次，上限见模型表；本地文件自动转 data URI）
  -v, --video <path|url>   参考视频（可多次）
  -a, --audio <path|url>   参考音频（可多次）
      --prompt-enhance     开启提示词增强（仅 MiniMax-H3 文档列出，默认关）
      --gen-audio          显式要求生成配乐（仅文档带 audio 字段的模型）
      --no-gen-audio       显式关闭配乐
  -o, --out-dir <dir>      下载目录（默认取配置键 outputs.video）
      --no-download        只返回远程 URL，不下载
      --direct             改用直连端点 ${CONFIG.directBaseUrl}
      --dry-run            只打印将要提交的 payload（参考素材只显示长度），不消耗额度
      --query <taskId>     续查已有任务并下载结果（不重新提交、不重复计费）
      --json               结构化 JSON 输出（含 taskId/耗时/进度轨迹）
  -t, --timeout <sec>      总轮询超时（默认 ${CONFIG.timeoutSec} 秒）
      --interval <sec>     首次轮询间隔（默认 5 秒，之后 1.4 倍退避，上限 15 秒）
  -q, --quiet              静默（日志走 stderr，stdout 只留结果路径/JSON）
      --list-models        列出模型表
      --status             健康检查：密钥/平台/视频模型是否在线（不消耗额度）
  -h, --help               显示帮助

示例:
  node ai12_video_call.mjs -m MiniMax-H3 -L 5 -z 768P -r 16:9 -p "一只猫打了个哈欠"
  node ai12_video_call.mjs -m MiniMax-H3 -L 10 -z 2K -f prompt.txt -i 首帧.png -a bgm.mp3 --json
  node ai12_video_call.mjs -m seedance-2.0 -L 10 -z 720p -i 产品图.png --no-gen-audio
  node ai12_video_call.mjs --query task_xxxxxxxxxxxx          # 本地中断后接着查，不会重复计费
`;

function log(msg) {
  process.stderr.write(`[ai12] ${msg}\n`);
}

// ------------------------------------------------------------
// 密钥：AI12_API_KEY / TWELVEAI_API_KEY > 统一 vault > 平台 runtime.env（与 image-agent 的 12ai 同源）
// ------------------------------------------------------------
function resolveCredential() {
  if (process.env.AI12_API_KEY) return { key: process.env.AI12_API_KEY, source: 'env' };
  if (process.env.TWELVEAI_API_KEY) return { key: process.env.TWELVEAI_API_KEY, source: 'env:TWELVEAI_API_KEY' };
  const vaultKey = getCredential('ai12/api-key');
  if (vaultKey) return { key: vaultKey, source: 'vault:ai12/api-key' };
  const fromFile = readKeyFromEnvFiles(CONFIG.runtimeEnvPaths, 'AI12_API_KEY');
  if (fromFile) return fromFile;
  return null;
}

/** 本地文件转 data URI；http(s)/data:/纯 base64 原样透传（12AI 文档允许这三种）。 */
function toRef(p) {
  if (p.startsWith('data:') || /^https?:\/\//i.test(p)) return p;
  const abs = resolve(p);
  let buf;
  try {
    buf = readFileSync(abs);
  } catch {
    log(`错误: 参考文件不存在 "${p}"`);
    process.exit(1);
  }
  const mime = MIME_BY_EXT[extname(abs).toLowerCase()] || 'application/octet-stream';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

const asRefs = (list) => (list || []).map(toRef);

async function submitTask(apiKey, payload, baseUrl) {
  const resp = await fetch(`${baseUrl}/v1/task/submit`, {
    method: 'POST',
    headers: { Authorization: 'Bearer' + ' ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`提交失败 HTTP ${resp.status}: ${text.slice(0, 500)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`提交返回非 JSON: ${text.slice(0, 300)}`);
  }
  if (!data?.id) throw new Error(`提交失败（无 task id）: ${text.slice(0, 500)}`);
  return data;
}

/** 轮询到终态；业务判断以 status 为准（phase 仅作进度展示）。 */
async function pollTask(apiKey, taskId, timeoutSec, baseUrl, firstIntervalMs) {
  const t0 = Date.now();
  const deadline = t0 + timeoutSec * 1000;
  let intervalMs = firstIntervalMs;
  let transientRetries = 0;
  const trace = [];
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try {
      const resp = await fetch(`${baseUrl}/v1/task/${encodeURIComponent(taskId)}`, {
    headers: { Authorization: 'Bearer' + ' ' + apiKey },
      });
      if (!resp.ok) {
        const err = new Error(`查询失败 HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const data = await resp.json();
      const atMs = Date.now() - t0;
      const last = trace[trace.length - 1];
      const phase = data.phase || null;
      if (!last || last.status !== data.status || last.phase !== phase) {
        trace.push({ atMs, status: data.status, phase });
        if (!process.env.AI12_VIDEO_QUIET) {
          log(`  ${(atMs / 1000).toFixed(1)}s  ${data.status}${phase ? ` (${phase})` : ''}`);
        }
      }
      if (data.status === 'completed') {
        const urls = (data.outputs || []).filter(Boolean);
        return { status: 'succeeded', urls, taskId, trace, pollMs: atMs };
      }
      if (data.status === 'failed') {
        const err = new Error(data.error || '任务失败');
        err.taskStatus = 'failed';
        err.trace = trace;
        throw err;
      }
      intervalMs = Math.min(Math.round(intervalMs * 1.4), 15000);
      transientRetries = 0;
    } catch (e) {
      const transient = (e.status >= 500 || e.status === 429) ||
        (e.cause && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(e.cause.code));
      if (transient && transientRetries < 3) {
        transientRetries++;
        intervalMs = Math.min(intervalMs * 2, 15000);
        continue;
      }
      throw e;
    }
  }
  return { status: 'timeout', urls: [], taskId, trace, pollMs: Date.now() - t0 };
}

async function downloadVideo(url, outDir, fileName, maxBytes) {
  if (!url.startsWith('https://')) throw new Error(`拒绝非 HTTPS 下载: ${url}`);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0) throw new Error('下载内容为空');
  if (buf.length > maxBytes) throw new Error(`视频超过大小限制 (${(buf.length / 1048576).toFixed(1)}MB)`);
  mkdirSync(outDir, { recursive: true });
  const localPath = join(outDir, fileName);
  writeFileSync(localPath, buf);
  return { url, localPath, size: buf.length };
}

/** 把 outputs 里的 URL 落盘（下载失败只警告，不丢生成结果）。 */
async function collectVideos(urls, outDir, requestId, tag) {
  const out = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const ext = (url.match(/\.(\w{2,4})(?:\?|$)/)?.[1] || 'mp4').toLowerCase();
    const fileName = `${requestId}_${tag}${i ? `_${i + 1}` : ''}.${ext}`;
    try {
      out.push(await downloadVideo(url, outDir, fileName, CONFIG.maxDownloadBytes));
    } catch (e) {
      log(`警告: 视频下载失败（生成已成功，仅返回 URL）: ${e.message}`);
      out.push({ url, localPath: null, size: null });
    }
  }
  return out;
}

/**
 * 续查已有任务：本地轮询被杀 / 超时后，用 taskId 接着查并下载，**不重新提交**（避免重复计费）。
 * 服务端任务不会因为本地进程退出而取消。
 */
async function runQuery(taskId, opts) {
  const cred = resolveCredential();
  if (!cred) {
    log('错误: 未找到 AI12_API_KEY。请设置该环境变量，或在平台 config/runtime.env 中配置。');
    process.exit(1);
  }
  const baseUrl = opts.direct ? CONFIG.directBaseUrl : CONFIG.baseUrl;
  const outDir = resolve(opts.outDir || CONFIG.outDir);
  if (!opts.quiet) log(`续查任务: ${taskId} | 节点: ${baseUrl} | 密钥: ${cred.source}`);

  const t0 = Date.now();
  const result = await pollTask(cred.key, taskId, opts.timeoutSec, baseUrl, opts.firstIntervalMs);
  const out = {
    ok: false, requestId: `ai12-query`, taskId,
    credentialSource: cred.source,
    timing: { generateMs: result.pollMs ?? null, totalMs: Date.now() - t0 },
    trace: result.trace || [],
  };

  if (result.status !== 'succeeded') {
    out.error = { code: 'TASK_TIMEOUT', message: `任务在 ${opts.timeoutSec}s 内仍未完成，可再次 --query 续查`, retryable: true };
    if (opts.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else log(`错误: 仍未完成（已等 ${opts.timeoutSec}s），taskId=${taskId}`);
    process.exit(1);
  }
  if (result.urls.length === 0) { log('错误: 任务成功但未返回视频 URL'); process.exit(1); }

  const videosOut = opts.noDownload
    ? result.urls.map((url) => ({ url, localPath: null, size: null }))
    : await collectVideos(result.urls, outDir, `ai12-${taskId.slice(-8)}`, 'query');

  out.ok = true;
  out.videos = videosOut;
  if (opts.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    log(`完成: 本次轮询 ${((result.pollMs || 0) / 1000).toFixed(1)}s`);
    for (const v of videosOut) process.stdout.write((v.localPath || v.url) + '\n');
  }
}

function printModels() {
  const offline = [];
  for (const [name, cfg] of Object.entries(CONFIG.models)) {
    const dur = cfg.durationSet
      ? `${cfg.durationSet.join('/')}s`
      : `${cfg.durationMin}~${cfg.durationMax}s`;
    const res = (cfg.resolutions || ['?']).join('/');
    const refs = `图${cfg.refs.images}/视频${cfg.refs.videos}/音频${cfg.refs.audios}`;
    const flag = cfg.online === false ? ' [当前账号不可用]' : '';
    if (cfg.online === false) offline.push(name);
    log(`  ${name.padEnd(32)} ${dur.padEnd(8)} ${res.padEnd(24)} ${refs}${flag}  ${cfg.note}`);
  }
  if (offline.length) {
    log('');
    log(`提示: ${offline.length} 个模型当前账号无可用通道（2026-10-16 实测 503 No available channel）：${offline.join(', ')}`);
    log('      平台文档列出了它们，但当前账号组未开通；提交会直接 503。先用 --status 复核。');
  }
}

/** 健康检查：密钥是否可解析 + 平台是否可达 + 视频模型是否在线。不消耗额度、不提交任务。 */
async function runStatus(opts) {
  const cred = resolveCredential();
  const baseUrl = opts.direct ? CONFIG.directBaseUrl : CONFIG.baseUrl;
  log(`节点: ${baseUrl}`);
  if (!cred) {
    log('密钥: ✗ 未找到 AI12_API_KEY（环境变量或平台 config/runtime.env）');
    process.exit(1);
  }
  log(`密钥: ✓ 已解析（来源 ${cred.source}，长度 ${cred.key.length}）`);

  try {
  const resp = await fetch(`${baseUrl}/v1/models`, { headers: { Authorization: 'Bearer' + ' ' + cred.key } });
    if (!resp.ok) {
      log(`平台: ✗ /v1/models HTTP ${resp.status}（401=密钥无效；5xx/超时=网络或平台故障）`);
      process.exit(1);
    }
    const data = await resp.json();
    const ids = new Set((data.data || []).map((m) => m.id).filter(Boolean));
    log(`平台: ✓ 可达，模型表 ${ids.size} 条`);

    const mine = Object.keys(CONFIG.models);
    const listed = mine.filter((m) => ids.has(m));
    log(`本脚本模型表中，平台模型表收录 ${listed.length}/${mine.length}：${listed.join(', ') || '（无）'}`);

    // 以「实测 online 标记」为准给出可用清单——它比 /v1/models 更可信（模型表可能滞后）
    const usable = mine.filter((m) => CONFIG.models[m].online !== false);
    const unusable = mine.filter((m) => CONFIG.models[m].online === false);
    log(`可提交（据 2026-10-16 实测）：${usable.join(', ')}`);
    if (unusable.length) {
      log(`不可提交（当前账号无通道）：${unusable.join(', ')}`);
      log('  这些模型平台文档有、但当前账号组未开通；要改用它们需先在平台侧开通/充值。');
    }
    const drift = listed.filter((m) => CONFIG.models[m].online === false);
    if (drift.length) log(`注意: ${drift.join(', ')} 出现在 /v1/models 但实测提交仍 503——以实测为准，模型表会滞后。`);
    log('结论: 可以提交任务（本次检查未消耗额度）');
  } catch (e) {
    log(`平台: ✗ 请求失败 ${e.message}（可试 --direct 切直连端点）`);
    process.exit(1);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      prompt: { type: 'string', short: 'p' },
      'prompt-file': { type: 'string', short: 'f' },
      stdin: { type: 'boolean' },
      model: { type: 'string', short: 'm' },
      duration: { type: 'string', short: 'L' },
      ratio: { type: 'string', short: 'r' },
      resolution: { type: 'string', short: 'z' },
      image: { type: 'string', short: 'i', multiple: true },
      video: { type: 'string', short: 'v', multiple: true },
      audio: { type: 'string', short: 'a', multiple: true },
      'prompt-enhance': { type: 'boolean' },
      'gen-audio': { type: 'boolean' },
      'no-gen-audio': { type: 'boolean' },
      'out-dir': { type: 'string', short: 'o' },
      'no-download': { type: 'boolean' },
      direct: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      query: { type: 'string' },
      json: { type: 'boolean' },
      timeout: { type: 'string', short: 't' },
      interval: { type: 'string' },
      quiet: { type: 'boolean', short: 'q' },
      'list-models': { type: 'boolean' },
      status: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });

  if (values.help) { process.stdout.write(USAGE); process.exit(0); }
  if (values['list-models']) { printModels(); process.exit(0); }
  if (values.status) { await runStatus({ direct: values.direct }); return; }
  if (values.quiet) process.env.AI12_VIDEO_QUIET = '1';

  // --query：续查已有任务，不需要提示词/模型参数，先于提示词校验返回
  if (values.query) {
    await runQuery(values.query, {
      direct: values.direct,
      json: values.json,
      quiet: values.quiet,
      noDownload: values['no-download'],
      outDir: values['out-dir'],
      timeoutSec: values.timeout ? parseInt(values.timeout, 10) : CONFIG.timeoutSec,
      firstIntervalMs: values.interval ? Math.round(parseFloat(values.interval) * 1000) : 5000,
    });
    return;
  }

  const sources = [values.prompt, values['prompt-file'], values.stdin].filter(Boolean).length;
  if (sources > 1) { log('错误: -p / -f / --stdin 只能用一个提示词来源'); process.exit(1); }
  let prompt = values.prompt || '';
  if (values['prompt-file']) {
    try { prompt = readFileSync(resolve(values['prompt-file']), 'utf-8'); }
    catch (e) { log(`错误: 无法读取提示词文件: ${e.message}`); process.exit(1); }
  } else if (values.stdin) {
    try { prompt = readFileSync(0, 'utf-8'); }
    catch (e) { log(`错误: 无法读取 stdin: ${e.message}`); process.exit(1); }
  }
  prompt = prompt.trim();
  if (!prompt) { log('错误: 请提供提示词 (-p / -f / --stdin)'); process.exit(1); }
  if (prompt.length >= CONFIG.promptMaxChars) {
    log(`错误: 提示词 ${prompt.length} 字符，超过 12AI 上限 ${CONFIG.promptMaxChars}（GRS 是 10000，别混用）；`
      + '精简后再提交（留 ≥5% 余量）。');
    process.exit(1);
  }

  const model = values.model || 'MiniMax-H3';
  const cfg = CONFIG.models[model];
  if (!cfg) {
    log(`错误: 未知模型 "${model}"，可用: ${Object.keys(CONFIG.models).join(', ')}`);
    process.exit(1);
  }
  if (cfg.online === false) {
    log(`错误: ${model} 在当前账号无可用通道（2026-10-16 实测 503 No available channel），提交必然失败。`);
    log(`      当前可用的视频模型：${Object.keys(CONFIG.models).filter((m) => CONFIG.models[m].online !== false).join(', ')}`);
    process.exit(1);
  }

  const ratio = values.ratio || cfg.defaultRatio;
  if (cfg.ratios && !cfg.ratios.includes(ratio)) {
    log(`错误: ${model} 比例只能是 ${cfg.ratios.join(' / ')}（该模型页已核对）`);
    process.exit(1);
  }
  const resolution = values.resolution || cfg.defaultResolution;
  if (cfg.resolutions && !cfg.resolutions.includes(resolution)) {
    log(`错误: ${model} 清晰度只能是 ${cfg.resolutions.join(' / ')}`);
    process.exit(1);
  }
  const duration = values.duration ? parseInt(values.duration, 10) : 5;
  if (!Number.isInteger(duration)) { log('错误: 时长必须是整数秒'); process.exit(1); }
  if (cfg.durationSet && !cfg.durationSet.includes(duration)) {
    log(`错误: ${model} 时长只能是 ${cfg.durationSet.join(' / ')} 秒`);
    process.exit(1);
  }
  if (!cfg.durationSet && (duration < cfg.durationMin || duration > cfg.durationMax)) {
    log(`错误: ${model} 时长须为 ${cfg.durationMin}~${cfg.durationMax} 秒`);
    process.exit(1);
  }

  const images = asRefs(values.image);
  const videos = asRefs(values.video);
  const audios = asRefs(values.audio);
  if (images.length > cfg.refs.images) { log(`错误: ${model} 参考图最多 ${cfg.refs.images} 张`); process.exit(1); }
  if (videos.length > cfg.refs.videos) { log(`错误: ${model} 参考视频最多 ${cfg.refs.videos} 条`); process.exit(1); }
  if (audios.length > cfg.refs.audios) { log(`错误: ${model} 参考音频最多 ${cfg.refs.audios} 个`); process.exit(1); }
  if (cfg.requireImage && images.length === 0) { log(`错误: ${model} 必须提供 1 张首帧图（-i）`); process.exit(1); }

  const cred = resolveCredential();
  if (!cred) {
    log('错误: 未找到 AI12_API_KEY。请设置该环境变量，或在平台 config/runtime.env 中配置。');
    process.exit(1);
  }

  const input = { prompt, duration, aspect_ratio: ratio, resolution };
  if (images.length) input.image_references = images;
  if (videos.length) input.video_references = videos;
  if (audios.length) input.audio_references = audios;
  if (values['prompt-enhance']) {
    if (!cfg.promptEnhance) log(`警告: ${model} 模型页未列出 prompt_enhance，仍按请求发送`);
    input.prompt_enhance = true;
  }
  if (cfg.audioField) {
    if (values['gen-audio'] && values['no-gen-audio']) { log('错误: --gen-audio 与 --no-gen-audio 不能同时用'); process.exit(1); }
    if (values['gen-audio']) input.audio = true;
    else if (values['no-gen-audio']) input.audio = false;
    else if (cfg.audioDefault !== undefined) input.audio = cfg.audioDefault;
  } else if (values['gen-audio'] || values['no-gen-audio']) {
    log(`警告: ${model} 模型页未列出 audio 字段，已忽略配乐开关`);
  }

  const baseUrl = values.direct ? CONFIG.directBaseUrl : CONFIG.baseUrl;
  const timeoutSec = values.timeout ? parseInt(values.timeout, 10) : CONFIG.timeoutSec;
  const firstIntervalMs = values.interval ? Math.round(parseFloat(values.interval) * 1000) : 5000;
  const requestId = `ai12-${randomUUID().slice(0, 8)}`;
  const outDir = resolve(values['out-dir'] || CONFIG.outDir);

  if (values['dry-run']) {
    // 只回显将要提交的内容：参考素材以「类型 + 长度」代替，避免刷屏和误泄 base64
    const brief = (list) => list.map((v) => (v.startsWith('data:')
      ? `${v.slice(0, v.indexOf(';'))};base64,<${v.length} chars>`
      : v));
    const preview = {
      endpoint: `${baseUrl}/v1/task/submit`,
      body: {
        model,
        input: {
          ...input,
          ...(input.image_references ? { image_references: brief(input.image_references) } : {}),
          ...(input.video_references ? { video_references: brief(input.video_references) } : {}),
          ...(input.audio_references ? { audio_references: brief(input.audio_references) } : {}),
        },
      },
      promptChars: prompt.length,
      credentialSource: cred.source,
    };
    process.stdout.write(JSON.stringify(preview, null, 2) + '\n');
    process.exit(0);
  }

  if (!values.quiet) {
    log(`模型: ${model} | 节点: ${baseUrl} | ${resolution} ${ratio} ${duration}s | 参考图 ${images.length} / 视频 ${videos.length} / 音频 ${audios.length} | 密钥: ${cred.source}`);
    log('提交任务...');
  }

  const t0 = Date.now();
  try {
    const sub = await submitTask(cred.key, { model, input }, baseUrl);
    const submitMs = Date.now() - t0;
    const taskId = sub.id;
    // 立刻把 taskId 落盘：本地进程被杀/超时后仍能用 --query 续查，不必重新提交（重复计费）
    mkdirSync(outDir, { recursive: true });
    const pendingPath = join(outDir, `${requestId}.pending.json`);
    writeFileSync(pendingPath, JSON.stringify({
      taskId, requestId, model, resolution, aspectRatio: ratio, durationSec: duration,
      submittedAt: new Date().toISOString(),
      resume: `node ai12_video_call.mjs --query ${taskId}`,
    }, null, 2), 'utf-8');
    if (!values.quiet) log(`已提交: taskId=${taskId} | 轮询中（间隔 ${firstIntervalMs / 1000}s 起，1.4x 退避）...`);

    const result = await pollTask(cred.key, taskId, timeoutSec, baseUrl, firstIntervalMs);
    const totalMs = Date.now() - t0;

    const out = {
      ok: false, requestId, taskId, model, resolution, aspectRatio: ratio, durationSec: duration,
      credentialSource: cred.source,
      timing: {
        submitMs,
        generateMs: result.pollMs ?? null,
        totalMs,
        secPerVideoSec: result.pollMs ? Number((result.pollMs / 1000 / duration).toFixed(2)) : null,
      },
      trace: result.trace || [],
    };

    if (result.status !== 'succeeded') {
      out.error = { code: 'TASK_TIMEOUT', message: `任务在 ${timeoutSec}s 内未完成，可用该 taskId 续查`, retryable: true };
      if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else log(`错误: 任务超时 (${timeoutSec}s)，taskId=${taskId}`);
      process.exit(1);
    }
    if (result.urls.length === 0) { log('错误: 任务成功但未返回视频 URL'); process.exit(1); }

    let videosOut = [];
    if (values['no-download']) {
      videosOut = result.urls.map((url) => ({ url, localPath: null, size: null }));
    } else {
      videosOut = await collectVideos(result.urls, outDir, requestId, `${model.replace(/[^\w.-]/g, '_')}_${resolution}_${duration}s`, CONFIG.maxDownloadBytes);
    }

    out.ok = true;
    out.videos = videosOut;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${requestId}.json`), JSON.stringify(out, null, 2), 'utf-8');
    try { unlinkSync(join(outDir, `${requestId}.pending.json`)); } catch {}

    if (values.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    } else {
      log(`完成: 生成 ${(result.pollMs / 1000).toFixed(1)}s | 端到端 ${(totalMs / 1000).toFixed(1)}s | ${duration}s 视频 ${(result.pollMs / 1000 / duration).toFixed(2)}s/视频秒`);
      for (const v of videosOut) process.stdout.write((v.localPath || v.url) + '\n');
    }
  } catch (e) {
    const out = {
      ok: false, requestId, model, resolution, aspectRatio: ratio, durationSec: duration,
      error: { code: 'REQUEST_FAILED', message: e.message, taskStatus: e.taskStatus || null, retryable: false },
      timing: { submitMs: Date.now() - t0, totalMs: Date.now() - t0 },
      trace: e.trace || [],
      credentialSource: cred.source,
    };
    if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else log(`错误: ${e.message}`);
    process.exit(1);
  }
}

main().catch((e) => {
  log(`致命错误: ${e.message}`);
  process.exit(1);
});
