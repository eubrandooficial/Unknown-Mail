'use strict';
// Zero logs no console: segurança contra vazamentos de tokens e mensagens.

const API = 'https://api.maildrop.cc/graphql';
const K = {
  accounts: 'voltz:accounts',
  active: 'voltz:activeId',
  last: 'voltz:lastCreation',
  theme: 'voltz:theme',
  senders: 'voltz:senders',
  gmail: 'voltz:gmailAlias'
};
const COOLDOWN = 10 * 60 * 1000;

const state = {
  active: null,
  msgs: [],
  known: new Set(),
  read: new Set(),
  ctl: null,
  timer: 0,
  busy: false,
  fails: 0,
  folder: 'inbox',
  query: '',
  loading: false,
  creating: false,
  modalCtl: null,
  confirming: false
};
const live = new Set();

const $ = id => document.getElementById(id);
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'onclick') node.addEventListener('click', v);
    else node.setAttribute(k, v);
  }
  node.append(...kids);
  return node;
}
const btn = (iconName, label, onclick, cls = '') =>
  el('button', { class: cls || 'btn-ghost', type: 'button', onclick }, icon(iconName), label);
const dots = () => el('span', { class: 'dots', 'aria-label': 'carregando' }, el('i'), el('i'), el('i'));

let noticeTimer;
function notify(text) {
  const n = $('notice');
  if (!n) return;
  n.textContent = text;
  n.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { n.hidden = true; }, 4000);
}

/* ---------- LocalStorage ---------- */
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { notify('Não foi possível salvar os dados.'); } }
};

function accounts() {
  try {
    const list = JSON.parse(store.get(K.accounts) || '[]');
    return Array.isArray(list) ? list.filter(a => a && a.id && a.address) : [];
  } catch { return []; }
}
const saveAccounts = list => store.set(K.accounts, JSON.stringify(list));
const getAccount = id => accounts().find(a => a.id === id);

/* ---------- Geração Segura ---------- */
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

/* ---------- Detecção Inteligente de Códigos (OTP / 2FA) ---------- */
function extractOtpCode(text) {
  if (!text) return null;
  // Procura padrões de 4 a 8 dígitos isolados ou com traço no meio (ex: 849-201 ou 481920)
  const otpMatch = text.match(/\b(?:\d{3}[-\s]\d{3}|\d{4,8})\b/);
  if (otpMatch) {
    // Garante que não é um ano (ex: 2024, 2026)
    const val = otpMatch[0].replace(/[-\s]/g, '');
    if (val.length === 4 && (val.startsWith('19') || val.startsWith('20'))) {
      // Ignora anos comuns
    } else {
      return otpMatch[0];
    }
  }
  // Procura tokens alfanuméricos com palavras-chave contextuais
  const keywordMatch = text.match(/(?:c[oó]digo|code|token|verification|pin|senha|otp)[:\s]+([A-Z0-9]{4,8})\b/i);
  if (keywordMatch && keywordMatch[1]) {
    return keywordMatch[1];
  }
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
    $('newLabel').textContent = state.creating ? 'Criando...' : label;
    newBtn.disabled = state.creating || rem > 0;
  }
  const bar = $('bar');
  if (bar) bar.style.transform = `scaleX(${rem ? rem / COOLDOWN : 0})`;
}

async function create() {
  if (state.creating || remaining()) return;
  state.creating = true;
  tick();

  const run = async () => {
    if (remaining()) return;
    const mailbox = 'unk' + randomString(CHARS, 12);
    const publicAddress = await getMailboxAlias(mailbox);

    store.set(K.last, String(Date.now()));
    const current = accounts();
    saveAccounts([...current, { id: mailbox, user: mailbox, address: publicAddress }]);
    select(mailbox);
    if (current.length >= 5) notify('Você tem 5 caixas salvas.');
  };

  try {
    await (navigator.locks ? navigator.locks.request('voltz-create', run) : run());
  } catch {
    notify('Erro ao gerar endereço temporário.');
  } finally {
    state.creating = false;
    tick();
  }
}

