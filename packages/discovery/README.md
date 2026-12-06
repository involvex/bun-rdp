# discovery

UDP LAN peer announce / listen for bun-rdp.

## Usage

```typescript
import { LanDiscovery } from '../packages/discovery';

const discovery = new LanDiscovery({
  tcpPort: 9001,
  instanceId: crypto.randomUUID(),
  hostname: 'DESKTOP-1',
});
await discovery.start();
console.log(discovery.listPeers());
```

## Packet

Little-endian `BRDP` magic, version, TCP port, 16-byte instance id, hostname.
Peer IP comes from the UDP source address only.
