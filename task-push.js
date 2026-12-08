(() => {
  const localKey = 'lupana-print-push-v1';
  const encoder = new TextEncoder();
  const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
  const base64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const bytesFromHex = value => Uint8Array.from(value.match(/../g), x => parseInt(x, 16));
  const readLocal = () => {
    try { return JSON.parse(localStorage.getItem(localKey)); }
    catch { return null; }
  };

  let registration;
  let device = readLocal();
  let subscription;
  let busy = false;
  let message = '';
  let showCode = false;

  async function prepareDevice() {
    if (device) return;
    const keys = await crypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, true, ['sign', 'verify']);
    const [signingKey, publicKey] = await Promise.all([
      crypto.subtle.exportKey('jwk', keys.privateKey),
      crypto.subtle.exportKey('raw', keys.publicKey),
    ]);
    device = {code:hex(crypto.getRandomValues(new Uint8Array(32))), signingKey, publicKey:base64(publicKey)};
  }

  async function pairingRecord() {
    const bytes = bytesFromHex(device.code);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return firebase.firestore().collection('lupana').doc('print_push_' + hex(digest));
  }

  async function publishPairing() {
    const ref = await pairingRecord();
    const key = await crypto.subtle.importKey('raw', bytesFromHex(device.code), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = encoder.encode(JSON.stringify({
      endpoint:subscription.endpoint,
      signingKey:device.signingKey,
    }));
    const encrypted = await crypto.subtle.encrypt({name:'AES-GCM', iv}, key, data);
    await ref.set({iv:base64(iv), encrypted:base64(encrypted)});
  }

  async function enable() {
    localStorage.setItem(localKey, JSON.stringify(device));
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly:true,
      applicationServerKey:Uint8Array.from(atob(device.publicKey), x => x.charCodeAt(0)),
    });
    device = {...device, paired:false};
    localStorage.setItem(localKey, JSON.stringify(device));
    await publishPairing();
    device = {...device, paired:true};
    localStorage.setItem(localKey, JSON.stringify(device));
    showCode = true;
    message = 'Oznámenia sú povolené. Kód pošli do chatu, kde máš nastavenú automatizáciu tlače.';
  }

  async function disable() {
    if (subscription && !(await subscription.unsubscribe())) {
      throw new Error('Zariadenie sa nepodarilo odpojiť.');
    }
    subscription = null;
    const ref = await pairingRecord();
    localStorage.removeItem(localKey);
    device = null;
    showCode = false;
    message = 'Oznámenia sú vypnuté.';
    await prepareDevice();
    // Vypnutie na zariadení platí aj vtedy, keď sa cloudový záznam nedá odstrániť.
    ref.delete().catch(() => {});
  }

  function refreshPanels() {
    document.querySelectorAll('[data-print-push]').forEach(fillPanel);
  }

  function run(action) {
    return async () => {
      busy = true;
      message = '';
      refreshPanels();
      try { await action(); }
      catch (error) {
        message = Notification.permission === 'denied'
          ? 'Povoľ oznámenia pre Lupanu v nastaveniach iPhonu.'
          : error.name === 'NotAllowedError'
            ? 'Na iPhone otvor Lupanu cez ikonu na ploche a povoľ jej oznámenia.'
            : 'Zmenu sa nepodarilo dokončiť. Skontroluj pripojenie a skús to znova.';
      } finally {
        busy = false;
        refreshPanels();
      }
    };
  }

  function fillPanel(panel) {
    const status = el('p',{role:'status'},message);
    panel.replaceChildren(el('summary',{},'Oznámenia o tlači'),status);
    if (!supported) {
      status.textContent = 'Na iPhone pridaj Lupanu na plochu ako webovú apku a otvor ju cez jej ikonu.';
      return;
    }
    if (!registration || !device) {
      status.textContent = message || 'Pripravujem oznámenia…';
      return;
    }
    const enabled = subscription && device.paired && Notification.permission === 'granted';
    const button = (text, action) => {
      const control = el('button',{className:'btn btn-danger',type:'button'},text);
      control.disabled = busy;
      control.onclick = action;
      return control;
    };
    if (enabled) {
      if (!message) status.textContent = 'Oznámenia sú povolené na tomto zariadení.';
      const toggleCode = button(showCode ? 'Skryť kód' : 'Zobraziť párovací kód', () => {
        showCode = !showCode;
        refreshPanels();
      });
      panel.append(toggleCode,button('Vypnúť',run(disable)));
      if (showCode) {
        const code = el('input',{type:'text',readonly:'','aria-label':'Párovací kód',value:device.code});
        code.onclick = () => code.select();
        panel.append(code,button('Kopírovať kód',run(async () => {
          await navigator.clipboard.writeText(device.code);
          message = 'Kód je skopírovaný. Pošli ho do chatu s automatizáciou tlače.';
        })));
      }
    } else {
      panel.append(button('Zapnúť oznámenia',run(enable)));
      if (subscription) panel.append(button('Odpojiť zariadenie',run(disable)));
    }
  }

  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !!window.crypto?.subtle;
  if (supported) {
    navigator.serviceWorker.ready.then(async reg => {
      subscription = await reg.pushManager.getSubscription();
      await prepareDevice();
      registration = reg;
      refreshPanels();
    }).catch(() => {
      message = 'Oznámenia sa nepodarilo pripraviť. Obnov Lupanu a skús to znova.';
      refreshPanels();
    });
  }

  window.renderPrintPushSettings = () => {
    const panel = el('details',{className:'tasks-completed','data-print-push':''});
    panel.open = showCode || busy || !!message;
    fillPanel(panel);
    return panel;
  };
})();
