/* Mail bodies, summaries and changes stay in this browser, outside the order sync. */
const orderMail = (() => {
  const scope = 'https://www.googleapis.com/auth/gmail.readonly';
  const clientKey = 'lupana-gmail-client-id';
  const statuses = ['Navrhnutá', 'Schválená', 'Zapracovaná', 'Zamietnutá'];
  const labels = ['Posledná dohoda', 'Otvorená otázka', 'Ďalší krok'];
  const dateFormat = new Intl.DateTimeFormat('sk-SK', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Bratislava',
  });
  const changedAt = new Map();
  const refreshes = new Map();
  let database;
  let authorization;
  let googleScript;

  function openDatabase() {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open('lupana-order-mail', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('orders');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }).catch(error => {
        database = null;
        throw error;
      });
    }
    return database;
  }

  async function storeOrder(orderId, edit) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('orders', edit ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('orders');
      const read = store.get(orderId);
      let record;
      read.onsuccess = () => {
        record = read.result || {threads: [], messages: [], summary: [], changes: []};
        if (edit) {
          edit(record);
          store.put(record, orderId);
        }
      };
      transaction.oncomplete = () => resolve(record);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  function googleClient() {
    if (window.google?.accounts?.oauth2) return Promise.resolve(window.google.accounts.oauth2);
    if (!googleScript) {
      googleScript = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.onload = () => resolve(window.google.accounts.oauth2);
        script.onerror = () => {
          script.remove();
          reject(new Error('Google prihlásenie sa nepodarilo načítať.'));
        };
        document.head.appendChild(script);
      }).catch(error => {
        googleScript = null;
        throw error;
      });
    }
    return googleScript;
  }

  function connected() {
    return authorization && authorization.expires > Date.now();
  }

  async function gmail(path, params, session = authorization, allowMissing = false) {
    if (!session || session.expires <= Date.now()) {
      throw new Error('Znovu pripoj pracovný Gmail.');
    }
    const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/' + path);
    if (params) url.search = new URLSearchParams(params);
    const response = await fetch(url, {headers: {Authorization: 'Bearer ' + session.token}});
    if (response.status === 401) {
      if (authorization === session) authorization = null;
      throw new Error('Prístup vypršal. Znovu pripoj pracovný Gmail.');
    }
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) {
      throw new Error(response.status === 403
        ? 'Google odmietol čítanie. Skontroluj povolenie Gmail API a účtu.'
        : 'Gmail sa nepodarilo načítať (' + response.status + ').');
    }
    return response.json();
  }

  async function connect(google, clientId) {
    const token = await new Promise((resolve, reject) => {
      const client = google.initTokenClient({
        client_id: clientId,
        scope,
        login_hint: 'info@lupana.sk',
        include_granted_scopes: false,
        callback: result => {
          if (result.error || !google.hasGrantedAllScopes(result, scope)) {
            reject(new Error('Google nepovolil čítanie Gmailu.'));
          } else resolve(result);
        },
        error_callback: () => reject(new Error('Google prihlásenie sa neotvorilo alebo bolo zavreté.')),
      });
      client.requestAccessToken({prompt: ''});
    });
    const session = {
      token: token.access_token,
      expires: Date.now() + Math.max(0, Number(token.expires_in) - 30) * 1000,
    };
    const profile = await gmail('profile', null, session);
    if (profile.emailAddress?.toLowerCase() !== 'info@lupana.sk') {
      throw new Error('Prihlás sa do pracovnej schránky info@lupana.sk.');
    }
    authorization = {...session, email: profile.emailAddress};
    changedAt.clear();
  }

  function header(payload, name) {
    const key = name.toLowerCase();
    return payload?.headers?.find(item => item.name.toLowerCase() === key)?.value || '';
  }

  function gmailLink(id, email) {
    const mailbox = email ? encodeURIComponent(email) : '0';
    return 'https://mail.google.com/mail/u/' + mailbox + '/#all/' + encodeURIComponent(id);
  }

  function decode(data) {
    const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
    return new TextDecoder().decode(Uint8Array.from(atob(base64), char => char.charCodeAt(0)));
  }

  function asPlainText(html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const content = template.content;
    content.querySelectorAll('script,style,noscript,head,blockquote,.gmail_quote').forEach(node => node.remove());
    content.querySelectorAll('br,div,p,li,tr,h1,h2,h3').forEach(node => node.after(document.createTextNode('\n')));
    return content.textContent.trim();
  }

  function messageParts(part, result = {plain: [], html: [], attachments: []}) {
    if (part.filename) {
      result.attachments.push(part.filename);
      return result;
    }
    if (part.body?.data && part.mimeType === 'text/plain') result.plain.push(decode(part.body.data));
    if (part.body?.data && part.mimeType === 'text/html') result.html.push(asPlainText(decode(part.body.data)));
    part.parts?.forEach(child => messageParts(child, result));
    return result;
  }

  function cleanText(text) {
    const lines = text.split(/\r?\n/);
    const boundary = lines.findIndex((line, index) => {
      if (/^(on .+ wrote:|dňa .+ napísal[ae]?:|-{2,}\s*(original message|pôvodná správa|forwarded message))/i.test(line.trim())) return true;
      if (/^(from|od):\s/i.test(line.trim())) {
        return lines.slice(index + 1, index + 4).some(next => /^(sent|date|komu|odoslané|dátum|to):\s/i.test(next.trim()));
      }
      return /^--\s?$/.test(line);
    });
    return (boundary < 0 ? lines : lines.slice(0, boundary))
      .filter(line => !/^\s*>/.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  const addressPattern = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

  function normalizeAddress(value) {
    const email = String(value || '').trim().toLowerCase();
    return email.match(addressPattern)?.[0] === email && email !== 'info@lupana.sk' ? email : '';
  }

  function savedOrders() {
    try {
      const data = JSON.parse(localStorage.getItem('zakazky-pro-v1'));
      return [...(data?.orders || []), ...(data?.archive || [])];
    } catch { return []; }
  }

  function sharedAddress(email, orderId, orders = savedOrders()) {
    return orders.some(order => order?.id !== orderId && normalizeAddress(order?.customerEmail) === email);
  }

  function matchesAddress(message, email) {
    return ['from', 'to', 'cc', 'bcc'].some(name => {
      const value = header(message.payload, name).toLowerCase();
      // Ignore quoted display names and comments when matching participants.
      const addresses = value.replace(/"[^"]*"\s*(?=<)/g, '').replace(/\([^)]*\)/g, '').match(addressPattern);
      return addresses?.includes(email);
    });
  }

  function parseThread(thread, session, address = '') {
    const messages = (thread.messages || [])
      .filter(message => !message.labelIds?.some(label => ['DRAFT', 'SPAM', 'TRASH'].includes(label)) &&
        (!address || matchesAddress(message, address)))
      .map(message => {
        const payload = message.payload || {};
        const parts = messageParts(payload);
        const body = parts.plain.join('\n\n').trim() || parts.html.join('\n\n').trim();
        return {
          id: 'gmail-' + message.id,
          threadId: thread.id,
          source: gmailLink(message.id, session.email),
          subject: header(payload, 'Subject'),
          sender: header(payload, 'From'),
          sent: message.labelIds?.includes('SENT') || false,
          at: Number(message.internalDate) || Date.parse(header(payload, 'Date')) || 0,
          attachments: [...new Set(parts.attachments)],
          body: cleanText(body) || cleanText(asPlainText(message.snippet || '')),
        };
      });
    return {id: thread.id, subject: messages[0]?.subject || 'Bez predmetu', messages};
  }

  function mergeThread(record, thread, add = false, autoAddress = '') {
    const index = record.threads.findIndex(item => item.id === thread.id);
    // A refresh in flight must respect an unlink in another tab.
    if (index < 0 && !add) return;
    const previous = record.threads[index];
    const automatic = add ? autoAddress : previous?.autoAddress;
    const info = {id: thread.id, subject: thread.subject, ...(automatic && {autoAddress: automatic})};
    if (index < 0) record.threads.push(info);
    else record.threads[index] = info;
    // Keep source messages that have already been used to document a change or an agreement.
    const messages = new Map(record.messages.map(message => [message.id, message]));
    thread.messages.forEach(message => messages.set(message.id, message));
    record.messages = [...messages.values()];
  }

  function removeMessages(record, shouldRemove) {
    const removed = new Set(record.messages.filter(shouldRemove).map(message => message.id));
    record.messages = record.messages.filter(message => !removed.has(message.id));
    [...record.summary, ...record.changes].forEach(item => {
      if (removed.has(item.messageId)) item.messageId = '';
    });
  }

  async function importMatchedThreads(orderId, address, record, session) {
    const started = Date.now();
    const previous = record.mailSearch?.address === address ? record.mailSearch.at : 0;
    const after = previous ? ' after:' + Math.floor((previous - 300000) / 1000) : '';
    const query = '{from:"' + address + '" to:"' + address + '" cc:"' + address + '" bcc:"' + address + '"} -in:drafts' + after;
    const known = new Map(record.threads.map(thread => [thread.id, thread]));
    const excluded = new Set(record.excludedThreads || []);
    let pageToken;
    do {
      const page = await gmail('threads', {q: query, maxResults: 50, ...(pageToken && {pageToken})}, session);
      for (const {id} of page.threads || []) {
        if (excluded.has(id) || (known.has(id) && !known.get(id).autoAddress)) continue;
        const response = await gmail('threads/' + encodeURIComponent(id), {format: 'full'}, session, true);
        if (authorization !== session) return;
        if (!response) continue;
        const thread = parseThread(response, session, address);
        if (!thread.messages.length) continue;
        await storeOrder(orderId, draft => {
          const orders = savedOrders();
          const current = orders.find(item => item?.id === orderId);
          if (!current || normalizeAddress(current.customerEmail) !== address ||
              draft.excludedThreads?.includes(id) || sharedAddress(address, orderId, orders)) return;
          const existing = draft.threads.find(item => item.id === id);
          if (!existing || existing.autoAddress) mergeThread(draft, thread, true, address);
        });
      }
      pageToken = page.nextPageToken || '';
    } while (pageToken && authorization === session);
    if (authorization === session) {
      await storeOrder(orderId, draft => { draft.mailSearch = {address, at: started}; });
    }
  }

  function refresh(orderId, record, address) {
    const key = orderId + ':' + address;
    if (refreshes.has(key)) return refreshes.get(key);
    const session = authorization;
    const task = (async () => {
      const failures = [];
      if (address) {
        try { await importMatchedThreads(orderId, address, record, session); }
        catch (error) { failures.push(error); }
      }
      for (const thread of record.threads) {
        if (authorization !== session) break;
        // The address search updates automatically linked threads for the current address.
        if (address && thread.autoAddress === address) continue;
        try {
          const response = await gmail('threads/' + encodeURIComponent(thread.id), {format: 'full'}, session, true);
          if (!response || authorization !== session) continue;
          const parsed = parseThread(response, session, thread.autoAddress);
          await storeOrder(orderId, draft => mergeThread(draft, parsed));
        } catch (error) { failures.push(error); }
      }
      if (!failures.length && authorization === session) changedAt.set(key, Date.now());
      return {record: await storeOrder(orderId), error: failures[0]};
    })().finally(() => refreshes.delete(key));
    refreshes.set(key, task);
    return task;
  }

  function ordered(messages) {
    return [...messages].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  function excerpts(messages) {
    const result = [];
    const seen = new Set();
    for (const message of ordered(messages).reverse()) {
      const sentences = (message.body || '').split(/(?<=[.!?])\s+(?=[\p{Lu}\d])|\n+/u)
        .map(line => line.trim())
        .filter(line => line.length >= 16 && !/^(?:(?:dobrý deň|ahoj|zdravím|s pozdravom|pekný deň)[,.! ]*$|odoslané z|https?:\/\/)/iu.test(line));
      const text = sentences.find(line => /\b\d|\?|schv[aá]l|potvrd|zmen|term[ií]n|posun|pros[ií]m/iu.test(line)) || sentences[0];
      if (!text || seen.has(text)) continue;
      seen.add(text);
      result.push({text: text.length > 200 ? text.slice(0, 197) + '…' : text, messageId: message.id});
      if (result.length === 3) break;
    }
    return result;
  }

  function action(label, callback, primary = false) {
    return el('button', {type: 'button', className: 'btn ' + (primary ? 'btn-primary' : 'btn-ghost'), onclick: callback}, label);
  }

  function actions(...children) { return el('div', {className: 'order-mail-actions'}, children); }
  function meta(text) { return el('div', {className: 'order-mail-meta'}, text); }
  function panel(title, ...children) {
    return el('section', {className: 'order-mail-panel'},
      el('h2', {className: 'order-mail-title'}, title), children);
  }

  function field(label, control) {
    control.setAttribute('aria-label', label);
    return el('label', {}, el('span', {}, label), control);
  }

  function options(values, selected) {
    const select = el('select', {}, values.map(([value, name]) => el('option', {value}, name)));
    select.value = selected;
    return select;
  }

  function messageOptions(messages, selected = '') {
    return options([['', 'Bez odkazu'], ...ordered(messages).reverse().map(message => [
      message.id, [message.at && dateFormat.format(message.at), message.subject || message.sender].filter(Boolean).join(' · '),
    ])], selected);
  }

  function textField(value, maxLength, multiline = false) {
    const control = el(multiline ? 'textarea' : 'input', {maxlength: maxLength});
    control.value = value || '';
    return control;
  }

  function gmailSource(url, label = 'Otvoriť v Gmaile') {
    return url ? el('a', {href: url, target: '_blank', rel: 'noopener noreferrer'}, label) : null;
  }

  function checkedGmailUrl(value) {
    if (!value) return '';
    try {
      const url = new URL(value);
      if (url.origin === 'https://mail.google.com' && url.pathname.startsWith('/mail/') && url.hash) return url.href;
    } catch {}
    throw new Error('Vlož odkaz na správu z mail.google.com.');
  }

  function sourceButton(wrap, id, label = 'Pozrieť správu') {
    return el('button', {type: 'button', className: 'order-mail-link', onclick: () => {
      const target = wrap.querySelector('#mail-' + CSS.escape(id));
      target?.scrollIntoView({block: 'center'});
      target?.focus({preventScroll: true});
    }}, label);
  }

  function latestApproved(changes) {
    return changes.filter(change => [statuses[1], statuses[2]].includes(change.status))
      .sort((a, b) => b.approvedAt - a.approvedAt)[0];
  }

  function renderOverview(order, open) {
    const wrap = el('section', {className: 'order-mail-panel order-mail-overview'});
    const button = action('Otvoriť komunikáciu', open);
    wrap.append(el('h2', {className: 'order-mail-title'}, 'Komunikácia'), button);
    storeOrder(order.id).then(record => {
      const approved = latestApproved(record.changes);
      const points = record.summary.filter(item => item.text);
      if (approved) {
        const source = record.messages.find(message => message.id === approved.messageId);
        wrap.insertBefore(meta('Posledná schválená zmena'), button);
        wrap.insertBefore(el('p', {}, approved.text), button);
        if (source?.source) wrap.insertBefore(actions(gmailSource(source.source, 'Zdroj zmeny')), button);
      }
      if (points.length) wrap.insertBefore(el('ul', {className: 'order-mail-lines'}, points.map(item =>
        el('li', {}, el('strong', {}, labels[item.slot]), ' · ', item.text))), button);
    }).catch(() => {});
    return wrap;
  }

  function render(order) {
    const wrap = el('div', {className: 'order-mail'});
    const status = el('div', {className: 'order-mail-meta', role: 'status'});
    const content = el('div', {className: 'order-mail'});
    content.style.padding = '0';
    wrap.append(status, content);
    let running = false;
    let pickerOpen = false;
    let setupOpen = false;
    const email = normalizeAddress(order.customerEmail);
    const shared = email && sharedAddress(email, order.id);
    const autoAddress = shared ? '' : email;
    const syncKey = order.id + ':' + autoAddress;
    const initialQuery = (order.customerEmail || order.customerName || '').trim();
    let query = initialQuery;
    let results;
    let pageToken;
    let google;

    const show = message => { status.textContent = message || ''; };

    async function run(work) {
      if (running) return;
      running = true;
      const session = authorization;
      show('');
      try { await work(); }
      catch (error) {
        if (session && !connected() && wrap.isConnected) await load();
        show(error?.message || 'Operácia sa nepodarila.');
      } finally { running = false; }
    }

    async function load() {
      const record = await storeOrder(order.id);
      if (wrap.isConnected) paint(record);
      return record;
    }

    async function edit(update) {
      const record = await storeOrder(order.id, update);
      if (wrap.isConnected) paint(record);
    }

    async function sync(record) {
      if (!autoAddress && !record.threads.length) return;
      show(autoAddress ? 'Hľadám správy pre ' + autoAddress + '…' : 'Obnovujem správy…');
      const result = await refresh(order.id, record, autoAddress);
      if (wrap.isConnected) paint(result.record);
      show(result.error?.message || 'Správy aktualizované.');
    }

    function summaryPanel(record) {
      const points = record.summary.filter(item => item.text);
      const highlights = excerpts(record.messages);
      const hasNewMail = points.length > 0 && record.messages.some(message => !(record.summaryMessageIds || []).includes(message.id));
      const list = el('ul', {className: 'order-mail-lines'}, points.map(item => el('li', {},
        el('strong', {}, labels[item.slot]), ' · ', item.text, ' ',
        item.messageId && sourceButton(wrap, item.messageId, 'Zdroj'))));
      const approved = latestApproved(record.changes);
      const summary = panel('Súhrn', approved && el('p', {}, el('strong', {}, 'Posledná schválená zmena'), ' · ', approved.text, ' ',
        approved.messageId && sourceButton(wrap, approved.messageId, 'Zdroj zmeny')),
        points.length ? list : !highlights.length && meta('Pridaj dohodu, otvorenú otázku alebo ďalší krok.'),
        hasNewMail && meta('Od uloženia súhrnu pribudli správy.'));
      const form = el('form', {className: 'order-mail-form'});
      const inputs = labels.map((label, slot) => {
        const item = record.summary.find(entry => entry.slot === slot);
        const input = textField(item?.text, 320, true);
        const source = messageOptions(record.messages, item?.messageId);
        form.append(field(label, input), field('Zdroj pre ' + label.toLowerCase(), source));
        return {slot, input, source};
      });
      form.append(el('button', {type: 'submit', className: 'btn btn-primary'}, 'Uložiť súhrn'));
      form.onsubmit = event => {
        event.preventDefault();
        run(() => edit(draft => {
          draft.summaryMessageIds = record.messages.map(message => message.id);
          draft.summary = inputs.map(({slot, input, source}) => ({
            slot, text: input.value.trim(), messageId: source.value,
          })).filter(item => item.text);
        }));
      };
      summary.append(el('details', {}, el('summary', {}, 'Upraviť súhrn'), form));
      if (highlights.length) {
        const excerptsPanel = el('details', {}, el('summary', {}, 'Výber z posledných mailov'),
          el('ul', {className: 'order-mail-lines'}, highlights.map(item =>
            el('li', {}, item.text, ' ', sourceButton(wrap, item.messageId, 'Zdroj')))));
        excerptsPanel.open = !points.length;
        summary.append(excerptsPanel);
      }
      return summary;
    }

    function changeForm(record, change, message) {
      const input = textField(change?.text, 500, true);
      input.required = true;
      const impact = textField(change?.impact, 250);
      const source = messageOptions(record.messages, change?.messageId || message?.id);
      const state = options(statuses.map(value => [value, value]), change?.status || statuses[0]);
      const form = el('form', {className: 'order-mail-form'}, field('Čo sa mení', input),
        field('Dopad na cenu, termín alebo výrobu', impact), field('Zdrojový mail', source), field('Stav', state),
        el('button', {type: 'submit', className: 'btn btn-primary'}, 'Uložiť zmenu'));
      form.onsubmit = event => {
        event.preventDefault();
        if (!input.value.trim()) { show('Napíš, čo sa mení.'); return; }
        run(() => edit(draft => {
          const index = draft.changes.findIndex(item => item.id === change?.id);
          if (change && index < 0) return;
          const previous = draft.changes[index];
          const now = Date.now();
          const item = {
            id: change?.id || crypto.randomUUID(), text: input.value.trim(), impact: impact.value.trim(),
            messageId: source.value, status: state.value, createdAt: previous?.createdAt || now,
            approvedAt: [statuses[1], statuses[2]].includes(state.value) ? previous?.approvedAt || now : 0,
          };
          if (index < 0) draft.changes.unshift(item);
          else draft.changes[index] = item;
        }));
      };
      return form;
    }

    function changesPanel(record) {
      const section = panel('Zmeny', !record.changes.length && meta('Zatiaľ bez zaznamenaných zmien.'));
      record.changes.forEach(change => {
        section.append(el('article', {className: 'order-mail-change'}, meta(change.status),
          el('strong', {}, change.text), change.impact && meta(change.impact),
          change.messageId && actions(sourceButton(wrap, change.messageId)),
          el('details', {}, el('summary', {}, 'Upraviť zmenu'), changeForm(record, change))));
      });
      const add = el('details', {}, el('summary', {}, 'Pridať zmenu'), changeForm(record));
      section.append(add);
      return {section, add};
    }

    function manualForm() {
      const subject = textField('', 250);
      const sender = textField('', 250);
      const body = textField('', 40000, true);
      const link = el('input', {type: 'url', maxlength: 2048});
      const date = el('input', {type: 'datetime-local'});
      const direction = options([['received', 'Prijatý mail'], ['sent', 'Odoslaný mail']], 'received');
      body.required = true;
      const form = el('form', {className: 'order-mail-form'},
        field('Smer', direction), field('Odosielateľ', sender), field('Dátum a čas', date), field('Predmet', subject),
        field('Text mailu', body), field('Odkaz na Gmail (voliteľné)', link),
        el('button', {type: 'submit', className: 'btn btn-primary'}, 'Pridať mail'));
      form.onsubmit = event => {
        event.preventDefault();
        if (!body.value.trim()) { show('Vlož text mailu.'); return; }
        run(async () => {
          const source = checkedGmailUrl(link.value.trim());
          pickerOpen = false;
          await edit(draft => {
            if (source && draft.messages.some(message => message.source === source && message.body === body.value.trim())) return;
            draft.messages.push({
              id: 'manual-' + crypto.randomUUID(), body: body.value.trim(), source, subject: subject.value.trim(),
              sender: sender.value.trim(), sent: direction.value === 'sent', at: date.value ? new Date(date.value).getTime() : 0,
              attachments: [],
            });
          });
        });
      };
      return form;
    }

    async function find(value, next = false, tryRecent = false) {
      show('Načítavam vlákna z Gmailu…');
      const session = authorization;
      const response = await gmail('threads', {q: value || '-in:drafts', maxResults: 10, ...(next && {pageToken})}, session);
      const threads = await Promise.all((response.threads || []).map(thread =>
        gmail('threads/' + encodeURIComponent(thread.id), {format: 'metadata'}, session, true)));
      const found = threads.filter(Boolean).flatMap(thread => {
        const message = (thread.messages || []).filter(item =>
          !item.labelIds?.some(label => ['DRAFT', 'SPAM', 'TRASH'].includes(label))).at(-1);
        if (!message) return [];
        return [{
          id: thread.id, subject: header(message.payload, 'Subject'), sender: header(message.payload, 'From'),
          snippet: asPlainText(thread.snippet || ''), at: Number(message.internalDate) || 0,
        }];
      });
      if (!found.length && value && tryRecent) return find('');
      results = next ? [...results, ...found] : found;
      pageToken = response.nextPageToken || '';
      query = value;
      await load();
      show('');
    }

    function gmailSetup() {
      const setup = el('details', {}, el('summary', {}, 'Nastaviť Gmail'));
      setup.open = setupOpen;
      setup.ontoggle = () => { if (setup.isConnected) setupOpen = setup.open; };
      const clientId = textField(localStorage.getItem(clientKey), 256);
      const form = el('form', {className: 'order-mail-form'},
        field('Google Client ID', clientId),
        el('a', {href:'https://github.com/sranda11/Lupana#pracovný-gmail', target:'_blank', rel:'noopener noreferrer'}, 'Ako pripojiť pracovný Gmail'),
        el('button', {type:'submit', className:'btn btn-ghost'}, 'Uložiť nastavenie'));
      form.onsubmit = event => {
        event.preventDefault();
        const value = clientId.value.trim();
        if (!/^\d+-[a-z\d-]+\.apps\.googleusercontent\.com$/i.test(value)) {
          show('Vlož platné Google Client ID.');
          return;
        }
        run(async () => {
          localStorage.setItem(clientKey, value);
          setupOpen = false;
          await load();
        });
      };
      setup.append(form);
      return setup;
    }

    function gmailOptions() {
      const choices = el('div', {className:'order-mail-picker-options'});
      if (!connected()) {
        const saved = localStorage.getItem(clientKey);
        if (saved) {
          const button = action('Pripojiť Gmail a zobraziť vlákna', () => run(async () => {
            await connect(google, saved);
            if (autoAddress) {
              pickerOpen = false;
              await sync(await storeOrder(order.id));
            } else {
              await find(initialQuery, false, true);
            }
          }), true);
          button.disabled = !google;
          choices.append(button);
          if (!google) googleClient().then(api => {
            google = api;
            button.disabled = false;
          }).catch(error => show(error.message));
        } else {
          choices.append(meta('Pracovný Gmail ešte nie je pripojený. Zatiaľ môžeš uložiť odkaz na vlákno.'));
        }
        return choices;
      }

      const search = textField(query, 250);
      search.type = 'search';
      search.placeholder = 'E-mail, meno alebo predmet';
      search.setAttribute('aria-label', 'Hľadať v Gmaile');
      const form = el('form', {className:'order-mail-search'}, search,
        el('button', {type:'submit', className:'btn btn-ghost'}, 'Hľadať'));
      form.onsubmit = event => { event.preventDefault(); run(() => find(search.value.trim())); };
      choices.append(form);
      if (query) choices.append(action('Posledné vlákna', () => run(() => find(''))));
      return choices;
    }

    function linkForm() {
      const input = el('input', {type:'url', maxlength:2048, required:'', placeholder:'https://mail.google.com/…'});
      const form = el('form', {className:'order-mail-form'}, field('Odkaz na vlákno z Gmailu', input),
        el('button', {type:'submit', className:'btn btn-primary'}, 'Pridať odkaz'));
      form.onsubmit = event => {
        event.preventDefault();
        run(async () => {
          const source = checkedGmailUrl(input.value.trim());
          if (!source) return;
          pickerOpen = false;
          await edit(draft => {
            const links = draft.links ||= [];
            if (!links.includes(source)) links.push(source);
          });
          show('Odkaz na vlákno je priradený.');
        });
      };
      return form;
    }

    function pickerPanel(record) {
      const section = panel('Komunikácia');
      const toggle = action(pickerOpen ? 'Zavrieť výber' : 'Pridať vlákno', () => {
        pickerOpen = !pickerOpen;
        const shouldFind = pickerOpen && connected() && !results;
        paint(record, true);
        if (shouldFind) run(() => find(initialQuery, false, true));
      }, !pickerOpen);
      toggle.setAttribute('aria-expanded', String(pickerOpen));
      toggle.setAttribute('aria-controls', 'order-mail-picker');
      toggle.dataset.mailPickerToggle = '';
      section.append(toggle);
      if (shared) section.append(meta('Tento e-mail je pri viacerých zákazkách. Vyber vlákno pre túto zákazku ručne.'));
      else if (autoAddress && !connected()) section.append(meta('Po pripojení pracovného Gmailu sa správy načítajú podľa ' + autoAddress + '.'));
      else if (autoAddress) section.append(meta('Automatický import pre ' + autoAddress));
      if (!pickerOpen) return section;
      const choices = el('div', {id:'order-mail-picker', className:'order-mail-picker-options'}, gmailOptions());
      if (connected() && results) {
        if (!results.length) choices.append(meta('Žiadne vlákna. Skús iný e-mail alebo predmet.'));
        for (const result of results) {
          const attached = record.threads.some(thread => thread.id === result.id);
          const title = result.subject || 'Bez predmetu';
          const row = el('button', {
            type:'button', className:'order-mail-choice',
            'aria-label': attached ? title + ' – priradené' : 'Pridať vlákno: ' + title,
            onclick: () => run(async () => {
              const session = authorization;
              const response = await gmail('threads/' + encodeURIComponent(result.id), {format:'full'}, session);
              const thread = parseThread(response, session);
              if (!thread.messages.length) throw new Error('Vo vlákne nie sú dostupné správy.');
              pickerOpen = false;
              await edit(draft => {
                draft.excludedThreads = (draft.excludedThreads || []).filter(id => id !== thread.id);
                mergeThread(draft, thread, true);
              });
              show('Vlákno je priradené k zákazke.');
            }),
          }, el('strong', {}, title),
          meta([result.sender, result.at && dateFormat.format(result.at)].filter(Boolean).join(' · ')),
          meta(attached ? 'Priradené' : result.snippet));
          row.disabled = attached;
          choices.append(row);
        }
        if (pageToken) choices.append(action('Ďalšie vlákna', () => run(() => find(query, true))));
      }
      choices.append(el('details', {}, el('summary', {}, 'Vložiť odkaz z Gmailu'), linkForm()),
        el('details', {}, el('summary', {}, 'Vložiť text správy'), manualForm()));
      if (!connected()) choices.append(gmailSetup());
      section.append(choices);
      return section;
    }

    function conversationPanel(record, addChange) {
      const messages = ordered(record.messages);
      const links = record.links || [];
      const conversation = panel('Mailové správy', !messages.length && !links.length && meta('Zatiaľ bez správ.'));
      links.forEach((source, index) => {
        conversation.append(actions(gmailSource(source, links.length > 1 ? 'Vlákno v Gmaile ' + (index + 1) : 'Vlákno v Gmaile'),
          action('Odpojiť odkaz', () => run(() => edit(draft => {
            draft.links = (draft.links || []).filter(link => link !== source);
          })))));
      });
      if (record.threads.length) {
        const assigned = el('details', {}, el('summary', {}, 'Priradené vlákna (' + record.threads.length + ')'));
        for (const thread of record.threads) {
          assigned.append(el('div', {className: 'order-mail-result'}, el('strong', {}, thread.subject), actions(
            gmailSource(gmailLink(thread.id, 'info@lupana.sk')),
            action('Odpojiť vlákno', () => {
              if (!confirm('Odpojiť vlákno a odstrániť jeho správy z tejto zákazky?')) return;
              run(() => edit(draft => {
                draft.threads = draft.threads.filter(item => item.id !== thread.id);
                const excluded = draft.excludedThreads ||= [];
                if (!excluded.includes(thread.id)) excluded.push(thread.id);
                removeMessages(draft, message => message.threadId === thread.id);
              }));
            }))));
        }
        conversation.append(assigned);
      }
      if (connected() && (autoAddress || record.threads.length)) {
        conversation.append(actions(action('Obnoviť maily', () => run(() => sync(record)))));
      }
      const bubbles = el('div', {className: 'order-mail-thread'});
      for (const message of messages) {
        const bubble = el('article', {className: 'order-mail-message' + (message.sent ? ' sent' : ''), id: 'mail-' + message.id, tabindex: '-1'},
          meta([message.sent ? 'Odoslané' : message.sender || 'Prijaté', message.at && dateFormat.format(message.at)].filter(Boolean).join(' · ')),
          message.subject && el('strong', {}, message.subject), el('p', {}, message.body || 'Obsah je dostupný v Gmaile.'),
          message.attachments.length ? meta('Prílohy · ' + message.attachments.join(', ')) : null);
        const change = el('button', {type: 'button', className: 'order-mail-link', onclick: () => addChange(message)}, 'Zaznamenať zmenu');
        const remove = !message.threadId && el('button', {type: 'button', className: 'order-mail-link', onclick: () => {
          if (!confirm('Odstrániť tento ručne vložený mail zo zákazky?')) return;
          run(() => edit(draft => removeMessages(draft, item => item.id === message.id)));
        }}, 'Odstrániť');
        bubble.append(actions(change, gmailSource(message.source), remove));
        bubbles.append(bubble);
      }
      conversation.append(bubbles);
      return conversation;
    }

    function paint(record, focusPicker = false) {
      const changes = changesPanel(record);
      content.replaceChildren(pickerPanel(record), summaryPanel(record), changes.section, conversationPanel(record, message => {
        changes.add.replaceChildren(el('summary', {}, 'Pridať zmenu zo správy'), changeForm(record, undefined, message));
        changes.add.open = true;
        changes.add.scrollIntoView({block: 'center'});
        changes.add.querySelector('textarea').focus({preventScroll: true});
      }), meta('Maily, súhrn a zmeny sú uložené v tomto prehliadači.'));
      if (focusPicker) content.querySelector('[data-mail-picker-toggle]').focus({preventScroll:true});
    }

    run(async () => {
      show('Načítavam komunikáciu…');
      const record = await storeOrder(order.id);
      if (!wrap.isConnected) return;
      if (connected() && (autoAddress || record.threads.length) && Date.now() - (changedAt.get(syncKey) || 0) > 60000) {
        await sync(record);
      } else {
        paint(record);
        show('');
      }
    });
    return wrap;
  }

  return {render, renderOverview};
})();

function renderOrderMail(order) { return orderMail.render(order); }
function renderOrderMailOverview(order, open) { return orderMail.renderOverview(order, open); }
