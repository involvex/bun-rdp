/**
 * win32-pump — shared PeekMessage loop for tray + viewer HWND
 *
 * Only one pump may run per process; callers register/unregister interest.
 * https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-peekmessagew
 */

import { User32 } from '../win32-compat';

let pumpRunning = false;
let refCount = 0;

/**
 * Retain the shared Win32 message pump. Starts the loop on first retain.
 */
export function retainMessagePump(): void {
  refCount++;
  if (pumpRunning) return;
  pumpRunning = true;
  const msg = new User32.MSG();
  const tick = () => {
    if (!pumpRunning || refCount <= 0) {
      pumpRunning = false;
      return;
    }
    while (User32.PeekMessageW(msg, null, 0, 0, User32.PM_REMOVE)) {
      User32.TranslateMessage(msg);
      User32.DispatchMessageW(msg);
    }
    setTimeout(tick, 50);
  };
  tick();
}

/**
 * Release one retain. Stops the loop when the last consumer is gone.
 */
export function releaseMessagePump(): void {
  refCount = Math.max(0, refCount - 1);
  if (refCount === 0) pumpRunning = false;
}
