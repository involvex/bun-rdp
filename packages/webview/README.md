# webview

Opens the bun-rdp lobby in a chromeless desktop window.

Uses Edge/Chrome `--app=` (WebCodecs-capable). Optional `WebView2Loader.dll`
under `%LOCALAPPDATA%\bun-rdp\` is detected for a future in-process host.

```typescript
import { openLobby } from '../packages/webview';
openLobby({ url: 'http://127.0.0.1:9001/' });
```
