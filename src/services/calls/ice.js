const STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun2.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

const OPEN_RELAY = {
  urls: [
    'turn:openrelay.metered.ca:80',
    'turn:openrelay.metered.ca:443',
    'turn:openrelay.metered.ca:443?transport=tcp',
    'turn:standard.relay.metered.ca:80',
    'turn:standard.relay.metered.ca:443',
    'turn:standard.relay.metered.ca:443?transport=tcp',
  ],
  username: 'openrelayproject',
  credential: 'openrelayproject',
};

export function iceServers() {
  const servers = [{ urls: STUN }];
  const urls = String(process.env.TURN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const username = String(process.env.TURN_USERNAME || '').trim();
  const credential = String(process.env.TURN_CREDENTIAL || '').trim();
  if (urls.length && username && credential) {
    servers.push({ urls, username, credential });
  } else {
    servers.push(OPEN_RELAY);
  }
  return servers;
}

export function hasCustomTurn() {
  return Boolean(String(process.env.TURN_URLS || '').trim() && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL);
}
