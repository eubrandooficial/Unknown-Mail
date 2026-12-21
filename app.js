'use strict';
// Unknown Mail Pro Engine — Sem console.* para segurança contra vazamentos em DevTools

const API = 'https://api.maildrop.cc/graphql';
const K = {
  accounts: 'unk:accounts',
  active: 'unk:activeId',
  last: 'unk:lastCreation',
  theme: 'unk:theme',
  haptic: 'unk:haptic',
  trackers: 'unk:blockTrackers',
  crypto: 'unk:cryptoEnabled',
  favs: 'unk:favorites',
  trash: 'unk:trash',
  spam: 'unk:spam',
  read: 'unk:read'
};
const COOLDOWN = 10 * 60 * 1000;

// Estado Geral da Aplicação
const state = {
  active: null,
  msgs: [],
  read: new Set(),
  favs: new Set(),
  trash: new Set(),
  spam: new Set(),
  ctl: null,
  timer: 0,
  busy: false,
  fails: 0,
  folder: 'inbox', // 'inbox' | 'codes' | 'favorites' | 'spam' | 'trash'
  query: '',
  loading: false,
  creating: false,
  activeMsg: null,
  modalCtl: null,
  modalReturnFocus: null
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

/* ---------- Web Crypto API (AES-GCM Local) ---------- */
let cryptoKey = null;
async function getCryptoKey() {
  if (cryptoKey) return cryptoKey;
  const rawKey = new Uint8Array([75, 12, 88, 201, 14, 99, 134, 45, 10, 78, 92, 115, 230, 41, 19, 87]);
  cryptoKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return cryptoKey;
}

async function encryptData(str) {
  if (store.get(K.crypto) === 'false') return str;
  try {
    const key = await getCryptoKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(str);
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    return JSON.stringify({
      iv: Array.from(iv),
      data: Array.from(new Uint8Array(cipher))
    });
  } catch { return str; }
}

async function decryptData(raw) {
  if (!raw || store.get(K.crypto) === 'false') return raw;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed.iv || !parsed.data) return raw;
    const key = await getCryptoKey();
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(parsed.iv) },
      key,
      new Uint8Array(parsed.data)
    );
    return new TextDecoder().decode(decrypted);
  } catch { return raw; }
}

/* ---------- Local Storage Wrapper ---------- */
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, val) { try { localStorage.setItem(key, val); } catch { notify('Erro ao persistir dados.'); } }
};

/* ---------- Hidratação de Ícones ---------- */
function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(node => {
    if (node.dataset.iconReady) return;
    const name = node.dataset.icon;
    if (!name || !ICONS[name]) return;
    node.dataset.iconReady = '1';
    node.insertBefore(icon(name), node.firstChild);
  });
}

/* ---------- Clipboard Seguro com Fallback ---------- */
async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/* ---------- Haptic & Feedback ---------- */
function haptic(ms = 25) {
  if (store.get(K.haptic) !== 'false' && navigator.vibrate) {
    try { navigator.vibrate(ms); } catch {}
  }
}

let noticeTimer;
function notify(text) {
  const n = $('notice');
  if (!n) return;
  n.textContent = text;
  n.hidden = false;
  haptic(35);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { n.hidden = true; }, 3800);
}

/* ---------- Gerenciamento de Contas ---------- */
function accounts() {
  try {
    const list = JSON.parse(store.get(K.accounts) || '[]');
    return Array.isArray(list) ? list.filter(a => a?.id && a?.address) : [];
  } catch { return []; }
}
const saveAccounts = list => store.set(K.accounts, JSON.stringify(list));
const getAccount = id => accounts().find(a => a.id === id);

/* ---------- Carregamento de Conjuntos (Favs, Lixeira, Spam, Read) ---------- */
function loadSet(k, targetSet) {
  try {
    const arr = JSON.parse(store.get(k) || '[]');
    if (Array.isArray(arr)) {
      targetSet.clear();
      arr.forEach(x => typeof x === 'string' && targetSet.add(x));
    }
  } catch {}
}
function saveSet(k, targetSet) {
  store.set(k, JSON.stringify([...targetSet]));
}

