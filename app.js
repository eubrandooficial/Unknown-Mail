'use strict';
// Zero console.* para segurança absoluta contra vazamentos

const API = 'https://api.maildrop.cc/graphql';
const K = {
  accounts: 'voltz:accounts',
  active: 'voltz:activeId',
  last: 'voltz:lastCreation',
  theme: 'voltz:theme',
  haptic: 'voltz:haptic',
  gmail: 'voltz:gmailAlias',
  spam: 'voltz:spam'
};
const COOLDOWN = 10 * 60 * 1000;

const state = {
  active: null,
  msgs: [],
  known: new Set(),
  read: new Set(),
  spam: new Set(),
  ctl: null,
  timer: 0,
  busy: false,
  fails: 0,
  folder: 'inbox',
  query: '',
  loading: false,
  creating: false,
  modalCtl: null,
  modalReturnFocus: null,
  confirming: false
};
const live = new Set();

const $ = id => document.getElementById(id);
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'onclick') node.addEventListener('click', v);
    else node.setAttribute(k, v);
  }
  node.append(...kids.filter(k => k != null && k !== false));
  return node;
}
const btn = (iconName, label, onclick, cls = '') =>
  el('button', { class: cls || 'glass-btn', type: 'button', onclick }, icon(iconName), label);
const dots = () => el('span', { class: 'dots', 'aria-label': 'carregando' }, el('i'), el('i'), el('i'));

/* ---------- Hidratação de ícones SVG em [data-icon] ----------
   Essencial: o HTML usa data-icon em vários elementos estáticos.
   Sem isso, todos ficam sem ícone. */
function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(node => {
    if (node.dataset.iconReady) return;
    const name = node.dataset.icon;
    if (!name || !ICONS[name]) return;
    const svg = icon(name);
    node.dataset.iconReady = '1';
    // prepend: ícone antes do texto (botões, brand, summary) ou como único filho (icon-bubble, icon-only)
    node.insertBefore(svg, node.firstChild);
  });
}

/* ---------- Clipboard com fallback ---------- */
async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/* ---------- Haptic & Notificações ---------- */
function haptic(ms = 25) {
  const enabled = store.get(K.haptic) !== 'false';
  if (enabled && navigator.vibrate) {
    try { navigator.vibrate(ms); } catch {}
  }
}

let noticeTimer;
function notify(text) {
  const n = $('notice');
  if (!n) return;
  n.textContent = text;
  n.hidden = false;
  haptic(40);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { n.hidden = true; }, 4000);
}

/* ---------- LocalStorage ---------- */
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { notify('Erro ao salvar.'); } }
};

function accounts() {
  try {
    const list = JSON.parse(store.get(K.accounts) || '[]');
    return Array.isArray(list) ? list.filter(a => a && a.id && a.address) : [];
  } catch { return []; }
}
const saveAccounts = list => store.set(K.accounts, JSON.stringify(list));
const getAccount = id => accounts().find(a => a.id === id);

/* ---------- Spam local (por ID de mensagem) ---------- */
function loadSpam() {
  try {
    const arr = JSON.parse(store.get(K.spam) || '[]');
    if (Array.isArray(arr)) state.spam = new Set(arr.filter(x => typeof x === 'string'));
  } catch {}
}
function saveSpam() {
  store.set(K.spam, JSON.stringify([...state.spam]));
}

/* ---------- Geração de Credenciais ---------- */
function randomString(chars, n) {
  const limit = 2 ** 32 - (2 ** 32 % chars.length);
  const buf = new Uint32Array(1);
  return Array.from({ length: n }, () => {
    do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
    return chars[buf[0] % chars.length];
  }).join('');
}
const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/* ---------- MailDrop GraphQL ---------- */
class ApiError extends Error {
  constructor(status) { super('api'); this.status = status; }
}

