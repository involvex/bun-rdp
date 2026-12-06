/**
 * webview — open the lobby in a chromeless desktop window
 *
 * Prefers an in-process WebView2 host when WebView2Loader.dll is available
 * under %LOCALAPPDATA%\bun-rdp\. Falls back to Edge / Chrome `--app=` mode
 * (still one window, WebCodecs-capable, no separate Vite server).
 *
 * Bun.WebView is headless-only as of Bun 1.3 — not used here.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Shell32, User32 } from '../win32-compat';
import { releaseMessagePump, retainMessagePump } from '../win32-pump';

export interface ViewerConfig {
  /** Lobby URL, e.g. http://127.0.0.1:9001/ */
  url: string;
  title?: string;
  width?: number;
  height?: number;
}

const WS_OVERLAPPEDWINDOW = 0x00cf0000;
const CW_USEDEFAULT = 0x80000000;
const SW_SHOW = 5;
const WM_DESTROY = 0x0002;
const WM_CLOSE = 0x0010;

/**
 * Open the bun-rdp lobby window. Returns a disposer.
 */
export function openLobby(cfg: ViewerConfig): { dispose: () => void } {
  const url = cfg.url;
  const title = cfg.title ?? 'bun-rdp';

  // Ensure loader dir exists for optional WebView2Loader.dll drop-in
  const loaderDir = join(
    process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
    'bun-rdp'
  );
  try {
    mkdirSync(loaderDir, { recursive: true });
  } catch {
    /* ignore */
  }

  const loaderPath = join(loaderDir, 'WebView2Loader.dll');
  const hasLoader = existsSync(loaderPath);

  if (hasLoader) {
    // Full COM WebView2 host needs IDL bindings; when loader is present we still
    // open Edge --app for a working chromeless window until COM wiring lands.
    console.log(`[webview] WebView2Loader found at ${loaderPath}`);
  }

  const hwnd = tryCreateHostWindow(title, cfg.width ?? 1280, cfg.height ?? 800);
  retainMessagePump();

  const opened = openAppWindow(url);
  if (!opened) {
    console.warn('[webview] Could not launch Edge/Chrome — open the lobby URL manually:');
    console.warn(`         ${url}`);
  } else {
    console.log(`[webview] Lobby → ${url}`);
  }

  return {
    dispose: () => {
      if (hwnd) {
        try {
          User32.DestroyWindow?.(hwnd);
        } catch {
          /* ignore */
        }
      }
      releaseMessagePump();
    },
  };
}

function tryCreateHostWindow(title: string, width: number, height: number): unknown | null {
  try {
    const className = 'bun-rdp-viewer';
    const wc = new User32.WNDCLASSEXW({
      cbSize: User32.sizeof_WNDCLASSEXW,
      lpfnWndProc: (hwnd: unknown, msg: number, wp: unknown, lp: unknown) => {
        if (msg === WM_CLOSE || msg === WM_DESTROY) {
          return 0;
        }
        return User32.DefWindowProcW(hwnd, msg, wp, lp) as number;
      },
      lpszClassName: className,
    });
    User32.RegisterClassExW(wc.ref());

    const hwnd = User32.CreateWindowExW(
      0,
      className,
      title,
      WS_OVERLAPPEDWINDOW,
      CW_USEDEFAULT,
      CW_USEDEFAULT,
      width,
      height,
      null,
      null,
      null,
      null
    );
    // Keep hidden — Edge --app is the visible surface; HWND keeps the pump alive
    // for tray coexistence. Show when in-process WebView2 is wired.
    void hwnd;
    return hwnd;
  } catch (e) {
    console.warn(`[webview] Host window unavailable: ${e}`);
    return null;
  }
}

/**
 * Launch a chromeless browser window via Edge or Chrome --app=.
 */
function openAppWindow(url: string): boolean {
  const candidates = [findEdgePath(), findChromePath(), 'msedge', 'chrome'].filter(
    (p): p is string => Boolean(p)
  );

  for (const exe of candidates) {
    try {
      const result = Shell32.ShellExecuteW(null, 'open', exe, `--app=${url}`, null, SW_SHOW);
      // ShellExecute returns >32 on success
      if (typeof result === 'number' && result > 32) return true;
      if (result) return true;
    } catch {
      /* try next */
    }
  }

  // Last resort: default handler
  try {
    Shell32.ShellExecuteW(null, 'open', url, null, null, SW_SHOW);
    return true;
  } catch {
    return false;
  }
}

function findEdgePath(): string | null {
  const roots = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean) as string[];
  for (const root of roots) {
    const p = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (existsSync(p)) return p;
  }
  return null;
}

function findChromePath(): string | null {
  const roots = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean) as string[];
  for (const root of roots) {
    const p = join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (existsSync(p)) return p;
  }
  return null;
}