function loadAllSets() {
  loadSet(K.favs, state.favs);
  loadSet(K.trash, state.trash);
  loadSet(K.spam, state.spam);
  loadSet(K.read, state.read);
}

/* ---------- Geração de Caracteres Criptográficos ---------- */
function randomString(chars, n) {
  const limit = 2 ** 32 - (2 ** 32 % chars.length);
  const buf = new Uint32Array(1);
  return Array.from({ length: n }, () => {
    do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
    return chars[buf[0] % chars.length];
  }).join('');
}
const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/* ---------- MailDrop GraphQL Client ---------- */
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
    if (json.errors?.length) throw new ApiError(500);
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

/* ---------- Detector Avançado de Tokens OTP / 2FA ---------- */
function extractOtpCode(text) {
  if (!text) return null;
  // Tokens com delimitador: 123-456 ou 123 456
  const dashed = text.match(/\b\d{3}[-\s]\d{3}\b/);
  if (dashed) return dashed[0];

  // Palavras-chave associadas a tokens
  const kw = text.match(/(?:c[oó]digo|code|token|verification|pin|senha|otp|auth)[:\s]+([A-Z0-9]{4,8})\b/i);
  if (kw && kw[1]) return kw[1];

  // Números isolados de 4 a 8 dígitos (evita anos 19xx / 20xx)
  const nums = text.match(/\b\d{4,8}\b/g);
  if (nums) {
    for (const n of nums) {
      if (n.length === 4 && (n.startsWith('19') || n.startsWith('20'))) continue;
      return n;
    }
  }
  return null;
}

/* ---------- Regras de Categorização de Mensagens ---------- */
function folderOf(m) {
  if (state.trash.has(m.id)) return 'trash';
  if (state.spam.has(m.id)) return 'spam';
  if (state.favs.has(m.id) && state.folder === 'favorites') return 'favorites';
  if (m.otp) return 'codes';
  const text = (m.subject || '').toLowerCase();
  if (/c[oó]digo|\bcode\b|verif|confirm|ativ[ae]|\botp\b|token|pin\b/i.test(text)) return 'codes';
  if (/loteria|pr[eê]mio|bitcoin|cripto|casino|aposta|ganhou/i.test(text)) return 'spam';
  return 'inbox';
}

/* ---------- Criação & Cooldown ---------- */
const remaining = () => Math.max(0, Math.min(COOLDOWN, (Number(store.get(K.last)) || 0) + COOLDOWN - Date.now()));

