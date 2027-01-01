'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
if (!process.versions.electron) {
  console.error('hakimi-pet prototype main.js must be launched with Electron (e.g. `npx electron .`).');
  process.exit(1);
}
const { app, BrowserWindow, Menu, ipcMain, screen, desktopCapturer, globalShortcut } = require('electron');
const { PetRuntimeCoordinator } = require('./src/pet-runtime');
const { LocalIpcServer, LocalIpcClient } = require('./src/ipc-transport');
const { HostLifecycleGuard } = require('./src/host-lifecycle');
const { HostHttpBridge } = require('./src/host-bridge');
const {
  MESSAGE_TYPES,
  createHostSyncMessage,
  createHostCommandAckMessage,
} = require('./src/protocol');
const { formatLocalDateKey, isAllowedLocalPulseUrl } = require('./src/quota-hover');

function parseCliArgs(argv) {
  const args = {
    pipe: process.env.HAKIMI_PET_PIPE || null,
    token: process.env.HAKIMI_PET_TOKEN || null,
    hostPid: process.env.HAKIMI_HOST_PID ? Number(process.env.HAKIMI_HOST_PID) : null,
    assets: process.env.HAKIMI_PET_ASSETS || null,
    pulseUrl: process.env.HAKIMI_PULSE_URL || null,
    renderMode: 'four-state-3d',
    hostBridge: process.env.HAKIMI_HOST_BRIDGE === '1',
    noDemoHost: process.env.HAKIMI_NO_DEMO_HOST === '1',
    bridgeFile: process.env.HAKIMI_BRIDGE_FILE || null,
    idleActivityDelayMs: process.env.HAKIMI_IDLE_ACTIVITY_DELAY_MS
      ? Number(process.env.HAKIMI_IDLE_ACTIVITY_DELAY_MS)
      : null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--pipe' && argv[i + 1]) {
      args.pipe = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--token' && argv[i + 1]) {
      args.token = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--host-pid' && argv[i + 1]) {
      args.hostPid = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--assets' && argv[i + 1]) {
      args.assets = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--pulse-url' && argv[i + 1]) {
      args.pulseUrl = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--host-bridge') {
      args.hostBridge = true;
    } else if (argv[i] === '--no-demo-host') {
      args.noDemoHost = true;
    } else if (argv[i] === '--start-desktop') {
      args.startDesktop = true;
    } else if (argv[i] === '--bridge-file' && argv[i + 1]) {
      args.bridgeFile = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--idle-activity-delay-ms' && argv[i + 1]) {
      args.idleActivityDelayMs = Number(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

const cli = parseCliArgs(process.argv);
const isSidecarMode = Boolean(cli.pipe && cli.token);

// Enforce single prototype application instance to guarantee at most one pet window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let hostWindow = null;
let chatWindow = null;
let chatManualMode = null; // null (auto) | 'show' | 'hide'
let antigravityMinimized = false;
let minimizeWatcher = null;
let coordinator = null;
let localServer = null;
let localClient = null;
let hostBridge = null;
let lifecycleGuard = null;
let pulseRefreshTimer = null;
let hostSeq = 0;
let demoNewChatCount = 0;
let isShuttingDown = false;

function buildDemoQuotaSample(kind = 'normal') {
  const today = formatLocalDateKey(Date.now());
  const yesterday = formatLocalDateKey(Date.now() - 86400000);
  if (kind === 'zero') {
    return {
      quota: {
        activePool: {
          key: 'gemini',
          window5h: { remainingPct: 100 },
          windowWeekly: { remainingPct: 96 },
        },
      },
      trend7d: {
        days: [
          { date: yesterday, total: 18400 },
          { date: today, total: 0 },
        ],
      },
    };
  }
  if (kind === 'weekly-only') {
    return {
      quota: {
        activePool: {
          key: 'gemini',
          window5h: null,
          windowWeekly: { remainingPct: 88 },
        },
      },
      trend7d: {
        days: [{ date: yesterday, total: 12000 }],
      },
    };
  }
  if (kind === 'empty') {
    return null;
  }
  return {
    quota: {
      activePool: {
        key: 'gemini',
        window5h: { remainingPct: 78 },
        windowWeekly: { remainingPct: 91 },
      },
    },
    trend7d: {
      days: [
        { date: yesterday, total: 31200 },
        { date: today, total: 42500 },
      ],
    },
  };
}

function getDisplayWorkAreaForPoint(point) {
  const display = point
    ? screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) })
    : screen.getPrimaryDisplay();
  return display ? display.workArea : null;
}

