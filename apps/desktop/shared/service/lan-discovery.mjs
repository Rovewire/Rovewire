import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { deviceInfo, isId, isPort, lanError } from './lan-trust.mjs';

const group = '239.255.82.87';
const protocol = 'rovewire-lan/1';
const local = new BlockList();
for (const [ip, bits] of [['10.0.0.0',8], ['172.16.0.0',12], ['192.168.0.0',16], ['169.254.0.0',16]]) {
  local.addSubnet(ip, bits);
}

export function lanInterfaces(host, adapters = networkInterfaces()) {
  if (host === '127.0.0.1') return [{address:host, cidr:'127.0.0.1/32'}];
  return Object.values(adapters).flat().filter(n => n.family === 'IPv4' && !n.internal &&
    n.cidr && local.check(n.address));
}

export function onLink(ip, interfaces) {
  if (!isIPv4(ip)) return false;
  return interfaces.some(({address, cidr}) => {
    const subnet = new BlockList();
    subnet.addSubnet(address, Number(cidr.split('/')[1]));
    return subnet.check(ip);
  }) && (ip === '127.0.0.1' || local.check(ip));
}

// Advertise only while the owner displays an invitation. A paired endpoint
// answers directed lookups without publishing its computer name. No user
// supplied address is ever dialled: the locator is the UDP source address.
export async function discoverLan({host, port = 41871, self, offer, paired, received, failed}) {
  const socket = createSocket({type:'udp4', reuseAddr:true});
  const members = new Set();
  const replies = new Map();
  let closed = false, interfaces = [], bucket = 0, packets = 0;
  function refresh() {
    interfaces = lanInterfaces(host);
    for (const ip of members) if (!interfaces.some(item => item.address === ip)) {
      try { socket.dropMembership(group, ip); } catch { /* Adapter already gone. */ }
      members.delete(ip);
    }
    for (const {address} of interfaces) if (!members.has(address)) {
      try { socket.addMembership(group, address); members.add(address); }
      catch { /* An interface may be down while the others are usable. */ }
    }
  }
  function publish(fields) {
    if (closed) return;
    const data = Buffer.from(JSON.stringify({protocol, id:self.id, ...fields}));
    for (const ip of members) {
      try {
        socket.setMulticastInterface(ip);
        socket.send(data, port, group, () => {});
      } catch { /* A subsequent discovery round refreshes the interfaces. */ }
    }
  }
  function handle(data, source) {
    if (closed || data.length > 1024 || source.port !== port) return;
    const now = Date.now();
    if (now - bucket >= 1000) { bucket = now; packets = 0; }
    if (++packets > 100 || !onLink(source.address, interfaces)) return;
    const msg = JSON.parse(data.toString());
    if (msg?.protocol !== protocol || msg.id === self.id || !isId(msg.id)) return;
    const peer = paired(msg.id);
    if (msg.type === 'browse' || msg.type === 'find') {
      const key = msg.type === 'browse' ? 'browse' : msg.id;
      if (now - (replies.get(key) ?? 0) < 250) return;
      if (msg.type === 'browse') {
        const invitation = offer();
        if (!invitation) return;
        replies.set(key,now);
        publish({type:'offer', ...self, token:invitation.token});
      } else if (peer?.id === msg.id && msg.target === self.id) {
        replies.set(key,now);
        publish({type:'found', port:self.port, target:msg.id});
      }
    } else if (isPort(msg.port)) {
      const address = {ip:source.address, port:msg.port};
      if (msg.type === 'offer' && typeof msg.token === 'string' && /^[a-f0-9-]{36}$/.test(msg.token)) {
        received({...deviceInfo(msg), ...address, token:msg.token});
      } else if (msg.type === 'found' && msg.target === self.id && peer?.id === msg.id) {
        received({id:msg.id, ...address});
      }
    }
  }
  try {
    socket.bind(port, '0.0.0.0');
    await once(socket, 'listening');
    socket.setMulticastTTL(1);
    socket.setMulticastLoopback(true);
    refresh();
  } catch {
    try { socket.close(); } catch { /* Not bound. */ }
    throw lanError('discovery_unavailable');
  }
  socket.on('error', () => { if (!closed) failed(); });
  socket.on('message', (data, source) => {
    try { handle(data, source); } catch { /* Ignore malformed or unrelated datagrams. */ }
  });
  // A laptop can wake up or acquire a LAN address after its last dial.
  // Keep listening on new interfaces without issuing another search.
  const membership = setInterval(() => {
    try { refresh(); } catch { failed(); }
  }, 5000).unref();
  return {
    browse() {
      refresh();
      if (!members.size) throw lanError('discovery_unavailable');
      publish({type:'browse'});
    },
    find(target) { refresh(); publish({type:'find', target}); },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(membership);
      socket.close();
    },
  };
}