function removeAccount(id) {
  const rest = accounts().filter(a => a.id !== id);
  saveAccounts(rest);
  if (state.active === id) select(rest[0]?.id || null);
  else render();
}

/* ---------- Polling & Seleção ---------- */
function select(id) {
  clearTimeout(state.timer);
  state.ctl?.abort();
  closeModal();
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
  poll();
}

async function poll() {
  clearTimeout(state.timer);
  const id = state.active;
  const ctl = state.ctl;
  if (!id || state.busy || document.hidden || ctl.signal.aborted) return;

  state.busy = true;
  if ($('checking')) $('checking').hidden = false;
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
    state.msgs = list.map(m => {
      const detectedOtp = extractOtpCode(m.subject);
      return {
        id: String(m.id),
        from: { address: m.headerfrom || 'Remetente anônimo' },
        subject: m.subject || '(sem assunto)',
        otp: detectedOtp,
        createdAt: m.date || new Date().toISOString()
      };
    });

    state.loading = false;
    state.fails = 0;
    renderList();
    if ($('badge')) $('badge').textContent = 'Sincronizado às ' + new Date().toLocaleTimeString('pt-BR');
  } catch (e) {
    if (stale() || e.name === 'AbortError') return;
    delay = Math.min(8000 * 2 ** state.fails++, 60000);
  } finally {
    if (!stale()) {
      state.busy = false;
      if ($('checking')) $('checking').hidden = true;
      state.timer = setTimeout(poll, delay);
    }
  }
}

/* ---------- Interface e Renderização ---------- */
function renderSidebar() {
  $('accounts').replaceChildren(...accounts().map(a => {
    const b = el('button', {
      type: 'button',
      class: 'account-item' + (a.id === state.active ? ' active' : ''),
      title: a.address,
      onclick: () => select(a.id)
    }, icon('mail'), el('span', { text: a.address }));
    return el('li', {}, b);
  }));
}

function empty(title, hint) {
  return el('div', { class: 'empty-box' }, icon('mail'), el('h3', { text: title }), el('p', { text: hint }));
}

function render() {
  renderSidebar();
  const acc = getAccount(state.active);
  if (!acc) {
    $('view').replaceChildren(empty('Nenhuma caixa aberta', 'Clique em "Novo e-mail" para criar um endereço temporário'));
    return;
  }

  const copy = btn('copy', 'Copiar', async () => {
    try {
      await navigator.clipboard.writeText(acc.address);
      notify('Endereço copiado!');
    } catch {
      notify('Copie o endereço manualmente.');
    }
  }, 'btn-primary sm');

  const askDelete = btn('trash', 'Excluir', () => { state.confirming = true; render(); }, 'btn-danger sm');
  const search = el('input', { class: 'search-input', type: 'search', placeholder: 'Buscar mensagens ou códigos...', 'aria-label': 'Buscar mensagens' });
  search.value = state.query;
  search.oninput = () => { state.query = search.value; renderList(); };

  const parts = [
    el('div', { class: 'address-card' },
      el('span', { class: 'current-address', text: acc.address }),
      copy,
      askDelete
    )
  ];

  if (state.confirming) {
    parts.push(el('div', { class: 'box', role: 'alertdialog' },
      el('p', { text: 'Deseja remover esta caixa temporária deste navegador?' }),
      el('div', { class: 'row' },
        btn('trash', 'Confirmar exclusão', () => removeAccount(acc.id), 'btn-danger sm'),
        btn('back', 'Cancelar', () => { state.confirming = false; render(); }, 'btn-ghost sm'))));
  }

  const checking = dots();
  checking.id = 'checking';
  checking.hidden = !state.busy;

  parts.push(
    el('div', { class: 'row' }, el('span', { id: 'badge', class: 'flex-spacer muted' }), checking, btn('refresh', 'Atualizar', poll, 'btn-ghost sm')),
    search,
    el('div', { id: 'list' })
  );

  $('view').replaceChildren(...parts);
  renderList();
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
  if (m.otp) return 'codes';
  const text = (m.subject || '').toLowerCase();
  if (/c[oó]digo|\bcode\b|verif|confirm|ativ[ae]|\botp\b|pin\b/i.test(text)) return 'codes';
  if (/promo|oferta|desconto|news|cupom/i.test(text)) return 'promo';
  if (/loteria|pr[eê]mio|bitcoin|cripto|casino|aposta|ganhou/i.test(text)) return 'spam';
  return 'inbox';
}