async function maildropGql(query, variables = {}, signal) {
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort);
  live.add(ctl);
  const timeout = setTimeout(abort, 10000);

  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: ctl.signal,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer'
    });
    if (!res.ok) throw new ApiError(res.status);
    const json = await res.json();
    if (json.errors && json.errors.length) throw new ApiError(500);
    return json.data;
  } catch (e) {
    if (signal?.aborted) throw new DOMException('cancelado', 'AbortError');
    throw e instanceof ApiError ? e : new ApiError(0);
  } finally {
    clearTimeout(timeout);
    live.delete(ctl);
    signal?.removeEventListener('abort', abort);
  }
}

async function getMailboxAlias(mailbox, signal) {
  try {
    const data = await maildropGql(
      `query GetAlt($mailbox: String!) { altinbox(mailbox: $mailbox) }`,
      { mailbox },
      signal
    );
    return data?.altinbox ? `${data.altinbox}@maildrop.cc` : `${mailbox}@maildrop.cc`;
  } catch {
    return `${mailbox}@maildrop.cc`;
  }
}

/* ---------- Extrator de Códigos OTP / 2FA ---------- */
function extractOtpCode(text) {
  if (!text) return null;
  const otpMatch = text.match(/\b(?:\d{3}[-\s]\d{3}|\d{4,8})\b/);
  if (otpMatch) {
    const val = otpMatch[0].replace(/[-\s]/g, '');
    if (!(val.length === 4 && (val.startsWith('19') || val.startsWith('20')))) {
      return otpMatch[0];
    }
  }
  const keywordMatch = text.match(/(?:c[oó]digo|code|token|verification|pin|senha|otp)[:\s]+([A-Z0-9]{4,8})\b/i);
  if (keywordMatch && keywordMatch[1]) return keywordMatch[1];
  return null;
}

/* ---------- Criação & Cooldown ---------- */
const remaining = () => Math.max(0, Math.min(COOLDOWN, (Number(store.get(K.last)) || 0) + COOLDOWN - Date.now()));

