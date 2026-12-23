import dgram from 'node:dgram';
import os from 'node:os';

function toIpv4Number(address: string): number {
  return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function localAddressFor(remoteAddress: string): string | undefined {
  const remote = toIpv4Number(remoteAddress);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      const mask = toIpv4Number(address.netmask);
      if (((toIpv4Number(address.address) & mask) >>> 0) === ((remote & mask) >>> 0)) return address.address;
    }
  }
  return Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? [])
    .find((address) => address.family === 'IPv4' && !address.internal)?.address;
}

export function startServerDiscovery(port: number, discoveryPort: number): dgram.Socket {
  const socket = dgram.createSocket('udp4');
  socket.on('error', (error) => console.error('LAN server discovery failed:', error.message));
  socket.on('message', (message, remote) => {
    if (message.toString('utf8').trim() !== 'CAREPOINT_DISCOVER_V1') return;
    const localAddress = localAddressFor(remote.address);
    if (!localAddress) return;
    const reply = Buffer.from(JSON.stringify({ url: `http://${localAddress}:${port}` }));
    socket.send(reply, remote.port, remote.address);
  });
  socket.bind(discoveryPort, '0.0.0.0', () => {
    console.log(`Carepoint LAN discovery is listening on UDP ${discoveryPort}.`);
  });
  return socket;
}