function renderFolders() {
  $('folders').replaceChildren(...FOLDERS.map(([key, label, iconName]) => {
    const unread = state.msgs.filter(m => folderOf(m) === key && !state.read.has(m.id)).length;
    const b = el('button', {
      type: 'button',
      class: 'folder-btn' + (key === state.folder ? ' active' : ''),
      onclick: () => {
        state.folder = key;
        closeModal();
        renderList();
      }
    }, icon(iconName), el('span', { text: label }));
    if (unread) b.append(el('span', { class: 'folder-count', text: String(unread) }));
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

  if (!shown.length) return list.replaceChildren(empty('Nenhum e-mail recebido', 'Aguardando novas mensagens chegarem neste endereço...'));

  list.replaceChildren(...shown.map(m => {
    const isUnread = !state.read.has(m.id);
    const card = el('button', {
      type: 'button',
      class: 'message-card' + (isUnread ? ' unread' : ''),
      onclick: () => openMessage(m)
    },
      el('span', { class: 'msg-avatar', text: (m.from.address[0] || 'D').toUpperCase() }),
      el('span', { class: 'msg-who', text: m.from.address }),
      el('small', { class: 'msg-date', text: dateStr(m.createdAt) }),
      el('strong', { class: 'msg-subj', text: m.subject || '(sem assunto)' })
    );

    if (m.otp) {
      card.append(el('span', { class: 'msg-otp-tag' }, icon('key'), el('span', { text: `Código: ${m.otp}` })));
    }

    return card;
  }));
}

/* ---------- Sanitização & Renderização do Corpo ---------- */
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

function sanitize(html, allowImages) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = document.createDocumentFragment();

  (function walk(from, to, depth) {
    if (depth > 120) return;
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) { to.append(document.createTextNode(node.data)); continue; }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = node.localName;
      if (DROP.has(tag)) continue;

      if (tag === 'img') {
        const src = safeUrl(node.getAttribute('src'));
        if (!src) continue;
        if (!allowImages) continue; // Bloqueia pixel espião
        const img = document.createElement('img');
        img.src = src;
        to.append(img);
        continue;
      }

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

/* ---------- Modal de Leitura com Extrator de OTP ---------- */
async function openMessage(m) {
  const id = state.active;
  state.modalCtl?.abort();
  const ctl = state.modalCtl = new AbortController();

  $('mSubject').textContent = m.subject || '(sem assunto)';
  $('mMeta').textContent = `${m.from.address} • ${dateStr(m.createdAt)}`;
  $('mBody').replaceChildren(dots());
  $('mOtpBanner').hidden = true;

  $('mSpam').textContent = folderOf(m) === 'spam' ? 'Mover para Entrada' : 'Marcar Spam';
  $('mSpam').onclick = () => { closeModal(); };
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

    const full = data?.message || { data: 'Mensagem sem conteúdo.' };
    
    // Procura código no assunto ou no corpo do e-mail
    const otpFound = m.otp || extractOtpCode(full.data) || extractOtpCode(full.html);
    if (otpFound) {
      $('mOtpCode').textContent = otpFound;
      $('mOtpBanner').hidden = false;
      $('mCopyOtp').onclick = async () => {
        try {
          await navigator.clipboard.writeText(otpFound);
          notify(`Código ${otpFound} copiado com sucesso!`);
        } catch {
          notify(`Código: ${otpFound}`);
        }
      };
    }

    if (full.html && full.html.trim()) {
      $('mBody').replaceChildren(sanitize(full.html, false));
    } else {
      $('mBody').replaceChildren(el('pre', { class: 'plain', text: full.data || 'Sem texto.' }));
    }
  } catch (e) {
    if (ctl !== state.modalCtl || e.name === 'AbortError') return;
    $('mBody').replaceChildren(el('p', { class: 'error', text: 'Não foi possível carregar a mensagem.' }));
  }
}

function closeModal() {
  if ($('modal').hidden) return;
  state.modalCtl?.abort();
  state.modalCtl = null;
  $('modal').hidden = true;
  $('mBody').replaceChildren();
  renderList();
}

async function deleteMessage(mailbox, messageId) {
  $('mDelete').disabled = true;
  try {
    await maildropGql(
      `mutation DelMessage($mailbox: String!, $id: String!) {
        delete(mailbox: $mailbox, id: $id)
      }`,
      { mailbox, id: messageId },
      state.ctl?.signal
    );
    state.msgs = state.msgs.filter(x => x.id !== messageId);
    closeModal();
    renderList();
  } catch {
    notify('Erro ao excluir mensagem.');
  } finally {
    $('mDelete').disabled = false;
  }
}

/* ---------- Gerador Gratuito para Discord (Gmail Dot Trick) ---------- */
function setupGmailHelper() {
  const input = $('gmailInput');
  const genBtn = $('gmailGenBtn');
  const resultBox = $('gmailResult');
  const resultText = $('gmailResultText');
  const copyBtn = $('gmailCopyBtn');

  const saved = store.get(K.gmail);
  if (saved) input.value = saved;

  genBtn.onclick = () => {
    const val = (input.value || '').trim();
    if (!val.includes('@gmail.com')) {
      notify('Digite um e-mail válido do @gmail.com');
      return;
    }
    store.set(K.gmail, val);

    // Gera variação aleatória com ponto ou sufixo +
    const [user] = val.split('@');
    const randomSuffix = Math.floor(Math.random() * 899 + 100);
    // Insere ponto em posição aleatória
    let dotted = user;
    if (user.length > 3) {
      const pos = Math.floor(Math.random() * (user.length - 2)) + 1;
      dotted = user.slice(0, pos) + '.' + user.slice(pos);
    }
    const finalVariant = Math.random() > 0.5 ? `${dotted}@gmail.com` : `${user}+dc${randomSuffix}@gmail.com`;

    resultText.textContent = finalVariant;
    resultBox.hidden = false;
  };

  copyBtn.onclick = async () => {
    const text = resultText.textContent;
    if (text) {
      await navigator.clipboard.writeText(text);
      notify('E-mail copiado! Cole no cadastro do Discord.');
    }
  };
}

/* ---------- Inicialização & Eventos ---------- */
function themeButton() {
  const current = document.documentElement.dataset.theme;
  $('theme').replaceChildren(icon(current === 'dark' ? 'sun' : 'moon'));
}
document.querySelectorAll('[data-icon]').forEach(n => n.prepend(icon(n.dataset.icon)));
themeButton();

$('theme').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  store.set(K.theme, next);
  themeButton();
};

$('new').onclick = () => create();
$('mClose').onclick = closeModal;
$('modal').onclick = e => { if (e.target === $('modal')) closeModal(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(state.timer);
  else poll();
});

setInterval(tick, 1000);

function route() {
  const app = location.hash === '#app';
  $('home').hidden = app;
  $('app').hidden = !app;
  document.body.dataset.view = app ? 'app' : 'home';
  const target = !app && location.hash.length > 1 ? document.getElementById(location.hash.slice(1)) : null;
  if (target) target.scrollIntoView();
  else scrollTo(0, 0);
}
addEventListener('hashchange', route);

const reveal = new IntersectionObserver(entries => entries.forEach(e => {
  if (e.isIntersecting) { e.target.classList.add('in'); reveal.unobserve(e.target); }
}));
document.querySelectorAll('.reveal').forEach(n => reveal.observe(n));

route();
setupGmailHelper();

const existing = accounts();
const savedId = store.get(K.active);
select(existing.some(a => a.id === savedId) ? savedId : (existing[0]?.id || null));