function tick() {
  const rem = remaining();
  const s = Math.ceil(rem / 1000);
  const label = rem ? `Aguarde ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : 'Novo e-mail';
  const newBtn = $('new');
  if (newBtn) {
    const lbl = $('newLabel');
    if (lbl) lbl.textContent = state.creating ? 'Criando...' : label;
    newBtn.disabled = state.creating || rem > 0;
  }
  const bar = $('bar');
  if (bar) bar.style.transform = `scaleX(${rem ? rem / COOLDOWN : 0})`;
  const islandNew = $('islandNewBtn');
  if (islandNew) {
    const off = state.creating || rem > 0;
    islandNew.disabled = off;
    islandNew.style.opacity = off ? '0.4' : '1';
  }
}

async function create() {
  if (state.creating || remaining()) return;
  state.creating = true;
  haptic(50);
  tick();

  const run = async () => {
    if (remaining()) return;
    const mailbox = 'unk' + randomString(CHARS, 12);
    const publicAddress = await getMailboxAlias(mailbox);

    store.set(K.last, String(Date.now()));
    const current = accounts();
    saveAccounts([...current, { id: mailbox, user: mailbox, address: publicAddress }]);
    select(mailbox);
    notify('Novo endereço gerado!');
  };

  try {
    await (navigator.locks ? navigator.locks.request('voltz-create', run) : run());
  } catch {
    notify('Erro ao gerar caixa temporária.');
  } finally {
    state.creating = false;
    tick();
  }
}

function removeAccount(id) {
  const rest = accounts().filter(a => a.id !== id);
  saveAccounts(rest);
  haptic(40);
  if (state.active === id) select(rest[0]?.id || null);
  else render();
}

/* ---------- Polling & Seleção ---------- */
function select(id) {
  clearTimeout(state.timer);
  state.ctl?.abort();
  closeModal();
  haptic(20);
  Object.assign(state, {
    active: id,
    ctl: new AbortController(),
    msgs: [],
    known: new Set(),
    busy: false,
    fails: 0,
    loading: true,
    confirming: false
  });
  store.set(K.active, id || '');
  render();
  updateIsland();
  poll();
}

async function poll() {
  clearTimeout(state.timer);
  const id = state.active;
  const ctl = state.ctl;
  if (!id || state.busy || document.hidden || ctl.signal.aborted) return;

  state.busy = true;
  let delay = 9000;
  const stale = () => ctl !== state.ctl || id !== state.active;

  try {
    const data = await maildropGql(
      `query GetInbox($mailbox: String!) {
        inbox(mailbox: $mailbox) {
          id
          subject
          date
          headerfrom
        }
      }`,
      { mailbox: id },
      ctl.signal
    );

    if (stale()) return;

    const list = data?.inbox || [];
    state.msgs = list.map(m => ({
      id: String(m.id),
      from: { address: m.headerfrom || 'Remetente anônimo' },
      subject: m.subject || '(sem assunto)',
      otp: extractOtpCode(m.subject),
      createdAt: m.date || new Date().toISOString()
    }));

    state.loading = false;
    state.fails = 0;
    renderList();
    updateIsland();
  } catch (e) {
    if (stale() || e.name === 'AbortError') return;
    delay = Math.min(8000 * 2 ** state.fails++, 60000);
  } finally {
    if (!stale()) {
      state.busy = false;
      state.timer = setTimeout(poll, delay);
    }
  }
}

/* ---------- Ilha Flutuante ---------- */
function updateIsland() {
  const acc = getAccount(state.active);
  const addrEl = $('islandAddress');
  const avatarEl = $('islandAvatar');
  const dotEl = $('islandUnreadDot');

  if (!acc) {
    if (addrEl) addrEl.textContent = 'Sem e-mail';
    if (avatarEl) avatarEl.textContent = '-';
    if (dotEl) dotEl.hidden = true;
    renderIslandMenu();
    return;
  }

  if (addrEl) addrEl.textContent = acc.address;
  if (avatarEl) avatarEl.textContent = (acc.address[0] || 'U').toUpperCase();

  const unreadCount = state.msgs.filter(m => !state.read.has(m.id)).length;
  if (dotEl) dotEl.hidden = unreadCount === 0;

  renderIslandMenu();
}

function renderIslandMenu() {
  const list = $('islandAccountsList');
  if (!list) return;
  const accs = accounts();
  if (!accs.length) {
    list.replaceChildren(el('li', { style: 'padding: 14px; text-align: center; color: var(--text-muted); font-size: .88rem;', text: 'Nenhuma caixa criada' }));
    return;
  }
  list.replaceChildren(...accs.map(a => {
    const active = a.id === state.active;
    return el('li', {},
      el('button', {
        type: 'button',
        class: 'account-card-btn' + (active ? ' active' : ''),
        onclick: () => {
          select(a.id);
          const m = $('islandMenu'); if (m) m.hidden = true;
        }
      },
      icon('mail'),
      el('span', { text: a.address })
    ));
  }));
}

/* ---------- Interface & Renderização ---------- */
function renderSidebar() {
  const host = $('accounts');
  if (!host) return;
  host.replaceChildren(...accounts().map(a => {
    const b = el('button', {
      type: 'button',
      class: 'account-card-btn' + (a.id === state.active ? ' active' : ''),
      title: a.address,
      onclick: () => select(a.id)
    }, icon('mail'), el('span', { text: a.address }));
    return el('li', {}, b);
  }));
}

function empty(title, hint) {
  return el('div', { class: 'empty-hero' }, icon('mail'), el('h3', { text: title }), el('p', { text: hint }));
}

function errorState(message, retryFn) {
  return el('div', { class: 'empty-hero', style: 'padding: clamp(30px, 6vw, 50px) 20px;' },
    icon('mail'),
    el('h3', { text: 'Algo deu errado' }),
    el('p', { text: message }),
    retryFn ? btn('back', 'Tentar novamente', retryFn, 'glass-btn secondary sm') : null
  );
}

function render() {
  renderSidebar();
  const acc = getAccount(state.active);
  if (!acc) {
    $('view').replaceChildren(empty('Nenhuma caixa aberta', 'Toque no botão flutuante "+" para gerar um endereço descartável'));
    updateIsland();
    return;
  }

  const copy = btn('copy', 'Copiar', async () => {
    const ok = await copyText(acc.address);
    notify(ok ? 'Endereço copiado!' : 'Copie o endereço manualmente.');
  }, 'glass-btn primary sm');

  const askDelete = btn('trash', 'Excluir', () => { state.confirming = true; render(); }, 'glass-btn danger sm');
  const search = el('input', { class: 'search-bar-input', type: 'search', placeholder: 'Buscar mensagens ou códigos...', 'aria-label': 'Buscar mensagens' });
  search.value = state.query;
  search.oninput = () => { state.query = search.value; renderList(); };

  const parts = [
    el('div', { class: 'liquid-card address-banner' },
      el('span', { class: 'active-address-text', text: acc.address }),
      copy,
      askDelete
    )
  ];

  if (state.confirming) {
    parts.push(el('div', { class: 'liquid-card', style: 'padding: 16px; border: 1px dashed var(--danger);' },
      el('p', { text: 'Deseja remover este e-mail do histórico deste navegador?' }),
      el('div', { style: 'display:flex; gap:10px; margin-top:10px; flex-wrap:wrap;' },
        btn('trash', 'Sim, excluir', () => removeAccount(acc.id), 'glass-btn danger sm'),
        btn('back', 'Cancelar', () => { state.confirming = false; render(); }, 'glass-btn secondary sm'))));
  }

  parts.push(search, el('div', { id: 'list' }));

  $('view').replaceChildren(...parts);
  renderList();
  updateIsland();
  tick();
}

const dateStr = s => {
  const d = new Date(s);
  return isNaN(d) ? '' : d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
};

/* ---------- Pastas & Listagem de Mensagens ---------- */
const FOLDERS = [
  ['inbox', 'Entrada', 'inbox'],
  ['codes', 'Códigos OTP', 'key'],
  ['promo', 'Promoções', 'tag'],
  ['spam', 'Spam', 'shield']
];

function folderOf(m) {
  if (state.spam.has(m.id)) return 'spam';
  if (m.otp) return 'codes';
  const text = (m.subject || '').toLowerCase();
  if (/c[oó]digo|\bcode\b|verif|confirm|ativ[ae]|\botp\b|pin\b/i.test(text)) return 'codes';
  if (/promo|oferta|desconto|news|cupom/i.test(text)) return 'promo';
  if (/loteria|pr[eê]mio|bitcoin|cripto|casino|aposta|ganhou/i.test(text)) return 'spam';
  return 'inbox';
}

function renderFolders() {
  const host = $('folders');
  if (!host) return;
  host.replaceChildren(...FOLDERS.map(([key, label, iconName]) => {
    const unread = state.msgs.filter(m => folderOf(m) === key && !state.read.has(m.id)).length;
    const b = el('button', {
      type: 'button',
      class: 'folder-pill' + (key === state.folder ? ' active' : ''),
      onclick: () => {
        state.folder = key;
        haptic(25);
        closeModal();
        renderList();
      }
    }, icon(iconName), el('span', { text: label }));
    if (unread) b.append(el('span', { class: 'pill-count', text: String(unread) }));
    return b;
  }));
}

function renderList() {
  renderFolders();
  const list = $('list');
  if (!list) return;
  if (state.loading) return list.replaceChildren(dots());

  const q = state.query.toLowerCase();
  const shown = state.msgs.filter(m => folderOf(m) === state.folder && `${m.from.address} ${m.subject}`.toLowerCase().includes(q));

  if (!shown.length) return list.replaceChildren(empty('Caixa Vazia', 'Aguardando novas mensagens chegarem neste endereço...'));

  list.replaceChildren(...shown.map(m => {
    const isUnread = !state.read.has(m.id);
    const card = el('button', {
      type: 'button',
      class: 'liquid-card msg-liquid-row' + (isUnread ? ' unread' : ''),
      onclick: () => openMessage(m)
    },
      el('span', { class: 'msg-avatar', text: (m.from.address[0] || 'U').toUpperCase() }),
      el('span', { class: 'msg-who', text: m.from.address }),
      el('small', { class: 'msg-date', text: dateStr(m.createdAt) }),
      el('strong', { class: 'msg-subj', text: m.subject || '(sem assunto)' })
    );

    if (m.otp) {
      card.append(el('span', { class: 'otp-badge-tag' }, icon('key'), el('span', { text: `OTP: ${m.otp}` })));
    }

    return card;
  }));
}

/* ---------- Sanitização Segura ---------- */
const ALLOWED = new Set('p br a strong b em i u ul ol li blockquote code pre h1 h2 h3 h4 h5 h6 table thead tbody tr th td hr'.split(' '));
const DROP = new Set('script style iframe object embed form input button svg math link meta base noscript textarea select'.split(' '));

function safeUrl(value) {
  const s = (value || '').trim();
  if (!/^(https?:|mailto:)/i.test(s)) return null;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') ? u.href : null;
  } catch { return null; }
}

function sanitize(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = document.createDocumentFragment();

  (function walk(from, to, depth) {
    if (depth > 120) return;
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) { to.append(document.createTextNode(node.data)); continue; }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = node.localName;
      if (DROP.has(tag)) continue;
      if (!ALLOWED.has(tag)) { walk(node, to, depth + 1); continue; }

      const clean = document.createElement(tag);
      if (tag === 'a') {
        const href = safeUrl(node.getAttribute('href'));
        if (href) clean.setAttribute('href', href);
        clean.setAttribute('target', '_blank');
        clean.setAttribute('rel', 'noopener noreferrer nofollow');
      }
      walk(node, clean, depth + 1);
      to.append(clean);
    }
  })(doc.body, out, 0);

  return out;
}

/* ---------- Leitura & Extrator de OTP ---------- */
async function openMessage(m) {
  const id = state.active;
  state.modalCtl?.abort();
  const ctl = state.modalCtl = new AbortController();
  haptic(30);

  state.modalReturnFocus = document.activeElement;
  $('mSubject').textContent = m.subject || '(sem assunto)';
  $('mMeta').textContent = `${m.from.address} • ${dateStr(m.createdAt)}`;
  $('mBody').replaceChildren(dots());
  $('mOtpBanner').hidden = true;

  const isSpam = state.spam.has(m.id);
  $('mSpam').textContent = isSpam ? 'Mover p/ Entrada' : 'Marcar Spam';
  $('mSpam').onclick = () => toggleSpam(m);
  $('mDelete').onclick = () => deleteMessage(id, m.id);

  $('modal').hidden = false;
  $('mClose').focus();

  try {
    const data = await maildropGql(
      `query GetMessage($mailbox: String!, $id: String!) {
        message(mailbox: $mailbox, id: $id) {
          id
          subject
          date
          headerfrom
          data
          html
        }
      }`,
      { mailbox: id, id: m.id },
      ctl.signal
    );

    if (ctl !== state.modalCtl || id !== state.active) return;
    state.read.add(m.id);
    renderList();
    updateIsland();

    const full = data?.message || { data: 'Mensagem vazia.' };
    const otpFound = m.otp || extractOtpCode(full.data) || extractOtpCode(full.html);

    if (otpFound) {
      $('mOtpCode').textContent = otpFound;
      $('mOtpBanner').hidden = false;
      $('mCopyOtp').onclick = async () => {
        const ok = await copyText(otpFound);
        notify(ok ? `Código ${otpFound} copiado!` : `Código: ${otpFound}`);
      };
    }

    if (full.html && full.html.trim()) {
      $('mBody').replaceChildren(sanitize(full.html));
    } else {
      $('mBody').replaceChildren(el('pre', { style: 'white-space:pre-wrap; font-family: inherit;', text: full.data || 'Sem texto.' }));
    }
  } catch (e) {
    if (ctl !== state.modalCtl || e.name === 'AbortError') return;
    $('mBody').replaceChildren(errorState('Não foi possível carregar a mensagem.', () => openMessage(m)));
  }
}

function toggleSpam(m) {
  if (state.spam.has(m.id)) {
    state.spam.delete(m.id);
    notify('Movido para a entrada.');
  } else {
    state.spam.add(m.id);
    notify('Marcado como spam.');
  }
  saveSpam();
  haptic(35);
  closeModal();
}

function closeModal() {
  state.modalCtl?.abort();
  state.modalCtl = null;
  $('mOtpBanner').hidden = true;
  if (!$('modal').hidden) {
    $('modal').hidden = true;
    $('mBody').replaceChildren();
    renderList();
    if (state.modalReturnFocus && state.modalReturnFocus.isConnected) {
      try { state.modalReturnFocus.focus(); } catch {}
    }
    state.modalReturnFocus = null;
  }
}

async function deleteMessage(mailbox, messageId) {
  $('mDelete').disabled = true;
  haptic(45);
  try {
    await maildropGql(
      `mutation DelMessage($mailbox: String!, $id: String!) {
        delete(mailbox: $mailbox, id: $id)
      }`,
      { mailbox, id: messageId },
      state.ctl?.signal
    );
    state.msgs = state.msgs.filter(x => x.id !== messageId);
    state.read.delete(messageId);
    state.spam.delete(messageId);
    saveSpam();
    closeModal();
    renderList();
    notify('Mensagem excluída.');
  } catch {
    notify('Erro ao excluir mensagem.');
  } finally {
    $('mDelete').disabled = false;
  }
}

/* ---------- Gerador para o Discord (Home) ---------- */
function setupDiscordHomeHelper() {
  const input = $('homeGmailInput');
  const genBtn = $('homeGmailGenBtn');
  const resBox = $('homeGmailResult');
  const resText = $('homeGmailResultText');
  const copyBtn = $('homeGmailCopyBtn');

  if (!genBtn) return;

  genBtn.onclick = () => {
    const val = (input.value || '').trim();
    if (!val.includes('@gmail.com')) {
      notify('Digite um e-mail @gmail.com válido');
      input.focus();
      return;
    }
    const [user] = val.split('@');
    const randomSuffix = Math.floor(Math.random() * 899 + 100);
    let dotted = user;
    if (user.length > 3) {
      const pos = Math.floor(Math.random() * (user.length - 2)) + 1;
      dotted = user.slice(0, pos) + '.' + user.slice(pos);
    }
    const finalVariant = Math.random() > 0.5 ? `${dotted}@gmail.com` : `${user}+dc${randomSuffix}@gmail.com`;

    resText.textContent = finalVariant;
    resBox.hidden = false;
    haptic(30);
  };

  copyBtn.onclick = async () => {
    const text = resText.textContent;
    if (!text) return;
    const ok = await copyText(text);
    notify(ok ? 'E-mail copiado! Cole no cadastro do Discord.' : 'Copie manualmente o e-mail exibido.');
  };
}

/* ---------- Painel de Configurações ---------- */
function setupSettings() {
  const modal = $('settingsModal');
  const openHeader = $('headerSettingsBtn');
  const openIsland = $('islandSettingsBtn');
  const closeBtn = $('settingsClose');
  const themeToggle = $('themeToggleBtn');
  const hapticCheck = $('hapticToggle');
  const clearBtn = $('clearAllBtn');
  const openHelper = $('openDiscordHelperBtn');

  const open = () => { modal.hidden = false; haptic(25); };
  const close = () => { modal.hidden = true; };

  openHeader?.addEventListener('click', open);
  openIsland?.addEventListener('click', open);
  closeBtn?.addEventListener('click', close);
  modal?.addEventListener('click', e => { if (e.target === modal) close(); });

  hapticCheck.checked = store.get(K.haptic) !== 'false';
  hapticCheck.onchange = () => {
    store.set(K.haptic, hapticCheck.checked ? 'true' : 'false');
    haptic(40);
  };

  const updateThemeBtn = () => {
    const isDark = document.documentElement.dataset.theme === 'dark';
    themeToggle.textContent = isDark ? 'Modo Caramelo' : 'Modo Dark OLED';
  };
  updateThemeBtn();

  themeToggle.onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set(K.theme, next);
    updateThemeBtn();
    haptic(35);
  };

  clearBtn.onclick = () => {
    if (confirm('Tem certeza? Isso apagará todas as caixas salvas neste navegador.')) {
      store.set(K.accounts, '[]');
      store.set(K.active, '');
      store.set(K.spam, '[]');
      state.spam = new Set();
      state.read = new Set();
      select(null);
      close();
      notify('Histórico limpo com sucesso.');
    }
  };

  openHelper.onclick = () => {
    close();
    location.hash = '#gerador-discord';
  };
}

/* ---------- Interações da Ilha Flutuante ---------- */
function setupIslandEvents() {
  const trigger = $('islandInboxTrigger');
  const menu = $('islandMenu');
  const closeMenu = $('islandMenuClose');
  const newBtn = $('islandNewBtn');
  const copyBtn = $('islandCopyBtn');

  trigger?.addEventListener('click', () => {
    menu.hidden = !menu.hidden;
    haptic(25);
  });

  closeMenu?.addEventListener('click', () => {
    menu.hidden = true;
  });

  newBtn?.addEventListener('click', () => create());

  copyBtn?.addEventListener('click', async () => {
    const acc = getAccount(state.active);
    if (!acc) return;
    const ok = await copyText(acc.address);
    notify(ok ? 'Endereço copiado!' : 'Copie o endereço manualmente.');
  });

  document.addEventListener('click', e => {
    if (!menu.hidden && !menu.contains(e.target) && !trigger.contains(e.target)) {
      menu.hidden = true;
    }
  });
}

/* ---------- Inicialização Geral ---------- */
function setupGlobalEvents() {
  $('new').onclick = () => create();
  $('mClose').onclick = closeModal;
  $('modal').onclick = e => { if (e.target === $('modal')) closeModal(); };

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeModal();
      $('settingsModal').hidden = true;
      $('islandMenu').hidden = true;
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(state.timer);
    else poll();
  });
}

function route() {
  const app = location.hash === '#app';
  $('home').hidden = app;
  $('app').hidden = !app;
  document.body.dataset.view = app ? 'app' : 'home';
  const target = !app && location.hash.length > 1 ? document.getElementById(location.hash.slice(1)) : null;
  if (target) target.scrollIntoView();
  else scrollTo(0, 0);
}

function setupReveal() {
  const reveal = new IntersectionObserver(entries => entries.forEach(e => {
    if (e.isIntersecting) { e.target.classList.add('in'); reveal.unobserve(e.target); }
  }));
  document.querySelectorAll('.reveal').forEach(n => reveal.observe(n));
}

/* ---------- Bootstrap ---------- */
hydrateIcons();
loadSpam();
setupGlobalEvents();
setupDiscordHomeHelper();
setupSettings();
setupIslandEvents();
setupReveal();
addEventListener('hashchange', route);
setInterval(tick, 1000);
route();

const existing = accounts();
const savedId = store.get(K.active);
select(existing.some(a => a.id === savedId) ? savedId : (existing[0]?.id || null));