/**
 * firewall — ensure Windows Firewall inbound rules for bun-rdp
 *
 * Adds TCP (stream) + UDP (discovery) rules once at startup.
 * Failures are logged and ignored (non-admin / already present).
 */

import { $ } from 'bun';

const TCP_PORT = Number(process.env.PORT ?? 9001);
const UDP_PORT = Number(process.env.BUN_RDP_DISCOVERY_PORT ?? 37_020);

/**
 * Ensure inbound firewall rules for TCP stream + UDP discovery exist.
 * Safe to call repeatedly; netsh no-ops / errors are swallowed.
 */
export async function ensureFirewallRules(tcpPort = TCP_PORT, udpPort = UDP_PORT): Promise<void> {
  await addRule('bun-rdp', 'TCP', tcpPort);
  await addRule('bun-rdp-discovery', 'UDP', udpPort);
}

async function addRule(name: string, protocol: 'TCP' | 'UDP', port: number): Promise<void> {
  try {
    // Check if rule already exists
    const check = await $`netsh advfirewall firewall show rule name=${name}`.quiet().nothrow();
    if (check.exitCode === 0 && check.stdout.toString().includes(name)) {
      return;
    }
    const result =
      await $`netsh advfirewall firewall add rule name=${name} dir=in action=allow protocol=${protocol} localport=${port}`
        .quiet()
        .nothrow();
    if (result.exitCode === 0) {
      console.log(`[firewall] Added ${protocol} ${port} (${name})`);
    } else {
      console.warn(`[firewall] Could not add ${name} — run as admin or allow via installer`);
    }
  } catch (e) {
    console.warn(`[firewall] ${e instanceof Error ? e.message : e}`);
  }
}
