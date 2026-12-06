# win32-pump

Shared `PeekMessage` loop so tray and viewer HWND share one pump.

```typescript
import { retainMessagePump, releaseMessagePump } from '../packages/win32-pump';
retainMessagePump();
// …
releaseMessagePump();
```
