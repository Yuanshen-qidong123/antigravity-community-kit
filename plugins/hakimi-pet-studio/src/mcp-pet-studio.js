#!/usr/bin/env node
/**
 * 3D桌宠 MCP App 控制台服务 (hakimi-pet-studio) - Public / GitHub Edition
 * 支持自定义人设、自定义称呼、自定义陪看频率（最大 180s）与可选本地 TTS 接口。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PLUGIN_ROOT = process.env.HAKIMI_PET_STUDIO_ROOT || path.resolve(__dirname, '..');
const DATA_DIR = process.env.HAKIMI_PET_STUDIO_DATA || path.join(os.homedir(), '.gemini', 'antigravity', 'hakimi_pet_studio');

function resolvePetProjectDir() {
  const candidates = [
    process.env.HAKIMI_PET_PROJECT_DIR,
    path.resolve(PLUGIN_ROOT, '..', 'hakimi-pet'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'hakimi-pet'),
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'hakimi-pet'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'prototype'))) {
      return dir;
    }
  }
  return candidates[0] || path.resolve(PLUGIN_ROOT, '..', 'hakimi-pet');
}

const PET_PROJECT_DIR = resolvePetProjectDir();
const PET_PROTOTYPE_DIR = path.join(PET_PROJECT_DIR, 'prototype');
const PET_ASSETS_DIR = path.join(PET_PROJECT_DIR, 'assets');
const PET_MODELS_DIR = path.join(PET_ASSETS_DIR, 'model');
const EXTRA_MODELS_DIR = process.env.HAKIMI_PET_EXTRA_MODELS_DIR || '';
const BRIDGE_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme', 'pet_bridge.json');
const CHAT_INBOX_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme', 'pet_chat_inbox.json');
const RELAY_HEARTBEAT_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme', 'pet_relay_heartbeat.json');
const STUDIO_CONFIG_FILE = path.join(DATA_DIR, 'studio_config.json');
const TTS_TMP_DIR = path.join(DATA_DIR, 'tts_cache');

const STUDIO_APP_URI = 'ui://hakimi-pet-studio/panel.html';
const MAX_WATCH_INTERVAL_SEC = 180;
const MIN_AUTO_WATCH_INTERVAL_SEC = 10;

let cachedExtAppsIife = null;

function ensureDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch {
    // ignore
  }
}

function clampWatchIntervalSec(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < MIN_AUTO_WATCH_INTERVAL_SEC) return MIN_AUTO_WATCH_INTERVAL_SEC;
  if (n > MAX_WATCH_INTERVAL_SEC) return MAX_WATCH_INTERVAL_SEC;
  return n;
}

function readStudioConfig() {
  const defaults = {
    speechMode: 'auto', // 'text' | 'auto' | 'voice' | 'mute'
    ttsUrl: process.env.HAKIMI_TTS_URL || 'http://127.0.0.1:9880',
    ttsVoice: process.env.HAKIMI_TTS_VOICE || '',
    volume: 0.72,
    screenWatchEnabled: true,
    screenWatchMode: 'watch', // 'watch' | 'game' | 'code'
    screenWatchIntervalSec: 0, // 0 = manual/hotkey only, or 10..180
    personaPreset: 'cat', // 'cat' | 'buddy' | 'mentor' | 'custom'
    petName: '小猫',
    userTitle: '主人',
    personaPrompt: '温柔可爱、活泼俏皮的桌面小猫，喜欢贴心陪伴、适度吐槽和鼓励，说话简短自然',
  };
  try {
    if (!fs.existsSync(STUDIO_CONFIG_FILE)) return defaults;
    const raw = JSON.parse(fs.readFileSync(STUDIO_CONFIG_FILE, 'utf8'));
    const merged = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
    merged.screenWatchIntervalSec = clampWatchIntervalSec(merged.screenWatchIntervalSec);
    return merged;
  } catch {
    return defaults;
  }
}

function writeStudioConfig(patch) {
  ensureDir(DATA_DIR);
  const current = readStudioConfig();
  const safePatch = patch && typeof patch === 'object' ? { ...patch } : {};
  if ('screenWatchIntervalSec' in safePatch) {
    safePatch.screenWatchIntervalSec = clampWatchIntervalSec(safePatch.screenWatchIntervalSec);
  }
  if ('petName' in safePatch) {
    safePatch.petName = String(safePatch.petName || '').trim().slice(0, 24) || '小猫';
  }
  if ('userTitle' in safePatch) {
    safePatch.userTitle = String(safePatch.userTitle || '').trim().slice(0, 24);
  }
  if ('personaPrompt' in safePatch) {
    safePatch.personaPrompt = String(safePatch.personaPrompt || '').trim().slice(0, 400);
  }
  const next = { ...current, ...safePatch };
  fs.writeFileSync(STUDIO_CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function readBridgeInfo() {
  try {
    if (!fs.existsSync(BRIDGE_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
    if (!raw || !raw.port || !raw.token) return null;
    return raw;
  } catch {
    return null;
  }
}

function httpRequestJson(urlStr, options = {}) {
  return new Promise((resolve) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch (err) {
      resolve({ ok: false, status: 0, error: err.message || 'invalid-url', json: null, text: '' });
      return;
    }
    const method = options.method || 'GET';
    const timeoutMs = options.timeoutMs || 2500;
    const bodyStr = options.body !== undefined ? JSON.stringify(options.body) : null;
    const headers = { ...(options.headers || {}) };
    if (bodyStr !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(bodyStr, 'utf8');
    }

    const req = http.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port || 80,
        path: urlObj.pathname + urlObj.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            json,
            text,
            buffer: buf,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (err) => {
      resolve({ ok: false, status: 0, error: err.message || String(err), json: null, text: '' });
    });
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

async function callPetBridge(pathname, method = 'GET', body = undefined) {
  const info = readBridgeInfo();
  if (!info) {
    return { ok: false, offline: true, error: 'pet-not-running' };
  }
  const url = `http://127.0.0.1:${info.port}${pathname}`;
  const res = await httpRequestJson(url, {
    method,
    headers: { 'X-Hakimi-Token': info.token },
    body,
    timeoutMs: 3000,
  });
  if (!res.ok) {
    return {
      ok: false,
      offline: res.status === 0,
      status: res.status,
      error: res.json?.error || res.error || `http-${res.status}`,
      data: res.json,
    };
  }
  return { ok: true, offline: false, status: res.status, data: res.json, bridge: info };
}

async function checkTtsOnline(ttsUrl) {
  if (!ttsUrl) return false;
  const base = String(ttsUrl).replace(/\/+$/, '');
  const res = await httpRequestJson(`${base}/health`, { method: 'GET', timeoutMs: 1200 });
  if (res.ok) return true;
  const res2 = await httpRequestJson(`${base}/`, { method: 'GET', timeoutMs: 1000 });
  return res2.status > 0 && res2.status < 500;
}

async function synthesizeTtsWav(text, cfg) {
  ensureDir(TTS_TMP_DIR);
  const base = String(cfg.ttsUrl || 'http://127.0.0.1:9880').replace(/\/+$/, '');
  const outPath = path.join(TTS_TMP_DIR, `pet_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`);

  const body = { text };
  if (cfg.ttsVoice) body.ref_audio_path = cfg.ttsVoice;

  const res = await httpRequestJson(`${base}/tts`, {
    method: 'POST',
    body,
    timeoutMs: 35000,
  });

  if (res.ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 44) {
    return { ok: true, audioPath: outPath };
  }
  if (res.ok && res.json && res.json.output_path && fs.existsSync(res.json.output_path)) {
    return { ok: true, audioPath: res.json.output_path };
  }
  if (res.ok && res.buffer && res.buffer.length > 44 && res.buffer.slice(0, 4).toString('ascii') === 'RIFF') {
    fs.writeFileSync(outPath, res.buffer);
    return { ok: true, audioPath: outPath };
  }
  return { ok: false, error: res.error || res.json?.error || 'tts-failed' };
}

function scanGlbModels() {
  const dirs = [{ dir: PET_MODELS_DIR, source: '默认模型库' }];
  if (EXTRA_MODELS_DIR) {
    dirs.push({ dir: EXTRA_MODELS_DIR, source: '扩展模型库' });
  }
  const models = [];
  const seen = new Set();

  for (const { dir, source } of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || !/\.glb$/i.test(ent.name)) continue;
        const fullPath = path.join(dir, ent.name);
        const key = fullPath.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        let sizeMB = 0;
        try {
          sizeMB = Number((fs.statSync(fullPath).size / (1024 * 1024)).toFixed(2));
        } catch {
          // ignore
        }
        models.push({
          name: ent.name.replace(/\.glb$/i, ''),
          fileName: ent.name,
          path: fullPath,
          source,
          sizeMB,
        });
      }
    } catch {
      // ignore
    }
  }
  return models;
}

async function getFullStatus() {
  const cfg = readStudioConfig();
  const health = await callPetBridge('/healthz', 'GET');
  const ttsOnline = await checkTtsOnline(cfg.ttsUrl);
  const models = scanGlbModels();
  const running = Boolean(health.ok && health.data && health.data.ok);

  return {
    ok: true,
    running,
    pet: running ? health.data : null,
    ttsOnline,
    config: cfg,
    models,
    modelsDir: PET_MODELS_DIR,
    petProjectDir: PET_PROJECT_DIR,
    maxWatchIntervalSec: MAX_WATCH_INTERVAL_SEC,
    hasLsEnv: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
  };
}

async function launchPetProcess() {
  const health = await callPetBridge('/healthz', 'GET');
  if (health.ok && health.data?.ok) {
    await callPetBridge('/api/sync', 'POST', { phase: 'desktop', state: 'idle' });
    return {
      ok: true,
      alreadyRunning: true,
      message: '桌宠已在运行，已帮你召唤到桌面！',
      status: await getFullStatus(),
    };
  }

  const electronBin = process.platform === 'win32'
    ? path.join(PET_PROTOTYPE_DIR, 'node_modules', 'electron', 'dist', 'electron.exe')
    : path.join(PET_PROTOTYPE_DIR, 'node_modules', '.bin', 'electron');

  if (!fs.existsSync(electronBin)) {
    return {
      ok: false,
      error: `找不到 Electron 可执行文件：${electronBin}（请先在 plugins/hakimi-pet/prototype 目录执行 npm install）`,
    };
  }

  try {
    const child = spawn(
      electronBin,
      ['.', '--assets', PET_ASSETS_DIR, '--host-bridge', '--no-demo-host', '--start-desktop'],
      {
        cwd: PET_PROTOTYPE_DIR,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      },
    );
    child.unref();

    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      const check = await callPetBridge('/healthz', 'GET');
      if (check.ok && check.data?.ok) {
        await callPetBridge('/api/sync', 'POST', { phase: 'desktop', state: 'idle' });
        return {
          ok: true,
          launched: true,
          pid: check.data.pid,
          message: '3D 桌宠已启动并出现在桌面右下角啦！',
          status: await getFullStatus(),
        };
      }
    }

    return {
      ok: false,
      error: '已拉起桌宠进程但暂未连上本地桥接，请稍后点刷新或检查 prototype 目录依赖。',
      status: await getFullStatus(),
    };
  } catch (err) {
    return {
      ok: false,
      error: `启动失败：${err.message || String(err)}`,
    };
  }
}

async function performSpeak({ text, mode, tone = 'info', durationMs }) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return { ok: false, error: '台词不能为空哦' };
  }
  const cfg = readStudioConfig();
  const effectiveMode = mode || cfg.speechMode || 'auto';

  if (effectiveMode === 'mute') {
    return { ok: true, muted: true, mode: 'mute', message: '当前为静音模式，未发送气泡或语音。' };
  }

  const health = await callPetBridge('/healthz', 'GET');
  if (!health.ok) {
    return { ok: false, offline: true, error: '桌宠还没启动呢，请先点「启动 / 召唤到桌面」哦！' };
  }
  if (health.data?.phase === 'dock') {
    await callPetBridge('/api/sync', 'POST', { phase: 'desktop' });
  }

  let audioPath = null;
  let finalMode = effectiveMode;
  let fallbackNotice = '';

  if (effectiveMode === 'auto' || effectiveMode === 'voice') {
    const ttsUp = await checkTtsOnline(cfg.ttsUrl);
    if (ttsUp) {
      const synth = await synthesizeTtsWav(cleanText, cfg);
      if (synth.ok) {
        audioPath = synth.audioPath;
      } else if (effectiveMode === 'auto') {
        finalMode = 'text';
        fallbackNotice = '（语音合成失败，已自动降级为纯气泡文字）';
      } else {
        return { ok: false, error: `语音合成失败：${synth.error}` };
      }
    } else if (effectiveMode === 'auto') {
      finalMode = 'text';
      fallbackNotice = '（本地 TTS 服务未开启，已自动降级为纯气泡文字）';
    } else {
      return { ok: false, error: '本地 TTS 服务未启动，无法使用「仅语音」模式。' };
    }
  }

  const payload = {
    text: cleanText,
    mode: finalMode === 'auto' ? 'both' : finalMode,
    tone,
    volume: cfg.volume,
  };
  if (audioPath) payload.audioPath = audioPath;
  if (typeof durationMs === 'number' && durationMs > 0) payload.durationMs = durationMs;

  const res = await callPetBridge('/api/speak', 'POST', payload);
  if (!res.ok) {
    return { ok: false, error: res.error || '发送说话指令失败' };
  }
  return {
    ok: true,
    mode: finalMode,
    usedVoice: Boolean(audioPath),
    message: `已让桌宠说出啦${fallbackNotice}`,
    result: res.data,
  };
}

function getExtAppsInlineIife() {
  if (cachedExtAppsIife) return cachedExtAppsIife;
  const bundlePath = require.resolve('@modelcontextprotocol/ext-apps/app-with-deps');
  const rawCode = fs.readFileSync(bundlePath, 'utf8');
  const exportMatch = rawCode.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
  if (!exportMatch) {
    throw new Error('Unexpected @modelcontextprotocol/ext-apps/app-with-deps export footer');
  }
  const mappings = exportMatch[1].split(',').map((item) => {
    const parts = item.trim().split(/\s+as\s+/);
    return parts.length === 2
      ? `${JSON.stringify(parts[1].trim())}:${parts[0].trim()}`
      : `${JSON.stringify(parts[0].trim())}:${parts[0].trim()}`;
  });
  const body = rawCode.slice(0, exportMatch.index).replace(/<\/script/gi, '<\\/script');
  cachedExtAppsIife = `(function(){${body}\nglobalThis.__MCP_EXT_APPS__={${mappings.join(',')}};})();`;
  return cachedExtAppsIife;
}

function buildPanelHtml() {
  const htmlPath = path.join(PLUGIN_ROOT, 'public', 'panel.html');
  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const iife = getExtAppsInlineIife();
  const injection = `<script>${iife}</script>\n`;
  if (rawHtml.includes('<!--__MCP_EXT_APPS__-->')) {
    return rawHtml.replace('<!--__MCP_EXT_APPS__-->', () => injection);
  }
  return rawHtml.replace('</head>', () => `${injection}</head>`);
}

function loadLogoDataUri() {
  try {
    const svgPath = path.join(PLUGIN_ROOT, 'assets', 'logo.svg');
    if (fs.existsSync(svgPath)) {
      const b64 = fs.readFileSync(svgPath).toString('base64');
      return [{ src: `data:image/svg+xml;base64,${b64}`, mimeType: 'image/svg+xml' }];
    }
  } catch {
    // ignore
  }
  return undefined;
}

function createStudioServer() {
  const icons = loadLogoDataUri();
  const server = new McpServer({
    name: 'hakimi-pet-studio',
    version: '0.2.0',
    ...(icons ? { icons } : {}),
  });

  const uiResourceMeta = {
    ui: {
      prefersBorder: false,
      csp: {
        connectDomains: [],
        resourceDomains: [],
      },
    },
  };

  server.registerResource(
    'hakimi-pet-studio-ui',
    STUDIO_APP_URI,
    {
      title: '3D桌宠陪伴控制台',
      description: '3D 骨骼桌宠控制面板：一键启动/召唤/隐藏、自定义人设与称呼、自定义陪看截屏频率（上限180秒）、实时换装 (.glb) 与气泡/语音输出。',
      mimeType: 'text/html;profile=mcp-app',
      _meta: uiResourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: STUDIO_APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: buildPanelHtml(),
          _meta: uiResourceMeta,
        },
      ],
    }),
  );

  server.registerTool(
    'open_hakimi_pet_studio',
    {
      title: '3D桌宠陪伴控制台',
      description: '打开「3D桌宠陪伴控制台」面板，用于启动/召唤/隐藏3D桌宠、自定义人设与称呼、调整陪看陪玩截屏频率（上限180秒）、实时换装(.glb)与发送台词。',
      inputSchema: z.object({}),
      _meta: {
        ui: {
          resourceUri: STUDIO_APP_URI,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: '3D桌宠控制台' },
            { type: 'aux_pane', title: '3D桌宠控制台' },
          ],
        },
      },
    },
    async () => {
      const st = await getFullStatus();
      return {
        content: [
          {
            type: 'text',
            text: `已打开「3D桌宠陪伴控制台」（桌宠状态：${st.running ? `运行中 / ${st.pet?.phase}` : '未启动'}，当前角色：${st.config.petName}，称呼：${st.config.userTitle || '不指定'}，说话模式：${st.config.speechMode}，陪看频率：${st.config.screenWatchIntervalSec > 0 ? `每 ${st.config.screenWatchIntervalSec} 秒` : '仅手动'}）。`,
          },
        ],
        structuredContent: st,
      };
    },
  );

  server.registerTool(
    'pet_say',
    {
      title: '让3D桌宠说话',
      description: '让桌面上的3D桌宠弹气泡文字和/或播放语音说话（自动遵循控制台设定的输出模式，未连上语音服务时自动降级纯气泡）。',
      inputSchema: z.object({
        text: z.string().describe('要让3D桌宠说出的台词'),
        mode: z.enum(['auto', 'text', 'voice', 'mute']).optional().describe('可选覆盖模式：auto/text/voice/mute'),
        state: z.enum(['idle', 'think', 'type', 'done']).optional().describe('可选同时切换动作姿态'),
      }),
      _meta: {
        ui: { visibility: ['model', 'app'] },
      },
    },
    async ({ text, mode, state }) => {
      if (state) {
        await callPetBridge('/api/sync', 'POST', { phase: 'desktop', state });
      }
      const res = await performSpeak({ text, mode });
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'pet_studio_status',
    {
      title: 'Get Pet Studio Status',
      description: 'Internal app-only status query.',
      inputSchema: z.object({}),
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      const st = await getFullStatus();
      return { content: [{ type: 'text', text: JSON.stringify(st) }], structuredContent: st };
    },
  );

  server.registerTool(
    'pet_studio_launch',
    {
      title: 'Launch or Summon 3D Pet',
      description: 'Internal app-only tool to launch Electron 3D pet or summon it to desktop.',
      inputSchema: z.object({}),
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      const res = await launchPetProcess();
      return { content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res };
    },
  );

  server.registerTool(
    'pet_studio_control',
    {
      title: 'Control 3D Pet',
      description: 'Internal app-only tool to control pet phase, state, size, sound, speech mode, persona, companion settings, and model outfit.',
      inputSchema: z.object({
        action: z.enum([
          'summon',
          'hide',
          'stop',
          'set_state',
          'set_size',
          'set_sound',
          'set_speech_mode',
          'set_model',
          'open_models_folder',
          'set_companion_config',
          'screen_watch_now',
        ]),
        value: z.union([z.string(), z.number(), z.boolean()]).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ action, value }) => {
      let res = { ok: true };
      if (action === 'summon') {
        res = await callPetBridge('/api/sync', 'POST', { phase: 'desktop' });
      } else if (action === 'hide') {
        res = await callPetBridge('/api/sync', 'POST', { phase: 'dock' });
      } else if (action === 'stop') {
        const info = readBridgeInfo();
        if (info && info.pid) {
          try {
            process.kill(info.pid);
            res = { ok: true, message: '已关闭 3D 桌宠进程' };
          } catch (err) {
            res = { ok: false, error: err.message || String(err) };
          }
        } else {
          res = { ok: true, message: '桌宠当前未运行' };
        }
      } else if (action === 'set_state') {
        res = await callPetBridge('/api/sync', 'POST', { phase: 'desktop', state: String(value || 'idle') });
      } else if (action === 'set_size') {
        res = await callPetBridge('/api/config', 'POST', { petSize: Number(value || 100) });
      } else if (action === 'set_sound') {
        res = await callPetBridge('/api/config', 'POST', { soundEnabled: Boolean(value) });
      } else if (action === 'set_speech_mode') {
        const m = String(value || 'auto');
        const nextCfg = writeStudioConfig({ speechMode: m });
        res = { ok: true, config: nextCfg };
      } else if (action === 'set_model') {
        res = await callPetBridge('/api/model', 'POST', { modelPath: String(value || '') });
      } else if (action === 'open_models_folder') {
        ensureDir(PET_MODELS_DIR);
        const opener = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
        const child = spawn(opener, [PET_MODELS_DIR], { detached: true, stdio: 'ignore' });
        child.unref();
        res = { ok: true, message: `已打开模型目录：${PET_MODELS_DIR}` };
      } else if (action === 'set_companion_config') {
        try {
          const patch = typeof value === 'string' ? JSON.parse(value) : {};
          const nextCfg = writeStudioConfig(patch);
          res = { ok: true, config: nextCfg };
        } catch (err) {
          res = { ok: false, error: err.message || 'invalid-config' };
        }
      } else if (action === 'screen_watch_now') {
        const cfg = readStudioConfig();
        const style = typeof value === 'string' && value ? value : (cfg.screenWatchMode || 'watch');
        res = await callPetBridge('/api/screen-watch', 'POST', { style });
      }

      const status = await getFullStatus();
      const out = { ...res, status };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    },
  );

  server.registerTool(
    'pet_studio_speak',
    {
      title: 'Speak on 3D Pet',
      description: 'Internal app-only tool to make the 3D pet speak.',
      inputSchema: z.object({
        text: z.string(),
        mode: z.enum(['auto', 'text', 'voice', 'mute']).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ text, mode }) => {
      const res = await performSpeak({ text, mode });
      return { content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res };
    },
  );

  server.registerTool(
    'pet_studio_poll_inbox',
    {
      title: 'Poll Desktop Pet Chat Inbox',
      description: 'Internal app-only tool to record relay heartbeat and drain messages typed in the desktop pet chat box.',
      inputSchema: z.object({}),
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      try {
        ensureDir(path.dirname(RELAY_HEARTBEAT_FILE));
        fs.writeFileSync(RELAY_HEARTBEAT_FILE, JSON.stringify({ ts: Date.now() }), 'utf8');
      } catch {
        // ignore
      }
      let messages = [];
      try {
        if (fs.existsSync(CHAT_INBOX_FILE)) {
          const raw = fs.readFileSync(CHAT_INBOX_FILE, 'utf8');
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            messages = parsed;
            fs.writeFileSync(CHAT_INBOX_FILE, '[]', 'utf8');
          }
        }
      } catch {
        messages = [];
      }
      const res = { ok: true, messages };
      return { content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res };
    },
  );

  if (icons) {
    server.setToolRequestHandlers();
    const origListTools = server.server._requestHandlers.get('tools/list');
    if (typeof origListTools === 'function') {
      server.server._requestHandlers.set('tools/list', async (req, extra) => {
        const out = await origListTools(req, extra);
        if (out && Array.isArray(out.tools)) {
          for (const t of out.tools) {
            if (t && t.name === 'open_hakimi_pet_studio') {
              t.icons = icons;
            }
          }
        }
        return out;
      });
    }
  }

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const server = createStudioServer();
  await server.connect(new StdioServerTransport());
}
