/**
 * Screen capture — GDI BitBlt primary, DXGI reserved for a later real path.
 *
 * GDI path uses @bun-win32/user32 + @bun-win32/gdi32 directly (handles as bigint).
 * Pixel buffers use `ptr()` from bun:ffi — `Buffer.ptr` is undefined in
 * `bun build --compile` standalone binaries and would segfault GetDIBits at 0x0.
 *
 * Ref: https://learn.microsoft.com/en-us/windows/win32/gdi/capturing-an-image
 */
import GDI32 from '@bun-win32/gdi32';
import Kernel32 from '@bun-win32/kernel32';
import User32 from '@bun-win32/user32';
import { bufferPtr } from '../utils';

export interface CaptureFrame {
  data: Uint8Array;
  width: number;
  height: number;
  timestamp: number;
}

export type CaptureBackend = 'dxgi' | 'gdi32';

const SRCCOPY = 0x00cc0020;
const BI_RGB = 0;
const DIB_RGB_COLORS = 0;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;

/**
 * Build a BITMAPINFOHEADER (40 bytes) for a top-down 32-bpp DIB.
 * Negative biHeight requests top-down scanlines (BGRA starting at top-left).
 */
function buildBitmapInfoHeader(width: number, height: number): Buffer {
  const bmi = Buffer.alloc(40);
  bmi.writeUInt32LE(40, 0); // biSize
  bmi.writeInt32LE(width, 4); // biWidth
  bmi.writeInt32LE(-height, 8); // biHeight (top-down)
  bmi.writeUInt16LE(1, 12); // biPlanes
  bmi.writeUInt16LE(32, 14); // biBitCount
  bmi.writeUInt32LE(BI_RGB, 16); // biCompression
  return bmi;
}

/** GDI32 BitBlt fullscreen capture */
class Gdi32Capture {
  width = 0;
  height = 0;
  private hdcScreen = 0n;
  private hdcMem = 0n;
  private hBitmap = 0n;
  private hOldBitmap = 0n;
  private bits: Buffer | null = null;
  private bmi: Buffer | null = null;

  init(): boolean {
    try {
      User32.Preload(['GetDC', 'GetSystemMetrics', 'ReleaseDC']);
      GDI32.Preload([
        'BitBlt',
        'CreateCompatibleBitmap',
        'CreateCompatibleDC',
        'DeleteDC',
        'DeleteObject',
        'GetDIBits',
        'SelectObject',
      ]);
      Kernel32.Preload(['GetLastError']);

      this.width = User32.GetSystemMetrics(SM_CXSCREEN);
      this.height = User32.GetSystemMetrics(SM_CYSCREEN);
      if (this.width <= 0 || this.height <= 0) {
        console.error('[gdi32] GetSystemMetrics returned invalid size');
        return false;
      }

      // HWND null sentinel is 0n (handle), not JS null — bun-win32 Optional<HWND>
      this.hdcScreen = User32.GetDC(0n);
      if (this.hdcScreen === 0n) {
        console.error('[gdi32] GetDC failed', Kernel32.GetLastError());
        return false;
      }

      this.hdcMem = GDI32.CreateCompatibleDC(this.hdcScreen);
      if (this.hdcMem === 0n) {
        console.error('[gdi32] CreateCompatibleDC failed', Kernel32.GetLastError());
        this.dispose();
        return false;
      }

      this.hBitmap = GDI32.CreateCompatibleBitmap(this.hdcScreen, this.width, this.height);
      if (this.hBitmap === 0n) {
        console.error('[gdi32] CreateCompatibleBitmap failed', Kernel32.GetLastError());
        this.dispose();
        return false;
      }

      this.hOldBitmap = GDI32.SelectObject(this.hdcMem, this.hBitmap);
      this.bits = Buffer.alloc(this.width * this.height * 4);
      this.bmi = buildBitmapInfoHeader(this.width, this.height);

      // Smoke-test one capture so init fails loudly instead of streaming black forever
      const probe = this.capture();
      if (!probe || probe.data.length === 0) {
        console.error('[gdi32] Probe capture returned no pixels');
        this.dispose();
        return false;
      }

      console.log(`[gdi32] ${this.width}x${this.height}`);
      return true;
    } catch (e) {
      console.error('[gdi32] init error:', e instanceof Error ? e.message : e);
      this.dispose();
      return false;
    }
  }

