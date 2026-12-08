import {createDecipheriv, createHash, createPrivateKey, sign} from 'node:crypto';

const registry = 'https://firestore.googleapis.com/v1/projects/zakazky-bf19b/databases/(default)/documents/lupana';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function allowedPushHost(host) {
  return host.endsWith('.push.apple.com') ||
    host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com';
}

async function send() {
  const code = process.env.LUPANA_PRINT_PUSH_CODE?.trim();
  if (!/^[a-f0-9]{64}$/i.test(code || '')) throw new Error('Chýba platný párovací kód.');
  const key = Buffer.from(code, 'hex');
  const id = createHash('sha256').update(key).digest('hex');
  const record = await fetch(registry + '/print_push_' + id, {signal:AbortSignal.timeout(12000), redirect:'error'});
  if (!record.ok) throw new Error('Párovanie sa nepodarilo načítať (' + record.status + ').');
  const {fields} = await record.json();
  const iv = Buffer.from(fields.iv.stringValue, 'base64');
  const encrypted = Buffer.from(fields.encrypted.stringValue, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(encrypted.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
  const {endpoint, signingKey} = JSON.parse(plaintext.toString('utf8'));
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedPushHost(url.hostname)) {
    throw new Error('Neznáma adresa služby oznámení.');
  }

  const exp = Math.floor(Date.now() / 3600000) * 3600 + 7200;
  const header = encode({typ:'JWT', alg:'ES256'});
  const claims = encode({aud:url.origin, exp, sub:'mailto:info@lupana.sk'});
  const unsigned = header + '.' + claims;
  const privateKey = createPrivateKey({key:signingKey, format:'jwk'});
  const signature = sign('sha256', Buffer.from(unsigned), {key:privateKey, dsaEncoding:'ieee-p1363'}).toString('base64url');
  const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(signingKey.x,'base64url'), Buffer.from(signingKey.y,'base64url')]);
  const response = await fetch(url, {
    method:'POST',
    headers:{
      Authorization:'vapid t=' + unsigned + '.' + signature + ', k=' + publicKey.toString('base64url'),
      TTL:'3600',
      Urgency:'high',
      Topic:'lupana-print',
    },
    signal:AbortSignal.timeout(12000),
    redirect:'error',
  });
  if (!response.ok) throw new Error('Služba oznámení odmietla odoslanie (' + response.status + ').');
  console.log('Služba oznámení prijala požiadavku.');
}

send().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