function createPetBrowserWindow(winOpts) {
  const win = new BrowserWindow({
    x: winOpts.x,
    y: winOpts.y,
    width: winOpts.width,
    height: winOpts.height,
    frame: false,
    thickFrame: false,
    autoHideMenuBar: true,
    transparent: true,
    backgroundMaterial: 'none',
    resizable: false,
    minimizable: false,
    maximizable: false,
    movable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    focusable: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-pet.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.setTitle('');
  win.setMenuBarVisibility(false);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, 'renderer', 'pet.html'));

  win.on('blur', () => {
    if (coordinator && !isShuttingDown) {
      coordinator.handlePetBlur();
    }
  });

  win.webContents.on('did-finish-load', () => {
    if (coordinator && !win.isDestroyed()) {
      win.webContents.send('pet:snapshot', coordinator.getSnapshot());
    }
  });

  return win;
}

function createDemoHostWindow() {
  const primary = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    x: primary.x + 80,
    y: primary.y + 80,
    width: 640,
    height: 560,
    title: 'Hakimi Pet Prototype Host Harness',
    webPreferences: {
      preload: path.join(__dirname, 'preload-host.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(path.join(__dirname, 'renderer', 'host.html'));
  const notifyBoundsChanged = () => {
    if (!win.isDestroyed()) {
      win.webContents.send('host:bounds-changed', win.getContentBounds());
    }
  };
  win.on('move', notifyBoundsChanged);
  win.on('resize', notifyBoundsChanged);
  win.on('closed', () => {
    hostWindow = null;
    shutdownAll('host-window-closed');
  });

  return win;
}

const CHAT_INBOX_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme', 'pet_chat_inbox.json');
const RELAY_HEARTBEAT_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme', 'pet_relay_heartbeat.json');
const SCREEN_LATEST_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme', 'pet_screen_latest.jpg');
const CHAT_BOX_WIDTH = 276;
const CHAT_BOX_HEIGHT = 52;

function isRelayOnline() {
  try {
    if (!fs.existsSync(RELAY_HEARTBEAT_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(RELAY_HEARTBEAT_FILE, 'utf8'));
    return Boolean(raw && typeof raw.ts === 'number' && (Date.now() - raw.ts) < 6000);
  } catch (_err) {
    return false;
  }
}

function enqueueDesktopChatMessage(text, extra = {}) {
  const dir = path.dirname(CHAT_INBOX_FILE);
  fs.mkdirSync(dir, { recursive: true });
  let list = [];
  try {
    if (fs.existsSync(CHAT_INBOX_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CHAT_INBOX_FILE, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch (_err) {
    list = [];
  }
  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: extra.type || 'chat',
    text: text || '',
    ...extra,
    ts: Date.now(),
  };
  list.push(entry);
  const tmp = `${CHAT_INBOX_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmp, CHAT_INBOX_FILE);
  return entry;
}

async function captureAndTriggerScreenWatch(options = {}) {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 720 },
    });
    if (!sources || sources.length === 0) {
      return { ok: false, error: 'no-screen-source' };
    }
    const jpegBuf = sources[0].thumbnail.toJPEG(78);
    fs.mkdirSync(path.dirname(SCREEN_LATEST_FILE), { recursive: true });
    const tmp = `${SCREEN_LATEST_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, jpegBuf);
    fs.renameSync(tmp, SCREEN_LATEST_FILE);

    const style = typeof options.style === 'string' && options.style ? options.style : 'watch';
    const note = typeof options.note === 'string' ? options.note.trim() : '';
    enqueueDesktopChatMessage(note, {
      type: 'screen_watch',
      style,
      imagePath: SCREEN_LATEST_FILE,
    });

    if (coordinator) {
      const relayUp = isRelayOnline();
      if (relayUp) {
        coordinator.applyHostMessage({
          type: MESSAGE_TYPES.HOST_SYNC,
          phase: 'desktop',
          state: 'think',
          seq: Date.now(),
          ts: Date.now(),
        }, 'screen-watch');
        scheduleThinkFallback(25000);
        setTimeout(() => {
          if (!coordinator) return;
          coordinator.speak({
            text: '凑近看看你在看什么好东西~',
            mode: 'text',
            tone: 'think',
            durationMs: 4500,
          });
        }, 120);
      } else {
        coordinator.applyHostMessage({
          type: MESSAGE_TYPES.HOST_SYNC,
          phase: 'desktop',
          state: 'idle',
          seq: Date.now(),
          ts: Date.now(),
        }, 'screen-watch');
        setTimeout(() => {
          if (!coordinator) return;
          coordinator.speak({
            text: '还没绑定对话窗口哦！请在目标对话的右侧边栏打开「3D桌宠控制台」，小圆点变绿就能陪看啦~',
            mode: 'text',
            tone: 'info',
            durationMs: 6500,
          });
        }, 120);
      }
    }
    return { ok: true, imagePath: SCREEN_LATEST_FILE, bytes: jpegBuf.length, style };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

let thinkFallbackTimer = null;
function scheduleThinkFallback(timeoutMs = 25000) {
  if (thinkFallbackTimer) {
    clearTimeout(thinkFallbackTimer);
    thinkFallbackTimer = null;
  }
  thinkFallbackTimer = setTimeout(() => {
    thinkFallbackTimer = null;
    if (!coordinator) return;
    coordinator.applyHostMessage({
      type: MESSAGE_TYPES.HOST_SYNC,
      phase: 'desktop',
      state: 'idle',
      seq: Date.now(),
      ts: Date.now(),
    }, 'think-fallback');
  }, timeoutMs);
}

let chatWindowReady = false;
const pendingStripHwnds = new Set();

function getWindowHwndString(win) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return null;
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || buf.length < 4) return null;
    const val = buf.length >= 8 ? buf.readBigInt64LE(0) : BigInt(buf.readInt32LE(0));
    return val > 0n ? val.toString() : null;
  } catch (_err) {
    return null;
  }
}

function stripNativeWindowFrame(win) {
  const hwndStr = getWindowHwndString(win);
  if (!hwndStr) return;
  pendingStripHwnds.add(hwndStr);
  if (minimizeWatcher && minimizeWatcher.stdin && !minimizeWatcher.stdin.destroyed) {
    try {
      minimizeWatcher.stdin.write(`STRIP:${hwndStr}\n`);
    } catch (_err) {
      // ignore
    }
  }
}

function ensureChatWindow(initialPos) {
  if (chatWindow && !chatWindow.isDestroyed()) return chatWindow;
  chatWindowReady = false;
  chatWindow = new BrowserWindow({
    x: initialPos ? initialPos.x : 0,
    y: initialPos ? initialPos.y : 0,
    width: CHAT_BOX_WIDTH,
    height: CHAT_BOX_HEIGHT,
    frame: false,
    thickFrame: false,
    autoHideMenuBar: true,
    transparent: true,
    backgroundMaterial: 'none',
    resizable: false,
    minimizable: false,
    maximizable: false,
    movable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    focusable: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-chat.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  chatWindow.setTitle('');
  chatWindow.setMenuBarVisibility(false);
  chatWindow.setAlwaysOnTop(true, 'screen-saver');
  chatWindow.loadFile(path.join(__dirname, 'renderer', 'chat-box.html'));
  chatWindow.webContents.once('did-finish-load', () => {
    chatWindowReady = true;
    positionAndSyncChatWindow();
  });
  chatWindow.on('closed', () => {
    chatWindow = null;
    chatWindowReady = false;
  });
  return chatWindow;
}

function positionAndSyncChatWindow() {
  if (isShuttingDown || !coordinator) return;
  const snap = coordinator.getSnapshot();
  const petWin = coordinator.getPetWindow();
  const isDesktop = Boolean(snap && snap.phase === 'desktop' && petWin && !petWin.isDestroyed());
  const shouldShow = isDesktop && (
    chatManualMode === 'show' || (chatManualMode !== 'hide' && antigravityMinimized)
  );

  if (!shouldShow) {
    if (chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible()) {
      chatWindow.hide();
    }
    return;
  }

  const petBounds = petWin.getBounds();
  const workArea = getDisplayWorkAreaForPoint({
    x: petBounds.x + petBounds.width / 2,
    y: petBounds.y + petBounds.height / 2,
  }) || screen.getPrimaryDisplay().workArea;

  let x = Math.round(petBounds.x + (petBounds.width - CHAT_BOX_WIDTH) / 2);
  x = Math.max(workArea.x + 8, Math.min(workArea.x + workArea.width - CHAT_BOX_WIDTH - 8, x));
  let y = Math.round(petBounds.y + petBounds.height - 6);
  if (y + CHAT_BOX_HEIGHT > workArea.y + workArea.height - 4) {
    y = Math.max(workArea.y + 8, Math.round(petBounds.y - CHAT_BOX_HEIGHT - 4));
  }

  const cw = ensureChatWindow({ x, y });
  const prev = cw.getBounds();
  if (Math.abs(prev.x - x) > 1 || Math.abs(prev.y - y) > 1) {
    cw.setPosition(x, y);
  }
  if (chatWindowReady) {
    if (!cw.isVisible()) {
      cw.showInactive();
    }
    cw.webContents.send('chat:relay-status', { relayOnline: isRelayOnline() });
  }
}

function startAntigravityMinimizeWatcher() {
  if (process.platform !== 'win32' || minimizeWatcher) return;
  const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class AgyWinHelper {
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$last = ""
while ($true) {
  $procs = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  $state = "VISIBLE"
  if ($procs -and ($procs | Measure-Object).Count -gt 0) {
    $allMin = $true
    foreach ($p in $procs) {
      if (-not [AgyWinHelper]::IsIconic($p.MainWindowHandle)) { $allMin = $false; break }
    }
    if ($allMin) { $state = "MINIMIZED" }
  }
  if ($state -ne $last) {
    [Console]::Out.WriteLine($state)
    [Console]::Out.Flush()
    $last = $state
  }
  Start-Sleep -Milliseconds 700
}
`.trim();

  try {
    minimizeWatcher = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    let buf = '';
    minimizeWatcher.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line === 'MINIMIZED') {
          antigravityMinimized = true;
          chatManualMode = null;
          positionAndSyncChatWindow();
        } else if (line === 'VISIBLE') {
          antigravityMinimized = false;
          positionAndSyncChatWindow();
        }
      }
    });
    minimizeWatcher.on('exit', () => {
      minimizeWatcher = null;
    });
  } catch (_err) {
    minimizeWatcher = null;
  }
}

async function shutdownAll(reason) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  try { globalShortcut.unregisterAll(); } catch (_err) {}
  if (minimizeWatcher) {
    try { minimizeWatcher.kill(); } catch (_err) {}
    minimizeWatcher = null;
  }
  if (chatWindow && !chatWindow.isDestroyed()) {
    chatWindow.destroy();
    chatWindow = null;
  }
  if (pulseRefreshTimer) {
    clearInterval(pulseRefreshTimer);
    pulseRefreshTimer = null;
  }
  if (lifecycleGuard) {
    lifecycleGuard.stop();
  }
  if (localClient) {
    localClient.close();
  }
  if (localServer) {
    await localServer.shutdown(reason);
  }
  if (hostBridge) {
    await hostBridge.stop();
    hostBridge = null;
  }
  if (coordinator) {
    coordinator.dispose(reason);
  }
  if (hostWindow && !hostWindow.isDestroyed()) {
    hostWindow.destroy();
  }
  app.quit();
}

function popupNativeContextMenu() {
  if (!coordinator) {
    return;
  }
  const win = coordinator.getPetWindow();
  if (!win || win.isDestroyed()) {
    return;
  }
  const items = coordinator.getContextMenuItems();
  const chatVisible = Boolean(chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible());
  const chatMenuItems = [
    {
      label: chatVisible ? '隐藏桌面聊天框' : '打开桌面聊天框',
      click: () => {
        chatManualMode = chatVisible ? 'hide' : 'show';
        positionAndSyncChatWindow();
        if (!chatVisible && chatWindow && !chatWindow.isDestroyed()) {
          chatWindow.focus();
          chatWindow.webContents.send('chat:focus-input');
        }
      },
    },
    {
      label: '👀 看一眼我屏幕 (Alt+Shift+C)',
      click: () => {
        void captureAndTriggerScreenWatch({ style: 'watch' });
      },
    },
    { type: 'separator' },
  ];
  const template = [...chatMenuItems, ...items.map((item) => {
    if (item.type === 'separator') {
      return { type: 'separator' };
    }
    if (item.type === 'checkbox') {
      return {
        label: item.label,
        type: 'checkbox',
        checked: Boolean(item.checked),
        click: (menuItem) => {
          coordinator.setSoundEnabled(Boolean(menuItem.checked));
        },
      };
    }
    if (item.sizes) {
      return { label: item.label, submenu: item.sizes.map((percent) => ({
        label: `${percent}%`, type: 'radio', checked: percent === item.value,
        click: () => coordinator.setPetSize(percent),
      })) };
    }
    return {
      label: item.label,
      enabled: item.enabled !== false,
      click: () => {
        void coordinator.executeAction(item.id);
      },
    };
  })];
  const menu = Menu.buildFromTemplate(template);
  menu.popup({
    window: win,
    callback: () => {
      if (coordinator && !isShuttingDown) {
        coordinator.setMenuOpen(false);
      }
    },
  });
}

function registerIpcHandlers() {
  ipcMain.on('pet:hover-hit', (_event, isOpaque) => {
    if (coordinator) {
      coordinator.handlePetHoverHit(Boolean(isOpaque));
    }
  });

  ipcMain.on('pet:pointer-down', (_event, payload) => {
    if (!coordinator) {
      return;
    }
    const pt = screen.getCursorScreenPoint();
    coordinator.handlePetPress(pt, payload ? payload.gestureId : null);
  });

  ipcMain.on('pet:pointer-move', (_event, payload) => {
    if (!coordinator) {
      return;
    }
    const pt = screen.getCursorScreenPoint();
    coordinator.handlePointerMove(pt, payload ? payload.gestureId : null);
  });

  ipcMain.on('pet:pointer-up', (_event, payload) => {
    if (!coordinator) {
      return;
    }
    const pt = screen.getCursorScreenPoint();
    coordinator.handlePointerRelease(pt, payload ? payload.gestureId : null);
  });

  ipcMain.on('pet:cancel', (_event, reason) => {
    if (coordinator) {
      coordinator.handleCancel(typeof reason === 'string' ? reason : 'pet-cancel');
    }
  });

  ipcMain.on('pet:open-context-menu', () => {
    popupNativeContextMenu();
  });

  ipcMain.handle('pet:execute-action', async (_event, actionId) => {
    if (!coordinator) {
      return null;
    }
    return coordinator.executeAction(actionId);
  });

  ipcMain.handle('pet:get-glb-model', () => {
    return coordinator ? coordinator.getGlbModelBase64() : null;
  });

  ipcMain.handle('chat:send', (_event, rawText) => {
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) return { ok: false, error: 'empty' };
    try {
      const relayUp = isRelayOnline();
      if (!relayUp) {
        if (coordinator) {
          coordinator.applyHostMessage({
            type: MESSAGE_TYPES.HOST_SYNC,
            phase: 'desktop',
            state: 'idle',
            seq: Date.now(),
            ts: Date.now(),
          }, 'chat-box-offline');
          setTimeout(() => {
            if (!coordinator) return;
            coordinator.speak({
              text: '还没绑定对话窗口哦！请在你想聊天的反重力对话右侧边栏打开「3D桌宠控制台」，小圆点变绿就能直接聊啦~',
              mode: 'text',
              tone: 'info',
              durationMs: 6500,
            });
          }, 120);
        }
        return { ok: false, error: 'relay-offline' };
      }
      enqueueDesktopChatMessage(text);
      if (coordinator) {
        coordinator.applyHostMessage({
          type: MESSAGE_TYPES.HOST_SYNC,
          phase: 'desktop',
          state: 'think',
          seq: Date.now(),
          ts: Date.now(),
        }, 'chat-box');
        scheduleThinkFallback(25000);
        setTimeout(() => {
          if (!coordinator) return;
          coordinator.speak({
            text: '收到啦，正在想怎么回复你~',
            mode: 'text',
            tone: 'think',
            durationMs: 5000,
          });
        }, 120);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });

  ipcMain.on('chat:hide', () => {
    chatManualMode = 'hide';
    positionAndSyncChatWindow();
  });

  ipcMain.on('host:dock-rect', (_event, dockRect) => {
    if (!coordinator || !dockRect) {
      return;
    }
    let resolvedRect = dockRect;
    if (dockRect.relativeToContent && hostWindow && !hostWindow.isDestroyed()) {
      const content = hostWindow.getContentBounds();
      resolvedRect = {
        x: Math.round(content.x + dockRect.x),
        y: Math.round(content.y + dockRect.y),
        width: Math.round(dockRect.width),
        height: Math.round(dockRect.height),
      };
    }
    hostSeq += 1;
    const msg = createHostSyncMessage({
      phase: undefined,
      state: undefined,
      dockRect: resolvedRect,
      seq: hostSeq,
    });
    if (localServer) {
      localServer.send(msg);
    } else {
      coordinator.applyHostMessage(msg, 'host');
    }
  });

  ipcMain.on('host:sync', (_event, raw) => {
    if (!coordinator) {
      return;
    }
    const payload = { ...raw };
    if (payload.seq === undefined) {
      hostSeq += 1;
      payload.seq = hostSeq;
    }
    if (localServer) {
      localServer.send(payload);
    } else {
      coordinator.applyHostMessage(payload, 'host');
    }
  });

  ipcMain.on('host:quota-sample', (_event, sampleKind) => {
    if (!coordinator) {
      return;
    }
    hostSeq += 1;
    const msg = createHostSyncMessage({
      phase: undefined,
      state: undefined,
      quotaPayload: buildDemoQuotaSample(sampleKind),
      seq: hostSeq,
    });
    if (localServer) {
      localServer.send(msg);
    } else {
      coordinator.applyHostMessage(msg, 'host');
    }
  });

  ipcMain.handle('host:execute-action', async (_event, actionId) => {
    if (!coordinator) {
      return null;
    }
    return coordinator.executeAction(actionId);
  });

  ipcMain.on('host:press', (_event, payload) => {
    if (!coordinator) {
      return;
    }
    const pt = payload && payload.pointer ? payload.pointer : screen.getCursorScreenPoint();
    coordinator.handleHostPress(pt, payload ? payload.gestureId : null);
  });

  ipcMain.on('host:release', (_event, payload) => {
    if (!coordinator) {
      return;
    }
    const pt = payload && payload.pointer ? payload.pointer : screen.getCursorScreenPoint();
    coordinator.handlePointerRelease(pt, payload ? payload.gestureId : null);
  });

  ipcMain.on('host:cancel', (_event, reason) => {
    if (!coordinator) {
      return;
    }
    hostSeq += 1;
    const msg = {
      type: MESSAGE_TYPES.HOST_CANCEL,
      cancel: true,
      reason: typeof reason === 'string' ? reason : 'host-ui-cancel',
      seq: hostSeq,
      ts: Date.now(),
    };
    if (localServer) {
      localServer.send(msg);
    } else {
      coordinator.applyHostMessage(msg, 'host');
    }
  });

  ipcMain.on('host:shutdown-demo', () => {
    shutdownAll('host-ui-shutdown');
  });

  ipcMain.handle('host:get-snapshot', () => {
    return coordinator ? coordinator.getSnapshot() : null;
  });
}

function detectLocalPulseMetricsUrl() {
  try {
    const portFile = path.join(
      os.homedir(),
      '.gemini',
      'config',
      'plugins',
      'gemini-pulse',
      'sidecars',
      'pulse',
      'port.txt',
    );
    if (!fs.existsSync(portFile)) return null;
    const raw = fs.readFileSync(portFile, 'utf8').trim();
    if (!/^\d{1,5}$/.test(raw)) return null;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return `http://127.0.0.1:${port}/api/metrics`;
  } catch (_err) {
    return null;
  }
}

async function boot() {
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const initialPulseCandidate = cli.pulseUrl || detectLocalPulseMetricsUrl();
  const safePulseUrl = isAllowedLocalPulseUrl(initialPulseCandidate) ? initialPulseCandidate : null;

  coordinator = new PetRuntimeCoordinator({
    workArea: primaryWorkArea,
    assetsDir: cli.assets,
    pulseUrl: safePulseUrl,
    renderMode: cli.renderMode,
    idleActivityDelayMs: cli.idleActivityDelayMs,
    createPetWindow: createPetBrowserWindow,
    getCursorScreenPoint: () => screen.getCursorScreenPoint(),
    getDisplayWorkArea: getDisplayWorkAreaForPoint,
    isHostConnected: () =>
      Boolean((localClient && localClient.handshakeComplete) || (hostBridge && hostBridge.hasConnectedHost())),
    emitToPetRenderer: (snapshot) => {
      const win = coordinator ? coordinator.getPetWindow() : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send('pet:snapshot', snapshot);
      }
      positionAndSyncChatWindow();
    },
    emitAudioCommand: (audioPayload) => {
      const win = coordinator ? coordinator.getPetWindow() : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send('pet:play-audio', audioPayload);
      }
    },
    emitGazeUpdate: (gazePayload) => {
      const win = coordinator ? coordinator.getPetWindow() : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send('pet:gaze', gazePayload);
      }
    },
    emitToHost: (eventMsg) => {
      if (hostBridge) {
        hostBridge.sendPetEvent(eventMsg);
      }
      if (localClient) {
        localClient.send(eventMsg);
      }
      if (hostWindow && !hostWindow.isDestroyed()) {
        hostWindow.webContents.send('host:pet-event', eventMsg);
      }
    },
  });

  registerIpcHandlers();
  startAntigravityMinimizeWatcher();
  if (coordinator) {
    coordinator.captureScreenWatch = (opts) => captureAndTriggerScreenWatch(opts);
  }
  try {
    globalShortcut.register('Alt+Shift+C', () => {
      void captureAndTriggerScreenWatch({ style: 'watch' });
    });
  } catch (_err) {
    // ignore shortcut conflict
  }

  const refreshPulseNow = (force) => {
    if (!coordinator || isShuttingDown) return;
    if (!cli.pulseUrl) {
      const latestUrl = detectLocalPulseMetricsUrl();
      if (latestUrl && isAllowedLocalPulseUrl(latestUrl) && coordinator.quotaHover) {
        coordinator.quotaHover.pulseUrl = latestUrl;
      }
    }
    if (coordinator.quotaHover && coordinator.quotaHover.pulseUrl) {
      void coordinator.refreshQuotaIfStale(force);
    }
  };
  refreshPulseNow(true);
  pulseRefreshTimer = setInterval(() => refreshPulseNow(false), 15000);
  if (typeof pulseRefreshTimer.unref === 'function') {
    pulseRefreshTimer.unref();
  }

  if (isSidecarMode) {
    // External host sidecar mode: connect to local named pipe / unix socket and guard host PID.
    localClient = new LocalIpcClient({
      ipcPath: cli.pipe,
      sessionToken: cli.token,
      petPid: process.pid,
    });
    lifecycleGuard = new HostLifecycleGuard({
      hostPid: Number.isInteger(cli.hostPid) ? cli.hostPid : null,
      pollIntervalMs: 500,
      onReclaim: (reason) => {
        shutdownAll(reason);
      },
    });
    lifecycleGuard.attachIpcClient(localClient);
    localClient.on('message', (msg) => {
      coordinator.applyHostMessage(msg, 'host');
    });

    try {
      const ack = await localClient.connect(3000);
      if (ack && ack.initial) {
        coordinator.applyHostMessage(ack.initial, 'host');
      }
      if (!lifecycleGuard.hostPid && Number.isInteger(ack && ack.hostPid)) {
        lifecycleGuard.hostPid = ack.hostPid;
      }
      lifecycleGuard.start();
    } catch (_err) {
      await shutdownAll('ipc-connect-failed');
    }
    return;
  }

  if (cli.hostBridge) {
    hostBridge = new HostHttpBridge({
      coordinator,
      bridgeFilePath: cli.bridgeFile || undefined,
    });
    await hostBridge.start();
    if (cli.noDemoHost) {
      coordinator.ensurePetWindow();
      if (cli.startDesktop) {
        const primary = screen.getPrimaryDisplay().workArea;
        coordinator.applyHostMessage({
          type: MESSAGE_TYPES.HOST_SYNC,
          phase: 'desktop',
          state: 'idle',
          dockRect: {
            x: Math.max(primary.x + 20, primary.x + primary.width - 280),
            y: Math.max(primary.y + 20, primary.y + primary.height - 260),
            width: 120,
            height: 120,
          },
          seq: 1,
          ts: Date.now(),
        }, 'startup');
      }
      return;
    }
  }

  // Standalone prototype harness mode: host and pet communicate over a real local named pipe.
  localServer = new LocalIpcServer({
    hostPid: process.pid,
    getInitialSync: () => ({
      type: MESSAGE_TYPES.HOST_SYNC,
      phase: 'dock',
      state: 'idle',
      dockRect: coordinator.getSnapshot().dockRect,
      quotaPayload: safePulseUrl ? undefined : buildDemoQuotaSample('normal'),
      capabilities: {
        geminiLive: {
          verified: false,
          provider: null,
          reason: 'no-verified-windows-entry',
        },
        newChat: {
          installed: false,
          mode: 'demo-harness',
          accessibleName: '\u65b0\u5efa\u5bf9\u8bdd',
          commandSemantics: 'antigravity.newChat',
        },
      },
      seq: 1,
      ts: Date.now(),
    }),
  });
  const serverInfo = await localServer.start();
  hostSeq = 1;

  localServer.on('message', (msg) => {
    if (hostWindow && !hostWindow.isDestroyed()) {
      hostWindow.webContents.send('host:ipc-log', { direction: 'pet->host', msg });
    }
    if (msg && msg.type === MESSAGE_TYPES.PET_COMMAND && msg.command === 'new-chat') {
      demoNewChatCount += 1;
      hostSeq += 1;
      const ack = createHostCommandAckMessage({
        requestId: msg.requestId,
        command: 'new-chat',
        status: 'demo-simulated',
        accepted: true,
        dryRun: true,
        reason: 'real-host-adapter-not-installed',
        detail: `\u6f14\u793a\u5bbf\u4e3b\u5df2\u6a21\u62df\u65b0\u5efa\u5bf9\u8bdd #${demoNewChatCount}\uff08\u771f\u5b9e\u5bbf\u4e3b\u9002\u914d\u5668\u672a\u5b89\u88c5\uff09`,
        seq: hostSeq,
      });
      localServer.send(ack);
      if (hostWindow && !hostWindow.isDestroyed()) {
        hostWindow.webContents.send('host:command-received', {
          count: demoNewChatCount,
          command: msg,
          ack,
        });
      }
    }
  });

  localClient = new LocalIpcClient({
    ipcPath: serverInfo.ipcPath,
    sessionToken: serverInfo.sessionToken,
    petPid: process.pid,
  });
  lifecycleGuard = new HostLifecycleGuard({
    hostPid: process.pid,
    pollIntervalMs: 1000,
    onReclaim: (reason) => {
      shutdownAll(reason);
    },
  });
  lifecycleGuard.attachIpcClient(localClient);
  localClient.on('message', (msg) => {
    if (hostWindow && !hostWindow.isDestroyed()) {
      hostWindow.webContents.send('host:ipc-log', { direction: 'host->pet', msg });
    }
    coordinator.applyHostMessage(msg, 'host');
  });

  const ack = await localClient.connect(3000);
  if (ack && ack.initial) {
    coordinator.applyHostMessage(ack.initial, 'host');
  }
  coordinator.ensurePetWindow();
  hostWindow = createDemoHostWindow();
}

app.on('second-instance', () => {
  if (hostWindow && !hostWindow.isDestroyed()) {
    if (hostWindow.isMinimized()) {
      hostWindow.restore();
    }
    hostWindow.focus();
  }
});

app.on('before-quit', () => {
  if (!isShuttingDown) {
    shutdownAll('app-before-quit');
  }
});

if (gotSingleInstanceLock) {
  app.whenReady().then(boot);
}
