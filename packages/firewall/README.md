# firewall

Best-effort Windows Firewall rules for bun-rdp (TCP stream + UDP discovery).

```typescript
import { ensureFirewallRules } from '../packages/firewall';
await ensureFirewallRules(9001, 37020);
```