  capture(): CaptureFrame | null {
    if (this.hdcScreen === 0n || this.hdcMem === 0n || !this.bits || !this.bmi) return null;
    try {
      const bltOk = GDI32.BitBlt(
        this.hdcMem,
        0,
        0,
        this.width,
        this.height,
        this.hdcScreen,
        0,
        0,
        SRCCOPY
      );
      if (bltOk === 0) {
        console.error('[gdi32] BitBlt failed', Kernel32.GetLastError());
        return null;
      }

      const lines = GDI32.GetDIBits(
        this.hdcMem,
        this.hBitmap,
        0,
        this.height,
        bufferPtr(this.bits),
        bufferPtr(this.bmi),
        DIB_RGB_COLORS
      );
      if (lines === 0) {
        console.error('[gdi32] GetDIBits failed', Kernel32.GetLastError());
        return null;
      }

      return {
        data: new Uint8Array(this.bits),
        width: this.width,
        height: this.height,
        timestamp: Date.now(),
      };
    } catch (e) {
      console.error('[gdi32] capture error:', e instanceof Error ? e.message : e);
      return null;
    }
  }

  dispose() {
    if (this.hdcMem !== 0n && this.hOldBitmap !== 0n) {
      try {
        GDI32.SelectObject(this.hdcMem, this.hOldBitmap);
      } catch {
        /* ignore */
      }
      this.hOldBitmap = 0n;
    }
    if (this.hBitmap !== 0n) {
      try {
        GDI32.DeleteObject(this.hBitmap);
      } catch {
        /* ignore */
      }
      this.hBitmap = 0n;
    }
    if (this.hdcMem !== 0n) {
      try {
        GDI32.DeleteDC(this.hdcMem);
      } catch {
        /* ignore */
      }
      this.hdcMem = 0n;
    }
    if (this.hdcScreen !== 0n) {
      try {
        User32.ReleaseDC(0n, this.hdcScreen);
      } catch {
        /* ignore */
      }
      this.hdcScreen = 0n;
    }
    this.bits = null;
    this.bmi = null;
  }
}

/**
 * Public screen capture API.
 * Prefers GDI today; DXGI Desktop Duplication can be added once real COM wrapping exists.
 */
export class ScreenCapture {
  private backend: Gdi32Capture | null = null;
  private _backendName: CaptureBackend = 'gdi32';
  width = 0;
  height = 0;

  /**
   * Initialise capture. Returns the backend name on success.
   * @param _monitorIndex reserved for multi-monitor (unused for GDI primary)
   */
  init(_monitorIndex = 0): CaptureBackend {
    const g = new Gdi32Capture();
    if (!g.init()) {
      throw new Error('[capture] GDI32 BitBlt init failed — no pixels available');
    }
    this.backend = g;
    this._backendName = 'gdi32';
    this.width = g.width;
    this.height = g.height;
    return this._backendName;
  }

  get backendName(): CaptureBackend {
    return this._backendName;
  }

  get dimensions() {
    return { width: this.width, height: this.height };
  }

  /**
   * Capture one frame. Returns null when BitBlt/GetDIBits fails.
   * @param _timeoutMs reserved for DXGI AcquireNextFrame timeout
   */
  captureFrame(_timeoutMs = 16): CaptureFrame | null {
    return this.backend?.capture() ?? null;
  }

  dispose() {
    this.backend?.dispose();
    this.backend = null;
  }
}
