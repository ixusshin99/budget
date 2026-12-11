/* Budget : saisie rapide des dépenses (PWA).
   Ce fichier ne contient aucune donnée personnelle : catégories, utilisateurs et totaux
   viennent du tableur, via le script Google Apps Script relié dans les réglages. */
'use strict';
(() => {
  const DEMO = new URLSearchParams(location.search).has('demo');
  const NS = DEMO ? 'budget-demo.' : 'budget.';
  const store = {
    get(k, d) {
      try { const v = localStorage.getItem(NS + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; }
    },
    set(k, v) {
      try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch (e) { /* stockage plein ou bloqué */ }
    },
  };

  const MONTHS = ['Janv', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juill', 'Aout', 'Sept', 'Oct', 'Nov', 'Déc'];
  const EUR = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
  const SESSION_MS = 30 * 60 * 1000; // après 30 min sans saisie : retour à « moi » et à aujourd'hui
  const ICONS = [
    [/alim|course|repas/i, '🛒'], [/habit|logement|loyer/i, '🏠'], [/banc|banque|dette/i, '🏦'],
    [/t[ée]l[ée]phone|internet|abonnement/i, '📱'], [/scol|[ée]tude|[ée]cole/i, '🎓'],
    [/divert|loisir|sortie/i, '🎉'], [/[ée]lectr|[ée]nergie|\beau\b|gaz/i, '💡'], [/sant[ée]|m[ée]dic/i, '💊'],
    [/transp|voiture|essence/i, '🚆'], [/invest|[ée]pargne/i, '📈'], [/imp[oô]t/i, '🧾'], [/autre|divers/i, '📦'],
  ];
  const icon = (c) => (ICONS.find(([re]) => re.test(c)) || [null, '🏷️'])[1];
  const isInvest = (c) => /invest/i.test(c || '');

  const $ = (s) => document.querySelector(s);
  const el = {
    demoBar: $('#demoBar'), monthBtn: $('#monthBtn'), monthName: $('#monthName'), monthTotal: $('#monthTotal'),
    sync: $('#sync'), settingsBtn: $('#settingsBtn'), detail: $('#detail'), amount: $('#amount'), sign: $('#signBtn'),
    keypad: $('#keypad'), users: $('#users'), dateChip: $('#dateChip'), dateLabel: $('#dateLabel'),
    dateInput: $('#dateInput'), desc: $('#desc'), descList: $('#descList'), cats: $('#cats'), recent: $('#recent'),
    toast: $('#toast'), dlg: $('#settings'), cfgApi: $('#cfgApi'), cfgKey: $('#cfgKey'), cfgTest: $('#cfgTest'),
    cfgOwner: $('#cfgOwner'), cfgMsg: $('#cfgMsg'), cfgShare: $('#cfgShare'), cfgLink: $('#cfgLink'), cfgDemo: $('#cfgDemo'),
  };

  // ---------- État ----------
  let cfg = store.get('cfg', null);      // { api, k, owner }
  let st = store.get('state', null);     // dernier état reçu du tableur
  let queue = store.get('queue', []);    // saisies pas encore confirmées par le tableur
  let hist = store.get('hist', {});      // description -> dernière catégorie utilisée
  const ui = { amount: '', neg: false, user: null, date: todayISO(), detail: false };
  const savedUi = store.get('ui', null);
  if (savedUi && Date.now() - savedUi.t < SESSION_MS) { ui.user = savedUi.user; ui.date = savedUi.date; }
  let syncing = false, inflight = null, retryTimer = 0, retryDelay = 0, blocked = '', lastError = '';

  if (DEMO && !cfg) { cfg = { api: 'demo', k: 'demo', owner: 'Moi' }; store.set('cfg', cfg); }

  // ---------- Dates ----------
  function iso(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function todayISO() { return iso(new Date()); }
  function monthLabel(isoDate) { return MONTHS[+isoDate.slice(5, 7) - 1] + ' ' + isoDate.slice(0, 4); }
  function shortDate(isoDate) { return isoDate ? isoDate.slice(8, 10) + '/' + isoDate.slice(5, 7) : ''; }
  function dayLabel(isoDate) {
    const t = new Date();
    if (isoDate === iso(t)) return 'Aujourd’hui';
    if (isoDate === iso(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1))) return 'Hier';
    return shortDate(isoDate);
  }

  // ---------- Saisie du montant ----------
  function amountValue() { return parseFloat((ui.amount || '0').replace(',', '.')) || 0; }

  function press(k) {
    let s = ui.amount;
    if (k === 'del') s = s.slice(0, -1);
    else if (k === ',') { if (!s.includes(',')) s = (s || '0') + ','; }
    else if (/^\d$/.test(k)) {
      const comma = s.indexOf(',');
      if (comma >= 0) { if (s.length - comma - 1 < 2) s += k; }
      else if (s === '0') s = k;
      else if (s.length < 6) s += k;
    }
    ui.amount = s;
    renderAmount();
  }

  // ---------- Enregistrement ----------
  function newId() {
    const a = new Uint8Array(9);
    crypto.getRandomValues(a);
    return Date.now().toString(36) + Array.from(a, (b) => (b % 36).toString(36)).join('');
  }

  function save(category) {
    const v = amountValue();
    if (!(v > 0)) { nudge(); toast('Tape d’abord le montant'); return; }
    if (!ui.user) { toast('Choisis qui a payé'); return; }
    const e = {
      id: newId(), date: ui.date, amount: ui.neg ? -v : v, category, user: ui.user,
      description: el.desc.value.replace(/\s+/g, ' ').trim().slice(0, 140), t: Date.now(),
    };
    queue.push(e);
    store.set('queue', queue);
    learn(e);
    ui.amount = '';
    ui.neg = false;
    el.desc.value = '';
    saveUi();
    if (navigator.vibrate) navigator.vibrate(15);
    renderAll();
    toast(EUR.format(e.amount) + ' · ' + category + ' ✓', () => removeEntry({ id: e.id, a: e.amount, c: category }, false));
    sync();
  }

  /** Annule une saisie encore dans la file. Renvoie false si elle est déjà dans le tableur. */
  function cancelPending(id) {
    const e = queue.find((x) => x.id === id);
    if (!e) return false;
    if (e.error) drop(id);                                   // refusée par le tableur : rien à effacer
    else if (e.tried || id === inflight) { e.cancel = true; } // peut-être déjà écrite : on enverra une suppression
    else drop(id);                                           // jamais envoyée
    store.set('queue', queue);
    renderAll();
    sync();
    return true;
  }

  async function removeEntry(x, ask) {
    if (ask && !confirm('Supprimer ' + EUR.format(x.a) + ' · ' + x.c + ' ?')) return;
    if (cancelPending(x.id)) { toast('Saisie annulée'); return; }
    try {
      const r = await api({ action: 'delete', id: x.id });
      if (!r.ok) throw new Error(r.error);
      toast('Supprimé du tableur ✓');
    } catch (err) {
      toast('⚠ ' + (err.message || 'Suppression impossible'));
    }
    refresh();
  }

  function drop(id) { queue = queue.filter((x) => x.id !== id); }

  // ---------- Synchronisation avec le tableur ----------
  async function callApi(conf, body) {
    if (conf.api === 'demo') return demoApi(body);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const res = await fetch(conf.api, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // requête « simple » : pas de pré-vol CORS
        body: JSON.stringify(Object.assign({}, body, { k: conf.k })),
        signal: ctl.signal,
      });
      const text = await res.text();
      try { return JSON.parse(text); } catch (e) { throw new Error('Réponse inattendue du script (HTTP ' + res.status + ')'); }
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('Délai dépassé');
      if (err instanceof TypeError) throw new Error('Réseau indisponible');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  const api = (body) => callApi(cfg, body);
  const isConfigError = (r) => !r.ok && /code secret|initialis/i.test(r.error || '');

  async function sync() {
    if (!cfg || syncing || blocked) return;
    syncing = true;
    renderSync();
    let offline = false;
    try {
      let e;
      while ((e = queue.find((x) => !x.error))) {
        const deleting = !!e.cancel;
        let r;
        inflight = e.id;
        try {
          if (deleting) r = await api({ action: 'delete', id: e.id });
          else {
            e.tried = true;
            store.set('queue', queue);
            r = await api({
              action: 'add', id: e.id, date: e.date, amount: e.amount,
              category: e.category, user: e.user, description: e.description,
            });
          }
        } catch (err) {
          offline = true;
          lastError = err.message || 'Réseau indisponible';
          break;
        } finally {
          inflight = null;
        }
        if (isConfigError(r)) { blocked = r.error; break; }
        if (deleting) {
          if (!r.ok && !/introuvable/i.test(r.error || '')) toast('⚠ ' + r.error);
          drop(e.id);
        } else if (r.ok) {
          if (!e.cancel) drop(e.id); // sinon : annulée pendant l'envoi, la suppression part au tour suivant
        } else if (e.cancel) {
          drop(e.id);
        } else {
          e.error = r.error || 'Erreur inconnue';
        }
        store.set('queue', queue);
      }
      if (!offline && !blocked) await refresh();
    } finally {
      syncing = false;
      if (offline) scheduleRetry();
      else retryDelay = 0;
      renderAll();
    }
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryDelay = Math.min(Math.max(retryDelay * 2, 5000), 5 * 60 * 1000);
    retryTimer = setTimeout(sync, retryDelay);
  }

  async function refresh() {
    if (!cfg) return;
    try {
      const r = await api({ action: 'state', month: todayISO().slice(0, 7) });
      if (r.ok) { st = r; store.set('state', st); lastError = ''; }
      else if (isConfigError(r)) blocked = r.error;
      else lastError = r.error;
    } catch (err) {
      lastError = err.message || 'Réseau indisponible';
    }
    renderAll();
  }

  // ---------- Suggestions de description ----------
  function learn(e) {
    if (!e.description) return;
    const key = e.description.toLowerCase();
    const h = hist[key] || { d: e.description, n: 0 };
    Object.assign(h, { d: e.description, c: e.category, n: h.n + 1, t: Date.now() });
    hist[key] = h;
    const keys = Object.keys(hist);
    if (keys.length > 300) {
      keys.sort((a, b) => hist[a].t - hist[b].t).slice(0, keys.length - 300).forEach((k) => delete hist[k]);
    }
    store.set('hist', hist);
    renderDescList();
  }
  function suggestion() {
    const h = hist[el.desc.value.trim().toLowerCase()];
    return h ? h.c : null;
  }

  // ---------- Affichage ----------
  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function renderAll() {
    el.demoBar.hidden = !DEMO;
    renderHeader();
    renderSync();
    renderAmount();
    renderUsers();
    renderDate();
    renderCats();
    renderRecent();
    renderDetail();
  }

  function pendingTotal(month) {
    return queue
      .filter((e) => !e.error && !e.cancel && monthLabel(e.date) === month && !isInvest(e.category))
      .reduce((s, e) => s + e.amount, 0);
  }

  function renderHeader() {
    const month = monthLabel(todayISO());
    el.monthName.textContent = month;
    if (!st) { el.monthTotal.textContent = cfg ? 'Connexion…' : 'Pas encore relié au tableur'; return; }
    const base = st.month === month ? st.total : 0;
    el.monthTotal.textContent = EUR.format(base + pendingTotal(month)) + ' dépensés (hors Invest)';
  }

  function renderSync() {
    const active = queue.filter((e) => !e.error && !e.cancel).length;
    const errors = queue.filter((e) => e.error).length;
    let txt = '', cls = '';
    if (blocked) { txt = '⚠ Réglages'; cls = 'bad'; }
    else if (errors) { txt = '⚠ ' + errors + ' refusée' + (errors > 1 ? 's' : ''); cls = 'bad'; }
    else if (active) { txt = (syncing ? '↻ ' : '⏳ ') + active + ' en attente'; cls = 'warn'; }
    el.sync.textContent = txt;
    el.sync.className = 'sync ' + cls;
  }

  function renderAmount() {
    el.amount.textContent = (ui.neg ? '−' : '') + (ui.amount || '0') + ' €';
    el.amount.classList.toggle('neg', ui.neg);
    el.sign.textContent = ui.neg ? 'Remboursement' : 'Dépense';
    el.sign.setAttribute('aria-pressed', String(ui.neg));
    el.cats.classList.toggle('ready', amountValue() > 0);
  }

  function renderUsers() {
    const users = (st && st.users) || [];
    if (!users.includes(ui.user)) ui.user = cfg && users.includes(cfg.owner) ? cfg.owner : users[0] || null;
    el.users.replaceChildren(...users.map((u) => {
      const b = node('button', 'chip', u);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(u === ui.user));
      b.onclick = () => { ui.user = u; saveUi(); renderUsers(); };
      return b;
    }));
  }

  function renderDate() {
    el.dateLabel.textContent = dayLabel(ui.date);
    el.dateChip.classList.toggle('other', ui.date !== todayISO());
    el.dateInput.value = ui.date;
    el.dateInput.max = todayISO();
  }

  function renderCats() {
    const cats = (st && st.categories) || [];
    if (!cats.length) {
      const box = node('div', 'empty');
      box.append(node('div', '', cfg ? 'Connexion au tableur…' : 'Bienvenue ! Relie l’app à ton tableur dans les réglages.'));
      if (!cfg) {
        const b = node('button', 'btn primary', 'Ouvrir les réglages');
        b.type = 'button';
        b.onclick = () => openSettings();
        box.append(b);
      }
      el.cats.replaceChildren(box);
      return;
    }
    const sug = suggestion();
    el.cats.replaceChildren(...cats.map((c) => {
      const b = node('button', 'cat' + (c === sug ? ' suggest' : ''));
      b.type = 'button';
      const i = node('span', 'ico', icon(c));
      i.setAttribute('aria-hidden', 'true');
      b.append(i, node('span', '', c));
      b.onclick = () => save(c);
      return b;
    }));
    el.cats.classList.toggle('ready', amountValue() > 0);
  }

  function renderRecent() {
    const pending = queue.filter((e) => !e.cancel).slice().reverse().map((e) => ({
      id: e.id, a: e.amount, c: e.category, u: e.user, d: e.description, dt: e.date, pending: true, error: e.error,
    }));
    const server = ((st && st.recent) || []).filter((x) => !queue.some((e) => e.id === x.id));
    const items = pending.concat(server).slice(0, 12);
    if (!items.length) {
      el.recent.replaceChildren(node('li', 'none', 'Rien pour l’instant.'));
      return;
    }
    el.recent.replaceChildren(...items.map((x) => {
      const li = node('li', x.error ? 'err' : '');
      const main = node('div', 'main');
      const status = x.error ? ' — ⚠ ' + x.error : x.pending ? ' — ⏳ en attente' : '';
      main.append(node('span', 'title', x.d || x.c), node('span', 'sub', [x.c, x.u, shortDate(x.dt)].join(' · ') + status));
      const del = node('button', 'del', '✕');
      del.type = 'button';
      del.setAttribute('aria-label', 'Supprimer');
      del.onclick = (ev) => { ev.stopPropagation(); removeEntry(x, true); };
      li.append(node('span', 'ico', icon(x.c)), main, node('span', 'amt' + (x.a < 0 ? ' neg' : ''), EUR.format(x.a)), del);
      if (x.error) li.onclick = () => retry(x.id);
      return li;
    }));
  }

  function retry(id) {
    const e = queue.find((x) => x.id === id);
    if (!e) return;
    delete e.error;
    store.set('queue', queue);
    sync();
  }

  function renderDetail() {
    el.detail.hidden = !ui.detail;
    el.monthBtn.setAttribute('aria-expanded', String(ui.detail));
    if (!ui.detail) return;
    if (!st) { el.detail.replaceChildren(node('p', '', 'Pas encore de données.')); return; }
    const rows = (st.byCategory || []).filter((x) => x.v !== 0);
    const spent = rows.filter((x) => !isInvest(x.c)).sort((a, b) => b.v - a.v);
    const max = Math.max(1, ...spent.map((x) => Math.abs(x.v)));
    const parts = [];
    if (!spent.length) parts.push(node('p', '', 'Aucune dépense ce mois-ci pour l’instant.'));
    for (const x of spent) {
      const row = node('div', 'row');
      const bar = node('div', 'bar');
      bar.style.width = Math.max(2, (Math.abs(x.v) / max) * 100) + '%';
      row.append(node('span', '', icon(x.c)), node('span', '', x.c), node('span', 'amt', EUR.format(x.v)), node('span'), bar);
      parts.push(row);
    }
    const inv = rows.find((x) => isInvest(x.c));
    const extra = (label, v) => {
      const d = node('div', 'extra');
      d.append(node('span', '', label), node('span', '', EUR.format(v)));
      return d;
    };
    if (inv) parts.push(extra('📈 Investi (hors total)', inv.v));
    parts.push(extra('💶 Revenus saisis', st.revenue || 0));
    el.detail.replaceChildren(...parts);
  }

  function renderDescList() {
    const top = Object.values(hist).sort((a, b) => b.n - a.n || b.t - a.t).slice(0, 40);
    el.descList.replaceChildren(...top.map((h) => new Option(h.d)));
  }

  let toastTimer = 0;
  function toast(text, undo) {
    const parts = [node('span', '', text)];
    if (undo) {
      const b = node('button', '', 'Annuler');
      b.type = 'button';
      b.onclick = () => { el.toast.hidden = true; undo(); };
      parts.push(b);
    }
    el.toast.replaceChildren(...parts);
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, undo ? 6000 : 3000);
  }

  function nudge() {
    el.amount.classList.remove('nudge');
    void el.amount.offsetWidth;
    el.amount.classList.add('nudge');
  }

  function saveUi() { store.set('ui', { user: ui.user, date: ui.date, t: Date.now() }); }

  // ---------- Réglages ----------
  function openSettings(msg) {
    const real = cfg && cfg.api !== 'demo';
    el.cfgApi.value = real ? cfg.api : '';
    el.cfgKey.value = real ? cfg.k : '';
    fillOwners();
    el.cfgLink.hidden = true;
    el.cfgShare.disabled = !real;
    el.cfgTest.disabled = DEMO;
    el.cfgDemo.textContent = DEMO ? 'Quitter la démo' : 'Essayer la démo';
    el.cfgMsg.textContent = DEMO ? 'Mode démo : quitte la démo pour relier l’app à ton tableur.' : msg || '';
    if (!el.dlg.open) el.dlg.showModal();
  }

  function fillOwners() {
    const users = (st && st.users) || [];
    el.cfgOwner.replaceChildren(...users.map((u) => new Option(u, u, false, !!cfg && cfg.owner === u)));
    el.cfgOwner.disabled = !users.length;
  }

  el.cfgTest.onclick = async () => {
    const url = el.cfgApi.value.trim();
    const k = el.cfgKey.value.trim();
    if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(url)) {
      el.cfgMsg.textContent = 'L’adresse doit commencer par https://script.google.com/ et finir par /exec.';
      return;
    }
    if (!k) { el.cfgMsg.textContent = 'Saisis le code secret affiché par setup().'; return; }
    el.cfgMsg.textContent = 'Connexion…';
    el.cfgTest.disabled = true;
    try {
      const r = await callApi({ api: url, k }, { action: 'state', month: todayISO().slice(0, 7) });
      if (!r.ok) throw new Error(r.error);
      const owner = cfg && r.users.includes(cfg.owner) ? cfg.owner : r.users[0];
      cfg = { api: url, k, owner };
      store.set('cfg', cfg);
      st = r;
      store.set('state', st);
      blocked = '';
      fillOwners();
      el.cfgShare.disabled = false;
      el.cfgMsg.textContent = '✓ Connecté au tableur. Choisis à qui est ce téléphone, puis ferme.';
      renderAll();
      sync();
    } catch (err) {
      el.cfgMsg.textContent = '✗ ' + (err.message || 'Échec de connexion')
        + '. Vérifie l’adresse, le code, et que le déploiement est accessible à « Tout le monde ».';
    } finally {
      el.cfgTest.disabled = false;
    }
  };

  el.cfgOwner.onchange = () => {
    if (!cfg) return;
    cfg.owner = el.cfgOwner.value;
    store.set('cfg', cfg);
    ui.user = cfg.owner;
    saveUi();
    renderAll();
  };

  function configLink() {
    const bytes = new TextEncoder().encode(JSON.stringify({ api: cfg.api, k: cfg.k }));
    const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return location.origin + location.pathname + '#cfg=' + b64;
  }

  function readHashConfig() {
    const m = /^#cfg=([A-Za-z0-9_-]+)$/.exec(location.hash);
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search);
    try {
      const bin = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
      const o = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
      if (!o.api || !o.k) return false;
      cfg = { api: o.api, k: o.k, owner: cfg && cfg.api === o.api ? cfg.owner : '' };
      store.set('cfg', cfg);
      blocked = '';
      return true;
    } catch (e) {
      return false;
    }
  }

  el.cfgShare.onclick = async () => {
    if (!cfg || cfg.api === 'demo') return;
    const url = configLink();
    el.cfgLink.value = url;
    el.cfgLink.hidden = false;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Budget', text: 'Configuration de l’app Budget (à ouvrir dans Chrome)', url });
        return;
      } catch (e) { /* partage annulé : on propose la copie */ }
    }
    try {
      await navigator.clipboard.writeText(url);
      el.cfgMsg.textContent = 'Lien copié ✓ Envoie-le sur chaque téléphone et ouvre-le dans Chrome.';
    } catch (e) {
      el.cfgLink.select();
      el.cfgMsg.textContent = 'Copie ce lien et ouvre-le dans Chrome sur chaque téléphone.';
    }
  };

  el.cfgDemo.onclick = () => { location.href = location.pathname + (DEMO ? '' : '?demo=1'); };

  // ---------- Démo (sans tableur) ----------
  function demoApi(body) {
    return new Promise((resolve) => setTimeout(() => resolve(demoHandle(body)), 250));
  }
  function demoHandle(b) {
    const cats = ['Alimentation', 'Logement', 'Transport', 'Santé', 'Loisirs', 'Abonnements',
      'Énergie', 'Banque', 'Études', 'Autres', 'Invest', 'Impôts'];
    const users = ['Moi', 'Partenaire', 'Commun'];
    const today = todayISO();
    const db = store.get('db', {
      entries: [
        ['Boulangerie', 4.2, 'Alimentation', 'Moi'], ['Pass navigo', 86.4, 'Transport', 'Moi'],
        ['Pharmacie', 12.3, 'Santé', 'Commun'], ['Courses', 64.85, 'Alimentation', 'Commun'],
      ].map(([d, a, c, u], i) => ({ id: 'demo' + i, s: monthLabel(today), r: 0, a, c, u, d, dt: today, t: i })),
    });
    let out;
    if (b.action === 'add') {
      if (db.entries.some((e) => e.id === b.id)) out = { ok: true, duplicate: true };
      else if (!cats.includes(b.category)) out = { ok: false, error: 'Catégorie inconnue : ' + b.category };
      else {
        db.entries.push({ id: b.id, s: monthLabel(b.date), r: 0, a: b.amount, c: b.category, u: b.user,
          d: (b.description || '').slice(0, 40), dt: b.date, t: Date.now() });
        out = { ok: true, id: b.id };
      }
    } else if (b.action === 'delete') {
      const had = db.entries.some((e) => e.id === b.id);
      db.entries = db.entries.filter((e) => e.id !== b.id);
      out = had ? { ok: true, id: b.id } : { ok: false, error: 'Saisie introuvable' };
    } else {
      const month = monthLabel(today);
      const inMonth = db.entries.filter((e) => e.s === month);
      const round = (v) => Math.round(v * 100) / 100;
      const byCategory = cats.map((c) => ({ c, v: round(inMonth.filter((e) => e.c === c).reduce((s, e) => s + e.a, 0)) }));
      const total = round(byCategory.filter((x) => !isInvest(x.c)).reduce((s, x) => s + x.v, 0));
      out = { ok: true, month, exists: true, total, revenue: 0, byCategory, categories: cats, users,
        recent: db.entries.slice(-15).reverse() };
    }
    store.set('db', db);
    return out;
  }

  // ---------- Événements ----------
  el.keypad.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-k]');
    if (b) press(b.dataset.k);
  });
  const delKey = el.keypad.querySelector('[data-k="del"]');
  let holdTimer = 0;
  delKey.addEventListener('pointerdown', () => {
    holdTimer = setTimeout(() => { ui.amount = ''; renderAmount(); }, 500); // appui long : tout effacer
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => delKey.addEventListener(t, () => clearTimeout(holdTimer)));

  el.sign.onclick = () => { ui.neg = !ui.neg; renderAmount(); };
  el.dateInput.addEventListener('change', () => {
    if (el.dateInput.value) { ui.date = el.dateInput.value; saveUi(); renderDate(); }
  });
  el.desc.addEventListener('input', renderCats);
  el.desc.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') el.desc.blur(); });
  el.monthBtn.onclick = () => { ui.detail = !ui.detail; renderDetail(); };
  el.sync.onclick = () => toast(blocked || lastError || (queue.length ? 'En attente de réseau' : 'Tout est dans le tableur ✓'));
  el.settingsBtn.onclick = () => openSettings();

  document.addEventListener('keydown', (ev) => { // clavier d'ordinateur
    if (el.dlg.open || /^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName)) return;
    if (/^\d$/.test(ev.key)) press(ev.key);
    else if (ev.key === ',' || ev.key === '.') press(',');
    else if (ev.key === 'Backspace') press('del');
  });

  window.addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    const s = store.get('ui', null);
    if (!s || Date.now() - s.t > SESSION_MS) {
      ui.user = (cfg && cfg.owner) || ui.user;
      ui.date = todayISO();
      ui.neg = false;
    }
    renderAll();
    sync();
  });

  // ---------- Démarrage ----------
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const fromLink = readHashConfig();
  renderDescList();
  renderAll();
  if (fromLink) {
    openSettings('Configuration reçue ✓ Vérification…');
    el.cfgApi.value = cfg.api;
    el.cfgKey.value = cfg.k;
    el.cfgTest.click();
  } else if (!cfg) {
    openSettings('Bienvenue ! Colle l’adresse du script et le code secret, ou essaie la démo.');
  } else {
    sync();
  }
})();