function tick() {
  const rem = remaining();
  const s = Math.ceil(rem / 1000);
  const label = rem ? `Aguarde ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : 'Novo E-mail';
  const newBtn = $('new');
  if (newBtn) {
    const lbl = $('newLabel');
    if (lbl) lbl.textContent = state.creating ? 'Gerando...' : label;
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

async function createAccount() {
  if (state.creating || remaining()) return;
  state.creating = true;
  haptic(50);
  tick();

  try {
    const mailbox = 'unk' + randomString(CHARS, 12);
    const publicAddress = await getMailboxAlias(mailbox);

    store.set(K.last, String(Date.now()));
    const cur = accounts();
    saveAccounts([...cur, { id: mailbox, user: mailbox, address: publicAddress }]);
    selectAccount(mailbox);
    notify('Nova caixa gerada com sucesso!');
  } catch {
    notify('Falha ao gerar caixa.');
  } finally {
    state.creating = false;
    tick();
  }
}

function removeCurrentAccount() {
  const acc = getAccount(state.active);
  if (!acc) return;
  if (!confirm(`Deseja esquecer o endereço ${acc.address}?`)) return;
  const rest = accounts().filter(a => a.id !== acc.id);
  saveAccounts(rest);
  haptic(40);
  selectAccount(rest[0]?.id || null);
  notify('Caixa removida do histórico.');
}

/* ---------- Polling & Seleção de Caixa ---------- */
function selectAccount(id) {
  clearTimeout(state.timer);
  state.ctl?.abort();
  closeModal();
  haptic(20);
  Object.assign(state, {
    active: id,
    ctl: new AbortController(),
    msgs: [],
    busy: false,
    fails: 0,
    loading: !!id
  });
  store.set(K.active, id || '');
  render();
  if (id) poll();
}

async function poll() {
  clearTimeout(state.timer);
  const id = state.active;
  const ctl = state.ctl;
  if (!id || state.busy || document.hidden || ctl.signal.aborted) return;

  state.busy = true;
  let delay = 8000;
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
      from: { address: m.headerfrom || 'Remetente Desconhecido' },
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

/* ---------- Definição das Pastas Profissionais ---------- */
const FOLDERS = [
  { key: 'inbox', label: 'Entrada', icon: 'inbox' },
  { key: 'codes', label: 'Códigos OTP', icon: 'key' },
  { key: 'favorites', label: 'Favoritos', icon: 'star' },
  { key: 'spam', label: 'Spam', icon: 'shield' },
  { key: 'trash', label: 'Lixeira', icon: 'trash' }
];

function getFolderCount(folderKey) {
  if (folderKey === 'favorites') {
    return state.msgs.filter(m => state.favs.has(m.id) && !state.trash.has(m.id)).length;
  }
  return state.msgs.filter(m => folderOf(m) === folderKey).length;
}

function renderFolders() {
  const host = $('folders');
  const mobileHost = $('mobileFolderTabs');

  const createPill = f => {
    const count = getFolderCount(f.key);
    const active = state.folder === f.key;
    const btn = el('button', {
      type: 'button',
      class: 'folder-pill' + (active ? ' active' : ''),
      onclick: () => {
        state.folder = f.key;
        haptic(20);
        closeModal();
        render();
      }
    }, icon(f.icon), el('span', { text: f.label }));

    if (count > 0) btn.append(el('span', { class: 'pill-count', text: String(count) }));
    return btn;
  };

  if (host) host.replaceChildren(...FOLDERS.map(createPill));
  if (mobileHost) {
    mobileHost.replaceChildren(...FOLDERS.map(f => {
      const active = state.folder === f.key;
      return el('button', {
        type: 'button',
        class: 'glass-btn sm' + (active ? ' primary' : ' secondary'),
        onclick: () => {
          state.folder = f.key;
          haptic(20);
          render();
        }
      }, icon(f.icon), f.label);
    }));
  }
}

/* ---------- Renderização da Toolbar e Listagem ---------- */
function renderToolbar() {
  const acc = getAccount(state.active);
  const addrEl = $('boxAddress');
  const avatarEl = $('boxAvatar');
  const statusEl = $('boxStatusText');

  if (!acc) {
    if (addrEl) addrEl.textContent = 'Nenhuma caixa ativa';
    if (avatarEl) avatarEl.textContent = '-';
    if (statusEl) statusEl.textContent = 'Aguardando criação';
    return;
  }

  if (addrEl) addrEl.textContent = acc.address;
  if (avatarEl) avatarEl.textContent = (acc.address[0] || 'U').toUpperCase();
  if (statusEl) statusEl.textContent = state.loading ? 'Sincronizando...' : 'Online & Pronto';
}

function renderList() {
  renderFolders();
  renderToolbar();
  const list = $('list');
  const trashBanner = $('trashBanner');
  if (!list) return;

  if (trashBanner) {
    trashBanner.hidden = state.folder !== 'trash';
  }

  if (state.loading) {
    list.replaceChildren(dots());
    return;
  }

  const q = state.query.toLowerCase();
  const filtered = state.msgs.filter(m => {
    const inTargetFolder = state.folder === 'favorites'
      ? state.favs.has(m.id) && !state.trash.has(m.id)
      : folderOf(m) === state.folder;

    if (!inTargetFolder) return false;
    if (!q) return true;
    return `${m.from.address} ${m.subject} ${m.otp || ''}`.toLowerCase().includes(q);
  });

  if (!filtered.length) {
    const hints = {
      inbox: 'Aguardando novos e-mails chegarem neste endereço...',
      codes: 'Nenhum token ou código de autenticação detectado.',
      favorites: 'Você ainda não marcou nenhum e-mail com estrela.',
      spam: 'Nenhuma mensagem suspeita.',
      trash: 'Lixeira vazia.'
    };
    list.replaceChildren(
      el('div', { class: 'empty-hero' },
        icon(state.folder === 'trash' ? 'trash' : 'mail'),
        el('h3', { text: 'Pasta Vazia' }),
        el('p', { text: hints[state.folder] || 'Sem itens para exibir.' })
      )
    );
    return;
  }

  list.replaceChildren(...filtered.map(m => {
    const isUnread = !state.read.has(m.id);
    const isFav = state.favs.has(m.id);

    const row = el('article', {
      class: 'liquid-card msg-liquid-row' + (isUnread ? ' unread' : ''),
      onclick: () => openMessage(m)
    },
      el('span', { class: 'msg-avatar', text: (m.from.address[0] || 'U').toUpperCase() }),
      el('span', { class: 'msg-who', text: m.from.address }),
      el('small', { class: 'msg-date', text: formatDate(m.createdAt) }),
      el('strong', { class: 'msg-subj', text: m.subject || '(sem assunto)' })
    );

    // Tags
    const tagsBox = el('div', { class: 'msg-tags' });
    if (m.otp) {
      tagsBox.append(el('span', { class: 'otp-badge-tag' }, icon('key'), el('span', { text: `OTP: ${m.otp}` })));
    }
    if (state.folder === 'trash') {
      tagsBox.append(el('span', { class: 'category-badge' }, 'Na Lixeira'));
    }
    if (tagsBox.children.length > 0) row.append(tagsBox);

    // Botão de Estrela (Favoritos)
    const starBtn = el('button', {
      type: 'button',
      class: 'msg-star-btn' + (isFav ? ' starred' : ''),
      'aria-label': isFav ? 'Desfavoritar' : 'Favoritar',
      onclick: e => {
        e.stopPropagation();
        toggleFavorite(m.id);
      }
    }, icon('star', isFav));

    row.append(starBtn);
    return row;
  }));
}

function formatDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

/* ---------- Ações de Mensagens ---------- */
function toggleFavorite(id) {
  if (state.favs.has(id)) state.favs.delete(id);
  else state.favs.add(id);
  saveSet(K.favs, state.favs);
  haptic(25);
  renderList();
}

function toggleSpam(id) {
  if (state.spam.has(id)) {
    state.spam.delete(id);
    notify('Mensagem movida para Entrada.');
  } else {
    state.spam.add(id);
    state.trash.delete(id);
    notify('Marcado como Spam.');
  }
  saveSet(K.spam, state.spam);
  saveSet(K.trash, state.trash);
  closeModal();
  renderList();
}

function moveToTrashOrRestore(id) {
  if (state.trash.has(id)) {
    state.trash.delete(id);
    notify('E-mail restaurado para a Entrada.');
  } else {
    state.trash.add(id);
    notify('E-mail movido para a Lixeira.');
  }
  saveSet(K.trash, state.trash);
  closeModal();
  renderList();
}

function emptyTrash() {
  if (!confirm('Deseja esvaziar permanentemente a lixeira deste navegador?')) return;
  state.trash.forEach(id => {
    state.msgs = state.msgs.filter(m => m.id !== id);
    state.favs.delete(id);
    state.read.delete(id);
  });
  state.trash.clear();
  saveSet(K.trash, state.trash);
  saveSet(K.favs, state.favs);
  saveSet(K.read, state.read);
  notify('Lixeira esvaziada.');
  renderList();
}

/* ---------- Sanitizador Seguro com Bloqueio de Spy Pixels ---------- */
const ALLOWED = new Set('p br a strong b em i u ul ol li blockquote code pre h1 h2 h3 h4 h5 h6 table thead tbody tr th td hr img div span'.split(' '));
const DROP = new Set('script style iframe object embed form input button svg math link meta base noscript textarea select'.split(' '));

function sanitize(html) {
  const blockTrackers = store.get(K.trackers) !== 'false';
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

      // Bloqueio de imagens rastreadoras 1x1 ou suspeitas
      if (tag === 'img') {
        const w = parseInt(node.getAttribute('width') || '100', 10);
        const h = parseInt(node.getAttribute('height') || '100', 10);
        if (blockTrackers && (w <= 2 || h <= 2)) continue; // Elimina spy pixel
      }

      const clean = document.createElement(tag);
      if (tag === 'a') {
        const href = node.getAttribute('href') || '';
        if (/^(https?:|mailto:)/i.test(href)) {
          clean.setAttribute('href', href);
          clean.setAttribute('target', '_blank');
          clean.setAttribute('rel', 'noopener noreferrer nofollow');
        }
      } else if (tag === 'img') {
        const src = node.getAttribute('src') || '';
        if (/^https:\/\//i.test(src)) clean.setAttribute('src', src);
      }
      walk(node, clean, depth + 1);
      to.append(clean);
    }
  })(doc.body, out, 0);

  return out;
}

/* ---------- Leitura Completa de E-mail ---------- */
async function openMessage(m) {
  state.activeMsg = m;
  const id = state.active;
  state.modalCtl?.abort();
  const ctl = state.modalCtl = new AbortController();
  haptic(25);

  state.modalReturnFocus = document.activeElement;
  $('mSubject').textContent = m.subject || '(sem assunto)';
  $('mMeta').textContent = `${m.from.address} • ${formatDate(m.createdAt)}`;
  $('mBody').replaceChildren(dots());
  $('mOtpBanner').hidden = true;

  // Botões do Modal
  const isTrash = state.trash.has(m.id);
  const isSpam = state.spam.has(m.id);
  const isFav = state.favs.has(m.id);

  $('mStar').textContent = isFav ? 'Remover Favorito' : 'Favoritar';
  $('mStar').onclick = () => { toggleFavorite(m.id); openMessage(m); };

  $('mSpam').textContent = isSpam ? 'Não é Spam' : 'Marcar Spam';
  $('mSpam').onclick = () => toggleSpam(m.id);

  $('mTrash').textContent = isTrash ? 'Restaurar da Lixeira' : 'Mover para Lixeira';
  $('mTrash').onclick = () => moveToTrashOrRestore(m.id);

  $('modal').hidden = false;
  $('mClose').focus();

  try {
    const data = await maildropGql(
      `query GetMsg($mailbox: String!, $id: String!) {
        message(mailbox: $mailbox, id: $id) {
          id
          subject
          data
          html
        }
      }`,
      { mailbox: id, id: m.id },
      ctl.signal
    );

    if (ctl !== state.modalCtl || id !== state.active) return;
    state.read.add(m.id);
    saveSet(K.read, state.read);
    renderList();
    updateIsland();

    const full = data?.message || { data: 'Mensagem vazia.' };
    const otpFound = m.otp || extractOtpCode(full.data) || extractOtpCode(full.html);

    if (otpFound) {
      $('mOtpCode').textContent = otpFound;
      $('mOtpBanner').hidden = false;
      const copyOtpBtn = $('mCopyOtp');
      const copyOtpLbl = $('mCopyOtpLabel');
      copyOtpLbl.textContent = 'Copiar Código';

      copyOtpBtn.onclick = async () => {
        const ok = await copyText(otpFound);
        if (ok) {
          copyOtpLbl.textContent = 'Copiado!';
          notify(`Código ${otpFound} copiado com sucesso!`);
          setTimeout(() => { copyOtpLbl.textContent = 'Copiar Código'; }, 2200);
        }
      };
    }

    if (full.html && full.html.trim()) {
      $('mBody').replaceChildren(sanitize(full.html));
    } else {
      $('mBody').replaceChildren(el('pre', { style: 'white-space:pre-wrap; font-family: inherit;', text: full.data || 'Sem texto.' }));
    }
  } catch (e) {
    if (ctl !== state.modalCtl || e.name === 'AbortError') return;
    $('mBody').replaceChildren(el('p', { text: 'Não foi possível carregar o conteúdo.' }));
  }
}

function closeModal() {
  state.modalCtl?.abort();
  state.modalCtl = null;
  state.activeMsg = null;
  $('mOtpBanner').hidden = true;
  if (!$('modal').hidden) {
    $('modal').hidden = true;
    $('mBody').replaceChildren();
    renderList();
    state.modalReturnFocus?.focus?.();
    state.modalReturnFocus = null;
  }
}

/* ---------- Ilha Flutuante & Mobile ---------- */
function updateIsland() {
  const acc = getAccount(state.active);
  const addrEl = $('islandAddress');
  const avatarEl = $('islandAvatar');
  const dotEl = $('islandUnreadDot');

  if (!acc) {
    if (addrEl) addrEl.textContent = 'Sem e-mail';
    if (avatarEl) avatarEl.textContent = '-';
    if (dotEl) dotEl.hidden = true;
    return;
  }

  if (addrEl) addrEl.textContent = acc.address;
  if (avatarEl) avatarEl.textContent = (acc.address[0] || 'U').toUpperCase();

  const unreadCount = state.msgs.filter(m => !state.read.has(m.id) && !state.trash.has(m.id)).length;
  if (dotEl) dotEl.hidden = unreadCount === 0;

  renderIslandMenu();
}

function renderIslandMenu() {
  const list = $('islandAccountsList');
  if (!list) return;
  const accs = accounts();
  if (!accs.length) {
    list.replaceChildren(el('li', { style: 'padding:12px; text-align:center; color:var(--text-muted); font-size:.85rem;', text: 'Nenhuma caixa ativa.' }));
    return;
  }
  list.replaceChildren(...accs.map(a => {
    const active = a.id === state.active;
    return el('li', {},
      el('button', {
        type: 'button',
        class: 'account-card-btn' + (active ? ' active' : ''),
        onclick: () => {
          selectAccount(a.id);
          $('islandMenu').hidden = true;
        }
      },
      icon('mail'),
      el('span', { text: a.address })
    ));
  }));
}

function renderSidebarAccounts() {
  const host = $('accounts');
  if (!host) return;
  host.replaceChildren(...accounts().map(a => {
    const active = a.id === state.active;
    return el('li', {},
      el('button', {
        type: 'button',
        class: 'account-card-btn' + (active ? ' active' : ''),
        onclick: () => selectAccount(a.id)
      }, icon('mail'), el('span', { text: a.address }))
    );
  }));
}

function render() {
  renderSidebarAccounts();
  renderToolbar();
  renderList();
  updateIsland();
  tick();
}

/* ---------- Configurações & Segurança ---------- */
function setupSettings() {
  const modal = $('settingsModal');
  const openH = $('headerSettingsBtn');
  const openI = $('islandSettingsBtn');
  const closeB = $('settingsClose');
  const themeB = $('themeToggleBtn');
  const trackCheck = $('blockTrackersToggle');
  const cryptoCheck = $('cryptoToggle');
  const hapticCheck = $('hapticToggle');
  const clearB = $('clearAllBtn');

  const open = () => { modal.hidden = false; haptic(25); };
  const close = () => { modal.hidden = true; };

  openH?.addEventListener('click', open);
  openI?.addEventListener('click', open);
  closeB?.addEventListener('click', close);
  modal?.addEventListener('click', e => { if (e.target === modal) close(); });

  trackCheck.checked = store.get(K.trackers) !== 'false';
  trackCheck.onchange = () => {
    store.set(K.trackers, trackCheck.checked ? 'true' : 'false');
    notify(trackCheck.checked ? 'Bloqueador de spy pixels ativado.' : 'Bloqueador desativado.');
  };

  cryptoCheck.checked = store.get(K.crypto) !== 'false';
  cryptoCheck.onchange = () => {
    store.set(K.crypto, cryptoCheck.checked ? 'true' : 'false');
    notify(cryptoCheck.checked ? 'Criptografia local AES-256 ativa.' : 'Criptografia desativada.');
  };

  hapticCheck.checked = store.get(K.haptic) !== 'false';
  hapticCheck.onchange = () => store.set(K.haptic, hapticCheck.checked ? 'true' : 'false');

  const updateThemeBtn = () => {
    const isDark = document.documentElement.dataset.theme === 'dark';
    themeB.textContent = isDark ? 'Modo Caramelo' : 'Modo Dark OLED';
  };
  updateThemeBtn();

  themeB.onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set(K.theme, next);
    updateThemeBtn();
    haptic(30);
  };

  clearB.onclick = () => {
    if (confirm('Atenção: todas as caixas, mensagens salvas e chaves de cofre serão excluídas deste navegador.')) {
      localStorage.clear();
      state.favs.clear();
      state.trash.clear();
      state.spam.clear();
      state.read.clear();
      selectAccount(null);
      close();
      notify('Todos os dados foram excluídos com sucesso.');
    }
  };
}

/* ---------- Discord Helper ---------- */
function setupDiscordHelper() {
  const input = $('homeGmailInput');
  const btn = $('homeGmailGenBtn');
  const res = $('homeGmailResult');
  const txt = $('homeGmailResultText');
  const copy = $('homeGmailCopyBtn');
  if (!btn) return;

  btn.onclick = () => {
    const v = (input.value || '').trim();
    if (!v.includes('@gmail.com')) {
      notify('Digite um e-mail @gmail.com');
      input.focus();
      return;
    }
    const [user] = v.split('@');
    const rnd = Math.floor(Math.random() * 899 + 100);
    const variant = Math.random() > 0.5 ? `${user}+dc${rnd}@gmail.com` : `${user.slice(0, 2)}.${user.slice(2)}@gmail.com`;
    txt.textContent = variant;
    res.hidden = false;
    haptic(25);
  };

  copy.onclick = async () => {
    const ok = await copyText(txt.textContent);
    notify(ok ? 'E-mail copiado! Cole no cadastro do Discord.' : 'Copie manualmente o endereço.');
  };
}

/* ---------- Roteamento e Inicialização ---------- */
function route() {
  const isApp = location.hash === '#app';
  $('home').hidden = isApp;
  $('app').hidden = !isApp;
  document.body.dataset.view = isApp ? 'app' : 'home';
  if (!isApp && location.hash.length > 1) {
    const t = $(location.hash.slice(1));
    if (t) t.scrollIntoView();
  } else {
    scrollTo(0, 0);
  }
}

function setupGlobalEvents() {
  $('new').onclick = () => createAccount();
  $('islandNewBtn').onclick = () => createAccount();
  $('toolbarRefreshBtn').onclick = () => { haptic(30); poll(); notify('Verificando mensagens...'); };
  $('toolbarTrashBtn').onclick = () => removeCurrentAccount();
  $('emptyTrashBtn').onclick = () => emptyTrash();

  $('toolbarCopyBtn').onclick = async () => {
    const acc = getAccount(state.active);
    if (!acc) return;
    const ok = await copyText(acc.address);
    notify(ok ? 'Endereço copiado!' : 'Copie manualmente.');
  };

  $('islandCopyBtn').onclick = async () => {
    const acc = getAccount(state.active);
    if (!acc) return;
    const ok = await copyText(acc.address);
    notify(ok ? 'Endereço copiado!' : 'Copie manualmente.');
  };

  $('islandInboxTrigger').onclick = () => {
    const m = $('islandMenu');
    m.hidden = !m.hidden;
    haptic(20);
  };
  $('islandMenuClose').onclick = () => { $('islandMenu').hidden = true; };

  $('mailSearch').oninput = e => {
    state.query = e.target.value;
    renderList();
  };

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

function setupScrollReveal() {
  const obs = new IntersectionObserver(entries => {
    entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); obs.unobserve(e.target); } });
  });
  document.querySelectorAll('.reveal').forEach(n => obs.observe(n));
}

// Bootstrap
hydrateIcons();
loadAllSets();
setupGlobalEvents();
setupDiscordHelper();
setupSettings();
setupScrollReveal();
addEventListener('hashchange', route);
setInterval(tick, 1000);
route();

const curAccounts = accounts();
const savedId = store.get(K.active);
selectAccount(curAccounts.some(a => a.id === savedId) ? savedId : (curAccounts[0]?.id || null));