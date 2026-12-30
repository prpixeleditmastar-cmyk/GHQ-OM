/* GHQ O&M — data layer: login, offline queue, Drive sync, photos, backup/restore.
   Loaded after the original dashboard script; it replaces the demo "alert" actions with real saving. */
(function () {
  'use strict';
  var CFG = window.GHQ_CONFIG || {};
  var API = (CFG.API_URL && !/PASTE/.test(CFG.API_URL)) ? CFG.API_URL : '';
  var LOCAL = !API;
  var BUILD = window.__GHQ_CACHED || window.GHQ_BUILD || 'dev';
  var VERSION = 'v8.30 · build ' + BUILD;
  var NOT_CONFIGURED = LOCAL && !CFG.LOCAL_TEST;       // release app without a server URL must NOT silently run offline

  /* ---------- tiny helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function fmt(ts) { try { return new Date(ts).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ts; } }
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  var toastT;
  function toast(msg) {
    var t = $('ghq-toast');
    if (!t) { t = document.createElement('div'); t.id = 'ghq-toast'; t.className = 'ghq-toast'; document.body.appendChild(t); }
    t.textContent = msg; t.style.display = 'block';
    clearTimeout(toastT); toastT = setTimeout(function () { t.style.display = 'none'; }, 3200);
  }

  /* ---------- pending-queue storage (IndexedDB, falls back to memory) ---------- */
  var db = null, mem = {};
  function idbOpen() {
    return new Promise(function (res) {
      try {
        var r = indexedDB.open('ghq_om', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('queue', { keyPath: 'id' }); };
        r.onsuccess = function () { db = r.result; res(); };
        r.onerror = function () { res(); };
      } catch (e) { res(); }
    });
  }
  function qAll() {
    return new Promise(function (res) {
      if (!db) return res(Object.keys(mem).map(function (k) { return mem[k]; }));
      var o = db.transaction('queue').objectStore('queue').getAll();
      o.onsuccess = function () { res(o.result || []); };
      o.onerror = function () { res([]); };
    });
  }
  function qPut(ev) {
    mem[ev.id] = ev;
    if (!db) return Promise.resolve();
    return new Promise(function (res) { var t = db.transaction('queue', 'readwrite'); t.objectStore('queue').put(ev); t.oncomplete = res; t.onerror = res; });
  }
  function qDel(id) {
    delete mem[id];
    if (!db) return Promise.resolve();
    return new Promise(function (res) { var t = db.transaction('queue', 'readwrite'); t.objectStore('queue').delete(id); t.oncomplete = res; t.onerror = res; });
  }

  /* ---------- state ---------- */
  var session = LS.get('ghq_session', null);
  var DATA_FROM = '2026-11-29';                  // nothing older than this date is shown
  function inRange(e) { return !e || !e.ts || String(e.ts).slice(0, 10) >= DATA_FROM; }
  var events = LS.get('ghq_events', []).filter(inRange);        // confirmed by server (have seq)
  var lastSeq = LS.get('ghq_seq', 0);
  var seen = {}; events.forEach(function (e) { seen[e.id] = 1; });
  var queue = [];                                // pending on this phone
  var DL_ROLES = ['admin', 'engineer', 'ril', 'pm', 'apm'];
  function isSupervisor() { return !!session && (session.role === 'supervisor' || String(session.work || '').toLowerCase() === 'supervisor'); }
  function canDownload() { return !!session && DL_ROLES.indexOf(session.role) >= 0; }          // Excel downloads
  function isAdm() { return !!session && (session.role === 'admin' || session.role === 'ril'); }   // RIL = Admin powers except Users & PIN
  function canHold() { return !!session && (isAdm() || session.role === 'engineer' || isSupervisor()); }   // e-ticket hold + add PPM equipment
  var feederRows = LS.get('ghq_feeders', null);  // master list from the 'Feeders' sheet (cached for offline)
  if (feederRows && !feederRows.length) feederRows = null;
  var layoutSig = '';
  var ppmRows = LS.get('ghq_ppm', []), ppmStart = LS.get('ghq_ppm_start', ''), ppmDiag = LS.get('ghq_ppm_diag', null), ppmLog = {}, ppmLogId = {}, clItems = LS.get('ghq_cl_items', []), clRej = {}, dgItems = LS.get('ghq_dg_items', []), dgCanStart = false;
  var roster = {}, rosterSrv = LS.get('ghq_rosterSrv', {}), shChg = LS.get('ghq_shchg', []), unames = LS.get('ghq_unames', []), rosterPdf = {}, shiftsInfo = LS.get('ghq_shifts', []);
  var syncing = false, lastErr = '', timer = null;

  /* ---------- baseline (original demo structures) ---------- */
  var BASE = {
    elec: clone(elecData), water: clone(waterData), btu: clone(btuData),
    tickets: clone(ticketDatabase), amc: clone(amcMasterDatabase), ppm: clone(amcPPMSchedules)
  };
  function layoutFor(type) {                       // {panel:[{name}]} from the sheet, or null = use built-in defaults
    if (!feederRows) return null;
    var o = {};
    feederRows.forEach(function (r) { if (r.type === type) (o[r.panel] = o[r.panel] || []).push({ name: r.feeder }); });
    return o;
  }
  function resetObj(target, src, type) {
    Object.keys(target).forEach(function (k) { delete target[k]; });
    var c = clone(layoutFor(type) || src);
    Object.keys(c).forEach(function (panel) {
      c[panel].forEach(function (f) { f.baseVal = ''; f.prevReading = NaN; f.yesterday = 0; f._first = true; });
      target[panel] = c[panel];
    });
  }
  function resetArr(target, src) { target.length = 0; clone(src).forEach(function (x) { target.push(x); }); }
  var amcPpmCache = LS.get('ghq_amcppm', []), majorList = [], dailyLog = {}, dailyTpl = LS.get('ghq_dtpl', []);
  function resetState() {
    resetObj(elecData, BASE.elec, 'elec'); resetObj(waterData, BASE.water, 'water'); resetObj(btuData, BASE.btu, 'btu');
    if (CFG.KEEP_DEMO_TICKETS) resetArr(ticketDatabase, BASE.tickets); else ticketDatabase.length = 0;
    resetArr(amcMasterDatabase, BASE.amc); amcPPMSchedules.length = 0; (amcPpmCache || []).forEach(function (x) { amcPPMSchedules.push(amcMap(x)); });
    ppmLog = {}; ppmLogId = {}; roster = {}; rosterPdf = {}; majorList.length = 0; dailyLog = {};
  }

  /* ---------- event replay ---------- */
  function findTicket(id) { return ticketDatabase.filter(function (t) { return t.id === id; })[0]; }
  function findAmc(id) { return amcMasterDatabase.filter(function (a) { return a.id === id; })[0]; }
  function holdDaysFrom(start, at) { var s = new Date(start); if (isNaN(s)) return 1; return Math.max(1, Math.floor(((at || Date.now()) - s.getTime()) / 864e5) + 1); }

  function apply(ev) {
    var d = ev.d || {}, t, a;
    if (ev.type === 'reading') {
      var data = { elec: elecData, water: waterData, btu: btuData }[d.kind];
      var list = data && data[d.panel];
      if (!list) return;
      var f = list.filter(function (x) { return x.name === d.feeder; })[0];
      if (!f) return;
      f.prevReading = d.value; f.yesterday = d.consumption || 0; f._first = false; f.lastBy = ev.user; f.lastAt = ev.ts;
    } else if (ev.type === 'daily.log' && d.dkey) {
      dailyLog[d.dkey] = ev.id;
    } else if (ev.type === 'major.add' && d.id) {
      var mw = clone(d); mw.status = 'open'; mw.by = ev.user; mw.ts = ev.ts; majorList.push(mw);
    } else if (ev.type === 'major.done') {
      var mj = majorList.filter(function (x) { return x.id === d.id; })[0]; if (!mj) return;
      mj.status = 'done'; mj.end = d.end; mj.material = d.material || ''; mj.doneBy = ev.user;
    } else if (ev.type === 'ticket.create' && d.ticket) {
      var tk = clone(d.ticket); tk.by = ev.user; tk.holdDays = 0; tk.status = 'open';
      ticketDatabase.unshift(tk);
    } else if (ev.type === 'ticket.close') {
      t = findTicket(d.id); if (!t) return;
      t.status = 'closed'; t.resolutionNotes = d.notes || 'Resolved and closed.'; t.closedBy = ev.user; t.closedAt = ev.ts; t.closePhoto = d.photo || null;
    } else if (ev.type === 'ticket.hold') {
      t = findTicket(d.id); if (!t) return;
      if (t.status !== 'hold' || !t.holdStartDate) t.holdStartDate = String(ev.ts).slice(0, 10);
      t.status = 'hold'; t.holdUntilDate = d.until; t.holdReason = d.reason; t._live = true;
      t.holdDays = holdDaysFrom(t.holdStartDate);
    } else if (ev.type === 'amc.create' && d.amc) {
      amcMasterDatabase.unshift(clone(d.amc));
    } else if (ev.type === 'ppm.checklist') {
      (ppmLog[d.key] = ppmLog[d.key] || []).push(d.date); ppmLogId[d.key + '|' + d.date] = ev.id;
    } else if (ev.type === 'roster.set') {
      roster[d.month] = { people: d.people || [] };
    } else if (ev.type === 'roster.pdf') {
      rosterPdf[d.month] = { id: d.id, name: d.name };
    } else if (ev.type === 'ppm.done') {
      (ppmLog[d.key] = ppmLog[d.key] || []).push(d.date);
    } else if (ev.type === 'amc.renew') {
      a = findAmc(d.id); if (!a) return;
      a.start = d.start; a.end = d.end; a.status = 'Active'; a.scope = (a.scope || '') + ' | Renewed via ' + (d.po || 'PO');
    }
  }

  function allEvents() {
    var map = {}, out = [];
    events.forEach(function (e) { map[e.id] = e; });
    queue.forEach(function (e) { if (!map[e.id]) map[e.id] = e; });
    Object.keys(map).forEach(function (k) { out.push(map[k]); });
    out.sort(function (a, b) { return (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : ((a.seq || 1e12) - (b.seq || 1e12))); });
    return applyReadingFixes(out);
  }
  /* A wrong reading is never deleted: a 'reading.fix' entry (who, when, why) overrides its value and the consumption of that reading and the next one */
  function applyReadingFixes(out) {
    var fixes = {}, any = false;
    out.forEach(function (e) { if (e.type === 'reading.fix' && e.d && e.d.ref) { fixes[e.d.ref] = e; any = true; } });
    if (!any) return out;
    var last = {}, touched = {};
    out.forEach(function (e) { if (e.type === 'reading' && e.d && fixes[e.id]) touched[e.d.kind + '|' + e.d.panel + '|' + e.d.feeder] = 1; });
    return out.map(function (e) {
      if (e.type !== 'reading' || !e.d) return e;
      var k = e.d.kind + '|' + e.d.panel + '|' + e.d.feeder; if (!touched[k]) return e;
      var f = fixes[e.id], val = f ? Number(f.d.value) : Number(e.d.value), pv = last[k] == null ? null : last[k], cons = 0;
      if (e.d.prev != null && pv != null && val >= pv) cons = e.d.kind === 'elec' ? Math.round(val - pv) : Math.round((val - pv) * 10) / 10;
      last[k] = val;
      if (!f && pv === Number(e.d.prev) && val === Number(e.d.value)) return e;
      var d = {}; Object.keys(e.d).forEach(function (x) { d[x] = e.d[x]; });
      d.value = val; d.prev = e.d.prev == null ? null : pv; d.consumption = cons;
      if (f) { d.fixed = true; d.orig = e.d.value; d.fixBy = f.user; d.fixWhy = f.d.reason; }
      var c = {}; Object.keys(e).forEach(function (x) { c[x] = e[x]; }); c.d = d; return c;
    });
  }
  function rebuild() {
    resetState();
    allEvents().forEach(apply);
    syncTicketsFromSheet();
    syncPanelSelects();
    refreshUI();
  }
  /* panel dropdowns follow the Feeders sheet; only touched when the list actually changed (keeps typed values) */
  function syncPanelSelects() {
    var sets = { elec: elecData, water: waterData, btu: btuData };
    var sig = JSON.stringify(Object.keys(sets).map(function (k) { return Object.keys(sets[k]).map(function (p) { return [p, sets[k][p].map(function (f) { return f.name; })]; }); }));
    if (sig === layoutSig) return;
    layoutSig = sig;
    Object.keys(sets).forEach(function (k) {
      var sel = $(k + '-panel-select'); if (!sel) return;
      var cur = sel.value;
      sel.innerHTML = Object.keys(sets[k]).map(function (p) { return '<option value="' + esc(p) + '">' + esc(p) + '</option>'; }).join('');
      if (sets[k][cur]) sel.value = cur;
    });
    try { initAllReadings(); } catch (e) {}
    fillPanelList();
  }
  /* Dashboard › Daily Consumption › GHQ Facility: live numbers from the latest meter readings */
  function nz(x) { return String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function findMeter(data, pn, fn) {
    var best = null;
    Object.keys(data).forEach(function (p) {
      (data[p] || []).forEach(function (f) {
        var a = nz(f.name); if (a.indexOf(fn) < 0) return;
        var score = nz(p).indexOf(pn) >= 0 ? 2 : 1; f._p = p;
        if (!best || score > best.s) best = { s: score, f: f };
      });
    });
    return best && best.f;
  }
  function readIndex() {                               // reading history per meter: kind|panel|feeder -> [{t, day, v, cons, reset}] (oldest first)
    var idx = {};
    allEvents().forEach(function (e) {
      if (e.type !== 'reading' || !e.d) return;
      var d = e.d, k = d.kind + '|' + d.panel + '|' + d.feeder;
      (idx[k] = idx[k] || []).push({ t: new Date(e.ts).getTime(), day: dayKey(e.ts), v: Number(d.value), cons: Number(d.consumption) || 0, reset: /reset/i.test(d.note || '') });
    });
    Object.keys(idx).forEach(function (k) { idx[k].sort(function (x, y) { return x.t - y.t; }); });
    return idx;
  }
  function meterDay(list, D) {                         // consumption of calendar day D (00:00-24:00): last reading of D minus last reading before D
    var onD = list.filter(function (r) { return r.day === D; }); if (!onD.length) return null;
    var before = list.filter(function (r) { return r.day < D; }), last = onD[onD.length - 1];
    if (before.length && !onD.some(function (r) { return r.reset; })) { var c = last.v - before[before.length - 1].v; if (c >= 0) return c; }
    return onD.reduce(function (t, r) { return t + r.cons; }, 0);
  }
  function paintCards(hdrRe, notRe, cards) {
    var hdr = Array.prototype.filter.call(document.querySelectorAll('.sub-section-header'), function (h) { return hdrRe.test(h.textContent) && !(notRe && notRe.test(h.textContent)); })[0];
    if (!hdr) return;
    var vals = hdr.parentNode.querySelectorAll('.metric-card'); if (vals.length < 4) return;
    var idx = readIndex(), today = dayKey(Date.now());
    cards.forEach(function (c, i) {
      var card = vals[i], v = card.querySelector('.metric-val'), sub = card.querySelector('.metric-sub'), ms = c.m(), want = 0, found = 0, lists = [];
      ms.forEach(function (f) { want++; if (!f) return; found++; lists.push(idx[c.k + '|' + f._p + '|' + f.name] || []); });
      var days = []; lists.forEach(function (l) { l.forEach(function (r) { if (days.indexOf(r.day) < 0) days.push(r.day); }); });
      var D = days.indexOf(today) >= 0 ? today : days.sort().pop(), sum = 0, got = 0;
      if (D) lists.forEach(function (l) { var x = meterDay(l, D); if (x != null) { sum += x; got++; } });
      if (c.f) sum = sum * c.f;
      v.textContent = got ? (c.u === 'kWh' ? Math.round(sum).toLocaleString() : (Math.round(sum * 10) / 10).toLocaleString(undefined, { minimumFractionDigits: 1 })) : '—';
      sub.textContent = c.u + (got ? ' · ' + fmtDate(D, D) + (D !== today ? '' : ' (today)') : found ? ' · no reading yet' : ' · meter not found in Feeders') + (got && got < want ? ' (' + got + '/' + want + ' meters)' : '');
    });
  }
  function pick(dataFn, specs) {                       // GHQ: one named meter per spec [panelPart, feederPart]
    return function () {
      return specs.map(function (m) {
        var f = findMeter(dataFn(), m[0], m[1]);
        if (!f && /^(dws|fws)/.test(m[1])) {                  // looser match when the feeder is named slightly differently in the Feeders sheet
          var data = dataFn(), kind = m[1].slice(0, 3), best = null;
          Object.keys(data).forEach(function (p) { (data[p] || []).forEach(function (x) { var a = nz(x.name); if (a.indexOf(kind) >= 0 && a.indexOf('ghq') >= 0 && !best) { x._p = p; best = x; } }); });
          f = best;
        }
        return f;
      });
    };
  }
  function pickSet(dataFn, panels, feeders) {          // NMAEYC: exact panel names; all feeders (feeders=null) or the named ones
    return function () {
      var out = [], data = dataFn();
      Object.keys(data).forEach(function (p) {
        if (panels.indexOf(nz(p)) < 0) return;
        (data[p] || []).forEach(function (f) { if (!feeders || feeders.indexOf(nz(f.name)) >= 0) { f._p = p; out.push(f); } });
      });
      return out;
    };
  }
  function nmWater(kind, exact) {                      // NMAEYC water: the named meters; if they are not in the Feeders sheet, any NMAEYC / N-zone / M-zone meter of that kind
    var strict = pickSet(function () { return waterData; }, ['nmaeycwater'], exact);
    return function () {
      var out = strict(); if (out.length) return out;
      Object.keys(waterData).forEach(function (p) {
        (waterData[p] || []).forEach(function (f) {
          var a = nz(f.name), pp = nz(p);
          if (a.indexOf(kind) >= 0 && (pp.indexOf('nmaeyc') >= 0 || a.indexOf('nmaeyc') >= 0 || a.indexOf('nzone') >= 0 || a.indexOf('mzone') >= 0)) { f._p = p; out.push(f); }
        });
      });
      return out;
    };
  }
  function renderGhqCards() {
    paintCards(/GHQ Facility/i, /O&M/i, [
      { k: 'elec', u: 'kWh', m: pick(function () { return elecData; }, [['mltp1', 'tr16ic'], ['mltp2', 'tr17ic'], ['mltp3', 'tr18ic']]) },
      { k: 'water', u: 'kL Domestic', m: pick(function () { return waterData; }, [['watermeter', 'dwsl04ghq']]) },
      { k: 'water', u: 'kL Flushing', m: pick(function () { return waterData; }, [['watermeter', 'fwsl04ghq']]) },
      { k: 'btu', u: 'TR', f: 1000 / 12000, m: pick(function () { return btuData; }, [['ghqbtu', 'ghqbtu']]) }
    ]);
    paintCards(/NMAEYC/i, null, [
      { k: 'elec', u: 'kWh', m: pickSet(function () { return elecData; }, ['nmaeycele', 'nmaeyceleelevator'], null) },
      { k: 'water', u: 'kL Domestic', m: nmWater('dws', ['dwsl04nzone', 'dwsl05nzone', 'dwsl05mzone']) },
      { k: 'water', u: 'kL Flushing', m: nmWater('fws', ['fwsl05nzone', 'fwsl05mzone']) },
      { k: 'btu', u: 'kW', f: 1000 / 3.412, m: pickSet(function () { return btuData; }, ['nmaeycelebtu'], ['btumeter1', 'btumeter2', 'btumeter3']) }
    ]);
  }
  /* ================= Daily Log: Morning / Second / Night shift checklist + IT room temperature ================= */
  var SHIFTS = [
    { k: 'Morning', s: '07:00', e: '16:00' },
    { k: 'Second', s: '14:00', e: '23:00' },
    { k: 'Night', s: '22:30', e: '07:30' }
  ];
  function hm(t) { var a = t.split(':'); return +a[0] * 60 + +a[1]; }
  function shiftNow(sh) {                              // {open, date (shift date), note}
    var n = new Date(), m = n.getHours() * 60 + n.getMinutes(), s = hm(sh.s), e = hm(sh.e), td = ymdOf(n), yd = ymdOf(new Date(n.getTime() - 864e5));
    if (s < e) return m >= s && m < e ? { open: true, date: td } : { open: false, date: td, before: m < s };
    if (m >= s) return { open: true, date: td };
    if (m < e) return { open: true, date: yd };
    return { open: false, date: td, before: true };
  }
  function dlEq(kind, sh) { return (kind === 'IT' ? 'IT Room Temperature' : 'Daily Checklist') + ' – ' + sh; }
  function dlKey(date, sh, kind) { return date + '|' + sh + '|' + kind; }
  function dlStatus(kind, sh, date) {                  // returns {st, item} or null
    var eq = dlEq(kind, sh), items = clItems.filter(function (x) { return x.eq === eq && x.date === date; });
    var live = items.filter(function (x) { return x.status !== 'Rejected'; })[0] || items[0];
    if (live) return { st: live.status, item: live };
    if (dailyLog[dlKey(date, sh, kind)]) return { st: 'Pending Supervisor', item: null, sync: true };
    return null;
  }
  function pullDtpl() {
    if (LOCAL || !session) return Promise.resolve();
    return api('daily_tpl').then(function (r) { if (r && r.ok && Array.isArray(r.tpl)) { dailyTpl = r.tpl; LS.set('ghq_dtpl', dailyTpl); try { renderDlog(); } catch (e) {} } }).catch(function () {});
  }

  /* ===== Permit to Work (PTW) + LOTO register ===== */
  var ptwTab = 'ptw', ptwCache = LS.get('ghq_ptw', []), lotoCache = LS.get('ghq_loto', []), ptwQ = '', ptwBusy = false;
  var PTW_TYPES = ['Cold', 'Hot', 'Work at Height', 'Electrical', 'Confined Space', 'Excavation', 'Other'];
  var LOTO_F = [
    ['equip', 'Equipment / Machine Name *'], ['tag', 'Equipment Tag / Asset ID'], ['ptw', 'PTW NO'], ['area', 'Building / Area'], ['loc', 'Location / Room'], ['dept', 'Department'],
    ['esrc', 'Energy Source Type', ['Electrical', 'Mechanical', 'HVAC', 'Plumbing', 'VT', 'Other']], ['emag', 'Energy Magnitude (e.g. 415 V, 6 bar)'], ['ipid', 'Isolation Point ID'],
    ['idev', 'Isolation Device Type', ['ACB', 'MCCB', 'MCB', 'Isolator', 'Switch Fuse', 'Plug / Socket', 'Gate Valve', 'Ball Valve', 'Butterfly Valve', 'Blind / Spade', 'Mechanical Block', 'Other']],
    ['iloc', 'Isolation Device Location'], ['panel', 'Panel / DB ID'], ['rating', 'Breaker / Isolator Rating (A)'], ['npos', 'Normal Position', ['ON', 'OFF', 'Open', 'Closed']],
    ['lpos', 'Locked-out Position', ['OFF', 'Open', 'Closed', 'Racked Out', 'Blinded']], ['locks', 'Number of Locks Required'], ['lcol', 'Lock Colour / Type'], ['ttype', 'Tag Type'],
    ['stored', 'Stored / Residual Energy Present', ['Yes', 'No']], ['release', 'Stored Energy Release Method'], ['verify', 'Zero-Energy Verification Method'], ['authp', 'Authorized Person(s)'],
    ['affd', 'Affected Departments'], ['ppe', 'PPE Required'], ['proc', 'LOTO Procedure Doc No'], ['lrev', 'Last Review Date', 'date'], ['nrev', 'Next Review Due', 'date'],
    ['status', 'Status', ['Active', 'Under Review', 'Obsolete']], ['rem', 'Remarks']];
  var PTW_COLS = [['date', 'PTW Date'], ['no', 'PTW No'], ['dept', 'Dept.'], ['job', 'Job Description'], ['type', 'Type of work'], ['acceptor', 'Acceptor name'], ['vendor', 'Vendor Name'], ['people', 'No. of personnel'], ['issuer', 'Issuer'], ['approver', 'Approver'], ['sup', 'Supervision'], ['status', 'PTW status'], ['till', 'Issued till'], ['start', 'Start time'], ['cat', 'Closed time'], ['dur', 'Total time']];
  function injectPtw() {
    if ($('screen-ptw')) return;
    var anchor = $('screen-dlog') || $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-ptw"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-file-shield"></i> Permit to Work &amp; LOTO</h2><p>PTW register &amp; LOTO isolation points</p></div></div><div id="ptw-body"></div></section>');
    Array.prototype.forEach.call(document.querySelectorAll('.action-pill'), function (el) { if (/PTW Permit/i.test(el.textContent)) el.setAttribute('onclick', "GHQ.ptwGo('ptw')"); if (/Scan QR/i.test(el.textContent)) el.setAttribute('onclick', "GHQ.astScan()"); });
    Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/Permit to Work/i.test(el.textContent)) el.setAttribute('onclick', "GHQ.ptwGo('ptw')"); });
  }
  function ptwGo(tab) { ptwTab = tab || ptwTab; openModule('screen-ptw'); }
  function ptwPull() {
    if (!navigator.onLine) return Promise.resolve();
    return Promise.all([api('ptw_list', {}), api('loto_list', {})]).then(function (a) {
      if (a[0] && a[0].ok) { ptwCache = (a[0].list || []).map(ptwTimes); LS.set('ghq_ptw', ptwCache.slice(0, 300)); }
      if (a[1] && a[1].ok) { lotoCache = a[1].list || []; LS.set('ghq_loto', lotoCache.slice(0, 300)); }
    }).catch(function () {});
  }
  function pT(s) { if (!s) return null; var d = new Date(String(s).replace(' ', 'T')); return isNaN(d) ? null : d; }
  function durTxt(ms) { if (ms == null || ms < 0) return ''; var m = Math.round(ms / 60000), dd = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60); m = m % 60; return (dd ? dd + 'd ' : '') + (h || dd ? h + 'h ' : '') + m + 'm'; }
  function tShow(s) { var d = pT(s); return d ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) : ''; }
  function ptwTimes(x) {                                       // start (or entry time) -> closed time = total time taken
    var a = pT(x.start) || pT(x.at), b = pT(x.cat);
    x.dur = (x.status !== 'Open' && a && b) ? durTxt(b - a) : '';
    return x;
  }
  function ptwSearch(v) { ptwQ = String(v || '').toLowerCase(); renderPtw(true); }
  function ptwSwitch(t) { ptwTab = t; ptwQ = ''; renderPtw(); }
  function renderPtw(keepFocus) {
    var el = $('ptw-body'); if (!el) return;
    var P = ptwTab === 'ptw', list = (P ? ptwCache : lotoCache).filter(function (x) { return !ptwQ || JSON.stringify(x).toLowerCase().indexOf(ptwQ) >= 0; });
    var h = '<div class="ghq-grid2" style="margin-bottom:8px"><button class="ghq-btn' + (P ? '' : ' ghost') + '" onclick="GHQ.ptwSwitch(\'ptw\')">Permit to Work</button><button class="ghq-btn' + (P ? ' ghost' : '') + '" onclick="GHQ.ptwSwitch(\'loto\')">LOTO Register</button></div>' +
      '<div class="ghq-grid2" style="margin-bottom:8px"><button class="btn-gold-solid" onclick="GHQ.' + (P ? 'ptwForm()' : 'lotoForm()') + '"><i class="fa-solid fa-plus"></i> New ' + (P ? 'PTW' : 'LOTO entry') + '</button>' +
      (canDownload() ? '<button class="btn-gold-solid" onclick="GHQ.ptwExcel()"><i class="fa-solid fa-file-excel"></i> Download Excel</button>' : '<span></span>') + '</div>' +
      '<input id="ptw-q" class="ghq-input" placeholder="Search…" value="' + esc(ptwQ) + '" oninput="GHQ.ptwSearch(this.value)">';
    if (!navigator.onLine) h += '<div class="ghq-note">Offline — showing last saved list. New entries need internet.</div>';
    h += '<div class="section-title"><span>' + (P ? 'Permits' : 'Isolation points') + '</span><span style="font-size:.72rem;color:var(--cyan)">' + list.length + '</span></div>';
    if (!list.length) h += '<div class="ghq-note">' + (ptwBusy ? 'Loading…' : 'No entries.') + '</div>';
    list.slice(0, 120).forEach(function (x) {
      if (P) {
        var c = x.status === 'Open' ? 'var(--gold-light)' : x.status === 'Cancelled' ? '#f87171' : '#34d399';
        h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(x.no || '—') + '</span><span style="font-size:.75rem;color:' + c + '">' + esc(x.status || '') + '</span></div>' +
          '<div class="op-item-desc">' + esc(x.job) + '</div><div class="ghq-note" style="margin:2px 0">' + esc(fmtDate(x.date, x.date)) + ' · ' + esc(x.dept) + ' · ' + esc(x.type) + (x.vendor ? ' · ' + esc(x.vendor) : '') + '</div>' +
          '<div class="ghq-note" style="margin:2px 0">Acceptor: ' + esc(x.acceptor || '—') + ' · Issuer: ' + esc(x.issuer || '—') + ' · Approver: ' + esc(x.approver || '—') + (x.people ? ' · ' + esc(x.people) + ' persons' : '') + '</div>' +
          '<div class="ghq-note" style="margin:2px 0">▶ Start: ' + esc(tShow(x.start || x.at) || '—') + (x.status === 'Open' ? ' · Running: ' + esc(durTxt(Date.now() - (pT(x.start || x.at) || new Date()))) : ' · ■ Closed: ' + esc(tShow(x.cat) || '—') + (x.dur ? ' · <b style="color:var(--gold-light)">Total: ' + esc(x.dur) + '</b>' : '')) + '</div>' +
          (x.rem ? '<div class="ghq-note">' + esc(x.rem) + '</div>' : '') +
          '<div class="op-item-foot"><span class="ghq-note" style="margin:0">' + (x.by ? 'By ' + esc(x.by) : '') + '</span><span>' +
          (x.status === 'Open' ? '<button class="btn-gold-solid" onclick="GHQ.ptwClose(' + x.r + ')">Close / Cancel</button>' : '<button class="btn-gold-solid" onclick="GHQ.ptwReopen(' + x.r + ')">Reopen</button>') + '</span></div></div>';
      } else {
        h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(x.id) + '</span><span style="font-size:.75rem;color:' + (x.status === 'Active' ? '#34d399' : 'var(--text-muted)') + '">' + esc(x.status) + '</span></div>' +
          '<div class="op-item-desc">' + esc(x.equip) + (x.tag ? ' · ' + esc(x.tag) : '') + '</div><div class="ghq-note" style="margin:2px 0">' + esc([x.area, x.loc, x.dept].filter(Boolean).join(' · ')) + '</div>' +
          '<div class="ghq-note" style="margin:2px 0">' + esc([x.esrc, x.emag].filter(Boolean).join(' ')) + (x.ipid ? ' · Point ' + esc(x.ipid) : '') + (x.idev ? ' · ' + esc(x.idev) : '') + (x.npos ? ' · ' + esc(x.npos) + ' → ' + esc(x.lpos) : '') + (x.ptw ? ' · PTW ' + esc(x.ptw) : '') + '</div>' +
          '<div class="op-item-foot"><span class="ghq-note" style="margin:0">' + (x.nrev ? 'Review due ' + esc(fmtDate(x.nrev, x.nrev)) : '') + '</span><span><button class="btn-gold-solid" onclick="GHQ.lotoForm(' + x.r + ')">View / Edit</button></span></div></div>';
      }
    });
    el.innerHTML = h;
    if (keepFocus) { var q = $('ptw-q'); if (q) { q.focus(); try { q.setSelectionRange(q.value.length, q.value.length); } catch (e) {} } }
  }
  function ptwForm() {
    function f(i, l, v, t, ph) { return '<label class="ghq-lbl">' + l + '</label><input id="ptw-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(v || '') + '" placeholder="' + esc(ph || '') + '">'; }
    modal('<h3 class="ghq-h3">Work Permit (PTW)</h3><div class="ghq-note">Type the PTW No., or leave it blank and it is generated on save.</div>' +
      f('no', 'PTW No.', '', '', 'Leave blank for automatic number') + '<div class="ghq-grid2"><div>' + f('date', 'PTW Date *', ymdOf(new Date()), 'date') + '</div><div>' + f('dept', 'Dept.', 'GHQ') + '</div></div>' +
      '<label class="ghq-lbl">Job Description *</label><textarea id="ptw-job" class="ghq-input" rows="3"></textarea>' +
      '<label class="ghq-lbl">Type of work</label><select id="ptw-type" class="cal-select" style="width:100%">' + PTW_TYPES.map(function (x) { return '<option>' + x + '</option>'; }).join('') + '</select>' +
      f('acceptor', 'Acceptor name') + f('vendor', 'Vendor Name') + f('people', 'No. of personnel', '', 'number') + f('issuer', 'Issuer', session && session.name) + f('approver', 'Approver') + f('sup', 'Supervision') +
      '<label class="ghq-lbl">PTW status</label><select id="ptw-status" class="cal-select" style="width:100%"><option>Open</option><option>Closed</option></select>' + f('start', 'Start time *', ymdOf(new Date()) + 'T' + p2(new Date().getHours()) + ':' + p2(new Date().getMinutes()), 'datetime-local') + f('till', 'Issued till', '', 'datetime-local') +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" id="ptw-save" onclick="GHQ.ptwSave()">Save</button></div>');
  }
  function ptwSave() {
    var g = function (x) { return (($('ptw-' + x) || {}).value || '').trim(); }, e = {};
    ['no', 'date', 'dept', 'job', 'type', 'acceptor', 'vendor', 'people', 'issuer', 'approver', 'sup', 'status', 'till', 'start'].forEach(function (k) { e[k] = g(k); });
    if (!e.job) { toast('Enter the job description'); return; }
    if (!e.date) { toast('Enter the PTW date'); return; }
    if (!navigator.onLine) { toast('Internet required to save a PTW'); return; }
    var b = $('ptw-save'); if (b) b.disabled = true;
    api('ptw_add', { e: e }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      closeModal(); toast('✔ Saved · ' + r.no); return ptwPull().then(function () { renderPtw(); });
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function ptwFind(r) { return ptwCache.filter(function (x) { return x.r === r; })[0]; }
  function ptwClose(r) {
    var x = ptwFind(r); if (!x) return;
    modal('<h3 class="ghq-h3">' + esc(x.no) + '</h3><div class="ghq-note">' + esc(x.job) + '</div><div class="ghq-note">Start: ' + esc(tShow(x.start || x.at) || '—') + ' · Closing time will be saved as now (' + esc(tShow(new Date().toISOString())) + ')</div><label class="ghq-lbl">Remarks</label><input id="ptw-rem" class="ghq-input">' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn" onclick="GHQ.ptwSet(' + r + ',\'Closed\')">Close permit</button><button class="ghq-btn ghost" onclick="GHQ.ptwSet(' + r + ',\'Cancelled\')">Cancel permit</button></div><button class="ghq-btn ghost" style="margin-top:6px;width:100%" onclick="GHQ.closeModal()">Back</button>');
  }
  function ptwReopen(r) { ptwSet(r, 'Open'); }
  function ptwSet(r, st) {
    var x = ptwFind(r); if (!x) return;
    if (!navigator.onLine) { toast('Internet required'); return; }
    api('ptw_update', { r: r, no: x.no, status: st, rem: (($('ptw-rem') || {}).value || '') }).then(function (res) {
      if (!res.ok) throw new Error(res.error || 'error');
      closeModal(); toast('✔ ' + st); return ptwPull().then(function () { renderPtw(); });
    }).catch(function (er) { toast('Error: ' + (er && er.message || er)); });
  }
  function lotoForm(r) {
    var x = r ? lotoCache.filter(function (z) { return z.r === r; })[0] : null, can = !x || canHold() || x.by === (session && session.name);
    var h = '<h3 class="ghq-h3">' + (x ? esc(x.id) + ' · LOTO' : 'New LOTO entry') + '</h3>' + (x ? '' : '<div class="ghq-note">LOTO ID and Sr No. are generated automatically.</div>') + '<input type="hidden" id="lt-r" value="' + (x ? x.r : '') + '">';
    LOTO_F.forEach(function (f) {
      var k = f[0], v = x ? x[k] : (k === 'status' ? 'Active' : ''), id = 'lt-' + k;
      if (k === 'ptw') {
        var op = ptwCache.filter(function (p) { return p.status === 'Open' && p.no; }).map(function (p) { return p.no; });
        h += '<label class="ghq-lbl">' + f[1] + '</label><input id="' + id + '" class="ghq-input" list="lt-ptwl" value="' + esc(v) + '"><datalist id="lt-ptwl">' + op.map(function (n) { return '<option value="' + esc(n) + '">'; }).join('') + '</datalist>';
      } else if (f[2] && f[2] !== 'date') {
        var arr = f[2].slice(); if (v && arr.indexOf(v) < 0) arr.push(v);
        h += '<label class="ghq-lbl">' + f[1] + '</label><select id="' + id + '" class="cal-select" style="width:100%"><option value=""></option>' + arr.map(function (o) { return '<option' + (o === v ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>';
      } else h += '<label class="ghq-lbl">' + f[1] + '</label><input id="' + id + '" class="ghq-input"' + (f[2] === 'date' ? ' type="date"' : '') + ' value="' + esc(v) + '">';
    });
    h += '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">' + (can ? 'Cancel' : 'Close') + '</button>' + (can ? '<button class="ghq-btn" id="lt-save" onclick="GHQ.lotoSave()">Save</button>' : '<span></span>') + '</div>';
    modal(h);
  }
  function lotoSave() {
    var e = {}, r = Number((($('lt-r') || {}).value) || 0);
    LOTO_F.forEach(function (f) { e[f[0]] = (($('lt-' + f[0]) || {}).value || '').trim(); });
    if (!e.equip) { toast('Enter the equipment / machine name'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var old = r ? lotoCache.filter(function (z) { return z.r === r; })[0] : null, b = $('lt-save'); if (b) b.disabled = true;
    api(r ? 'loto_update' : 'loto_add', { r: r, id: old ? old.id : '', e: e }).then(function (res) {
      if (!res.ok) throw new Error(res.error || 'error');
      closeModal(); toast('✔ Saved' + (res.id ? ' · ' + res.id : '')); return ptwPull().then(function () { renderPtw(); });
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function ptwExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var P = ptwTab === 'ptw', H = function (t) { return { v: t, s: 1 }; }, rows, sheet;
    if (P) {
      rows = [PTW_COLS.map(function (c) { return H(c[1]); })];
      ptwCache.slice().reverse().forEach(function (x) { rows.push(PTW_COLS.map(function (c) { var v = x[c[0]]; return c[0] === 'date' ? fmtDate(v, v) : c[0] === 'people' ? (v === '' ? '' : Number(v)) : v; })); });
      sheet = { name: 'PTW', cols: [12, 24, 8, 44, 16, 18, 20, 10, 16, 16, 16, 12, 18], rows: rows, freeze: true };
    } else {
      rows = [['Sr No'].concat(['LOTO ID']).map(H).concat(LOTO_F.map(function (f) { return H(f[1].replace(' *', '')); })).concat([H('Entered by')])];
      lotoCache.slice().reverse().forEach(function (x) { rows.push([x.sr, x.id].concat(LOTO_F.map(function (f) { return x[f[0]]; })).concat([x.by])); });
      sheet = { name: 'LOTO_Register', cols: [6, 10].concat(LOTO_F.map(function () { return 20; })).concat([14]), rows: rows, freeze: true };
    }
    saveBytes((P ? 'PTW_' : 'LOTO_Register_') + stamp() + '.xlsx', XLSX_MIME, XlsxLite.build([sheet]));
  }

  /* ===== Equipment Breakdowns ===== */
  var bdCache = LS.get('ghq_bd', []), bdQ = '', bdFilt = 'Open', bdBusy = false;
  var BD_COLS = [['id', 'Incident ID'], ['date', 'Date'], ['equip', 'Equipment Name'], ['tag', 'Asset Tag'], ['area', 'Location / Area'], ['issue', 'Issue / Failure Description'], ['cause', 'Root Cause'], ['action', 'Corrective Action Taken'], ['parts', 'Spare Parts Used'], ['tech', 'Technician Name'], ['sd', 'Breakdown Start Date'], ['st', 'Breakdown Start Time'], ['ed', 'Breakdown End Date'], ['et', 'Breakdown End Time'], ['mins', 'Downtime (Minutes)'], ['status', 'Status'], ['signoff', 'Supervisor Sign-off']];
  function paintTicketBadge() {                        // E-Ticket Helpdesk menu badge: live number of open tickets (hidden when none)
    var it = Array.prototype.filter.call(document.querySelectorAll('.menu-item'), function (m) { return /E-Ticket Helpdesk/i.test(m.textContent); })[0]; if (!it) return;
    var bd = it.querySelector('.menu-badge'), n = 0;
    try { n = (window.ticketDatabase || ticketDatabase || []).filter(function (t) { return t.status !== 'closed'; }).length; } catch (e) {}
    if (bd) { bd.textContent = n; bd.style.display = n ? '' : 'none'; }
  }
  function injectBd() {
    if ($('screen-bd')) return;
    var anchor = $('screen-ptw') || $('screen-dlog') || $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-bd"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-triangle-exclamation"></i> Breakdowns</h2><p>Equipment breakdown tracker</p></div></div><div id="bd-body"></div></section>');
    var ptwItem = null;
    Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/Permit to Work/i.test(el.textContent)) ptwItem = el; });
    if (ptwItem && !document.getElementById('menu-bd')) ptwItem.insertAdjacentHTML('beforebegin', '<div class="menu-item" id="menu-bd" onclick="openModule(\'screen-bd\')"><i class="fa-solid fa-triangle-exclamation"></i><span>Breakdowns</span></div>');
    Array.prototype.forEach.call(document.querySelectorAll('.section-title'), function (t) {
      var sp = t.querySelector('span'); if (!sp || !/Critical Tasks/i.test(sp.textContent)) return;
      var sec = t.parentNode; sec.id = 'bd-dash'; sp.textContent = 'Breakdowns';
      var cnt = t.querySelectorAll('span')[1]; if (cnt) cnt.id = 'bd-dash-n';
      Array.prototype.slice.call(sec.children).forEach(function (c) { if (c !== t) c.remove(); });
      sec.insertAdjacentHTML('beforeend', '<div id="bd-dash-list"></div>');
    });
    paintBdDash();
    try { paintPendDash(); } catch (e) {}
  }
  function bdOpenList() { return bdCache.filter(function (x) { return x.status !== 'Closed'; }); }
  function paintBdDash() {
    var el = $('bd-dash-list'); if (!el) return;
    var o = bdOpenList(), n = $('bd-dash-n'); if (n) n.textContent = o.length + ' Open';
    el.innerHTML = '<div class="op-item-top" style="margin-bottom:8px"><span style="font-size:.72rem;color:var(--text-muted)">OPEN BREAKDOWNS</span><span style="font-size:1.1rem;font-weight:700;color:' + (o.length ? '#f87171' : '#34d399') + '">' + o.length + '</span></div>' +
      (o.length ? o.slice(0, 5).map(function (x) { return '<div class="task-card" style="background:var(--card-bg);border-radius:10px;padding:12px;border:1px solid var(--border-gold);display:flex;align-items:center;justify-content:space-between;margin-bottom:8px"><div style="display:flex;flex-direction:column;gap:3px;min-width:0"><span class="tag-badge tag-pending" style="width:fit-content">' + esc(x.id) + '</span><span style="font-size:.86rem;font-weight:600;color:var(--text-white)">' + esc(x.equip) + '</span><span style="font-size:.72rem;color:var(--text-muted)">' + esc(x.issue) + '</span></div><button class="btn-gold-solid" onclick="GHQ.bdGo()">View</button></div>'; }).join('') + (o.length > 5 ? '<button class="btn-gold-outline" onclick="GHQ.bdGo()">View all ' + o.length + '</button>' : '') : '<div class="ghq-note">No open breakdowns.</div>');
  }
  function bdPull() {
    if (!navigator.onLine) return Promise.resolve();
    return api('bd_list', {}).then(function (r) { if (r && r.ok) { bdCache = r.list || []; LS.set('ghq_bd', bdCache.slice(0, 300)); } }).catch(function () {}).then(paintBdDash);
  }
  function bdGo(f) { if (f) bdFilt = f; openModule('screen-bd'); }
  function bdSearch(v) { bdQ = String(v || '').toLowerCase(); renderBd(true); }
  function bdFilter(f) { bdFilt = f; renderBd(); }
  function renderBd(keepFocus) {
    var el = $('bd-body'); if (!el) return;
    var list = bdCache.filter(function (x) { return (bdFilt === 'All' || (bdFilt === 'Open') === (x.status !== 'Closed')) && (!bdQ || JSON.stringify(x).toLowerCase().indexOf(bdQ) >= 0); });
    var no = bdOpenList().length, tot = bdCache.length, cl = tot - no, dm = 0, dn = 0;
    bdCache.forEach(function (x) { if (x.mins !== '' && !isNaN(Number(x.mins))) { dm += Number(x.mins); dn++; } });
    function kp(l, v) { return '<div class="op-item-card" style="flex:1;min-width:30%;text-align:center;padding:8px"><div style="font-size:.62rem;color:var(--text-muted)">' + l + '</div><div style="font-size:1.1rem;font-weight:700;color:var(--gold-light)">' + v + '</div></div>'; }
    var h = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + kp('TOTAL', tot) + kp('OPEN', no) + kp('CLOSED', cl) + kp('DOWNTIME (MIN)', dm) + kp('AVG (HRS)', dn ? (dm / dn / 60).toFixed(1) : '0') + '</div>' +
      '<div class="ghq-grid2" style="margin-bottom:8px"><button class="btn-gold-solid" onclick="GHQ.bdForm()"><i class="fa-solid fa-plus"></i> New Breakdown</button>' + (canDownload() ? '<button class="btn-gold-solid" onclick="GHQ.bdExcel()"><i class="fa-solid fa-file-excel"></i> Download Excel</button>' : '<span></span>') + '</div>' +
      '<div style="display:flex;gap:6px;margin-bottom:8px">' + ['Open', 'Closed', 'All'].map(function (f) { return '<button class="ghq-btn' + (bdFilt === f ? '' : ' ghost') + '" onclick="GHQ.bdFilter(\'' + f + '\')">' + f + '</button>'; }).join('') + '</div>' +
      '<input id="bd-q" class="ghq-input" placeholder="Search…" value="' + esc(bdQ) + '" oninput="GHQ.bdSearch(this.value)">';
    if (!navigator.onLine) h += '<div class="ghq-note">Offline — showing last saved list. New entries need internet.</div>';
    if (!list.length) h += '<div class="ghq-note">' + (bdBusy ? 'Loading…' : 'No breakdowns.') + '</div>';
    list.slice(0, 120).forEach(function (x) {
      var open = x.status !== 'Closed';
      h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(x.id) + '</span><span style="font-size:.75rem;color:' + (open ? '#f87171' : '#34d399') + '">' + (open ? 'Open' : 'Closed') + '</span></div>' +
        '<div class="op-item-desc">' + esc(x.equip) + (x.tag ? ' · ' + esc(x.tag) : '') + '</div><div class="ghq-note" style="margin:2px 0">' + esc(x.area) + ' · ' + esc(fmtDate(x.date, x.date)) + '</div>' +
        '<div class="ghq-note" style="margin:2px 0">' + esc(x.issue) + '</div>' +
        (x.cause ? '<div class="ghq-note" style="margin:2px 0">Cause: ' + esc(x.cause) + '</div>' : '') + (x.action ? '<div class="ghq-note" style="margin:2px 0">Action: ' + esc(x.action) + '</div>' : '') +
        '<div class="ghq-note" style="margin:2px 0">Start ' + esc((x.sd ? fmtDate(x.sd, x.sd) : '—') + ' ' + (x.st || '')) + (open ? '' : ' · End ' + esc(fmtDate(x.ed, x.ed) + ' ' + x.et) + ' · ' + esc(x.mins) + ' min') + (x.signoff ? ' · Sign-off: ' + esc(x.signoff) : '') + '</div>' +
        '<div class="op-item-foot"><span class="ghq-note" style="margin:0">' + (x.tech ? 'Tech: ' + esc(x.tech) : '') + '</span><span><button class="btn-gold-solid" onclick="GHQ.bdForm(' + x.r + ')">' + (open ? 'Update / Close' : 'View / Edit') + '</button></span></div></div>';
    });
    el.innerHTML = h;
    if (keepFocus) { var q = $('bd-q'); if (q) { q.focus(); try { q.setSelectionRange(q.value.length, q.value.length); } catch (e) {} } }
  }
  function bdForm(r) {
    var x = r ? bdCache.filter(function (z) { return z.r === r; })[0] : null, can = !x || canHold() || x.by === (session && session.name), v = function (k, d) { return x ? (x[k] || '') : (d || ''); };
    function f(i, l, val, t) { return '<label class="ghq-lbl">' + l + '</label><input id="bd-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(val) + '">'; }
    function ta(i, l, val) { return '<label class="ghq-lbl">' + l + '</label><textarea id="bd-' + i + '" class="ghq-input" rows="2">' + esc(val) + '</textarea>'; }
    var now = new Date();
    modal('<h3 class="ghq-h3">' + (x ? esc(x.id) + ' · Breakdown' : 'New Breakdown') + '</h3>' + (x ? '' : '<div class="ghq-note">Incident ID is generated automatically. Leave End date / time empty while the breakdown is open.</div>') + '<input type="hidden" id="bd-r" value="' + (x ? x.r : '') + '">' +
      f('date', 'Date', v('date', ymdOf(now)), 'date') + f('equip', 'Equipment Name *', v('equip')) + f('tag', 'Asset Tag', v('tag')) + f('area', 'Location / Area', v('area')) +
      ta('issue', 'Issue / Failure Description *', v('issue')) + f('cause', 'Root Cause', v('cause')) + ta('action', 'Corrective Action Taken', v('action')) + f('parts', 'Spare Parts Used', v('parts')) + f('tech', 'Technician Name', v('tech', session && session.name)) +
      '<div class="ghq-grid2"><div>' + f('sd', 'Breakdown Start Date', v('sd', ymdOf(now)), 'date') + '</div><div>' + f('st', 'Start Time', v('st', p2(now.getHours()) + ':' + p2(now.getMinutes())), 'time') + '</div></div>' +
      '<div class="ghq-grid2"><div>' + f('ed', 'Breakdown End Date', v('ed'), 'date') + '</div><div>' + f('et', 'End Time', v('et'), 'time') + '</div></div>' +
      (canHold() ? f('signoff', 'Supervisor Sign-off', v('signoff', '')) : '') +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">' + (can ? 'Cancel' : 'Close') + '</button>' + (can ? '<button class="ghq-btn" id="bd-save" onclick="GHQ.bdSave()">Save</button>' : '<span></span>') + '</div>');
  }
  function bdSave() {
    var g = function (k) { return (($('bd-' + k) || {}).value || '').trim(); }, e = {}, r = Number(g('r') || 0);
    ['date', 'equip', 'tag', 'area', 'issue', 'cause', 'action', 'parts', 'tech', 'sd', 'st', 'ed', 'et', 'signoff'].forEach(function (k) { e[k] = g(k); });
    if (!e.equip) { toast('Enter the equipment name'); return; }
    if (!e.issue) { toast('Enter the issue / failure description'); return; }
    if ((e.ed && !e.et) || (!e.ed && e.et)) { toast('Enter both End date and End time, or leave both empty'); return; }
    if (e.ed && e.sd && e.st && e.et && new Date(e.ed + 'T' + e.et) < new Date(e.sd + 'T' + e.st)) { toast('End is before Start'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var old = r ? bdCache.filter(function (z) { return z.r === r; })[0] : null, b = $('bd-save'); if (b) b.disabled = true;
    api(r ? 'bd_update' : 'bd_add', { r: r, id: old ? old.id : '', e: e }).then(function (res) {
      if (!res.ok) throw new Error(res.error || 'error');
      closeModal(); toast('✔ Saved' + (res.id ? ' · ' + res.id : '')); return bdPull().then(function () { renderBd(); });
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function bdExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var H = function (t) { return { v: t, s: 1 }; }, rows = [BD_COLS.map(function (c) { return H(c[1]); })];
    bdCache.slice().reverse().forEach(function (x) { rows.push(BD_COLS.map(function (c) { var v = x[c[0]]; return (c[0] === 'date' || c[0] === 'sd' || c[0] === 'ed') ? (v ? fmtDate(v, v) : '') : c[0] === 'mins' ? (v === '' ? '' : Number(v)) : v; })); });
    saveBytes('Equipment_Breakdown_Tracker_' + stamp() + '.xlsx', XLSX_MIME, XlsxLite.build([{ name: 'Equipment Breakdown Tracker', cols: [18, 12, 24, 14, 20, 40, 24, 36, 22, 18, 14, 10, 14, 10, 12, 10, 18], rows: rows, freeze: true }]));
  }

  /* ===== Pre PR & PO (Service / Material) — not for plain Staff; Supervisor / Engineer / Admin / RIL enter; Excel for Engineer and above ===== */
  var prCache = LS.get('ghq_pr', { svc: [], mat: [] }), prKind = 'All', prStat = 'Open', prQ = '', prBusy = false;
  var PR_STS = ['WIP', 'HOLD', 'RELEASED'], PR_YN = ['', 'YES'];
  var PR_DEF = {                                       // [key, label, type, options, inForm]  — same columns as the Service PR-PO / Material PR-PO tabs
    svc: { name: 'Service', sheet: 'Service PR-PO', cols: [['sr', 'Sr. No.', 'n'], ['prdate', 'PR Date', 'date', 0, 1], ['area', 'Area', 'sel', ['GHQ', 'HLPD'], 1], ['preprdate', 'Pre-PR Date', 'date', 0, 1], ['preprno', 'Pre-PR Form No.', 'text', 0, 1], ['desc', 'Description *', 'area', 0, 1], ['prno', 'PR No.', 'text', 0, 1], ['amount', 'Amount', 'num', 0, 1], ['aging', 'Aging (days)', 'n'], ['povalue', 'PO Value', 'num', 0, 1], ['pono', 'PO No.', 'text', 0, 1], ['poreldate', 'PO Released Date', 'date', 0, 1], ['assign', 'Assign', 'text', 0, 1], ['status', 'PO Status', 'sel', PR_STS, 1], ['a1', 'Approver 1', 'sel', PR_YN, 1], ['a3', 'Approver 3', 'sel', PR_YN, 1], ['a4', 'Approver 4', 'sel', PR_YN, 1], ['work', 'Work Status', 'text', 0, 1], ['detail', 'Detailed status', 'area', 0, 1], ['gl', 'GL Code Use', 'text', 0, 1], ['by', 'Entered by', 'text'], ['at', 'Entered at', 'text']] },
    mat: { name: 'Material', sheet: 'Material PR-PO', cols: [['sr', 'Sr. No.', 'n'], ['area', 'Area', 'sel', ['GHQ', 'HLPD'], 1], ['preprdate', 'Pre-PR Date', 'date', 0, 1], ['kelsa', 'Kelsa No. (Pre-PR Form No.)', 'text', 0, 1], ['desc', 'Description *', 'area', 0, 1], ['prdate', 'PR Date', 'date', 0, 1], ['prno', 'PR No.', 'text', 0, 1], ['poreldate', 'PO Released Date', 'date', 0, 1], ['aging', 'Aging since Pre-PR (days)', 'n'], ['povalue', 'PO Value', 'num', 0, 1], ['pono', 'PO No.', 'text', 0, 1], ['status', 'PO Release Status', 'sel', PR_STS, 1], ['aging2', 'Aging PR to PO (days)', 'n'], ['gl', 'GL Code', 'text', 0, 1], ['cc', 'Cost Centre', 'text', 0, 1], ['a1', 'Approver 1', 'sel', PR_YN, 1], ['a3', 'Approver 3', 'sel', PR_YN, 1], ['a4', 'Approver 4', 'sel', PR_YN, 1], ['delivered', 'Material Delivered', 'text', 0, 1], ['invoices', 'Invoices', 'text', 0, 1], ['detail', 'Detailed Status', 'area', 0, 1], ['holder', 'PR Holder Name', 'text', 0, 1], ['poassign', 'PO Assign', 'text', 0, 1], ['vendor', 'Vendor Name / Contact No.', 'text', 0, 1], ['company', 'Company Name', 'text', 0, 1], ['by', 'Entered by', 'text'], ['at', 'Entered at', 'text']] }
  };
  function prAllowed() { return !!session && !(session.role === 'staff' && !isSupervisor()); }
  function paintPrMenu() { var m = $('menu-pr'); if (m) m.style.display = prAllowed() ? '' : 'none'; }
  function injectPr() {
    if ($('screen-pr')) { paintPrMenu(); return; }
    var anchor = $('screen-bd') || $('screen-ptw') || $('screen-dlog') || $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-pr"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-file-invoice"></i> Pre PR &amp; PO</h2><p>Service &amp; Material · Hold / WIP / Released</p></div></div><div id="pr-body"></div></section>');
    var bdItem = document.getElementById('menu-bd');
    if (bdItem && !document.getElementById('menu-pr')) bdItem.insertAdjacentHTML('afterend', '<div class="menu-item" id="menu-pr" style="display:none" onclick="openModule(\'screen-pr\')"><i class="fa-solid fa-file-invoice"></i><span>Pre PR &amp; PO</span></div>');
    paintPrMenu();
  }
  function prAll() { return prCache.svc.map(function (x) { return Object.assign({ k: 'svc' }, x); }).concat(prCache.mat.map(function (x) { return Object.assign({ k: 'mat' }, x); })); }
  function prPull() {
    if (!navigator.onLine || !prAllowed()) return Promise.resolve();
    return api('pr_list', {}).then(function (r) { if (r && r.ok) { prCache = { svc: r.svc || [], mat: r.mat || [] }; LS.set('ghq_pr', { svc: prCache.svc.slice(0, 300), mat: prCache.mat.slice(0, 300) }); } }).catch(function () {});
  }
  function prFilter(f) { prStat = f; renderPr(); }
  function prKindF(k) { prKind = k; renderPr(); }
  function prSearch(v) { prQ = String(v || '').toLowerCase(); renderPr(true); }
  function prMoney(v) { return v === '' || v == null || isNaN(Number(v)) ? '—' : '₹ ' + Number(v).toLocaleString('en-IN'); }
  function renderPr(keepFocus) {
    var el = $('pr-body'); if (!el) return;
    var all = prAll(), cnt = { HOLD: 0, WIP: 0, RELEASED: 0 };
    all.forEach(function (x) { if (cnt[x.status] !== undefined) cnt[x.status]++; });
    var list = all.filter(function (x) {
      var st = prStat === 'All' ? true : prStat === 'Open' ? (x.status === 'HOLD' || x.status === 'WIP') : x.status === prStat;
      return st && (prKind === 'All' || x.k === prKind) && (!prQ || JSON.stringify(x).toLowerCase().indexOf(prQ) >= 0);
    });
    if (prStat === 'Open') list.sort(function (a, b) { return (Number(b.aging2 !== undefined && b.aging2 !== '' ? b.aging2 : b.aging) || 0) - (Number(a.aging2 !== undefined && a.aging2 !== '' ? a.aging2 : a.aging) || 0); });
    function kp(l, v, c) { return '<div class="op-item-card" style="flex:1;min-width:22%;text-align:center;padding:8px"><div style="font-size:.62rem;color:var(--text-muted)">' + l + '</div><div style="font-size:1.1rem;font-weight:700;color:' + (c || 'var(--gold-light)') + '">' + v + '</div></div>'; }
    var h = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + kp('HOLD', cnt.HOLD, '#f87171') + kp('WIP', cnt.WIP, '#fbbf24') + kp('RELEASED', cnt.RELEASED, '#34d399') + kp('TOTAL', all.length) + '</div>' +
      '<div class="ghq-grid2" style="margin-bottom:8px">' + (canHold() ? '<button class="btn-gold-solid" onclick="GHQ.prNew()"><i class="fa-solid fa-plus"></i> New Entry</button>' : '<span></span>') + (canDownload() ? '<button class="btn-gold-solid" onclick="GHQ.prExcel()"><i class="fa-solid fa-file-excel"></i> Download Excel</button>' : '<span></span>') + '</div>' +
      '<div style="display:flex;gap:6px;margin-bottom:6px;flex-wrap:wrap">' + [['Open', 'Hold + WIP'], ['HOLD', 'Hold'], ['WIP', 'WIP'], ['RELEASED', 'Released'], ['All', 'All']].map(function (f) { return '<button class="ghq-btn' + (prStat === f[0] ? '' : ' ghost') + '" style="width:auto;padding:6px 10px" onclick="GHQ.prFilter(\'' + f[0] + '\')">' + f[1] + '</button>'; }).join('') + '</div>' +
      '<div style="display:flex;gap:6px;margin-bottom:8px">' + [['All', 'Service + Material'], ['svc', 'Service'], ['mat', 'Material']].map(function (f) { return '<button class="ghq-btn' + (prKind === f[0] ? '' : ' ghost') + '" style="width:auto;padding:6px 10px" onclick="GHQ.prKindF(\'' + f[0] + '\')">' + f[1] + '</button>'; }).join('') + '</div>' +
      '<input id="pr-q" class="ghq-input" placeholder="Search description, PR No., PO No., area…" value="' + esc(prQ) + '" oninput="GHQ.prSearch(this.value)">';
    if (!navigator.onLine) h += '<div class="ghq-note">Offline — showing last saved list. New entries need internet.</div>';
    if (!list.length) h += '<div class="ghq-note">' + (prBusy ? 'Loading…' : 'Nothing here.') + '</div>';
    list.slice(0, 150).forEach(function (x) {
      var col = x.status === 'HOLD' ? '#f87171' : x.status === 'WIP' ? '#fbbf24' : '#34d399', svc = x.k === 'svc', form = svc ? x.preprno : x.kelsa, val = svc ? x.amount : x.povalue, age = svc ? x.aging : x.aging2;
      h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + (svc ? 'Service' : 'Material') + (x.prno ? ' · PR ' + esc(x.prno) : '') + '</span><span style="font-size:.75rem;font-weight:700;color:' + col + '">' + esc(x.status || '—') + '</span></div>' +
        '<div class="op-item-desc">' + esc(x.desc) + '</div>' +
        '<div class="ghq-note" style="margin:2px 0">' + esc(x.area || '') + (form ? ' · Pre-PR: ' + esc(form) : '') + (x.preprdate ? ' · Pre-PR date ' + esc(fmtDate(x.preprdate, x.preprdate)) : '') + (x.prdate ? ' · PR date ' + esc(fmtDate(x.prdate, x.prdate)) : '') + '</div>' +
        '<div class="ghq-note" style="margin:2px 0">' + (svc ? 'Amount ' : 'PO value ') + esc(prMoney(val)) + (x.pono ? ' · PO ' + esc(x.pono) : '') + (age !== '' && age != null ? ' · <b>' + esc(age) + ' days</b>' + (x.status === 'RELEASED' ? ' (PR to PO)' : ' pending') : '') + '</div>' +
        (x.detail ? '<div class="ghq-note" style="margin:2px 0">' + esc(x.detail) + '</div>' : '') +
        '<div class="op-item-foot"><span class="ghq-note" style="margin:0">' + esc(svc ? (x.assign || '') : (x.holder || '')) + '</span><span>' + (canHold() ? '<button class="btn-gold-solid" onclick="GHQ.prForm(\'' + x.k + '\',' + x.r + ')">Update</button>' : '<button class="btn-gold-outline" onclick="GHQ.prForm(\'' + x.k + '\',' + x.r + ')">View</button>') + '</span></div></div>';
    });
    el.innerHTML = h;
    if (keepFocus) { var q = $('pr-q'); if (q) { q.focus(); try { q.setSelectionRange(q.value.length, q.value.length); } catch (e) {} } }
  }
  function prNew() {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin can enter'); return; }
    modal('<h3 class="ghq-h3">New Entry</h3><div class="ghq-note">Which tracker sheet is this entry for?</div>' +
      '<button class="ghq-btn" style="margin-bottom:8px" onclick="GHQ.prForm(\'svc\')"><i class="fa-solid fa-screwdriver-wrench"></i> Service (Service PR-PO)</button>' +
      '<button class="ghq-btn" style="margin-bottom:8px" onclick="GHQ.prForm(\'mat\')"><i class="fa-solid fa-boxes-stacked"></i> Material (Material PR-PO)</button>' +
      '<button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button>');
  }
  function prForm(kind, r) {
    var d = PR_DEF[kind], x = r ? prCache[kind].filter(function (z) { return z.r === r; })[0] : null, can = canHold(), now = new Date(), h = '';
    d.cols.forEach(function (c) {
      if (!c[4]) return;
      var id = 'pr-f-' + c[0], v = x ? (x[c[0]] || '') : (c[0] === 'prdate' || (c[0] === 'preprdate' && kind === 'mat') ? ymdOf(now) : c[0] === 'status' ? 'WIP' : '');
      h += '<label class="ghq-lbl">' + esc(c[1]) + '</label>';
      if (c[2] === 'sel') h += '<select id="' + id + '" class="cal-select" style="width:100%"' + (can ? '' : ' disabled') + '>' + c[3].map(function (o) { return '<option value="' + esc(o) + '"' + (o === v ? ' selected' : '') + '>' + esc(o || '—') + '</option>'; }).join('') + '</select>';
      else if (c[2] === 'area') h += '<textarea id="' + id + '" class="ghq-input" rows="3"' + (can ? '' : ' readonly') + '>' + esc(v) + '</textarea>';
      else h += '<input id="' + id + '" class="ghq-input"' + (c[2] === 'date' ? ' type="date"' : c[2] === 'num' ? ' inputmode="decimal"' : '') + ' value="' + esc(v) + '"' + (can ? '' : ' readonly') + '>';
    });
    modal('<h3 class="ghq-h3">' + (x ? 'Sr. ' + esc(x.sr) + ' · ' : 'New ') + d.name + ' PR-PO</h3>' + (x ? '' : '<div class="ghq-note">Saved in the “' + d.sheet + '” sheet. Sr. No. and Aging are filled automatically.</div>') +
      '<input type="hidden" id="pr-r" value="' + (x ? x.r : '') + '"><input type="hidden" id="pr-sr" value="' + (x ? esc(x.sr) : '') + '"><input type="hidden" id="pr-kind" value="' + kind + '">' + h +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">' + (can ? 'Cancel' : 'Close') + '</button>' + (can ? '<button class="ghq-btn" id="pr-save" onclick="GHQ.prSave()">Save</button>' : '<span></span>') + '</div>');
  }
  function prSave() {
    var kind = $('pr-kind').value, r = Number($('pr-r').value || 0), e = {};
    PR_DEF[kind].cols.forEach(function (c) { if (c[4]) e[c[0]] = (($('pr-f-' + c[0]) || {}).value || '').trim(); });
    if (!e.desc) { toast('Enter the description'); return; }
    if (e.status === 'RELEASED' && !e.pono) { if (!confirm('PO No. is empty for a RELEASED entry. Save anyway?')) return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var b = $('pr-save'); if (b) b.disabled = true;
    api(r ? 'pr_update' : 'pr_add', { kind: kind, r: r, sr: $('pr-sr').value, e: e }).then(function (res) {
      if (!res.ok) throw new Error(res.error || 'error');
      closeModal(); toast('✔ Saved'); return prPull().then(function () { renderPr(); });
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function prExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var H = function (t) { return { v: t, s: 1 }; }, sheets = [];
    ['svc', 'mat'].forEach(function (k) {
      var d = PR_DEF[k], rows = [d.cols.map(function (c) { return H(c[1].replace(' *', '')); })];
      prCache[k].slice().reverse().forEach(function (x) { rows.push(d.cols.map(function (c) { var v = x[c[0]]; return c[2] === 'date' ? (v ? fmtDate(v, v) : '') : (c[2] === 'num' || c[2] === 'n') ? (v === '' || v == null || isNaN(Number(v)) ? (v || '') : Number(v)) : (v == null ? '' : v); })); });
      sheets.push({ name: d.sheet, cols: d.cols.map(function (c) { return c[2] === 'area' ? 50 : c[2] === 'date' ? 14 : 18; }), rows: rows, freeze: true });
    });
    saveBytes('PR_Tracker_GHQ_' + stamp() + '.xlsx', XLSX_MIME, XlsxLite.build(sheets));
  }

  /* ===== Spares & Consumables (incl. LOTO locks and tags) ===== */
  var spItems = LS.get('ghq_sp', []), spLog = LS.get('ghq_splog', []), spCat = 'All', spQ = '', spTab = 'stock', spBusy = false, SP_CATS = ['Electrical', 'HVAC', 'Plumbing', 'Carpenter', 'Civil', 'LOTO', 'Tag', 'Other'], spMonth = ymdOf(new Date()).slice(0, 7), spMon = { rows: [], log: [] };
  function injectSpares() {
    if ($('screen-sp')) return;
    var anchor = $('screen-bd') || $('screen-ptw') || $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-sp"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-boxes-stacked"></i> Spares &amp; Consumables</h2><p>Stock, issue, receive · LOTO &amp; tag inventory</p></div></div><div id="sp-body"></div></section>');
    Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/Spares & Consumables/i.test(el.textContent)) el.setAttribute('onclick', "openModule('screen-sp')"); });
  }
  function spPull() {
    if (!navigator.onLine) return Promise.resolve();
    return api('spares_list', {}).then(function (r) { if (r && r.ok) { spItems = r.items || []; spLog = r.log || []; LS.set('ghq_sp', spItems.slice(0, 400)); LS.set('ghq_splog', spLog.slice(0, 200)); } }).catch(function () {});
  }
  function spMonthPull() {
    if (!navigator.onLine) return Promise.resolve();
    return api('spares_month', { month: spMonth }).then(function (r) { if (r && r.ok) spMon = { rows: r.rows || [], log: r.log || [] }; }).catch(function () {});
  }
  function spSetMonth(v) { if (!/^\d{4}-\d{2}$/.test(v)) return; spMonth = v; spBusy = true; renderSp(); spMonthPull().then(function () { spBusy = false; renderSp(); }); }
  function spSet(k, v) { if (k === 'cat') spCat = v; if (k === 'tab') { spTab = v; if (v === 'log') { spBusy = true; spMonthPull().then(function () { spBusy = false; renderSp(); }); } } if (k === 'q') { spQ = String(v || '').toLowerCase(); renderSp(true); return; } renderSp(); }
  function spLow(x) { return Number(x.stock) <= Number(x.min); }
  function renderSp(keepFocus) {
    var el = $('sp-body'); if (!el) return;
    var low = spItems.filter(spLow).length, lt = spItems.filter(function (x) { return x.cat === 'LOTO' || x.cat === 'Tag'; });
    function kp(l, v, c) { return '<div class="op-item-card" style="flex:1;min-width:30%;text-align:center;padding:8px"><div style="font-size:.62rem;color:var(--text-muted)">' + l + '</div><div style="font-size:1.1rem;font-weight:700;color:' + (c || 'var(--gold-light)') + '">' + v + '</div></div>'; }
    var h = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + kp('ITEMS', spItems.length) + kp('LOW STOCK', low, low ? '#f87171' : '#34d399') + kp('LOTO & TAG', lt.length) + '</div>' +
      '<div class="ghq-grid2" style="margin-bottom:8px"><button class="btn-gold-solid" onclick="GHQ.spItemForm()"' + (canHold() ? '' : ' style="display:none"') + '><i class="fa-solid fa-plus"></i> New entry</button><button class="btn-gold-solid" onclick="GHQ.spIssueForm()"><i class="fa-solid fa-arrow-right-from-bracket"></i> Issue material</button></div><div style="margin-bottom:8px">' + (canDownload() ? '<button class="btn-gold-solid" onclick="GHQ.spExcel()"><i class="fa-solid fa-file-excel"></i> Download Excel</button>' : '') + '</div>' +
      '<div style="display:flex;gap:6px;margin-bottom:8px"><button class="ghq-btn' + (spTab === 'stock' ? '' : ' ghost') + '" onclick="GHQ.spSet(\'tab\',\'stock\')">Stock</button><button class="ghq-btn' + (spTab === 'log' ? '' : ' ghost') + '" onclick="GHQ.spSet(\'tab\',\'log\')">Issue / Receive log</button></div>';
    if (!navigator.onLine) h += '<div class="ghq-note">Offline — showing last saved list. Stock changes need internet.</div>';
    if (spTab === 'log') {                                // month-wise: summary per item + that month's issue / receive entries
      var mr = spMon.rows.filter(function (r) { return r.recv || r.issue || r.adj || r.open || r.close; });
      h += '<div class="section-title"><span>Month</span><input type="month" id="sp-month" class="ghq-input" style="width:auto;margin:0" value="' + esc(spMonth) + '" onchange="GHQ.spSetMonth(this.value)"></div>';
      if (spBusy) h += '<div class="ghq-note">Loading…</div>';
      h += '<div class="section-title"><span>Stock summary · ' + esc(spMonth) + '</span><span style="font-size:.72rem;color:var(--cyan)">' + mr.length + ' items</span></div>';
      if (!mr.length) h += '<div class="ghq-note">No stock movement in this month.</div>';
      else h += '<div style="overflow-x:auto"><table style="width:100%;font-size:.72rem;border-collapse:collapse"><tr style="color:var(--gold-light);text-align:left"><th>Item No</th><th>Material</th><th>Open</th><th>In</th><th>Out</th><th>Close</th></tr>' +
        mr.map(function (r) { return '<tr style="border-top:1px solid rgba(212,175,55,.15)"><td>' + esc(r.code) + '</td><td>' + esc(r.name) + '</td><td>' + esc(r.open) + '</td><td style="color:#34d399">' + esc(r.recv + (r.adj > 0 ? r.adj : 0)) + '</td><td style="color:#f87171">' + esc(r.issue + (r.adj < 0 ? -r.adj : 0)) + '</td><td><b>' + esc(r.close) + '</b> ' + esc(r.unit) + '</td></tr>'; }).join('') + '</table></div>';
      h += '<div class="section-title"><span>Issue / Receive entries</span><span style="font-size:.72rem;color:var(--cyan)">' + spMon.log.length + '</span></div>';
      if (!spMon.log.length) h += '<div class="ghq-note">No entries in this month.</div>';
      spMon.log.slice(0, 150).forEach(function (l) { var c = l.type === 'Issue' ? '#f87171' : '#34d399'; h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(l.code) + '</span><span style="font-size:.75rem;color:' + c + '">' + esc(l.type) + ' ' + (l.type === 'Adjust' ? (l.qty > 0 ? '+' : '') : '') + esc(l.qty) + '</span></div><div class="op-item-desc">' + esc(l.name) + '</div><div class="ghq-note" style="margin:2px 0">' + esc(fmtDate(l.date, l.date)) + ' ' + esc(l.time) + ' · Balance ' + esc(l.bal) + (l['for'] ? ' · ' + esc(l['for']) : '') + (l.ref ? ' · ' + esc(l.ref) : '') + ' · ' + esc(l.person || l.by) + '</div></div>'; });
      el.innerHTML = h; return;
    }
    h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + ['All', 'Low'].concat(SP_CATS).map(function (c) { return '<button class="ghq-btn' + (spCat === c ? '' : ' ghost') + '" style="padding:4px 10px" onclick="GHQ.spSet(\'cat\',\'' + c + '\')">' + c + '</button>'; }).join('') + '</div>' +
      '<input id="sp-q" class="ghq-input" placeholder="Search Item No / description…" value="' + esc(spQ) + '" oninput="GHQ.spSet(\'q\',this.value)">';
    var list = spItems.filter(function (x) { return (spCat === 'All' || (spCat === 'Low' ? spLow(x) : x.cat === spCat)) && (!spQ || (x.name + ' ' + x.code + ' ' + x.loc).toLowerCase().indexOf(spQ) >= 0); });
    if (!list.length) h += '<div class="ghq-note">' + (spBusy ? 'Loading…' : 'No items.') + '</div>';
    list.slice(0, 150).forEach(function (x) {
      var lo = spLow(x);
      h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(x.code) + ' · ' + esc(x.cat) + '</span><span style="font-size:.9rem;font-weight:700;color:' + (lo ? '#f87171' : '#34d399') + '">' + esc(x.stock) + ' ' + esc(x.unit) + '</span></div>' +
        '<div class="op-item-desc">' + esc(x.name) + '</div><div class="ghq-note" style="margin:2px 0">Min ' + esc(x.min) + (x.loc ? ' · SLoc ' + esc(x.loc) : '') + (lo ? ' · <span style="color:#f87171">LOW STOCK</span>' : '') + '</div>' +
        '<div class="op-item-foot"><span>' + (canHold() ? '<button class="btn-gold-outline" onclick="GHQ.spItemForm(' + x.r + ')">Edit</button> ' : '') + '</span><span><button class="btn-gold-outline" onclick="GHQ.spTxnForm(' + x.r + ',\'Receive\')">Receive</button> <button class="btn-gold-solid" onclick="GHQ.spTxnForm(' + x.r + ',\'Issue\')">Issue</button></span></div></div>';
    });
    el.innerHTML = h;
    if (keepFocus) { var q = $('sp-q'); if (q) { q.focus(); try { q.setSelectionRange(q.value.length, q.value.length); } catch (e) {} } }
  }
  function spFind(r) { return spItems.filter(function (x) { return x.r === r; })[0]; }
  function spItemForm(r) {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin'); return; }
    var x = r ? spFind(r) : null, v = function (k, d) { return x ? x[k] : (d || ''); };
    function f(i, l, val, t, ex) { return '<label class="ghq-lbl">' + l + '</label><input id="sp-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(val) + '"' + (ex || '') + '>'; }
    modal('<h3 class="ghq-h3">' + (x ? 'Edit ' + esc(x.code) : 'New entry') + '</h3>' + (x ? '' : '<div class="ghq-note">If the Item No already exists, the quantity is added to that first entry (no duplicate). Leave Item No empty to generate one.</div>') +
      '<input type="hidden" id="sp-r" value="' + (x ? x.r : '') + '"><input type="hidden" id="sp-code" value="' + (x ? esc(x.code) : '') + '">' +
      (x ? '<label class="ghq-lbl">Item No</label><input class="ghq-input" value="' + esc(x.code) + '" readonly>' : f('itemno', 'Item No', '', '', ' oninput="GHQ.spCodeHint()" autocomplete="off"') + '<div id="sp-hint" class="ghq-note" style="display:none"></div>') +
      f('name', 'Material Description *', v('name')) +
      '<label class="ghq-lbl">Category</label><select id="sp-cat" class="cal-select" style="width:100%">' + SP_CATS.map(function (c) { return '<option' + (c === v('cat', 'Electrical') ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select>' +
      f('loc', 'SLoc (Store Location)', v('loc')) +
      '<div class="ghq-grid2"><div>' + f('unit', 'BUn (Unit)', v('unit', 'EA')) + '</div><div>' + f('min', 'Min stock', v('min', 0), 'number') + '</div></div>' + (x ? '' : f('open', 'Physical Qty', '', 'number', ' inputmode="decimal"')) + f('rem', 'Remarks', v('rem')) +
      (x ? '<div class="ghq-note">Change stock with Receive / Issue (or Adjust below).</div>' : '') +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" id="sp-save" onclick="GHQ.spItemSave()">Save</button></div>' + (x ? '<button class="ghq-btn ghost" style="width:100%;margin-top:6px" onclick="GHQ.spTxnForm(' + x.r + ',\'Adjust\')">Adjust stock (count correction)</button>' : ''));
  }
  function spByCode(c) { c = String(c || '').trim().toLowerCase(); return c ? spItems.filter(function (x) { return String(x.code).toLowerCase() === c; })[0] : null; }
  function spCodeHint() {
    var h = $('sp-hint'), x = spByCode(($('sp-itemno') || {}).value); if (!h) return;
    h.style.display = x ? '' : 'none'; if (x) h.innerHTML = '⚠ Already in stock: <b>' + esc(x.name) + '</b> · ' + esc(x.stock) + ' ' + esc(x.unit) + '. The Physical Qty you enter will be <b>added</b> to it.';
  }
  function spItemSave() {
    var g = function (k) { return (($('sp-' + k) || {}).value || '').trim(); };
    if (!g('name') && !spByCode(g('itemno'))) { toast('Enter the material description'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var b = $('sp-save'); if (b) b.disabled = true;
    api('spares_item', { r: Number(g('r') || 0), code: g('code'), e: { code: g('itemno'), name: g('name'), cat: g('cat'), unit: g('unit'), min: g('min'), open: g('open'), loc: g('loc'), rem: g('rem') } }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast(r.added ? '✔ Item No ' + r.code + ' exists · quantity added · stock now ' + r.bal + ' ' + r.unit : '✔ Saved' + (r.code ? ' · ' + r.code : '')); return spPull().then(function () { renderSp(); });
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function spTxnForm(r, type) {
    var x = spFind(r); if (!x) return;
    function f(i, l, val, t, ph) { return '<label class="ghq-lbl">' + l + '</label><input id="sp-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(val || '') + '" placeholder="' + esc(ph || '') + '">'; }
    modal('<h3 class="ghq-h3">' + type + ' · ' + esc(x.name) + '</h3><div class="ghq-note">In stock: ' + esc(x.stock) + ' ' + esc(x.unit) + '</div><input type="hidden" id="sp-r" value="' + x.r + '"><input type="hidden" id="sp-code" value="' + esc(x.code) + '"><input type="hidden" id="sp-type" value="' + type + '">' +
      f('qty', type === 'Adjust' ? 'New stock (counted) *' : 'Quantity *', '', 'number') + (type === 'Issue' ? f('for', 'Used for / Equipment', '', '', 'e.g. AHU-04 belt change') + f('ref', 'Ref (PTW / LOTO / Ticket)', '', '', 'e.g. JWC-GHQ-PTW26_001') + f('person', 'Issued to', session && session.name) : type === 'Receive' ? f('for', 'Supplier / Remarks') + f('ref', 'Ref (PO / Challan)') : f('for', 'Reason')) +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" id="sp-save" onclick="GHQ.spTxnSave()">Save</button></div>');
  }
  function spIssueForm() {                              // Issue material by Item No: shows the stock first, then reduces it
    function f(i, l, val, t, ph, ex) { return '<label class="ghq-lbl">' + l + '</label><input id="sp-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(val || '') + '" placeholder="' + esc(ph || '') + '"' + (ex || '') + '>'; }
    modal('<h3 class="ghq-h3">Issue material from store</h3><div class="ghq-note">Enter the Item No. The stock available is shown, and it is reduced when you save.</div>' +
      '<input type="hidden" id="sp-r"><input type="hidden" id="sp-code"><input type="hidden" id="sp-type" value="Issue">' +
      f('itemno', 'Item No *', '', '', 'e.g. 2002526133', ' oninput="GHQ.spIssueLookup()" list="sp-dl" autocomplete="off"') + '<datalist id="sp-dl">' + spItems.slice(0, 400).map(function (x) { return '<option value="' + esc(x.code) + '">' + esc(x.name) + '</option>'; }).join('') + '</datalist>' +
      '<div id="sp-found" class="ghq-note">—</div>' + f('qty', 'Quantity *', '', 'number', '', ' inputmode="decimal"') + f('for', 'Used for / Equipment', '', '', 'e.g. AHU-04 belt change') + f('ref', 'Ref (PTW / LOTO / Ticket)', '', '', 'e.g. JWC-GHQ-PTW26_001') + f('person', 'Issued to', session && session.name) +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" id="sp-save" onclick="GHQ.spTxnSave()">Save</button></div>');
  }
  function spIssueLookup() {
    var x = spByCode(($('sp-itemno') || {}).value), el = $('sp-found'); if (!el) return;
    $('sp-r').value = x ? x.r : ''; $('sp-code').value = x ? x.code : '';
    el.innerHTML = x ? '<b>' + esc(x.name) + '</b> · in stock <b style="color:' + (spLow(x) ? '#f87171' : '#34d399') + '">' + esc(x.stock) + ' ' + esc(x.unit) + '</b>' + (x.loc ? ' · SLoc ' + esc(x.loc) : '') : ((($('sp-itemno') || {}).value || '').trim() ? 'Item No not found' : '—');
  }
  function spTxnSave() {
    var g = function (k) { return (($('sp-' + k) || {}).value || '').trim(); }, q = Number(g('qty'));
    if ($('sp-itemno') && !g('code')) { toast('Item No not found. Check the number.'); return; }
    if (g('qty') === '' || isNaN(q)) { toast('Enter the quantity'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var b = $('sp-save'); if (b) b.disabled = true;
    api('spares_txn', { r: Number(g('r')), code: g('code'), type: g('type'), qty: q, 'for': g('for'), ref: g('ref'), person: g('person') }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast('✔ Saved · balance ' + r.bal); return spPull().then(function () { return spTab === 'log' ? spMonthPull() : 0; }).then(function () { renderSp(); });
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function spExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    spMonthPull().then(function () {
      var H = function (t) { return { v: t, s: 1 }; }, no = 0, a = [['No.', 'SLoc', 'Item No', 'Category', 'Material Description', 'BUn', 'Physical Qty', 'Min Stock', 'Status', 'Opening Stock', 'Remarks'].map(H)];
      spItems.forEach(function (x) { a.push([++no, x.loc, x.code, x.cat, x.name, x.unit, x.stock, x.min, spLow(x) ? 'LOW' : 'OK', x.open, x.rem]); });
      var mo = [['Item No', 'Material Description', 'Category', 'BUn', 'Opening', 'Received', 'Issued', 'Adjust', 'Closing'].map(H)];
      spMon.rows.forEach(function (r) { mo.push([r.code, r.name, r.cat, r.unit, r.open, r.recv, r.issue, r.adj, r.close]); });
      var b = [['Date', 'Time', 'Item No', 'Material Description', 'Category', 'Type', 'Qty', 'Balance', 'Used for / Equipment', 'Ref', 'Person', 'Entered by'].map(H)];
      spMon.log.slice().reverse().forEach(function (l) { b.push([fmtDate(l.date, l.date), l.time, l.code, l.name, l.cat, l.type, l.qty, l.bal, l['for'], l.ref, l.person, l.by]); });
      var lt = [['Item No', 'Material Description', 'Category', 'BUn', 'In stock', 'Min', 'Status'].map(H)];
      spItems.filter(function (x) { return x.cat === 'LOTO' || x.cat === 'Tag'; }).forEach(function (x) { lt.push([x.code, x.name, x.cat, x.unit, x.stock, x.min, spLow(x) ? 'LOW' : 'OK']); });
      saveBytes('Spares_Consumables_' + spMonth + '_' + stamp() + '.xlsx', XLSX_MIME, XlsxLite.build([{ name: 'Stock', cols: [6, 12, 14, 12, 44, 8, 12, 10, 8, 12, 24], rows: a, freeze: true }, { name: 'Month ' + spMonth, cols: [14, 44, 12, 8, 10, 10, 10, 10, 10], rows: mo, freeze: true }, { name: 'Movements ' + spMonth, cols: [12, 8, 14, 40, 10, 9, 8, 9, 28, 22, 16, 14], rows: b, freeze: true }, { name: 'LOTO & Tag', cols: [14, 40, 10, 8, 10, 8, 8], rows: lt, freeze: true }]));
    });
  }

  /* ===== MIS & Consumption Reports ===== */
  function injectMis() {
    if ($('screen-mis')) return;
    var anchor = $('screen-sp') || $('screen-bd') || $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-mis"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-chart-line"></i> MIS &amp; Consumption</h2><p>Monthly utility consumption &amp; O&amp;M summary</p></div></div><div id="mis-body"></div></section>');
    Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/MIS & Consumption/i.test(el.textContent)) el.setAttribute('onclick', "openModule('screen-mis')"); });
  }
  var misMonth = ymdOf(new Date()).slice(0, 7);
  function misConsR(st, en) {                         // same as misCons but for a date range (yyyy-mm-dd .. yyyy-mm-dd)
    var hist = {}, out = [], baseKey = ymdOf(new Date(parseYmd(st).getTime() - 864e5));
    allEvents().filter(function (e) { return e.type === 'reading'; }).forEach(function (e) { var d = e.d, k = d.kind + '|' + d.panel + '|' + d.feeder; (hist[k] = hist[k] || []).push({ day: dayKey(e.ts), v: Number(d.value) }); });
    [['elec', elecData], ['water', waterData], ['btu', btuData]].forEach(function (set) {
      Object.keys(set[1]).forEach(function (panel) {
        set[1][panel].forEach(function (f) {
          var h = (hist[set[0] + '|' + panel + '|' + f.name] || []).slice().sort(function (a, b) { return a.day < b.day ? -1 : 1; }), base, last, n = 0;
          h.forEach(function (x) { if (isNaN(x.v)) return; if (x.day <= baseKey) base = x.v; else if (x.day >= st && x.day <= en) { last = x.v; n++; } });
          if (!n) return;
          out.push({ kind: set[0], panel: panel, feeder: f.name, unit: (READ[set[0]] || {}).unit || '', cons: base === undefined ? null : Math.round((last - base) * 100) / 100, n: n });
        });
      });
    });
    return out;
  }
  function misCons(y, mo) {                           // per-meter consumption for the month: [{kind,panel,feeder,unit,cons,n}]
    var hist = {}, out = [], pre = y + '-' + p2(mo + 1), baseKey = dayKey(new Date(y, mo, 0).getTime() + 12 * 36e5);
    allEvents().filter(function (e) { return e.type === 'reading'; }).forEach(function (e) { var d = e.d, k = d.kind + '|' + d.panel + '|' + d.feeder; (hist[k] = hist[k] || []).push({ day: dayKey(e.ts), v: Number(d.value) }); });
    [['elec', elecData], ['water', waterData], ['btu', btuData]].forEach(function (set) {
      Object.keys(set[1]).forEach(function (panel) {
        set[1][panel].forEach(function (f) {
          var h = (hist[set[0] + '|' + panel + '|' + f.name] || []).slice().sort(function (a, b) { return a.day < b.day ? -1 : 1; }), base, last, n = 0;
          h.forEach(function (x) { if (isNaN(x.v)) return; if (x.day <= baseKey) base = x.v; else if (x.day.slice(0, 7) === pre) { last = x.v; n++; } });
          if (!n) return;
          out.push({ kind: set[0], panel: panel, feeder: f.name, unit: (READ[set[0]] || {}).unit || '', cons: base === undefined ? null : Math.round((last - base) * 100) / 100, n: n });
        });
      });
    });
    return out;
  }
  function misUtil(list) {                           // GHQ Facility + NMAEYC totals, same meters as the dashboard cards
    function one(kind, pn, fn) { var best = null; list.forEach(function (m) { if (m.kind !== kind || nz(m.feeder).indexOf(fn) < 0) return; var sc = nz(m.panel).indexOf(pn) >= 0 ? 2 : 1; if (!best || sc > best.s) best = { s: sc, m: m }; }); return best && best.m; }
    function sum(arr) { var t = 0, got = 0; arr.forEach(function (m) { if (m && m.cons !== null) { t += m.cons; got++; } }); return got ? Math.round(t * 100) / 100 : null; }
    function wset(tok, ex, any) { return list.filter(function (m) { var f = nz(m.feeder), pf = nz(m.panel) + f; return m.kind === 'water' && tok.every(function (t) { return f.indexOf(t) >= 0; }) && !ex.some(function (t) { return f.indexOf(t) >= 0; }) && (!any || any.some(function (t) { return pf.indexOf(t) >= 0; })); }); }
    function set(kind, panels, feeders) { return list.filter(function (m) { return m.kind === kind && panels.indexOf(nz(m.panel)) >= 0 && (!feeders || feeders.indexOf(nz(m.feeder)) >= 0); }); }
    return [
      { site: 'GHQ Facility', rows: [['Electrical', 'kWh', sum([one('elec', 'mltp1', 'tr16ic'), one('elec', 'mltp2', 'tr17ic'), one('elec', 'mltp3', 'tr18ic')])], ['DWS Water', 'kL', sum(wset(['dws', 'ghq'], []))], ['FWS Water', 'kL', sum(wset(['fws', 'ghq'], []))], ['BTU', 'MWH', sum([one('btu', 'ghqbtu', 'ghqbtu')])]] },
      { site: 'NMAEYC', rows: [['Electrical', 'kWh', sum(set('elec', ['nmaeycele', 'nmaeyceleelevator'], null))], ['DWS Water', 'kL', sum(wset(['dws'], ['ghq'], ['l04', 'l05', 'nzone', 'mzone', 'nmaeyc']))], ['FWS Water', 'kL', sum(wset(['fws'], ['ghq'], ['l04', 'l05', 'nzone', 'mzone', 'nmaeyc']))], ['BTU', 'MWH', sum(set('btu', ['nmaeycelebtu'], ['btumeter1', 'btumeter2', 'btumeter3']))]] }
    ];
  }
  function misOps(m) {
    var inM = typeof m === 'function' ? m : function (d) { return String(d || '').slice(0, 7) === m; }, bd = bdCache.filter(function (x) { return inM(x.date); }), pt = ptwCache.filter(function (x) { return inM(x.date); }),
      cl = clItems.filter(function (x) { return inM(x.date); }), mw = majorList.filter(function (x) { return inM(x.date); }), iss = spLog.filter(function (l) { return l.type === 'Issue' && inM(l.date); }), mins = 0;
    bd.forEach(function (x) { if (x.mins !== '' && !isNaN(Number(x.mins))) mins += Number(x.mins); });
    return [
      ['Breakdowns', [['Total', bd.length], ['Open', bd.filter(function (x) { return x.status !== 'Closed'; }).length], ['Closed', bd.filter(function (x) { return x.status === 'Closed'; }).length], ['Downtime (hrs)', Math.round(mins / 6) / 10]]],
      ['Permit to Work', [['Issued', pt.length], ['Open', pt.filter(function (x) { return x.status === 'Open'; }).length], ['Closed', pt.filter(function (x) { return x.status === 'Closed'; }).length], ['Cancelled', pt.filter(function (x) { return x.status === 'Cancelled'; }).length]]],
      ['Checklists (PPM / Daily / DG)', [['Total', cl.length], ['Approved', cl.filter(function (x) { return x.status === 'Approved'; }).length], ['Waiting approval', cl.filter(function (x) { return /^Pending/.test(x.status); }).length], ['Rejected', cl.filter(function (x) { return x.status === 'Rejected'; }).length]]],
      ['Major works', [['Raised', mw.length], ['Completed', mw.filter(function (x) { return x.status === 'done'; }).length], ['In progress', mw.filter(function (x) { return x.status !== 'done'; }).length]]],
      ['Spares issued', [['Issue entries', iss.length], ['LOTO / Tag issues', iss.filter(function (l) { return l.cat === 'LOTO' || l.cat === 'Tag'; }).length]]]
    ];
  }
  function fmtN(v, u) { return v === null || v === undefined ? '—' : v.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + u; }
  function renderMis() {
    var el = $('mis-body'); if (!el) return;
    var y = +misMonth.slice(0, 4), mo = +misMonth.slice(5, 7) - 1, list = misCons(y, mo), u = misUtil(list);
    var h = '<div class="ghq-grid2" style="margin-bottom:8px"><input id="mis-month" type="month" class="ghq-input" value="' + misMonth + '" onchange="GHQ.misSet(this.value)">' + (canDownload() ? '<button class="btn-gold-solid" onclick="GHQ.misExcel()"><i class="fa-solid fa-file-excel"></i> Excel</button><button class="btn-gold-solid" onclick="GHQ.pptReport()"><i class="fa-solid fa-file-powerpoint"></i> PPT report</button>' : '<span></span>') + '</div>';
    u.forEach(function (s) {
      h += '<div class="section-title"><span>' + s.site + ' · consumption</span></div><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + s.rows.map(function (r) { return '<div class="op-item-card" style="flex:1;min-width:45%;text-align:center;padding:8px"><div style="font-size:.64rem;color:var(--text-muted)">' + r[0].toUpperCase() + '</div><div style="font-size:1.05rem;font-weight:700;color:var(--gold-light)">' + esc(fmtN(r[2], r[1])) + '</div></div>'; }).join('') + '</div>';
    });
    misOps(misMonth).forEach(function (g) {
      h += '<div class="section-title"><span>' + g[0] + '</span></div><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + g[1].map(function (r) { return '<div class="op-item-card" style="flex:1;min-width:22%;text-align:center;padding:8px"><div style="font-size:.62rem;color:var(--text-muted)">' + r[0].toUpperCase() + '</div><div style="font-size:1.05rem;font-weight:700;color:var(--gold-light)">' + r[1] + '</div></div>'; }).join('') + '</div>';
    });
    h += '<div class="section-title"><span>Panel-wise consumption</span><span style="font-size:.72rem;color:var(--cyan)">' + list.length + ' meters</span></div>';
    if (!list.length) h += '<div class="ghq-note">No readings in this month.</div>';
    var byP = {}; list.forEach(function (m) { var k = m.kind + '|' + m.panel; (byP[k] = byP[k] || []).push(m); });
    Object.keys(byP).forEach(function (k) {
      var arr = byP[k], t = 0; arr.forEach(function (m) { if (m.cons !== null) t += m.cons; });
      h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(arr[0].panel) + '</span><span style="font-size:.8rem;font-weight:700;color:var(--gold-light)">' + esc(fmtN(Math.round(t * 100) / 100, arr[0].unit)) + '</span></div>' +
        arr.map(function (m) { return '<div class="op-item-foot" style="padding:3px 0"><span style="font-size:.76rem;color:#e2e8f0">' + esc(m.feeder) + '</span><span style="font-size:.76rem">' + esc(fmtN(m.cons, m.unit)) + '</span></div>'; }).join('') + '</div>';
    });
    el.innerHTML = h;
  }
  function misSet(v) { if (/^\d{4}-\d\d$/.test(v)) { misMonth = v; renderMis(); } }
  function misExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var m = misMonth, y = +m.slice(0, 4), mo = +m.slice(5, 7) - 1, H = function (t) { return { v: t, s: 1 }; }, list = misCons(y, mo), u = misUtil(list), inM = function (d) { return String(d || '').slice(0, 7) === m; };
    var sum = [[{ v: 'MIS REPORT · ' + new Date(y, mo, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }), s: 4 }], [], ['Site', 'Utility', 'Unit', 'Consumption'].map(H)];
    u.forEach(function (s) { s.rows.forEach(function (r) { sum.push([s.site, r[0], r[1], r[2] === null ? '' : r[2]]); }); });
    sum.push([], ['O&M summary', 'Item', 'Count'].map(H)); misOps(m).forEach(function (g) { g[1].forEach(function (r) { sum.push([g[0], r[0], r[1]]); }); });
    var pc = [['Utility', 'Panel', 'Feeder / Meter', 'Unit', 'Consumption', 'Readings in month'].map(H)];
    list.forEach(function (x) { pc.push([(READ[x.kind] || {}).label, x.panel, x.feeder, x.unit, x.cons === null ? '' : x.cons, x.n]); });
    var bd = [BD_COLS.map(function (c) { return H(c[1]); })]; bdCache.filter(function (x) { return inM(x.date); }).reverse().forEach(function (x) { bd.push(BD_COLS.map(function (c) { return x[c[0]]; })); });
    var pt = [PTW_COLS.map(function (c) { return H(c[1]); })]; ptwCache.filter(function (x) { return inM(x.date); }).reverse().forEach(function (x) { pt.push(PTW_COLS.map(function (c) { return x[c[0]]; })); });
    var sp = [['Date', 'Item Code', 'Item Name', 'Category', 'Type', 'Qty', 'Used for / Equipment', 'Ref', 'Person'].map(H)]; spLog.filter(function (l) { return inM(l.date); }).reverse().forEach(function (l) { sp.push([fmtDate(l.date, l.date), l.code, l.name, l.cat, l.type, l.qty, l['for'], l.ref, l.person]); });
    var sheets = [{ name: 'MIS Summary', cols: [26, 26, 12, 16], rows: sum, freeze: true }, { name: 'Panel Consumption', cols: [12, 26, 28, 8, 14, 14], rows: pc, freeze: true }, { name: 'Breakdowns', cols: BD_COLS.map(function () { return 18; }), rows: bd, freeze: true }, { name: 'PTW', cols: PTW_COLS.map(function () { return 16; }), rows: pt, freeze: true }, { name: 'Spares Movement', cols: [12, 10, 34, 10, 9, 8, 28, 22, 16], rows: sp, freeze: true }];
    try { sheets = sheets.concat(buildPanelSheets(y, mo, allEvents().filter(function (e) { return e.type === 'reading'; }))); } catch (e) {}
    saveBytes('GHQ_MIS_' + m + '.xlsx', XLSX_MIME, XlsxLite.build(sheets));
  }
  function injectDailyLog() {
    if ($('screen-dlog')) return;
    var anchor = $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-dlog"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-clipboard-check"></i> Daily Log</h2><p>Shift checklists &amp; IT room temperature</p></div></div><div id="dlog-body"></div></section>');
    Array.prototype.forEach.call(document.querySelectorAll('.action-pill'), function (el) {
      if (/Log Reading/i.test(el.textContent)) { el.setAttribute('onclick', "openModule('screen-dlog')"); var sp = el.querySelector('span'); if (sp) sp.textContent = 'Daily Log'; var ic = el.querySelector('i'); if (ic) ic.className = 'fa-solid fa-clipboard-check'; }
    });
    setInterval(function () { var sc = $('screen-dlog'); if (sc && sc.classList.contains('active')) renderDlog(); }, 60000);
  }
  function dlRow(kind, sh, st) {
    var s = dlStatus(kind, sh.k, st.date), label = kind === 'IT' ? 'IT Room Temperature' : sh.k + ' Checklist', right = '';
    var draft = LS.get('ghq_dl_' + dlKey(st.date, sh.k, kind), null);
    if (s) {
      var it = s.item, c = s.st === 'Approved' ? '#34d399' : s.st === 'Rejected' ? '#f87171' : 'var(--gold-light)';
      right = '<span style="font-size:.75rem;color:' + c + '">' + (s.st === 'Approved' ? '✔ Approved' : s.st === 'Rejected' ? '✖ Rejected' : '⏳ Waiting for ' + esc(clWaiting(s.st)) + ' approval') + '</span>';
      if (it && it.no) right += '<span class="ghq-note" style="margin:0 0 0 6px">' + esc(it.no) + '</span>';
      if (it && it.id && canHold()) right += ' <button class="btn-gold-solid" onclick="GHQ.clView(\'' + esc(it.id) + '\')">View</button>';
      if (s.st === 'Approved' && it && it.url) right += ' <a href="' + esc(it.url) + '" target="_blank" rel="noopener" style="color:var(--gold-light);font-size:.75rem">PDF</a>';
      if (s.st === 'Rejected' && it && it.by === (session && session.name)) right += ' <button class="btn-gold-solid" onclick="GHQ.clEdit(\'' + esc(it.id) + '\')">Edit &amp; resubmit</button>';
    } else if (st.open || canAdmin() || dlRel[dlKey(st.date, sh.k, kind)]) right = '<button class="btn-gold-solid" onclick="GHQ.dlOpen(\'' + sh.k + '\',\'' + kind + '\',\'' + st.date + '\')">' + (draft ? 'Continue draft' : 'Fill') + '</button>';
    else right = '<span style="font-size:.75rem;color:' + (st.before ? 'var(--text-muted)' : '#f87171') + '">' + (st.before ? 'Opens at ' + sh.s : 'Not filled') + '</span>';
    return '<div class="op-item-foot" style="padding:6px 0;border-top:1px dashed rgba(212,175,55,.2)"><span style="font-size:.82rem;color:#e2e8f0">' + label + '</span><span style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end">' + right + '</span></div>' +
      (s && s.st === 'Rejected' && s.item && s.item.rem ? '<div class="ghq-note" style="color:#f87171">' + esc(s.item.rem) + '</div>' : '');
  }
  var dlDate = '';
  function dlSetDate(v) { dlDate = v || ''; renderDlog(); }
  function renderDlog() {
    var el = $('dlog-body'); if (!el) return;
    var h = '';
    if (canHold()) h += '<div class="op-item-card" style="padding:8px 12px"><div style="display:flex;gap:8px;align-items:center"><label class="ghq-lbl" style="margin:0;white-space:nowrap">Checklists of date</label><input class="ghq-input" type="date" max="' + ymdOf(new Date()) + '" value="' + esc(dlDate || ymdOf(new Date())) + '" onchange="GHQ.dlSetDate(this.value)" style="flex:1"><button class="btn-gold-solid" onclick="GHQ.dlSetDate(\'\')">Today</button></div>' + (dlDate ? '<div class="ghq-note" style="margin:4px 0 0">Showing ' + esc(fmtDate(dlDate, dlDate)) + ' (Supervisor / Engineer / Admin view)</div>' : '') + '</div>';
    if (!dailyTpl.length) h += '<div class="ghq-note">Checklists not loaded yet. Open this screen once with internet.</div>';
    SHIFTS.forEach(function (sh) {
      var st = dlDate && canHold() ? { open: false, date: dlDate, before: false } : shiftNow(sh), tag = dlDate && canHold() ? '' : st.open ? '<span style="color:#34d399;font-size:.72rem">● Open now</span>' : '<span style="color:var(--text-muted);font-size:.72rem">' + (st.before ? 'Opens ' + sh.s : 'Closed') + '</span>';
      h += '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + sh.k + ' shift</span>' + tag + '</div>' +
        '<div class="op-item-desc">' + sh.s + ' – ' + sh.e + ' · ' + esc(fmtDate(st.date, '')) + '</div>' + dlRow('Shift', sh, st) + dlRow('IT', sh, st) + '</div>';
    });
    h += dlMissedHtml();
    el.innerHTML = h;
  }
  function dlOpen(shK, kind, date, opt) {
    opt = opt || {};
    var rows = dailyTpl.filter(function (r) { return r.form === (kind === 'IT' ? 'IT Room' : shK); });
    if (!rows.length) { toast('Checklist not loaded — open once with internet'); return; }
    var dk = dlKey(date, shK, kind), vals = {};
    if (opt.d) {
      var di = (opt.d.items || []).filter(function (x) { return !x.h; });
      rows.forEach(function (r, i) {
        var x = kind === 'IT' ? di.filter(function (y) { return y.t === (r.tag || r.area); })[0] : di.filter(function (y) { return String(y.sr) === String(r.sr) && String(y.t).indexOf(r.point) === 0; })[0];
        if (!x) return;
        vals[i] = kind === 'IT' ? { t: x.tp || '', n: x.n || 'No', w: x.w || 'No', r: x.rm || '' } : { a: x.s || '', b: x.r || '' };
      });
    } else vals = LS.get('ghq_dl_' + dk, null) || {};
    var area = '', h = '<h3 class="ghq-h3">' + (kind === 'IT' ? 'IT Room Temperature Logsheet' : 'GHQ Checklist – ' + shK) + '</h3><div class="ghq-note">' + shK + ' shift · ' + esc(fmtDate(date, '')) + ' · ' + esc(session ? session.name : '') + (opt.rem ? '<br><span style="color:#f87171">' + esc(opt.rem) + '</span>' : '') + '</div><div id="dl-form" data-k="' + esc(dk) + '">';
    rows.forEach(function (r, i) {
      var v = vals[i] || {};
      if (kind === 'IT') {
        var g = r.level + ' · ' + r.zone + ' · ' + r.area;
        if (g !== area) { area = g; h += '<div class="sub-section-header" style="margin-top:8px">' + esc(g) + '</div>'; }
        h += '<div style="padding:6px 0;border-bottom:1px dashed rgba(212,175,55,.2)"><div style="font-weight:700;font-size:.85rem">' + esc(r.tag || r.area) + '</div><div class="ghq-grid2" style="grid-template-columns:1fr 1fr 1fr;gap:6px">' +
          '<div><label class="ghq-lbl">Temp °C</label><input class="ghq-input dl-in" data-i="' + i + '" data-f="t" type="number" step="0.1" inputmode="decimal" value="' + esc(v.t || '') + '"></div>' +
          ['n:Noise', 'w:Sweating'].map(function (z) { var f = z.split(':'); return '<div><label class="ghq-lbl">' + f[1] + ' defect</label><select class="cal-select dl-in" data-i="' + i + '" data-f="' + f[0] + '" style="width:100%">' + ['No', 'Yes'].map(function (o) { return '<option' + ((v[f[0]] || 'No') === o ? ' selected' : '') + '>' + o + '</option>'; }).join('') + '</select></div>'; }).join('') +
          '</div><input class="ghq-input dl-in" data-i="' + i + '" data-f="r" placeholder="Remarks" value="' + esc(v.r || '') + '"></div>';
      } else {
        h += '<div style="padding:8px 0;border-bottom:1px dashed rgba(212,175,55,.2)"><div style="font-weight:700;font-size:.85rem">' + esc(r.sr) + '. ' + esc(r.point) + '</div>' + (r.instr ? '<div class="ghq-note" style="margin:2px 0 4px">' + esc(r.instr) + '</div>' : '') +
          (r.type === 'single' ? '<textarea class="ghq-input dl-in" rows="2" data-i="' + i + '" data-f="a" placeholder="Status / remark (write \'None\' if all fine)">' + esc(v.a || '') + '</textarea>'
            : '<input class="ghq-input dl-in" data-i="' + i + '" data-f="a" placeholder="PRE check — status / remark" value="' + esc(v.a || '') + '"><input class="ghq-input dl-in" data-i="' + i + '" data-f="b" placeholder="POST check — status / remark" value="' + esc(v.b || '') + '" style="margin-top:4px">') + '</div>';
      }
    });
    h += '</div>' + sigPad('sig-dl') + '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="' + (opt.resub ? 'GHQ.closeModal()' : 'GHQ.dlDraft(true)') + '">' + (opt.resub ? 'Cancel' : 'Save draft') + '</button><button class="ghq-btn" onclick="GHQ.dlSubmit(\'' + shK + '\',\'' + kind + '\',\'' + date + '\',\'' + (opt.resub || '') + '\')">' + (opt.resub ? 'Resubmit for approval' : 'Submit') + '</button></div>';
    modal(h);
    var f = $('dl-form'); if (f && !opt.resub) f.addEventListener('input', function () { dlDraft(false); });
  }
  function dlCollect() {
    var o = {}; Array.prototype.forEach.call(document.querySelectorAll('.dl-in'), function (el) { var i = el.getAttribute('data-i'); (o[i] = o[i] || {})[el.getAttribute('data-f')] = el.value; });
    return o;
  }
  function dlDraft(show) { var f = $('dl-form'); if (!f) return; LS.set('ghq_dl_' + f.getAttribute('data-k'), dlCollect()); if (show) { toast('Draft saved on this phone'); closeModal(); renderDlog(); } }
  function dlSubmit(shK, kind, date, resub) {
    var rows = dailyTpl.filter(function (r) { return r.form === (kind === 'IT' ? 'IT Room' : shK); }), v = dlCollect(), items = [], area = '', empty = 0;
    rows.forEach(function (r, i) {
      var x = v[i] || {};
      if (kind === 'IT') {
        var g = r.level + ' · ' + r.zone + ' · ' + r.area; if (g !== area) { area = g; items.push({ h: g }); }
        var tp = String(x.t || '').trim(); if (!tp) empty++;
        var defect = x.n === 'Yes' || x.w === 'Yes';
        items.push({ sr: r.sr, t: r.tag || r.area, s: (tp ? tp + ' °C' : '—') + (defect ? ' — Defect' : ''), r: 'Noise: ' + (x.n || 'No') + ', Sweating: ' + (x.w || 'No') + (String(x.r || '').trim() ? ' — ' + String(x.r).trim() : ''), tp: tp, n: x.n || 'No', w: x.w || 'No', rm: String(x.r || '').trim() });
      } else {
        var a = String(x.a || '').trim(), b = String(x.b || '').trim();
        if (!a) empty++; if (r.type !== 'single' && !b) empty++;
        items.push({ sr: r.sr, t: r.point + (r.instr ? ' — ' + r.instr : ''), s: a, r: b });
      }
    });
    if (empty && !confirm(empty + ' entr' + (empty === 1 ? 'y is' : 'ies are') + ' empty. Submit anyway?')) return;
    var sg = sigGet('sig-dl'); if (!sg && !confirm('You have not signed. Submit without signature?')) return;
    var d = { sig: sg, dkey: dlKey(date, shK, kind), form: kind === 'IT' ? 'IT' : shK, shift: shK, date: date, eq: dlEq(kind, shK), tag: '', loc: 'GHQ',
      title: kind === 'IT' ? 'IT Room Temperature Logsheet' : 'GHQ CHECKLIST - ' + shK,
      fields: [{ l: 'Shift', v: shK }, { l: 'Technician', v: session ? session.name : '' }, { l: 'Date', v: fmtDate(date, date) }, { l: 'Shift time', v: (SHIFTS.filter(function (z) { return z.k === shK; })[0] || {}).s + ' – ' + (SHIFTS.filter(function (z) { return z.k === shK; })[0] || {}).e }],
      items: items, cols: kind === 'IT' ? { sr: 'Sr.', pt: 'Tag No', st: 'Temperature', rm: 'Defect (Noise / Sweating) / Remarks' } : { sr: 'Sr.', pt: 'Check Point', st: 'PRE Check Status / Remark', rm: 'POST Check Status / Remark' } };
    if (resub) {
      if (!navigator.onLine) { toast('Internet required to resubmit'); return; }
      toast('Please wait…');
      api('cl_resubmit', { id: resub, d: d }).then(function (r) {
        if (!r.ok) throw new Error(r.error || 'error');
        closeModal(); toast('✔ Resubmitted — sent to Supervisor for approval');
        return pullChecklists().then(function () { renderDlog(); });
      }).catch(function (e2) { toast('Error: ' + (e2 && e2.message || e2)); });
      return;
    }
    commit('daily.log', d).then(function () { try { LS.del('ghq_dl_' + d.dkey); } catch (e) {} closeModal(); toast('✔ Submitted — sent to Supervisor for approval'); renderDlog(); });
  }
  /* ================= AMC & Vendor PPM ================= */
  var AMC_CATS = ['HVAC', 'Electrical', 'Elevator', 'Water', 'Other'], AMC_ICON = { Other: ['fa-screwdriver-wrench', '#94a3b8'], HVAC: ['fa-snowflake', '#38bdf8'], Electrical: ['fa-bolt', '#eab308'], Elevator: ['fa-elevator', '#a855f7'], Water: ['fa-faucet-drip', '#34d399'] };
  function amcMap(x) {
    return { id: x.id, cat: x.cat, vendor: x.vendor, equip: x.equip, tag: x.tag || '—', freq: x.freq, lastPPM: x.last ? fmtDate(x.last, '') : '—', nextPPM: fmtDate(x.next, ''), daysRemaining: x.days, status: x.status,
      opwo: x.opwo || '', file: x.file || '', reportAvail: !!x.file, checklistAvail: true, _last: x.last || '', _next: x.next };
  }
  function amcApply() {
    amcPPMSchedules.length = 0; (amcPpmCache || []).forEach(function (x) { amcPPMSchedules.push(amcMap(x)); });
    var mon = ymdOf(new Date()).slice(0, 7);
    equipWiseStatusData.length = 0;
    AMC_CATS.forEach(function (c) {
      var L = amcPPMSchedules.filter(function (a) { return a.cat === c; });
      equipWiseStatusData.push({ system: c, icon: AMC_ICON[c][0], color: AMC_ICON[c][1], total: L.length,
        done: L.filter(function (a) { return a.status !== 'overdue' && String(a._last).slice(0, 7) === mon; }).length, due: L.filter(function (a) { return a.status === 'due'; }).length, overdue: L.filter(function (a) { return a.status === 'overdue'; }).length });
    });
    try { renderAMCDashboard(); renderPPMSchedules(); } catch (e) {}
    try { renderOps(); } catch (e) {}
  }
  function pullAmcPpm() {
    if (LOCAL || !session) return Promise.resolve();
    return api('amcppm_list').then(function (r) { if (r && r.ok && Array.isArray(r.list)) { amcPpmCache = r.list; LS.set('ghq_amcppm', amcPpmCache); amcApply(); } }).catch(function () {});
  }
  function amcBox(h) { modal(h); }
  function amcView(id) {
    var a = amcPPMSchedules.filter(function (x) { return x.id === id; })[0]; if (!a) return;
    var row = function (l, v) { return '<div style="display:flex;justify-content:space-between;gap:8px;font-size:.8rem;padding:3px 0"><span style="color:var(--text-muted)">' + l + '</span><b style="text-align:right">' + esc(v || '—') + '</b></div>'; };
    var h = '<h3 class="ghq-h3">' + esc(a.equip) + '</h3>' + row('Tag', a.tag) + row('Category', a.cat) + row('Vendor', a.vendor) + row('Frequency', a.freq) + row('Op/WO no.', a.opwo) + row('Last PPM', a.lastPPM) + row('Next PPM', a.nextPPM) +
      (a.file ? '<a class="ghq-btn ghost" style="display:block;text-align:center;margin-top:8px" href="' + esc(a.file) + '" target="_blank" rel="noopener">Open last vendor checklist</a>' : '<div class="ghq-note">No vendor checklist uploaded yet.</div>');
    if (canHold()) h += '<label class="ghq-lbl">Category</label><div style="display:flex;gap:6px"><select id="ap-cat" class="cal-select" style="flex:1">' + AMC_CATS.map(function (c) { return '<option' + (c === a.cat ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select><button class="btn-gold-outline" onclick="GHQ.amcCat(\'' + esc(id) + '\')">Change</button></div>';
    if (canHold()) h += '<div class="sub-section-header" style="margin-top:12px">Upload vendor checklist</div><div class="ghq-note">This PPM moves to the next date only after the vendor checklist is uploaded with the PPM date.</div>' +
      '<label class="ghq-lbl">PPM done date *</label><input id="ap-date" class="ghq-input" type="date" value="' + ymdOf(new Date()) + '">' +
      '<div class="ghq-grid2" style="margin-top:6px"><label class="ghq-btn" style="text-align:center;cursor:pointer"><input id="ap-cam" type="file" accept="image/*" capture="environment" style="display:none" onchange="GHQ.amcPick(this)"> Scan (camera)</label>' +
      '<label class="ghq-btn ghost" style="text-align:center;cursor:pointer"><input id="ap-file" type="file" accept="image/*,application/pdf" style="display:none" onchange="GHQ.amcPick(this)"> Choose file / PDF</label></div>' +
      '<div id="ap-name" class="ghq-note">No file selected</div><label class="ghq-lbl">Remarks</label><input id="ap-rem" class="ghq-input" placeholder="Optional">' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.amcUpload(\'' + esc(id) + '\')">Upload &amp; save</button></div>';
    else h += '<button class="ghq-btn ghost" style="margin-top:8px" onclick="GHQ.closeModal()">Close</button>';
    amcBox(h); window._apFile = null;
  }
  function amcCat(id) {
    var c = ($('ap-cat') || {}).value; if (!c) return; if (!navigator.onLine) { toast('Internet required'); return; }
    api('amcppm_cat', { id: id, cat: c }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast('✔ Category changed'); return pullAmcPpm(); }).catch(function (er) { toast('Error: ' + (er && er.message || er)); });
  }
  function amcPick(inp) { var f = inp.files && inp.files[0]; if (!f) return; window._apFile = f; var n = $('ap-name'); if (n) n.textContent = '✔ ' + f.name + ' (' + Math.round(f.size / 1024) + ' KB)'; }
  function amcReadFile(f) {                            // image -> compressed JPEG, pdf -> as is
    return new Promise(function (res, rej) {
      if (/pdf/i.test(f.type)) {
        if (f.size > 6e6) { rej(new Error('PDF is too large (max 6 MB)')); return; }
        var fr = new FileReader(); fr.onload = function () { res({ mime: 'application/pdf', b64: String(fr.result).split(',')[1] }); }; fr.onerror = function () { rej(new Error('Could not read file')); }; fr.readAsDataURL(f); return;
      }
      var url = URL.createObjectURL(f), im = new Image();
      im.onload = function () {
        var sc = Math.min(1, 1800 / Math.max(im.width, im.height)), c = document.createElement('canvas'); c.width = Math.round(im.width * sc); c.height = Math.round(im.height * sc);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(url); res({ mime: 'image/jpeg', b64: c.toDataURL('image/jpeg', 0.8).split(',')[1] });
      };
      im.onerror = function () { URL.revokeObjectURL(url); rej(new Error('Could not read the picture')); }; im.src = url;
    });
  }
  function amcUpload(id) {
    var f = window._apFile, date = ($('ap-date') || {}).value;
    if (!date) { toast('Enter the PPM done date'); return; }
    if (!f) { toast('Scan or choose the vendor checklist'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    toast('Uploading…');
    amcReadFile(f).then(function (x) { return api('amcppm_done', { id: id, date: date, mime: x.mime, b64: x.b64, rem: ($('ap-rem') || {}).value || '' }); }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      closeModal(); toast('✔ Saved — next PPM ' + fmtDate(r.next, r.next)); return pullAmcPpm();
    }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function amcAddForm() {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin'); return; }
    function f(i, l, t, ph) { return '<label class="ghq-lbl">' + l + '</label><input id="aa-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' placeholder="' + esc(ph || '') + '">'; }
    modal('<h3 class="ghq-h3">Add vendor PPM</h3><label class="ghq-lbl">Category *</label><select id="aa-cat" class="cal-select" style="width:100%">' + '<option value="">— Select category —</option>' + AMC_CATS.map(function (c) { return '<option>' + c + '</option>'; }).join('') + '</select>' +
      f('vendor', 'Vendor *', '', 'e.g. Johnson Controls') + f('equip', 'Equipment *', '', 'e.g. Centrifugal Chiller 01 (400 TR)') + f('tag', 'Tag no.', '', 'e.g. CH-01') +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">Frequency</label><select id="aa-freq" class="cal-select" style="width:100%">' + ['Monthly', 'Quarterly', 'Half-yearly', 'Yearly', 'Fortnightly', 'Weekly'].map(function (c) { return '<option>' + c + '</option>'; }).join('') + '</select></div><div>' + f('last', 'Last PPM done', 'date') + '</div></div>' +
      f('opwo', 'Op/WO no.', '', 'Type the order no.') + f('rem', 'Remarks', '', '') +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.amcAddSave()">Save</button></div>');
  }
  function amcAddSave() {
    var g = function (k) { return ($('aa-' + k) || {}).value || ''; }, e = { cat: g('cat'), vendor: g('vendor').trim(), equip: g('equip').trim(), tag: g('tag').trim(), freq: g('freq'), last: g('last'), opwo: g('opwo').trim(), rem: g('rem').trim() };
    if (!e.cat) { toast('Select the category'); return; }
    if (!e.vendor || !e.equip) { toast('Enter vendor and equipment'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    api('amcppm_add', { e: e }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast('✔ Added'); return pullAmcPpm(); })
      .catch(function (er) { toast('Error: ' + (er && er.message || er)); });
  }
  function amcExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var m = ($('amc-month') || {}).value || ymdOf(new Date()).slice(0, 7);
    if (!navigator.onLine) { toast('Internet required'); return; }
    toast('Preparing…');
    api('amcppm_log', { month: m }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var H = function (t) { return { v: t, s: 1 }; }, y = +m.slice(0, 4), mo = +m.slice(5, 7), end = ymdOf(new Date(y, mo, 0, 12)), today = ymdOf(new Date()), done = {}, rows = [], n = 0;
      rows.push(['Sr', 'Category', 'Vendor', 'Equipment', 'Tag', 'Op/WO no.', 'Frequency', 'PPM date', 'Next PPM', 'Status', 'Vendor checklist', 'Remarks', 'Uploaded by'].map(H));
      (r.log || []).sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (x) {
        var a = amcPpmCache.filter(function (z) { return z.id === x.id; })[0] || {}; done[x.id] = 1; n++;
        rows.push([n, x.cat, x.vendor, x.equip, x.tag, a.opwo || '', a.freq || '', fmtDate(x.date, x.date), fmtDate(x.next, x.next), 'Done', x.url, x.rem, x.by]);
      });
      amcPpmCache.forEach(function (a) {
        if (done[a.id] || a.next > end) return; n++;
        rows.push([n, a.cat, a.vendor, a.equip, a.tag, a.opwo || '', a.freq, '', fmtDate(a.next, a.next), (a.next < today ? 'Overdue' : 'Due'), '', a.rem || '', '']);
      });
      var sum = [['Category', 'Done', 'Pending / Overdue'].map(H)];
      AMC_CATS.forEach(function (c) { var d = rows.filter(function (x, i) { return i > 0 && x[1] === c && x[9] === 'Done'; }).length, p = rows.filter(function (x, i) { return i > 0 && x[1] === c && x[9] !== 'Done'; }).length; sum.push([c, d, p]); });
      saveBytes('AMC_PPM_' + m + '.xlsx', XLSX_MIME, XlsxLite.build([{ name: 'AMC PPM ' + m, cols: [5, 12, 22, 34, 16, 16, 12, 13, 13, 10, 40, 24, 14], rows: rows, freeze: true }, { name: 'Summary', cols: [16, 10, 18], rows: sum, freeze: true }]));
    }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }

  /* ===== DLP / AMC / Third Party Inspection tracker (sheets: DLP, AMC Contracts, Third Party Inspection) ===== */
  var ctData = LS.get('ghq_ct', { dlp: [], amc: [], tpi: [] }), ctType = 'all', CT_NAME = { dlp: 'DLP', amc: 'AMC', tpi: 'Third Party Inspection' };
  function pullContracts() {
    if (LOCAL || !session || !navigator.onLine) return Promise.resolve();
    return api('contract_list', {}).then(function (r) {
      if (!r || !r.ok) return; ctData = { dlp: r.dlp || [], amc: r.amc || [], tpi: r.tpi || [] }; LS.set('ghq_ct', ctData);
      try { renderAMCDashboard(); renderAMCMaster(); } catch (e) {}
    }).catch(function () {});
  }
  function ctAll() { var o = []; ['dlp', 'amc', 'tpi'].forEach(function (t) { ctData[t].forEach(function (x) { o.push(Object.assign({ type: t }, x)); }); }); return o; }
  function ctColor(st) { return st === 'EXPIRED' ? '#f87171' : /^DUE/.test(st) ? '#fbbf24' : '#34d399'; }
  function ctPaintDash() {
    var A = ctAll(), set = function (id, v) { var e = $(id); if (e) e.textContent = v; };
    set('amc-active-count', ctData.amc.filter(function (x) { return x.status === 'ACTIVE'; }).length);
    set('amc-expiring-count', A.filter(function (x) { return /^DUE/.test(x.status); }).length);
    var vs = {}; A.forEach(function (x) { if (x.vendor) vs[x.vendor.toLowerCase()] = 1; }); set('amc-vendor-count', Object.keys(vs).length);
    var b = document.querySelector('.amc-overview-banner');
    if (b) b.innerHTML = '<div class="banner-left"><span class="banner-title"><i class="fa-solid fa-boxes-stacked" style="color:var(--gold-primary)"></i> Total</span><span class="banner-sub">Contracts and inspections tracked</span></div><div class="banner-right" style="display:flex;gap:14px">' +
      [['dlp', 'DLP'], ['amc', 'AMC'], ['tpi', 'Third party inspection']].map(function (p) { return '<div style="text-align:center"><div class="banner-badge-num" style="font-size:1.3rem">' + ctData[p[0]].length + '</div><div style="font-size:.6rem;color:var(--text-muted)">' + p[1] + '</div></div>'; }).join('') + '<span id="amc-total-equipment" style="display:none"></span></div>';
  }
  function ctRenderMaster() {
    var box = $('amc-master-container'); if (!box) return;
    var q = (($('amc-search-input') || {}).value || '').toLowerCase().trim(), A = ctAll().filter(function (x) { return (ctType === 'all' || x.type === ctType) && (!q || (x.scope + ' ' + x.vendor + ' ' + x.doc + ' ' + x.resp).toLowerCase().indexOf(q) >= 0); });
    A.sort(function (a, b) { return (a.days === '' ? 1e9 : a.days) - (b.days === '' ? 1e9 : b.days); });
    var bd = $('amc-master-badge'); if (bd) bd.textContent = A.length + ' entries';
    var chips = '<div style="display:flex;gap:6px;flex-wrap:wrap">' + [['all', 'All'], ['dlp', 'DLP'], ['amc', 'AMC'], ['tpi', 'Third Party Inspection']].map(function (c) { return '<button class="' + (ctType === c[0] ? 'btn-gold-solid' : 'btn-gold-outline') + '" style="padding:5px 12px;font-size:.74rem" onclick="GHQ.ctFilter(\'' + c[0] + '\')">' + c[1] + '</button>'; }).join('') + '</div>';
    box.innerHTML = chips + (A.length ? A.map(function (x) {
      var c = ctColor(x.status), row = function (l, v) { return v ? '<span><b>' + l + ':</b> ' + esc(v) + '</span>' : ''; };
      return '<div class="amc-master-card"><div class="amc-card-top"><span class="asset-tag-badge">' + CT_NAME[x.type] + '</span><span style="font-size:.72rem;font-weight:700;color:' + c + '">' + esc(x.status || '—') + (x.days !== '' ? ' · ' + (x.days < 0 ? Math.abs(x.days) + ' days ago' : x.days + ' days') : '') + '</span></div>' +
        '<div class="amc-vendor-name">' + esc(x.scope) + '</div><div class="amc-spec-grid">' + row('Vendor', x.vendor) + row('Start', x.start ? fmtDate(x.start, x.start) : '') + row(x.type === 'tpi' ? 'Expires' : 'End', x.end ? fmtDate(x.end, x.end) : '') + row('Months', x.months) + row('Responsible', x.resp) + row('Doc / Cert no.', x.doc) + row('Phone', x.phone) + row('Email', x.email) + row('Remarks', x.rem) + '</div>' +
        '<div class="amc-contact-row"><span></span><button class="btn-gold-outline" style="padding:4px 10px;font-size:.7rem" onclick="GHQ.ctForm(\'' + x.type + '\',' + x.r + ')">Edit / Renew</button></div></div>';
    }).join('') : '<div class="ghq-note">No entries.</div>');
  }
  function ctFilter(t) { ctType = t; ctRenderMaster(); }
  function ctNew() {
    modal('<h3 class="ghq-h3">New entry — select type</h3><div style="display:flex;flex-direction:column;gap:8px"><button class="ghq-btn" onclick="GHQ.ctForm(\'dlp\')">DLP (Defect Liability Period)</button><button class="ghq-btn" onclick="GHQ.ctForm(\'amc\')">AMC (Annual Maintenance Contract)</button><button class="ghq-btn" onclick="GHQ.ctForm(\'tpi\')">Third Party Inspection</button><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button></div>');
  }
  function ctForm(t, r) {
    var x = r ? ctData[t].filter(function (z) { return z.r === r; })[0] : null, v = function (k) { return x ? (x[k] || '') : ''; }, tp = t === 'tpi';
    function f(i, l, val, ty) { return '<label class="ghq-lbl">' + l + '</label><input id="ct-' + i + '" class="ghq-input"' + (ty ? ' type="' + ty + '"' : '') + ' value="' + esc(val) + '">'; }
    var can = !x || canHold() || x.by === (session && session.name);
    modal('<h3 class="ghq-h3">' + (x ? 'Edit' : 'New') + ' ' + CT_NAME[t] + '</h3><input type="hidden" id="ct-t" value="' + t + '"><input type="hidden" id="ct-r" value="' + (r || '') + '">' +
      (tp ? f('scope', 'Equipment Name *', v('scope')) : f('scope', 'Scope of Work *', v('scope'))) + f('vendor', 'Vendor Name', v('vendor')) +
      (tp ? '' : '<div class="ghq-grid2"><div>' + f('phone', 'Phone No.', v('phone'), 'tel') + '</div><div>' + f('email', 'Email ID', v('email'), 'email') + '</div></div>') +
      '<div class="ghq-grid2"><div>' + f('start', 'Start Date', v('start'), 'date') + '</div><div>' + f('end', (tp ? 'Expire Date' : 'End Date') + ' *', v('end'), 'date') + '</div></div>' +
      f('resp', 'Responsible Person', v('resp')) + f('doc', 'Document / Certificate No.', v('doc')) + f('rem', 'Remarks', v('rem')) +
      '<div class="ghq-note">Total months, days remaining and status are calculated automatically from the dates. To renew, change the dates.</div>' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button>' + (can ? '<button class="ghq-btn" id="ct-save" onclick="GHQ.ctSave()">Save</button>' : '<span></span>') + '</div>');
  }
  function ctSave() {
    var g = function (k) { return (($('ct-' + k) || {}).value || '').trim(); }, t = g('t'), r = Number(g('r') || 0), e = {};
    ['scope', 'vendor', 'phone', 'email', 'start', 'end', 'resp', 'doc', 'rem'].forEach(function (k) { e[k] = g(k); });
    if (!e.scope) { toast(t === 'tpi' ? 'Enter the equipment name' : 'Enter the scope of work'); return; }
    if (!e.end) { toast('Enter the end / expire date'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var b = $('ct-save'); if (b) b.disabled = true;
    api(r ? 'contract_update' : 'contract_add', { type: t, r: r, e: e }).then(function (res) {
      if (!res.ok) throw new Error(res.error || 'error'); closeModal(); toast('✔ Saved'); return pullContracts();
    }).catch(function (er) { if (b) b.disabled = false; toast('Error: ' + (er && er.message || er)); });
  }
  function ctExcel() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var H = function (t) { return { v: t, s: 1 }; }, sheets = [];
    [['dlp', 'DLP'], ['amc', 'AMC'], ['tpi', 'Third Party Inspection']].forEach(function (p) {
      var t = p[0], tp = t === 'tpi', hd = ['Sr.No', tp ? 'Equipment Name' : 'SCOPE OF WORK', 'Vendor Name'].concat(tp ? [] : ['PHONE NO.', 'EMAIL ID']).concat(['Start Date', tp ? 'Expire Date' : 'End Date', 'Total Months', 'Days Remaining', 'Status', 'Responsible Person', 'Document / Certificate No.', 'Remarks']), rows = [hd.map(H)];
      ctData[t].slice().sort(function (a, b) { return a.r - b.r; }).forEach(function (x, i) { rows.push([i + 1, x.scope, x.vendor].concat(tp ? [] : [x.phone, x.email]).concat([x.start ? fmtDate(x.start, x.start) : '', x.end ? fmtDate(x.end, x.end) : '', x.months === '' ? '' : Number(x.months), x.days, x.status, x.resp, x.doc, x.rem])); });
      sheets.push({ name: p[1], cols: tp ? [6, 40, 30, 14, 14, 10, 10, 16, 18, 24, 24] : [6, 44, 34, 14, 30, 14, 14, 10, 10, 16, 18, 24, 24], rows: rows, freeze: true });
    });
    saveBytes('DLP_AMC_Third_Party_Inspection_' + stamp() + '.xlsx', XLSX_MIME, XlsxLite.build(sheets));
  }
  function injectAmc() {
    // Dashboard names
    var panel = $('tab-amc-ppm');
    if (panel && !$('amc-ppm-tools')) {
      panel.insertAdjacentHTML('afterbegin', '<div id="amc-ppm-tools" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;align-items:center"><button class="btn-gold-solid" id="amc-add-btn" onclick="GHQ.amcAddForm()"><i class="fa-solid fa-plus"></i> Add vendor PPM</button>' +
        '<span id="amc-xl" style="display:flex;gap:6px;align-items:center"><input id="amc-month" type="month" class="cal-select" style="font-size:.8rem;padding:6px 8px" value="' + ymdOf(new Date()).slice(0, 7) + '"><button class="btn-gold-outline" onclick="GHQ.amcExcel()">Monthly Excel</button></span></div>');
    }
    var ab = $('amc-add-btn'); if (ab) ab.style.display = canHold() ? '' : 'none';
    var xl = $('amc-xl'); if (xl) xl.style.display = canDownload() ? 'flex' : 'none';
    Array.prototype.forEach.call(document.querySelectorAll('#tab-amc-dashboard .section-title span, #screen-amc .section-title span'), function (sp) { if (/Live Status Breakdown/i.test(sp.textContent)) sp.textContent = 'Live Status'; });
    try { amcApply(); } catch (e) {}
    // contract master = DLP / AMC / Third Party Inspection tracker
    Array.prototype.forEach.call(document.querySelectorAll('#tab-amc-master button'), function (bt) {
      if (/openNewAMCModal/.test(bt.getAttribute('onclick') || '')) { bt.setAttribute('onclick', 'GHQ.ctNew()'); bt.innerHTML = '<i class="fa-solid fa-plus"></i> New DLP / AMC'; }
      if (/openRenewAMCModal/.test(bt.getAttribute('onclick') || '')) { if (canDownload()) { bt.setAttribute('onclick', 'GHQ.ctExcel()'); bt.innerHTML = '<i class="fa-solid fa-file-excel"></i> Excel'; bt.style.background = ''; } else bt.style.display = 'none'; }
    });
    var si = $('amc-search-input'); if (si) { si.setAttribute('placeholder', 'Search scope, vendor, document no…'); si.setAttribute('oninput', 'GHQ.ctRender()'); }
    // New AMC: Op/WO no.
    var sc = $('new-amc-scope');
    if (sc && !$('new-amc-opwo')) sc.parentNode.insertAdjacentHTML('beforebegin', '<div><label style="font-size:0.72rem; color:var(--text-muted); font-weight:600; display:block; margin-bottom:2px;">Op/WO No.</label><input type="text" id="new-amc-opwo" placeholder="Type the order no." class="cal-select" style="width:100%; font-size:0.82rem; padding:8px 10px;"></div>');
    // Renew: no annual value
    var rv = $('renew-value'); if (rv && rv.parentNode) rv.parentNode.style.display = 'none';
  }
  (function wrapAmc() {
    var rm = window.renderAMCMaster;
    window.renderAMCMaster = function (items) {
      ctRenderMaster(); return;
      try {
        var list = items || amcMasterDatabase, box = $('amc-master-container');
        if (box) Array.prototype.forEach.call(box.children, function (card, i) { var a = list[i]; if (a && a.opwo) card.insertAdjacentHTML('beforeend', '<div class="op-item-desc" style="padding:4px 12px 8px">Op/WO no.: <b>' + esc(a.opwo) + '</b></div>'); });
      } catch (e) {}
    };
    var rdb = window.renderAMCDashboard; window.renderAMCDashboard = function () { rdb(); try { ctPaintDash(); } catch (e) {} };
    var rp = window.renderPPMSchedules;
    window.renderPPMSchedules = function () {
      rp();
      try {
        var f = window.currentPPMSchedFilter, list = (f && f !== 'all') ? amcPPMSchedules.filter(function (x) { return x.status === f; }) : amcPPMSchedules, box = $('ppm-schedule-container');
        if (box) Array.prototype.forEach.call(box.querySelectorAll('.ppm-sched-card'), function (card, i) {
          var a = list[i]; if (!a) return; var ft = card.querySelector('.ppm-sched-foot span');
          if (ft) { ft.innerHTML = a.file ? '<i class="fa-solid fa-file-circle-check"></i> Vendor checklist uploaded' : '<i class="fa-solid fa-hourglass-half"></i> Vendor checklist pending'; ft.style.color = a.file ? '#34d399' : '#fbbf24'; }
          var bt = card.querySelector('.ppm-sched-foot button'); if (bt) bt.textContent = canHold() ? 'Checklist / Scan' : 'View Checklist';
          if (a.opwo) card.querySelector('.ppm-sched-equip').insertAdjacentHTML('afterend', '<div class="op-item-desc">Op/WO no.: ' + esc(a.opwo) + '</div>');
        });
      } catch (e) {}
    };
    window.viewPPMChecklist = function (id) { amcView(id); };
  })();
  /* ================= Daily Operations: Electrical / HVAC / Plumbing (PM today · Major work · Pending) ================= */
  var OPS = {
    elec: { screen: 'screen-electrical', name: 'Electrical', pre: 'E' },
    hvac: { screen: 'screen-hvac', name: 'HVAC', pre: 'H' },
    plumb: { screen: 'screen-plumbing', name: 'Plumbing', pre: 'P' },
    civil: { screen: null, name: 'Civil', pre: 'C' },
    vt: { screen: null, name: 'VT', pre: 'V' },
    other: { screen: null, name: 'Other', pre: 'O' }
  };
  var MW_NATURE = ['Major breakdown', 'Preventive repair', 'New modification'], MW_PRIO = ['Urgent', 'Medium', 'Routine'];
  var AMC_KW = {
    hvac: /chiller|ahu|hvac|cooling|\bpac\b|vrf|\bfcu\b|air|fan|ventilat|duct|bms/i,
    plumb: /pump|water|plumb|\bstp\b|\bwtp\b|sewage|drain|sanitary|\bro\b/i,
    elec: /\bups\b|\bdg\b|diesel|transformer|panel|elevator|escalator|electri|\blt\b|\bht\b|vcb|acb|apfc|lighting|switchgear|battery/i
  };
  function fmtDT(v) { if (!v) return '—'; var m = String(v).match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)/); if (!m) return esc(v); return fmtDate(m[1] + '-' + m[2] + '-' + m[3], '') + ' ' + m[4] + ':' + m[5]; }
  function nowLocalDT() { var d = new Date(); return ymdOf(d) + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes()); }
  function opsDept(k) { return OPS[k]; }
  function mwList(k) { return majorList.filter(function (w) { return w.dept === OPS[k].name; }); }
  function mwNextNo(k) { var y = String(new Date().getFullYear()).slice(2), n = mwList(k).length + 1; return 'JWC-GHQ-MW' + OPS[k].pre + y + '_' + p2(n); }
  function mwCard(k, w) {
    var open = w.status === 'open', pc = w.prio === 'Urgent' ? '#f87171' : w.prio === 'Medium' ? '#fbbf24' : '#34d399';
    return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-major">' + esc(w.no || w.id) + '</span><span style="font-size:.72rem;color:' + pc + '">' + esc(w.prio) + (open ? ' · In progress' : ' · ✔ Completed') + '</span></div>' +
      '<div class="op-item-title">' + esc(w.nature || 'Major work') + ' — ' + esc(w.loc) + '</div><div class="op-item-desc">' + esc(w.desc) + '</div>' +
      '<div class="op-item-desc" style="margin-top:4px">Order date: ' + esc(fmtDate(w.date, '')) + ' · Started: ' + esc(fmtDT(w.start)) + (open ? '' : ' · Completed: ' + esc(fmtDT(w.end))) + '<br>Raised by ' + esc(w.by || '') + (open ? '' : '<br>Material used: ' + esc(w.material || '—')) + '</div>' +
      '<div class="op-item-foot"><span></span><span style="display:flex;gap:6px">' +
      (canDownload() ? '<button class="btn-gold-outline" onclick="GHQ.mwExcel(\'' + esc(w.id) + '\')">Excel</button>' : '') +
      (open && canHold() ? '<button class="btn-gold-solid" onclick="GHQ.mwDone(\'' + esc(w.id) + '\')">Mark completed</button>' : '') + '</span></div></div>';
  }
  function renderMajorTab(k) {
    var el = $('tab-' + k + '-major'); if (!el) return;
    var L = mwList(k), open = L.filter(function (w) { return w.status === 'open'; }).reverse(), done = L.filter(function (w) { return w.status === 'done'; }).reverse().slice(0, 15);
    el.innerHTML = '<div class="section-title"><span>Major Work · ' + OPS[k].name + '</span><span style="font-size:0.72rem; color:var(--gold-primary)">' + open.length + ' in progress</span></div>' +
      '<div style="display:flex;gap:8px;margin-bottom:10px">' + (canHold() ? '<button class="btn-gold-solid" style="flex:1" onclick="GHQ.mwForm(\'' + k + '\')"><i class="fa-solid fa-plus"></i> New major work</button>' : '') +
      (canDownload() && L.length ? '<button class="btn-gold-outline" onclick="GHQ.mwExcelAll(\'' + k + '\')">All (Excel)</button>' : '') + '</div>' +
      (open.length ? open.map(function (w) { return mwCard(k, w); }).join('') : '<div class="ghq-note">No major work in progress.</div>') +
      (done.length ? '<div class="section-title" style="margin-top:14px"><span>Completed</span><span style="font-size:0.72rem;color:var(--cyan)">last ' + done.length + '</span></div>' + done.map(function (w) { return mwCard(k, w); }).join('') : '');
  }
  function mwForm(k) {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin can add major work'); return; }
    function f(i, l, v, ph, t) { return '<label class="ghq-lbl">' + l + '</label><input id="mw-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(v || '') + '" placeholder="' + esc(ph || '') + '">'; }
    function sel(i, l, arr) { return '<label class="ghq-lbl">' + l + '</label><select id="mw-' + i + '" class="cal-select" style="width:100%">' + arr.map(function (x) { return '<option>' + x + '</option>'; }).join('') + '</select>'; }
    modal('<h3 class="ghq-h3">Major Works O&amp;M Form · ' + OPS[k].name + '</h3><input type="hidden" id="mw-k" value="' + k + '">' +
      f('no', 'Order No.', mwNextNo(k)) + '<div class="ghq-grid2"><div>' + f('date', 'Date', ymdOf(new Date()), '', 'date') + '</div><div><label class="ghq-lbl">Department</label><select id="mw-dept" class="cal-select" style="width:100%" onchange="GHQ.mwDept(this.value)">' + Object.keys(OPS).map(function (x) { return '<option value="' + x + '"' + (x === k ? ' selected' : '') + '>' + OPS[x].name + '</option>'; }).join('') + '</select></div></div>' +
      f('loc', 'Location / Unit *', '', 'e.g. Office Tower / L-11') + sel('prio', 'Priority level', MW_PRIO) +
      '<div class="sub-section-header" style="margin-top:10px">Scope of major work</div>' + sel('nature', 'Nature of problem', MW_NATURE) +
      '<label class="ghq-lbl">Detailed description of work *</label><textarea id="mw-desc" class="ghq-input" rows="4"></textarea>' + f('start', 'Work start date &amp; time', nowLocalDT(), '', 'datetime-local') +
      '<div class="ghq-note">Completion date and materials used are filled when the work is completed.</div>' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.mwSave()">Save</button></div>');
  }
  function mwDept(k) { if (!OPS[k]) return; $('mw-k').value = k; $('mw-no').value = mwNextNo(k); }
  function mwSave() {
    var g = function (x) { return ($('mw-' + x) || {}).value || ''; }, k = g('dept') || g('k');
    var d = { id: 'MW-' + Date.now().toString(36).toUpperCase(), no: g('no').trim(), date: g('date'), dept: OPS[k].name, loc: g('loc').trim(), prio: g('prio'), nature: g('nature'), desc: g('desc').trim(), start: g('start') };
    if (!d.loc) { toast('Enter the location / unit'); return; }
    if (!d.desc) { toast('Enter the work description'); return; }
    commit('major.add', d).then(function () { closeModal(); toast('✔ Major work added'); });
  }
  function mwDone(id) {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin'); return; }
    var w = majorList.filter(function (x) { return x.id === id; })[0]; if (!w) return;
    modal('<h3 class="ghq-h3">Complete · ' + esc(w.no || w.id) + '</h3><div class="ghq-note">' + esc(w.nature || '') + ' — ' + esc(w.loc) + '</div>' +
      '<label class="ghq-lbl">Work completion date &amp; time</label><input id="mw-end" class="ghq-input" type="datetime-local" value="' + nowLocalDT() + '">' +
      '<label class="ghq-lbl">Material actually used</label><textarea id="mw-mat" class="ghq-input" rows="4" placeholder="e.g. 2 x 63A MCCB, 10 m cable 4 core 25 sqmm"></textarea>' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.mwDoneSave(\'' + esc(id) + '\')">Save &amp; complete</button></div>');
  }
  function mwDoneSave(id) {
    var end = $('mw-end').value; if (!end) { toast('Enter the completion date & time'); return; }
    commit('major.done', { id: id, end: end, material: $('mw-mat').value.trim() }).then(function () {
      closeModal(); toast('✔ Major work completed');
      if (canDownload()) mwExcel(id);
    });
  }
  function mwExcel(id) {
    var w = majorList.filter(function (x) { return x.id === id; })[0]; if (!w) return;
    var H = function (t) { return { v: t, s: 1 }; }, R = function (a, b) { return [H(a), b == null ? '' : String(b)]; };
    var rows = [[H('Major Works O&M Form · ' + w.dept), ''], R('Order No.', w.no), R('Date', fmtDate(w.date, '')), R('Department', w.dept), R('Location / Unit', w.loc), R('Priority level', w.prio),
      [H('Scope of Major Work'), ''], R('Nature of problem', w.nature), R('Detailed description of work', w.desc), R('Work start date & time', fmtDT(w.start).replace(/&amp;/g, '&')),
      [H('Completion details'), ''], R('Work completion date & time', w.status === 'done' ? fmtDT(w.end) : 'In progress'), R('Actual material used', w.material), R('Status', w.status === 'done' ? 'Completed' : 'In progress'), R('Raised by', w.by), R('Completed by', w.doneBy)];
    var bytes = XlsxLite.build([{ name: 'Major Work', cols: [32, 70], rows: rows, merges: [], freeze: false }]);
    saveBytes('MajorWork_' + String(w.no || w.id).replace(/[^\w\-]+/g, '_') + '.xlsx', XLSX_MIME, bytes);
  }
  function mwExcelAll(k) {
    var H = function (t) { return { v: t, s: 1 }; };
    var rows = [['Order No.', 'Date', 'Department', 'Location / Unit', 'Priority', 'Nature', 'Description', 'Start', 'Completed', 'Material used', 'Status', 'Raised by', 'Completed by'].map(H)];
    mwList(k).forEach(function (w) { rows.push([w.no, w.date, w.dept, w.loc, w.prio, w.nature, w.desc, fmtDT(w.start), w.status === 'done' ? fmtDT(w.end) : '', w.material || '', w.status === 'done' ? 'Completed' : 'In progress', w.by || '', w.doneBy || '']); });
    saveBytes('MajorWorks_' + OPS[k].name + '_' + stamp() + '.xlsx', XLSX_MIME, XlsxLite.build([{ name: OPS[k].name, cols: [20, 12, 12, 22, 10, 18, 40, 18, 18, 30, 12, 14, 14], rows: rows, freeze: true }]));
  }
  function renderPmTodayTab(k) {
    var el = $('tab-' + k + '-pm'); if (!el) return;
    var td = ymdOf(new Date()), tdD = parseYmd(td), out = [];
    ppmRows.forEach(function (e, i) {
      if (e.cat !== k) return;
      if (doneDates(e).indexOf(td) >= 0) { out.push(ppmCard(i, e, 'done', tdD)); return; }
      if (ymdOf(nextDue(e)) === td) out.push(ppmCard(i, e, ppmEval(e).wait ? 'wait' : 'due', tdD));
    });
    el.innerHTML = '<div class="section-title"><span>Today\'s ' + OPS[k].name + ' PM · ' + esc(fmtDate(td, '')) + '</span><span style="font-size:0.72rem; color:var(--cyan)">' + out.length + '</span></div>' +
      (out.length ? out.join('') : '<div class="ghq-note">No ' + OPS[k].name + ' PM scheduled for today.</div>');
  }
  function renderPendingTab(k) {
    var el = $('tab-' + k + '-pending'); if (!el) return;
    var td = parseYmd(ymdOf(new Date())), h = '', n = 0;
    var ppm = [];
    ppmRows.forEach(function (e, i) { if (e.cat === k && !ppmEval(e).wait) { var d = nextDue(e); if (d < td) ppm.push({ i: i, e: e, d: d }); } });
    ppm.sort(function (a, b) { return a.d - b.d; });
    h += '<div class="section-title"><span>Pending PM</span><span style="font-size:0.72rem;color:var(--danger)">' + ppm.length + '</span></div>' + (ppm.length ? ppm.map(function (x) { return ppmCard(x.i, x.e, 'due', x.d); }).join('') : '<div class="ghq-note">No overdue PM.</div>'); n += ppm.length;
    var tk = ticketDatabase.filter(function (t) { return t.dept === OPS[k].name && t.status !== 'closed'; });
    h += '<div class="section-title" style="margin-top:14px"><span>Pending E-Tickets</span><span style="font-size:0.72rem;color:var(--danger)">' + tk.length + '</span></div>' +
      (tk.length ? tk.map(function (t) {
        var age = t.date ? Math.max(0, Math.round((td - parseYmd(String(t.date).slice(0, 10))) / 864e5)) : '';
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pending">' + esc(t.id) + '</span><span style="font-size:.72rem;color:' + (t.status === 'hold' ? '#fbbf24' : '#f87171') + '">' + (t.status === 'hold' ? 'On hold' : 'Open') + (age !== '' && !isNaN(age) ? ' · ' + age + ' day' + (age === 1 ? '' : 's') : '') + '</span></div>' +
          '<div class="op-item-title">' + esc(t.title) + '</div><div class="op-item-desc">' + esc(t.loc || '') + (t.priority ? ' · ' + esc(t.priority) : '') + '</div>' +
          '<div class="op-item-foot"><span><i class="fa-solid fa-user-clock"></i> ' + esc(t.tech || '—') + '</span><button class="btn-gold-outline" onclick="openModule(\'screen-tickets\')">View</button></div></div>';
      }).join('') : '<div class="ghq-note">No pending E-Tickets.</div>'); n += tk.length;
    var am = (typeof amcPPMSchedules !== 'undefined' ? amcPPMSchedules : []).filter(function (a) {
      if (!(a.status === 'overdue' || a.daysRemaining < 0)) return false;
      var cm = { Electrical: 'elec', Elevator: 'elec', HVAC: 'hvac', Water: 'plumb' }, cls = a.cat ? cm[a.cat] : ['hvac', 'plumb', 'elec'].filter(function (o) { return AMC_KW[o].test((a.equip || '') + ' ' + (a.tag || '') + ' ' + (a.vendor || '')); })[0];
      return cls === k;
    });
    h += '<div class="section-title" style="margin-top:14px"><span>Pending AMC PPM</span><span style="font-size:0.72rem;color:var(--danger)">' + am.length + '</span></div>' +
      (am.length ? am.map(function (a) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(a.freq || 'AMC') + ' PPM</span><span style="font-size:.72rem;color:#f87171">Overdue' + (a.daysRemaining < 0 ? ' ' + (-a.daysRemaining) + ' day' + (a.daysRemaining === -1 ? '' : 's') : '') + ' · ' + esc(a.nextPPM || '') + '</span></div>' +
          '<div class="op-item-title">' + esc(a.equip) + (a.tag ? ' <span style="color:var(--cyan);font-size:.72rem">[' + esc(a.tag) + ']</span>' : '') + '</div><div class="op-item-desc">Last PPM: ' + esc(a.lastPPM || '—') + '</div>' +
          '<div class="op-item-foot"><span><i class="fa-solid fa-handshake"></i> ' + esc(a.vendor || '') + '</span><button class="btn-gold-outline" onclick="openModule(\'screen-amc\')">Open AMC</button></div></div>';
      }).join('') : '<div class="ghq-note">No pending AMC PPM.</div>'); n += am.length;
    el.innerHTML = '<div class="section-title"><span>Pending Work · ' + OPS[k].name + '</span><span style="font-size:0.72rem;color:var(--danger)">' + n + ' pending</span></div>' + h;
  }
  /* ---- one "Daily Work" screen for every department: 1. PM Schedule · 2. Major Work · 3. Pending Work (date-wise) ---- */
  var opsTab = 'pm', opsDate = '', opsDept = 'all';
  var PM_CATS = ['elec', 'hvac', 'plumb'];
  function deptKeyOfName(n) { n = String(n || '').toLowerCase(); var r = Object.keys(OPS).filter(function (k) { return OPS[k].name.toLowerCase() === n; })[0]; return r || 'other'; }
  function amcDept(a) {
    var cm = { Electrical: 'elec', Elevator: 'vt', HVAC: 'hvac', Water: 'plumb' };
    return a.cat && cm[a.cat] ? cm[a.cat] : (['hvac', 'plumb', 'elec'].filter(function (o) { return AMC_KW[o].test((a.equip || '') + ' ' + (a.tag || '') + ' ' + (a.vendor || '')); })[0] || 'other');
  }
  function tkTime(t) { var d = new Date(String(t.date || '').replace(',', '')); return isNaN(d) ? null : d; }
  function injectOps() {
    var menu = document.querySelector('.sidebar-menu'); if (!menu) return;
    ['screen-electrical', 'screen-hvac', 'screen-plumbing'].forEach(function (id) { var el = menu.querySelector('.menu-item[onclick*="' + id + '"]'); if (el) el.remove(); });
    if (!$('menu-ops')) {
      var dg = menu.querySelector('.menu-item[onclick*="screen-dg"]'), html = '<div class="menu-item" id="menu-ops" onclick="openModule(\'screen-ops\')"><i class="fa-solid fa-screwdriver-wrench"></i> <span>PM · Major · Pending Work</span></div>';
      if (dg) dg.insertAdjacentHTML('beforebegin', html); else menu.insertAdjacentHTML('afterbegin', html);
    }
    if (!$('screen-ops')) {
      var anchor = $('screen-plumbing') || $('screen-hvac') || $('screen-dg'); if (!anchor) return;
      anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-ops"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2><i class="fa-solid fa-screwdriver-wrench"></i> Daily Work</h2><p>PM · Major Work · Pending Work</p></div></div><div id="ops-body" style="padding:0 0 80px"></div></section>');
    }
  }
  function opsSet(what, v) { if (what === 'tab') opsTab = v; else if (what === 'date') opsDate = v || ''; else if (what === 'dept') opsDept = v; renderOps(); }
  function deptOk(k) { return opsDept === 'all' || opsDept === k; }
  function opsPmTab(D) {
    var dD = parseYmd(D), out = [], by = {};
    ppmRows.forEach(function (e, i) {
      if (!deptOk(e.cat)) return;
      var c = null;
      if (doneDates(e).indexOf(D) >= 0) c = ppmCard(i, e, 'done', dD);
      else if (ymdOf(nextDue(e)) === D) c = ppmCard(i, e, ppmEval(e).wait ? 'wait' : 'due', dD);
      if (c) (by[e.cat] = by[e.cat] || []).push(c);
    });
    var n = 0, h = ''; PM_CATS.forEach(function (k) { if (by[k]) { n += by[k].length; h += '<div class="sub-section-header" style="margin-top:8px">' + OPS[k].name + ' · ' + by[k].length + '</div>' + by[k].join(''); } });
    var note = opsDept !== 'all' && PM_CATS.indexOf(opsDept) < 0 ? '<div class="ghq-note">PM schedule is kept for Electrical, HVAC and Plumbing only.</div>' : '';
    return '<div class="section-title"><span>PM Schedule · ' + esc(fmtDate(D, '')) + '</span><span style="font-size:0.72rem; color:var(--cyan)">' + n + '</span></div>' + note + (n ? h : '<div class="ghq-note">No PM scheduled on this date.</div>');
  }
  function opsMajorTab(D) {
    var L = majorList.filter(function (w) { return deptOk(deptKeyOfName(w.dept)); }), open = L.filter(function (w) { return w.status === 'open'; }).reverse(), done = L.filter(function (w) { return w.status === 'done'; }).reverse().slice(0, 20);
    var k = opsDept === 'all' ? 'elec' : opsDept;
    return '<div class="section-title"><span>Major Work' + (opsDept === 'all' ? '' : ' · ' + OPS[opsDept].name) + '</span><span style="font-size:0.72rem; color:var(--gold-primary)">' + open.length + ' in progress</span></div>' +
      '<div style="display:flex;gap:8px;margin-bottom:10px">' + (canHold() ? '<button class="btn-gold-solid" style="flex:1" onclick="GHQ.mwForm(\'' + k + '\')"><i class="fa-solid fa-plus"></i> New major work</button>' : '') +
      (canDownload() && L.length ? '<button class="btn-gold-outline" onclick="GHQ.mwExcelAll(\'' + k + '\')">All (Excel)</button>' : '') + '</div>' +
      (open.length ? open.map(function (w) { return mwCard(k, w); }).join('') : '<div class="ghq-note">No major work in progress.</div>') +
      (done.length ? '<div class="section-title" style="margin-top:14px"><span>Completed</span><span style="font-size:0.72rem;color:var(--cyan)">last ' + done.length + '</span></div>' + done.map(function (w) { return mwCard(k, w); }).join('') : '');
  }
  function opsPendingTab(D) {
    var dD = parseYmd(D), h = '', n = 0, end = new Date(dD.getFullYear(), dD.getMonth(), dD.getDate(), 23, 59, 59);
    var ppm = []; ppmRows.forEach(function (e, i) { if (deptOk(e.cat) && !ppmEval(e).wait) { var d = nextDue(e); if (d <= dD) ppm.push({ i: i, e: e, d: d }); } });
    ppm.sort(function (a, b) { return a.d - b.d; });
    h += '<div class="section-title"><span>Pending PM</span><span style="font-size:0.72rem;color:var(--danger)">' + ppm.length + '</span></div>' + (ppm.length ? ppm.map(function (x) { return ppmCard(x.i, x.e, 'due', x.d); }).join('') : '<div class="ghq-note">No pending PM.</div>'); n += ppm.length;
    var mw = majorList.filter(function (w) { return w.status === 'open' && deptOk(deptKeyOfName(w.dept)) && (!w.date || w.date <= D); });
    h += '<div class="section-title" style="margin-top:14px"><span>Major Work in progress</span><span style="font-size:0.72rem;color:var(--danger)">' + mw.length + '</span></div>' + (mw.length ? mw.map(function (w) { return mwCard(deptKeyOfName(w.dept), w); }).join('') : '<div class="ghq-note">No major work in progress.</div>'); n += mw.length;
    var tk = ticketDatabase.filter(function (t) { var tt = tkTime(t); return t.status !== 'closed' && deptOk(deptKeyOfName(t.dept)) && (!tt || tt <= end); });
    h += '<div class="section-title" style="margin-top:14px"><span>Pending E-Tickets</span><span style="font-size:0.72rem;color:var(--danger)">' + tk.length + '</span></div>' +
      (tk.length ? tk.map(function (t) {
        var tt = tkTime(t), age = tt ? Math.max(0, Math.round((dD - new Date(tt.getFullYear(), tt.getMonth(), tt.getDate())) / 864e5)) : '';
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pending">' + esc(t.id) + '</span><span style="font-size:.72rem;color:' + (t.status === 'hold' ? '#fbbf24' : '#f87171') + '">' + (t.status === 'hold' ? 'On hold' : 'Open') + (age !== '' ? ' · ' + age + ' day' + (age === 1 ? '' : 's') : '') + '</span></div>' +
          '<div class="op-item-title">' + esc(t.title) + '</div><div class="op-item-desc">' + esc(t.dept || '') + ' · ' + esc(t.loc || '') + (t.priority ? ' · ' + esc(t.priority) : '') + '</div>' +
          '<div class="op-item-foot"><span><i class="fa-solid fa-user-clock"></i> ' + esc(t.tech || '—') + '</span><button class="btn-gold-outline" onclick="openModule(\'screen-tickets\')">View</button></div></div>';
      }).join('') : '<div class="ghq-note">No pending E-Tickets.</div>'); n += tk.length;
    var am = (typeof amcPPMSchedules !== 'undefined' ? amcPPMSchedules : []).filter(function (a) { return (a.status === 'overdue' || a.daysRemaining < 0) && deptOk(amcDept(a)); });
    h += '<div class="section-title" style="margin-top:14px"><span>Pending AMC PPM</span><span style="font-size:0.72rem;color:var(--danger)">' + am.length + '</span></div>' +
      (am.length ? am.map(function (a) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(a.freq || 'AMC') + ' PPM</span><span style="font-size:.72rem;color:#f87171">Overdue' + (a.daysRemaining < 0 ? ' ' + (-a.daysRemaining) + ' day' + (a.daysRemaining === -1 ? '' : 's') : '') + ' · ' + esc(a.nextPPM || '') + '</span></div>' +
          '<div class="op-item-title">' + esc(a.equip) + (a.tag ? ' <span style="color:var(--cyan);font-size:.72rem">[' + esc(a.tag) + ']</span>' : '') + '</div><div class="op-item-desc">Last PPM: ' + esc(a.lastPPM || '—') + '</div>' +
          '<div class="op-item-foot"><span><i class="fa-solid fa-handshake"></i> ' + esc(a.vendor || '') + '</span><button class="btn-gold-outline" onclick="openModule(\'screen-amc\')">Open AMC</button></div></div>';
      }).join('') : '<div class="ghq-note">No pending AMC PPM.</div>'); n += am.length;
    return '<div class="section-title"><span>Pending Work · till ' + esc(fmtDate(D, '')) + '</span><span style="font-size:0.72rem;color:var(--danger)">' + n + ' pending</span></div>' + h;
  }
  function renderOps() {
    var el = $('ops-body'); if (!el) return;
    var td = ymdOf(new Date()), D = opsDate || td, tabs = [['pm', '1. PM Schedule', 'fa-calendar-check'], ['major', '2. Major Work', 'fa-screwdriver-wrench'], ['pend', '3. Pending Work', 'fa-clock-rotate-left']];
    var h = '<div class="cat-tabs">' + tabs.map(function (t) { return '<button class="cat-tab-btn' + (t[0] === opsTab ? ' active' : '') + '" onclick="GHQ.opsSet(\'tab\',\'' + t[0] + '\')"><i class="fa-solid ' + t[2] + '"></i> ' + t[1] + '</button>'; }).join('') + '</div>' +
      '<div style="display:flex;gap:8px;margin:8px 0">' +
      '<select class="cal-select" style="flex:1" onchange="GHQ.opsSet(\'dept\',this.value)"><option value="all">All departments</option>' + Object.keys(OPS).map(function (k) { return '<option value="' + k + '"' + (k === opsDept ? ' selected' : '') + '>' + OPS[k].name + '</option>'; }).join('') + '</select>' +
      (opsTab === 'major' ? '' : '<input class="ghq-input" type="date" style="flex:1;margin:0" value="' + esc(D) + '" onchange="GHQ.opsSet(\'date\',this.value)">') + '</div>';
    try { h += opsTab === 'pm' ? opsPmTab(D) : opsTab === 'major' ? opsMajorTab(D) : opsPendingTab(D); } catch (e) { h += '<div class="ghq-note">Could not draw this tab: ' + esc(e.message) + '</div>'; }
    el.innerHTML = h;
  }
  function refreshUI() {
    try { renderGhqCards(); } catch (e) {}
    try { renderOps(); } catch (e) {}
    try { renderDlog(); } catch (e) {}
    try { renderTickets(); } catch (e) {}
    try { renderAMCDashboard(); renderAMCMaster(); renderPPMSchedules(); } catch (e) {}
    try { calculateElecConsumption(); calculateWaterConsumption(); calculateBtuConsumption(); } catch (e) {}
    try { paintReadProgress(); paintReadDone(); } catch (e) {}
    var es = $('screen-entries'); if (es && es.classList.contains('active')) renderEntries();
    var ps = $('screen-ppm'); if (ps && ps.classList.contains('active')) { try { renderPPM(); } catch (e) {} }
    var rps = $('screen-reports'); if (rps && rps.classList.contains('active') && !repCtx) { try { renderRep(); } catch (e) {} }
    var dd = $('screen-dg'); if (dd && dd.classList.contains('active')) { try { renderDG(); } catch (e) {} }
    var rr = $('screen-roster'); if (rr && rr.classList.contains('active')) { try { renderRoster(); } catch (e) {} }
  }

  /* keep hold-day counters live + show "opening reading" label */
  (function wrapOriginals() {
    var rt = window.renderTickets;
    window.renderTickets = function () {
      ticketDatabase.forEach(function (t) { if (t._live && t.status === 'hold') t.holdDays = holdDaysFrom(t.holdStartDate); });
      return rt.apply(this, arguments);
    };
    [['elec', 'Elec', elecData], ['water', 'Water', waterData], ['btu', 'Btu', btuData]].forEach(function (k) {
      var name = 'calculate' + k[1] + 'Consumption', orig = window[name];
      window[name] = function () {
        orig.apply(this, arguments);
        try {
          var panel = $(k[0] + '-panel-select').value, idx = parseInt($(k[0] + '-feeder-select').value) || 0;
          var f = k[2][panel] && k[2][panel][idx];
          if (f && f._first) $(k[0] + '-today-val').innerHTML = '— <small>opening reading</small>';
        } catch (e) {}
      };
    });
    var om = window.openModule;
    window.openModule = function (id, tab) {
      if (id === 'screen-users' && !(session && session.role === 'admin')) { toast('Only Admin can manage users and PINs'); return; }
      if (id === 'screen-backup' && !isAdm()) { toast('Admin only'); return; }
      if (id === 'screen-pr' && !prAllowed()) { toast('Not available for your role'); return; }
      var oldOps = { 'screen-electrical': 'elec', 'screen-hvac': 'hvac', 'screen-plumbing': 'plumb' };
      if (oldOps[id]) { opsDept = oldOps[id]; opsTab = /major/.test(tab || '') ? 'major' : /pend/.test(tab || '') ? 'pend' : 'pm'; id = 'screen-ops'; tab = undefined; }
      if (id === 'screen-ops') { try { injectOps(); } catch (e) {} }
      om(id, tab);
      var sub = $('top-bar-sub'), titles = { 'screen-entries': 'My Entries', 'screen-fsld': 'Floor SLD', 'screen-dlog': 'Daily Log', 'screen-ptw': 'Permit to Work & LOTO', 'screen-bd': 'Breakdowns', 'screen-pr': 'Pre PR & PO', 'screen-sp': 'Spares & Consumables', 'screen-mis': 'MIS & Consumption', 'screen-dg': 'DG & Fuel · Load Trial', 'screen-assets': 'Asset Master & QR', 'screen-reports': 'O&M Reports', 'screen-users': 'Admin · Users', 'screen-backup': 'Admin · Backup & Restore' };
      if (titles[id] && sub) sub.textContent = titles[id];
      if (id === 'screen-amc') { try { injectAmc(); } catch (e) {} pullAmcPpm(); }
      if (id === 'screen-sp') { renderSp(); spBusy = true; spPull().then(function () { spBusy = false; renderSp(); }); }
      if (id === 'screen-mis') { renderMis(); Promise.all([bdPull(), ptwPull(), spPull(), Promise.resolve().then(function () { return LOCAL ? 0 : pullAll(); }).catch(function () {})]).then(renderMis, renderMis); }
      if (id === 'screen-pr') { renderPr(); prBusy = true; prPull().then(function () { prBusy = false; renderPr(); }); }
      if (id === 'screen-apr') { renderApr(); aprPull().then(renderApr); }
      if (id === 'screen-rc') { renderRc(); rcPull().then(renderRc); }
      if (id === 'screen-fsld') { try { var sv = LS.get('ghq_fsel', null); if (sv && sv.length === 2) { fsDisc = sv[0]; fsFloor = sv[1]; } } catch (e) { } renderFs(); Promise.all([pullAssets(), fsPull()]).then(renderFs); }
      if (id === 'screen-ho') { renderHo(); hoPull(); }
      if (id === 'screen-bd') { renderBd(); bdBusy = true; bdPull().then(function () { bdBusy = false; renderBd(); }); }
      if (id === 'screen-ptw') { renderPtw(); ptwBusy = true; ptwPull().then(function () { ptwBusy = false; renderPtw(); }); }
      if (id === 'screen-dlog') { renderDlog(); pullDtpl(); pullChecklists().then(renderDlog); }
      if (id === 'screen-ppm') renderPPM();
      if (id === 'screen-ops') { if (sub) sub.textContent = 'Daily Work'; try { renderOps(); } catch (e) {} }
      if (id === 'screen-roster') { roInit = false; renderRoster(); }
      if (id === 'screen-dg') { renderDG(); pullDg(); }
      if (id === 'screen-assets') { astCat = null; astQ = ''; renderAssets(); pullAssets(); }
      if (id === 'screen-reports') { renderRep(); pullRep(); }
      if (id === 'screen-entries') renderEntries();
      if (id === 'screen-users') renderUsers();
      if (id === 'screen-backup') renderBackup();
    };
    var tma = window.toggleModalAction;
    window.toggleModalAction = function (a) {
      if (a === 'hold' && !canHold()) { toast('Only Supervisor / Engineer / Admin can put a ticket on hold'); return; }
      return tma.apply(this, arguments);
    };
    var otm = window.openTicketModal;
    window.openTicketModal = function (id) {
      otm.apply(this, arguments);
      var hb = $('tab-btn-hold-action'); if (hb) hb.style.display = canHold() ? '' : 'none';
      var t = findTicket(id), box = $('ghq-t-photo-view');
      if (!box || !t) return;
      var h = '';
      if (t.photo) h += '<div class="t-desc-lbl">Photo (raised)</div><a href="' + esc(t.photo) + '" target="_blank"><img class="ghq-hold-photo" src="' + esc(t.photo) + '"></a>';
      if (t.closePhoto) h += '<div class="t-desc-lbl" style="margin-top:6px">Photo (closed)</div><a href="' + esc(t.closePhoto) + '" target="_blank"><img class="ghq-hold-photo" src="' + esc(t.closePhoto) + '"></a>';
      if (t.by) h += '<div class="ghq-note" style="margin-top:6px">Raised by ' + esc(t.by) + (t.closedBy ? ' · Closed by ' + esc(t.closedBy) : '') + '</div>';
      box.innerHTML = h;
    };
  })();

  /* ---------- API / sync ---------- */
  function api(action, extra, cred) {
    var c = cred || session || {};
    var body = Object.assign({ action: action, name: c.name, pin: c.pin }, extra || {});
    return fetch(API, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) })
      .then(function (r) { return r.text(); })
      .then(function (t) { var j; try { j = JSON.parse(t); } catch (e) { throw new Error('BAD_REPLY'); }
        if (j && j.error === 'shift' && session && !cred && action !== 'login') forceLogout(j.msg || 'Your shift is over. You are logged out.');   // shift ended while app was open
        return j; });
  }
  function mine() { return queue.filter(function (e) { return !session || e.user === session.name; }); }

  function updatePill() {
    var p = $('ghq-pill'); if (!p) return;
    var n = queue.length;
    if (LOCAL) { p.className = 'ghq-pill wait'; p.innerHTML = '<i class="fa-solid fa-flask"></i> Local test'; return; }
    if (syncing) { p.className = 'ghq-pill wait'; p.innerHTML = '<i class="fa-solid fa-rotate"></i> Syncing…'; return; }
    if (!navigator.onLine || lastErr) { p.className = 'ghq-pill off'; p.innerHTML = '<i class="fa-solid fa-cloud-arrow-up"></i> Offline' + (n ? ' (' + n + ')' : ''); return; }
    if (n) { p.className = 'ghq-pill wait'; p.innerHTML = '<i class="fa-solid fa-clock"></i> ' + n + ' pending'; return; }
    p.className = 'ghq-pill ok'; p.innerHTML = '<i class="fa-solid fa-circle-check"></i> Synced';
  }

  function sync() {
    if (LOCAL || !session || syncing || !navigator.onLine) { updatePill(); return Promise.resolve(); }
    syncing = true; updatePill();
    return pushAll().then(pullFeeders).then(pullPpm).then(pullShifts).then(pullChecklists).then(pullDtpl).then(pullAmcPpm).then(pullContracts).then(pullTickets).then(bdPull).then(spPull).then(pullDg).then(pullRep).then(pullAssets).then(pullReports).then(pullAll).then(function () { lastErr = ''; lastSyncAt = Date.now(); })
      .catch(function (e) { lastErr = String(e && e.message || e); })
      .then(function () { syncing = false; updatePill(); });
  }
  function pushAll() {
    var batch = mine().slice(0, 3);
    if (!batch.length) return Promise.resolve();
    return api('push', { events: batch }).then(function (r) {
      if (!r.ok) { if (r.error === 'auth') { forceLogout('Your PIN was changed or your user was removed. Please login again.'); } throw new Error(r.error || 'push failed'); }
      var acc = {}; (r.accepted || []).forEach(function (id) { acc[id] = 1; });
      var rejected = batch.filter(function (e) { return !acc[e.id]; });
      var rr = (r.refused || []).filter(function (x) { return /^roster/.test(x.type); });
      if (rr.length) { alert('Roster was NOT saved on the server (your role: ' + (r.role || session.role) + '). Only Admin / RIL can upload the roster. If you are RIL or Admin, the Apps Script Code.gs is old - deploy the latest Code.gs as a New version, then upload the roster again.'); }
      if (rejected.length) toast(rejected.length + ' entries not allowed for your role (AMC: Admin/Supervisor · Ticket hold: Admin/Supervisor/Engineer)');
      batch.forEach(function (e) { if ((r.accepted || []).indexOf(e.id) >= 0 && !seen[e.id]) { events.push(e); seen[e.id] = 1; } });   // keep accepted entries visible even if the next pull step fails
      LS.set('ghq_events', events);
      var done = batch.map(function (e) { return e.id; });
      queue = queue.filter(function (e) { return done.indexOf(e.id) < 0; });
      return Promise.all(done.map(qDel)).then(function () { return mine().length ? pushAll() : null; });
    });
  }
  var feedersInfo = { n: null, at: null, err: '' }, lastSyncAt = null;
  function pullFeeders() {
    return api('feeders').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.feeders)) { feedersInfo.err = (r && r.error) || 'no reply'; return; }   // older backend without 'feeders' -> keep what we have
      feedersInfo = { n: r.feeders.length, at: Date.now(), err: '' };
      LS.set('ghq_feeders', r.feeders);
      feederRows = r.feeders.length ? r.feeders : null;
    });
  }

  /* ---------- e-Tickets follow the Tickets sheet: rows deleted / added / edited there change the app ---------- */
  var sheetTickets = LS.get('ghq_tk_sheet', null);
  function tkDate(at) { var d = new Date(String(at || '').replace(' ', 'T')); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  function syncTicketsFromSheet() {
    if (LOCAL || !Array.isArray(sheetTickets)) return;
    var pend = {}, rec = {};
    queue.forEach(function (e) { var d = e.d || {}; if (e.type === 'ticket.create' && d.ticket) pend[d.ticket.id] = 1; else if (/^ticket\./.test(e.type)) pend[d.id] = 1; });
    sheetTickets.forEach(function (r) { rec[r.id] = r; });
    for (var i = ticketDatabase.length - 1; i >= 0; i--) if (!rec[ticketDatabase[i].id] && !pend[ticketDatabase[i].id]) ticketDatabase.splice(i, 1);
    sheetTickets.forEach(function (r) {
      if (pend[r.id]) return;
      var t = findTicket(r.id);
      if (!t) { t = { id: r.id, title: r.title, dept: r.dept, tag: r.tag, loc: r.loc, priority: r.priority, date: tkDate(r.at), tech: r.tech, desc: r.desc, by: r.by, holdDays: 0 }; ticketDatabase.push(t); }
      if (r.status === 'closed') { t.status = 'closed'; if (!t.resolutionNotes) t.resolutionNotes = r.notes || 'Resolved and closed.'; if (!t.closedBy) t.closedBy = r.cby; }
      else if (r.status === 'hold') { t.status = 'hold'; t.holdUntilDate = r.until || t.holdUntilDate; t.holdReason = r.reason || t.holdReason; t.holdStartDate = t.holdStartDate || String(r.hat || '').slice(0, 10); t._live = true; t.holdDays = holdDaysFrom(t.holdStartDate); }
      else { t.status = 'open'; t.holdStartDate = t.holdUntilDate = t.holdReason = null; t.holdDays = 0; }
    });
  }
  function pullTickets() {
    if (LOCAL || !session || !navigator.onLine) return Promise.resolve();
    return api('ticket_list', {}).then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.list)) return;
      var sig = JSON.stringify(r.list), old = JSON.stringify(sheetTickets); sheetTickets = r.list; LS.set('ghq_tk_sheet', r.list);
      if (sig !== old) rebuild();
    }).catch(function () {});
  }
  function pullAll() {
    return api('pull', { since: lastSeq }).then(function (r) {
      if (!r.ok) { if (r.error === 'auth') forceLogout('Please login again.'); throw new Error(r.error || 'pull failed'); }
      if (typeof r.last === 'number' && r.last < lastSeq) { events = []; seen = {}; lastSeq = 0; LS.set('ghq_events', events); LS.set('ghq_seq', 0); return pullAll(); }   // server log is shorter than this phone's copy (rows were deleted) - start again from the beginning
      if (r.epoch !== undefined && String(r.epoch) !== String(LS.get('ghq_epoch', '')) && LS.get('ghq_epoch', null) !== null) { LS.set('ghq_epoch', String(r.epoch)); events = []; seen = {}; lastSeq = 0; LS.set('ghq_events', events); LS.set('ghq_seq', 0); return pullAll(); }   // server data was cleaned up - load again
      if (r.epoch !== undefined && LS.get('ghq_epoch', null) === null) LS.set('ghq_epoch', String(r.epoch));
      (r.events || []).forEach(function (e) {
        if (!seen[e.id] && inRange(e)) { events.push(e); seen[e.id] = 1; }
        if (e.seq > lastSeq) lastSeq = e.seq;
      });
      LS.set('ghq_events', events); LS.set('ghq_seq', lastSeq);
      rebuild();
      if (r.more) return pullAll();
    });
  }

  function commit(type, d) {
    var ev = { id: uid(), ts: new Date().toISOString(), user: session.name, type: type, d: d };
    queue.push(ev);
    return qPut(ev).then(function () { rebuild(); updatePill(); sync(); return ev; });
  }

  /* ---------- photos ---------- */
  var photoData = {};
  function compress(file) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () {
        var im = new Image();
        im.onload = function () {
          var s = Math.min(1, 1280 / Math.max(im.width, im.height));
          var c = document.createElement('canvas'); c.width = Math.round(im.width * s); c.height = Math.round(im.height * s);
          c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
          res(c.toDataURL('image/jpeg', 0.72));
        };
        im.onerror = rej; im.src = fr.result;
      };
      fr.onerror = rej; fr.readAsDataURL(file);
    });
  }
  function photoField(id) {
    var w = document.createElement('div'); w.className = 'ghq-photo-box';
    w.innerHTML = '<label class="ghq-lbl"><i class="fa-solid fa-camera"></i> Photo (optional)</label>' +
      '<input type="file" accept="image/*" id="' + id + '"><img id="' + id + '-prev" style="display:none">';
    w.querySelector('input').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0], img = $(id + '-prev');
      if (!f) { photoData[id] = null; img.style.display = 'none'; return; }
      compress(f).then(function (u) { photoData[id] = u; img.src = u; img.style.display = 'block'; })
        .catch(function () { photoData[id] = null; toast('Could not read the photo'); });
    });
    return w;
  }
  function takePhoto(id) {
    var u = photoData[id] || null; photoData[id] = null;
    var i = $(id), p = $(id + '-prev'); if (i) i.value = ''; if (p) p.style.display = 'none';
    return u;
  }
  function injectPhotoFields() {
    var nd = $('new-t-desc'); if (nd) nd.parentNode.appendChild(photoField('ph-new-ticket'));
    var rn = $('modal-resolution-notes'); if (rn) rn.parentNode.appendChild(photoField('ph-close-ticket'));
    var td = $('modal-t-desc');
    if (td) { var b = document.createElement('div'); b.id = 'ghq-t-photo-view'; td.parentNode.appendChild(b); }
  }

  /* ---------- file saving: Android app -> phone's Downloads/GHQ-OM (native FileSaver); browser -> normal download ---------- */
  function toB64(bytes) {
    var b64 = '';
    for (var i = 0; i < bytes.length; i += 0x8000) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(b64);
  }
  function nativeSave(name, mime, b64) {
    var cap = window.Capacitor; if (!(cap && cap.isNativePlatform && cap.isNativePlatform())) return Promise.reject(new Error('not native'));
    var o = { name: name, mime: mime, data: b64 }, P = cap.Plugins && cap.Plugins.FileSaver;
    if (P && P.save) return P.save(o);
    if (cap.nativePromise) return cap.nativePromise('FileSaver', 'save', o);
    return Promise.reject(new Error('no FileSaver'));
  }
  function shareFallback(name, b64) {                // old route if the native saver is unavailable
    var cap = window.Capacitor, P = cap && cap.Plugins;
    if (!(P && P.Filesystem && P.Share)) { toast('Could not save the file'); return Promise.resolve(); }
    return P.Filesystem.writeFile({ path: name, data: b64, directory: 'CACHE' })
      .then(function (r) { return P.Share.share({ title: name, url: r.uri, dialogTitle: 'Save / open ' + name }); })
      .catch(function (e) { toast('Save failed: ' + (e && e.message || e)); });
  }
  function saveBytes(name, mime, bytes) {
    var cap = window.Capacitor, native = cap && cap.isNativePlatform && cap.isNativePlatform();
    if (native) {
      var b64 = toB64(bytes);
      return nativeSave(name, mime, b64).then(function () { toast('✔ Saved in Downloads/GHQ-OM: ' + name); }).catch(function () { return shareFallback(name, b64); });
    }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: mime })); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    toast('✔ Downloaded ' + name);
    return Promise.resolve();
  }
  function saveFile(name, mime, text) {
    return saveBytes(name, mime, new TextEncoder().encode(text));
  }
  var XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  function csv(rows) {
    return '﻿' + rows.map(function (r) {
      return r.map(function (v) { v = (v == null ? '' : String(v)); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',');
    }).join('\r\n');
  }
  function stamp() { return new Date().toISOString().slice(0, 10); }

  /* ---------- replaced actions (were demo alerts) ---------- */
  var READ = {
    elec: { data: elecData, p: 'elec-panel-select', f: 'elec-feeder-select', i: 'elec-current-reading', unit: 'kWh', calc: 'calculateElecConsumption', label: 'Electrical' },
    water: { data: waterData, p: 'water-panel-select', f: 'water-feeder-select', i: 'water-current-reading', unit: 'kL', calc: 'calculateWaterConsumption', label: 'Water' },
    btu: { data: btuData, p: 'btu-panel-select', f: 'btu-feeder-select', i: 'btu-current-reading', unit: 'MWH', calc: 'calculateBtuConsumption', label: 'BTU' }
  };
  /* Readings: how many feeders there are and how many are already entered today (per Electrical / Water / BTU) */
  function paintReadProgress() {
    var today = dayKey(Date.now());
    ['elec', 'water', 'btu'].forEach(function (k) {
      var panel = $('tab-read-' + k); if (!panel) return;
      var box = $('rd-prog-' + k);
      if (!box) { box = document.createElement('div'); box.id = 'rd-prog-' + k; panel.insertBefore(box, panel.firstChild); }
      var data = READ[k].data, total = 0, done = 0, left = [];
      Object.keys(data).forEach(function (pn) { (data[pn] || []).forEach(function (f) { total++; if (f.lastAt && dayKey(f.lastAt) === today) done++; else left.push(pn + ' › ' + f.name); }); });
      var pct = total ? Math.round(done * 100 / total) : 0, col = done >= total && total ? '#34d399' : 'var(--gold-light)';
      box.innerHTML = '<div class="sub-section-box" style="padding:10px 12px;margin-bottom:8px"><div style="display:flex;justify-content:space-between;align-items:center;font-weight:800;font-size:.85rem"><span>' + READ[k].label + ' · Today</span><span style="color:' + col + '">Total ' + total + ' · Entry ' + done + ' · Left ' + (total - done) + '</span></div>' +
        '<div style="height:6px;border-radius:4px;background:#1e2740;margin-top:6px;overflow:hidden"><div style="height:100%;width:' + pct + '%;background:' + col + '"></div></div>' +
        (left.length ? '<details style="margin-top:6px"><summary style="font-size:.72rem;color:var(--text-muted);cursor:pointer">Show pending (' + left.length + ')</summary><div class="ghq-note" style="margin-top:4px">' + left.map(esc).join('<br>') + '</div></details>' : '<div class="ghq-note" style="margin-top:4px;color:#34d399">All readings entered ✔</div>') + '</div>';
    });
  }
  function usualCons(kind, panel, name) {            // median of the last 7 positive consumptions of this meter
    var list = [];
    allEvents().forEach(function (e) { if (e.type === 'reading' && e.d && e.d.kind === kind && e.d.panel === panel && e.d.feeder === name && !/reset/i.test(e.d.note || '') && Number(e.d.consumption) > 0) list.push(Number(e.d.consumption)); });
    list = list.slice(-7); if (!list.length) return null;
    var q = list.slice().sort(function (a, b) { return a - b; }), m = q.length % 2 ? q[(q.length - 1) / 2] : (q[q.length / 2 - 1] + q[q.length / 2]) / 2;
    return { m: m, n: list.length };
  }
  /* Readings: a feeder already read today is marked with a tick in the list and its value stays visible in light colour under the input */
  var rdHooked = {};
  function prevOf(k, panel, name) {                    // last reading of this meter before today (value + day)
    var today = dayKey(Date.now()), r = null;
    allEvents().forEach(function (e) { if (e.type === 'reading' && e.d && e.d.kind === k && e.d.panel === panel && e.d.feeder === name && dayKey(e.ts) < today) r = { v: e.d.value, day: dayKey(e.ts) }; });
    return r;
  }
  function paintReadDone() {
    var today = dayKey(Date.now()), last = {};
    allEvents().forEach(function (e) { if (e.type === 'reading' && e.d && dayKey(e.ts) === today) last[e.d.kind + '|' + e.d.panel + '|' + e.d.feeder] = e; });
    ['elec', 'water', 'btu'].forEach(function (k) {
      var c = READ[k], ps = $(c.p), fs = $(c.f), inp = $(c.i); if (!ps || !fs || !inp) return;
      if (!rdHooked[k]) { rdHooked[k] = 1; [ps, fs].forEach(function (el) { el.addEventListener('change', function () { setTimeout(paintReadDone, 30); }); }); }
      var data = c.data[ps.value] || [];
      Array.prototype.forEach.call(fs.options, function (o, i) {
        var f = data[parseInt(o.value)] || data[i], done = f && last[k + '|' + ps.value + '|' + f.name];
        var base = o.textContent.replace(/^✔ /, ''); o.textContent = (done ? '✔ ' : '') + base;
      });
      var f = data[parseInt(fs.value) || 0], ev = f && last[k + '|' + ps.value + '|' + f.name], note = $('rd-done-' + k);
      /* previous (before today) reading shown above the input - read only */
      var pv = f && prevOf(k, ps.value, f.name), pb = $('rd-prev-' + k);
      if (!pb) { pb = document.createElement('div'); pb.id = 'rd-prev-' + k; var lb = inp.previousElementSibling; inp.parentNode.insertBefore(pb, lb && lb.tagName === 'LABEL' ? lb : inp); }
      pb.innerHTML = f ? '<div style="margin-bottom:8px;padding:8px 10px;border-radius:8px;background:rgba(148,163,184,.12);border:1px solid rgba(148,163,184,.3);font-size:.82rem"><span style="color:var(--text-muted)">Previous reading' + (pv && pv.day ? ' (' + esc(fmtDate(pv.day, pv.day)) + ')' : '') + '</span><div style="font-weight:800;font-size:1.05rem;color:#cbd5e1">' + esc(pv ? pv.v : '—') + ' <small style="font-weight:400">' + esc(c.unit) + '</small></div></div>' : '';
      /* only today's consumption is shown (no yesterday box) */
      var te = $(k + '-today-val'), yb = $(k + '-yesterday-val'); if (yb && yb.parentNode) yb.parentNode.style.display = 'none';
      if (te) { var typed = (inp.value || '').trim() !== ''; if (!typed) te.innerHTML = (ev ? esc(String(ev.d.consumption)) : '—') + ' <small>' + esc(c.unit) + '</small>'; }
      if (!inp._ghqIn) { inp._ghqIn = 1; inp.addEventListener('input', function () { setTimeout(paintReadDone, 0); }); }
      if (!note) { note = document.createElement('div'); note.id = 'rd-done-' + k; inp.parentNode.insertBefore(note, inp.nextSibling); }
      note.innerHTML = ev ? '<div style="margin-top:6px;padding:6px 10px;border-radius:8px;background:rgba(52,211,153,.12);border:1px solid rgba(52,211,153,.35);color:#86efac;font-size:.82rem;font-weight:700">✔ Reading entered today: ' + esc(ev.d.value) + ' ' + esc(c.unit) + ' · used ' + esc(ev.d.consumption) + ' <span style="font-weight:400;opacity:.8">· ' + esc(ev.user) + ' · ' + esc(new Date(ev.ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })) + '</span></div>' : '';
    });
  }
  function saveReading(kind) {
    var c = READ[kind], panel = $(c.p).value, idx = parseInt($(c.f).value) || 0;
    var feeder = (c.data[panel] || [])[idx];
    if (!feeder) { toast('Select a feeder'); return; }
    var val = parseFloat($(c.i).value);
    if (isNaN(val)) { toast('Enter the current reading'); return; }
    var first = !!feeder._first, prev = first ? null : feeder.prevReading, cons = 0, note = '';
    if (!first) {
      if (val < prev) {
        if (!confirm('This reading is lower than the previous (' + prev + ').\nWas the meter reset or replaced? If not, press Cancel and recheck.')) return;
        note = 'meter reset';
      } else {
        cons = kind === 'elec' ? Math.round(val - prev) : Math.round((val - prev) * 10) / 10;
        if (val === prev && !confirm('Reading is same as the previous one. Save anyway?')) return;
        var usual = usualCons(kind, panel, feeder.name);                // warn when the new consumption is far from the recent usual one
        if (usual && usual.n >= 3 && val > prev) {
          var hi = cons > usual.m * 2 && cons - usual.m > usual.m * 0.5, lo = cons < usual.m * 0.3 && usual.m - cons > usual.m * 0.5;
          if ((hi || lo) && !confirm('⚠ Check this reading!\n\nPrevious reading: ' + prev + '\nNew reading: ' + val + '\nConsumption now: ' + cons + '\nUsual consumption (last ' + usual.n + ' readings): about ' + (Math.round(usual.m * 10) / 10) + '\n\nThe difference is ' + (hi ? 'much HIGHER' : 'much LOWER') + ' than usual. Recheck the meter.\nPress OK to save anyway, or Cancel to correct it.')) return;
        }
      }
    }
    var d = { kind: kind, panel: panel, idx: idx, feeder: feeder.name, prev: prev, value: val, consumption: cons, note: note };
    commit('reading', d).then(function () {
      $(c.i).value = ''; window[c.calc]();
      toast('✔ ' + c.label + ' reading saved' + (navigator.onLine && !LOCAL ? '' : ' (will sync later)'));
    });
  }

  /* New ticket form: departments (Life Safety, Other) + technician list = people on shift right now (from the duty roster) */
  function shiftWin(code) {                                   // {a,b} minutes of the day, or whole day when the shift has no timing
    var x = shiftsInfo.filter(function (q) { return q.code === code; })[0], m = x && /(\d{1,2})[:.](\d\d)\s*(?:-|–|to)\s*(\d{1,2})[:.](\d\d)/i.exec(x.timing || '');
    return m ? { a: +m[1] * 60 + +m[2], b: +m[3] * 60 + +m[4], x: x } : { a: 0, b: 1440, x: x, all: true };
  }
  function rosterOf(d) { var k = ymdOf(d).slice(0, 7); return withShiftChanges(k, rosterSrv[k] ? { people: rosterSrv[k] } : roster[k]); }
  function onShiftNow() {                                     // people whose shift is running now (null = no roster for this month)
    var now = new Date(), cur = now.getHours() * 60 + now.getMinutes(), yd = new Date(now.getTime() - 864e5), out = [], rT = rosterOf(now), rY = rosterOf(yd);
    if (!rT) return null;
    rT.people.forEach(function (pp) {
      var nm = String(pp.n).toLowerCase(), hit = null;
      [[now, 0, rT], [yd, -1440, rY]].forEach(function (z) {
        var q = z[2] && z[2].people.filter(function (y) { return String(y.n).toLowerCase() === nm; })[0], c = q ? String(q.c[z[0].getDate() - 1] || '').trim().toUpperCase() : '';
        if (!c || OFF_CODES.indexOf(c) >= 0) return;
        var w = shiftWin(c), a = w.a + z[1], b = w.b + z[1]; if (w.b <= w.a && !w.all) b += 1440;
        if (cur >= a && cur < b) hit = { n: pp.n, c: c, t: w.x && w.x.timing };
      });
      if (hit) out.push(hit);
    });
    return out;
  }
  function fillTicketForm() {
    var dep = $('new-t-dept'), tech = $('new-t-tech'); if (!dep || !tech) return;
    dep.innerHTML = ['Electrical', 'HVAC', 'Plumbing', 'Civil', 'VT', 'Life Safety', 'Other'].map(function (x) { return '<option value="' + x + '"' + (x === 'HVAC' ? ' selected' : '') + '>' + x + '</option>'; }).join('');
    var list = onShiftNow(), opts;
    if (list && list.length) opts = list.map(function (z) { return '<option value="' + esc(z.n) + '">' + esc(z.n) + ' (Shift ' + esc(z.c) + (z.t ? ' · ' + esc(z.t) : '') + ')</option>'; }).join('');
    else opts = '<option value="' + esc(session ? session.name : '') + '">' + esc(session ? session.name : 'Me') + (list ? ' (nobody on shift in roster)' : ' (roster not uploaded)') + '</option>';
    tech.innerHTML = opts;
  }
  (function () { var o = window.openNewTicketModal; if (typeof o !== 'function') return; window.openNewTicketModal = function () { var r = o.apply(this, arguments); try { fillTicketForm(); } catch (e) {} return r; }; })();

  window.submitNewTicket = function () {
    var title = $('new-t-title').value.trim(), loc = $('new-t-loc').value.trim(), desc = $('new-t-desc').value.trim();
    if (!title) { alert('Please enter Issue Title!'); return; }
    if (!loc) { alert('Please enter Location / Floor!'); return; }
    if (!desc) { alert('Please enter Detailed Problem Description!'); return; }
    var now = new Date();
    var tech = $('new-t-tech').value, yy = String(now.getFullYear()).slice(2);
    function localNext() {                                    // offline: next number after the highest one this phone knows
      var re = new RegExp('^JWC-GHQ-ET' + yy + '_(\\d+)$', 'i'), mx = 0, all = (ticketDatabase || []).map(function (t) { return t.id; }).concat((sheetTickets || []).map(function (t) { return t.id; }), queue.map(function (e) { return e.d && e.d.ticket && e.d.ticket.id; }), events.map(function (e) { return e.d && e.d.ticket && e.d.ticket.id; }));
      all.forEach(function (i) { var m = re.exec(String(i || '')); if (m && +m[1] > mx) mx = +m[1]; });
      return 'JWC-GHQ-ET' + yy + '_' + (mx + 1 < 10 ? '0' : '') + (mx + 1);
    }
    var getId = (!LOCAL && navigator.onLine) ? api('ticket_next').then(function (r) { return r && r.ok && r.id ? r.id : localNext(); }).catch(localNext) : Promise.resolve(localNext());
    getId.then(function (id) { sendTicket(id); });
    function sendTicket(id) {
    var ticket = {
      id: id, title: title, dept: $('new-t-dept').value, tag: $('new-t-tag').value.trim() || 'N/A', loc: loc, priority: $('new-t-priority').value,
      status: 'open', date: now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
      tech: tech, desc: desc, holdStartDate: null, holdUntilDate: null, holdReason: null, holdDays: 0
    };
    var photo = takePhoto('ph-new-ticket'); if (photo) ticket.photo = photo;
    commit('ticket.create', { ticket: ticket }).then(function () {
      closeNewTicketModal(); toast('✔ Ticket ' + id + ' → ' + tech);
    });
    }
  };

  window.executeCloseCurrentTicket = function () {
    if (!selectedTicketId) return;
    var t = findTicket(selectedTicketId); if (!t || t.status === 'closed') return;
    var notes = $('modal-resolution-notes').value.trim();
    if (!confirm('Confirm closing ticket ' + t.id + ' (' + t.title + ')?')) return;
    var d = { id: t.id, notes: notes || 'Resolved and closed.' }, p = takePhoto('ph-close-ticket'); if (p) d.photo = p;
    commit('ticket.close', d).then(function () { closeTicketModal(); toast('✔ Ticket ' + d.id + ' closed'); });
  };

  window.executeSaveHoldState = function () {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin can put a ticket on hold'); return; }
    if (!selectedTicketId) return;
    var t = findTicket(selectedTicketId); if (!t) return;
    var until = $('modal-hold-until-date').value, reason = $('modal-hold-reason-input').value.trim();
    if (!until) { alert('Please select the Hold Until Date!'); return; }
    if (!reason) { alert('Please enter the reason for placing/extending hold!'); return; }
    commit('ticket.hold', { id: t.id, until: until, reason: reason }).then(function () { closeTicketModal(); toast('✔ Ticket ' + t.id + ' on hold until ' + until); });
  };

  function fmtDate(s, dflt) {
    if (!s) return dflt;
    var d = new Date(s); return isNaN(d) ? dflt : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  window.submitNewAMC = function () {
    var vendor = $('new-amc-vendor').value.trim(), system = $('new-amc-system').value.trim();
    var qty = parseInt($('new-amc-qty').value) || 1, freq = $('new-amc-freq').value, coverage = $('new-amc-coverage').value;
    var person = $('new-amc-person').value.trim(), phone = $('new-amc-phone').value.trim(), email = $('new-amc-email').value.trim();
    var scope = $('new-amc-scope').value.trim() || coverage + ' AMC Agreement';
    if (!vendor) { alert('Please enter Vendor Name!'); return; }
    if (!system) { alert('Please enter Equipment/System Name!'); return; }
    if (!person || !phone) { alert('Please enter Contact Person Name & Phone Number!'); return; }
    var id = 'AMC-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    var start = fmtDate($('new-amc-start').value, fmtDate(new Date().toISOString(), '')), end = fmtDate($('new-amc-end').value, start);
    var amc = { id: id, vendor: vendor, system: system, qty: qty, start: start, end: end, status: 'Active', freq: freq, contactPerson: person, phone: phone, email: email, scope: scope, opwo: ($('new-amc-opwo') || {}).value ? $('new-amc-opwo').value.trim() : '' };
    commit('amc.create', { amc: amc }).then(function () { closeNewAMCModal(); toast('✔ AMC ' + id + ' registered'); });
  };

  window.submitRenewAMC = function () {
    var id = $('renew-select-contract').value, a = findAmc(id); if (!a) return;
    var s = fmtDate($('renew-start-date').value, ''), e = fmtDate($('renew-end-date').value, '');
    if (!s || !e) { alert('Please select new Start and End dates!'); return; }
    var po = $('renew-po-number').value.trim() || 'PO-RENEW';
    commit('amc.renew', { id: id, start: s, end: e, po: po }).then(function () { closeRenewAMCModal(); toast('✔ AMC ' + id + ' renewed until ' + e); });
  };

  window.exportTicketsToExcel = function () {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var H = function (t) { return { v: t, s: 1 }; };
    var rows = [['Ticket', 'Title', 'Dept', 'Tag', 'Location', 'Priority', 'Status', 'Raised', 'Raised by', 'Technician', 'Description', 'Hold until', 'Hold reason', 'Resolution', 'Closed by', 'Photo'].map(H)];
    ticketDatabase.forEach(function (t) { rows.push([t.id, t.title, t.dept, t.tag, t.loc, t.priority, t.status, t.date, t.by || '', t.tech, t.desc, t.holdUntilDate || '', t.holdReason || '', t.resolutionNotes || '', t.closedBy || '', t.photo || '']); });
    var bytes = XlsxLite.build([{ name: 'Tickets', cols: [12, 30, 12, 14, 18, 10, 10, 13, 14, 16, 40, 13, 24, 30, 14, 30], rows: rows, freeze: true }]);
    saveBytes('Tickets_' + stamp() + '.xlsx', XLSX_MIME, bytes);
  };

  /* ---------- monthly readings workbook: one sheet per panel, feeders across, Date + Reading + Consumption ---------- */
  function p2(n) { return ('0' + n).slice(-2); }
  function dayKey(ts) { var d = new Date(ts); return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }
  function serialOf(y, m, d) { return Math.round(Date.UTC(y, m, d) / 864e5) + 25569; }
  function sheetName(panel, used) {
    var n = String(panel).replace(/[\[\]:*?\/\\]/g, '-').trim().slice(0, 31) || 'Panel', k = n, i = 2;
    while (used[k.toLowerCase()]) { k = n.slice(0, 28) + ' ' + i++; }
    used[k.toLowerCase()] = 1; return k;
  }
  function buildPanelSheets(y, mo, evs, rg) {             // y, mo(0-11); evs = all reading events sorted by time. Returns [{name, cols, rows, merges, freeze}]
    var H = function (t) { return { v: t, s: 1 }; }, WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var hist = {};
    evs.forEach(function (e) { var d = e.d, k = d.kind + '|' + d.panel + '|' + d.feeder; (hist[k] = hist[k] || []).push({ day: dayKey(e.ts), v: Number(d.value) }); });
    var st = rg ? rg.st : new Date(y, mo, 1), nDays = rg ? rg.n : new Date(y, mo + 1, 0).getDate(), dayAt = function (i) { return new Date(st.getFullYear(), st.getMonth(), st.getDate() + i - 1); };
    var baseKey = dayKey(dayAt(0).getTime() + 12 * 36e5), keys = [];
    for (var i = 1; i <= nDays; i++) keys.push(dayKey(dayAt(i).getTime() + 12 * 36e5));
    var used = {}, out = [];
    [['elec', elecData], ['water', waterData], ['btu', btuData]].forEach(function (set) {
      var kind = set[0], data = set[1], unit = (READ[kind] || {}).unit || '';
      Object.keys(data).forEach(function (panel) {
        var cols = [], any = false;
        data[panel].forEach(function (f) {
          var h = hist[kind + '|' + panel + '|' + f.name] || [], byDay = {}, base;
          h.forEach(function (x) { if (x.day <= baseKey) base = x.v; byDay[x.day] = x.v; });
          var vals = [base], cons = [''], prev = base;
          keys.forEach(function (k) {
            var v = byDay[k];
            if (v !== undefined && !isNaN(v)) { cons.push(prev === undefined ? '' : Math.round((v - prev) * 100) / 100); prev = v; vals.push(v); any = true; }
            else { vals.push(undefined); cons.push(''); }
          });
          cols.push({ name: f.name, vals: vals, cons: cons });
        });
        if (!any) return;
        var r1 = [{ v: panel, s: 4 }], r2 = [{ v: (READ[kind] || {}).label + ' · ' + (rg ? rg.label : new Date(y, mo, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })), s: 0 }];
        var r3 = ['', ''], r4 = [H('Day'), H('Date')], merges = [], widths = [7, 13];
        cols.forEach(function (c, i) {
          var cl = 3 + i * 2; r3.push(H(c.name), H(''));
          merges.push(XlsxLite.col(cl) + '3:' + XlsxLite.col(cl + 1) + '3');
          r4.push(H('Reading'), H('Consumption in ' + unit)); widths.push(15, 16);
        });
        var rows = [r1, r2, r3, r4], sums = cols.map(function () { return 0; });
        for (var d = 0; d <= nDays; d++) {
          var dt = dayAt(d);
          var row = [WD[dt.getDay()], { v: serialOf(dt.getFullYear(), dt.getMonth(), dt.getDate()), s: 2 }];
          cols.forEach(function (c, i) {
            row.push(c.vals[d] === undefined ? '' : c.vals[d], c.cons[d]);
            if (c.cons[d] !== '') sums[i] += c.cons[d];
          });
          rows.push(row);
        }
        var tot = ['', { v: 'Total', s: 5 }];
        sums.forEach(function (x) { tot.push('', { v: Math.round(x * 100) / 100, s: 5 }); });
        rows.push(tot);
        out.push({ name: sheetName(panel, used), cols: widths, rows: rows, merges: merges, freeze: { r: 4, c: 2 } });
      });
    });
    return out;
  }
  function monthlyReport() {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var m = $('rep-month').value;
    if (!/^\d{4}-\d{2}$/.test(m)) { toast('Select a month'); return; }
    var y = +m.slice(0, 4), mo = +m.slice(5, 7) - 1;
    var evs = allEvents().filter(function (e) { return e.type === 'reading'; });
    var sheets = buildPanelSheets(y, mo, evs);
    if (!sheets.length) { toast('No readings in ' + new Date(y, mo, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })); return; }
    saveBytes('GHQ_Readings_' + m + '.xlsx', XLSX_MIME, XlsxLite.build(sheets));
  }
  function injectReportBox() {
    var old = $('rep-box'); if (old) old.remove();
    var scr = $('screen-readings'), hdr = scr && scr.querySelector('.op-screen-header');
    if (!hdr || !canDownload()) return;
    var now = new Date(), cur = now.getFullYear() + '-' + ('0' + (now.getMonth() + 1)).slice(-2);
    var box = document.createElement('div'); box.className = 'sub-section-box'; box.id = 'rep-box';
    box.innerHTML = '<div class="sub-section-header"><i class="fa-solid fa-file-excel"></i> Monthly readings Excel (panel-wise)</div>' +
      '<div class="ghq-grid2" style="align-items:end"><div><label class="ghq-lbl">Select month</label><input type="month" id="rep-month" class="ghq-input" value="' + cur + '"></div>' +
      '<button class="ghq-btn" onclick="GHQ.monthlyReport()"><i class="fa-solid fa-download"></i> Download Excel</button></div>' +
      '<button class="ghq-btn ghost" style="margin-top:8px" onclick="GHQ.nmaeycHlp()"><i class="fa-solid fa-file-excel"></i> NMAEYC HLP Excel (client format)</button>' +
      '<div class="ghq-note">One sheet per panel · feeders across · Date, Reading and Consumption. Saved in your phone\'s Downloads/GHQ-OM folder.</div>' +
      (session && session.role === 'admin' ? '<div class="sub-section-header" style="margin-top:10px"><i class="fa-solid fa-box-archive"></i> Weekly package (Sunday – Saturday) · Admin</div><div class="ghq-grid2" style="align-items:end"><div><label class="ghq-lbl">Any date in the week</label><input type="date" id="wk-date" class="ghq-input" value="' + ymdOf(new Date(now.getTime() - 7 * 864e5)) + '" onchange="GHQ.wkLabel(this.value)"></div><button id="wk-btn" class="ghq-btn" onclick="GHQ.weeklyPackage()"><i class="fa-solid fa-box-archive"></i> Make weekly ZIP</button></div><button class="ghq-btn" style="margin-top:8px;width:100%" onclick="GHQ.pptReport(null, document.getElementById(\'wk-date\').value)"><i class="fa-solid fa-file-powerpoint"></i> Weekly report · PowerPoint</button><div class="ghq-note" id="wk-lbl">Week: ' + weekRange(ymdOf(new Date(now.getTime() - 7 * 864e5))).label + '</div><div class="ghq-note">One ZIP with every Excel file: week readings, NMAEYC HLP, tickets, PTW, LOTO, breakdowns, PR, spares, AMC, contracts, MIS, major work.</div>' : '');
    hdr.insertAdjacentElement('afterend', box);
  }

  /* ---------- admin: add a new panel / feeders (goes to the Feeders sheet) ---------- */
  function injectFeederBox() {
    var old = $('fd-box'); if (old) old.remove();
    var scr = $('screen-readings'), anchor = $('rep-box');
    if (!scr || !anchor || !isAdm()) return;
    var box = document.createElement('div'); box.className = 'sub-section-box'; box.id = 'fd-box';
    box.innerHTML = '<div class="sub-section-header"><i class="fa-solid fa-plus"></i> Add panel / feeders (Admin)</div>' +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">Type</label><select id="fd-type" class="cal-select" style="width:100%"><option>Electrical</option><option>Water</option><option>BTU</option></select></div>' +
      '<div><label class="ghq-lbl">Panel (new or existing)</label><input id="fd-panel" class="ghq-input" list="fd-panels" placeholder="Panel name"><datalist id="fd-panels"></datalist></div></div>' +
      '<div><label class="ghq-lbl">Feeders — one per line</label><textarea id="fd-feeders" class="ghq-input" rows="3" placeholder="Feeder 1&#10;Feeder 2"></textarea></div>' +
      '<button class="ghq-btn" onclick="GHQ.addFeeders()">Add to Feeders sheet</button><div class="ghq-note">Staff can only enter readings. New panels appear for everyone after the next sync.</div>';
    anchor.insertAdjacentElement('afterend', box);
    fillPanelList();
  }
  function fillPanelList() {
    var dl = $('fd-panels'); if (!dl) return;
    var seenP = {}, rows = feederRows || [];
    dl.innerHTML = rows.filter(function (r) { if (seenP[r.panel]) return false; seenP[r.panel] = 1; return true; })
      .map(function (r) { return '<option value="' + esc(r.panel) + '">'; }).join('');
  }
  function addFeeders() {
    var type = $('fd-type').value, panel = $('fd-panel').value.trim(), list = $('fd-feeders').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
    if (!panel) { toast('Enter the panel name'); return; }
    if (!list.length) { toast('Enter at least one feeder'); return; }
    if (LOCAL) { toast('Not available in local test mode'); return; }
    api('feeder_add', { type: type, panel: panel, feeders: list }).then(function (r) {
      if (!r.ok) throw new Error(r.error === 'auth' ? 'Not allowed' : r.error);
      toast('✔ Added ' + r.added + (r.skipped && r.skipped.length ? ' · ' + r.skipped.length + ' already existed' : ''));
      $('fd-feeders').value = '';
      return sync();
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message)); });
  }

  /* ---------- screens: My Entries / Users / Backup ---------- */
  function label(ev) {
    var d = ev.d || {};
    switch (ev.type) {
      case 'reading.fix': return '✎ Correction — ' + d.feeder + ': ' + d.old + ' → ' + d.value + (d.reason ? ' (' + d.reason + ')' : '');
      case 'reading': return (d.fixed ? '✎ ' : '') + '⚡ ' + (READ[d.kind] ? READ[d.kind].label : d.kind) + ' — ' + d.feeder + ': ' + d.value + ' ' + (READ[d.kind] ? READ[d.kind].unit : '') + (d.prev == null ? ' (opening)' : ' (used ' + d.consumption + ')');
      case 'ticket.create': return '🎫 New ticket ' + d.ticket.id + ' — ' + d.ticket.title;
      case 'ticket.close': return '✅ Closed ' + d.id + (d.notes ? ' — ' + d.notes : '');
      case 'ticket.hold': return '⏸ Hold ' + d.id + ' until ' + d.until + ' — ' + d.reason;
      case 'amc.create': return '📄 New AMC ' + d.amc.id + ' — ' + d.amc.vendor;
      case 'roster.set': return '📅 Roster uploaded — ' + d.month + ' (' + (d.people || []).length + ' people)';
      case 'roster.pdf': return '📄 Roster PDF — ' + d.month;
      case 'ppm.checklist': return '✅ PPM checklist — ' + d.eq + (d.tag ? ' [' + d.tag + ']' : '') + ' (' + d.date + ')';
      case 'ppm.done': return '🛠 PPM done — ' + d.eq + ' (' + d.date + ')';
      case 'amc.renew': return '🔁 Renewed AMC ' + d.id + ' until ' + d.end;
      default: return ev.type;
    }
  }
  function ensureScreens() {
    var host = document.querySelector('.app-container');
    function sec(id, html) { if ($(id)) return; var s = document.createElement('section'); s.className = 'screen-view'; s.id = id; s.innerHTML = html; host.appendChild(s); }
    sec('screen-entries',
      '<div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Back</button>' +
      '<div class="op-title-area"><h2><i class="fa-solid fa-list-check"></i> Entries</h2><p id="entries-sub"></p></div></div>' +
      '<div id="entries-filter-wrap" style="display:none"><label class="ghq-lbl">Filter by user</label><select id="entries-user" class="cal-select" style="width:100%" onchange="GHQ.renderEntries()"></select></div>' +
      '<div id="entries-list" style="display:flex;flex-direction:column;gap:8px"></div>');
    sec('screen-roster',
      '<div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Back</button>' +
      '<div class="op-title-area"><h2><i class="fa-solid fa-users"></i> Duty Shift Roster</h2><p id="ro-sub"></p></div></div>' +
      '<div id="ro-mine"></div>' +
      '<div class="cal-controls" style="margin:8px 0"><button class="cal-nav-btn" onclick="GHQ.roMonth(-1)"><i class="fa-solid fa-chevron-left"></i></button>' +
      '<div id="ro-title" style="flex:1;text-align:center;font-weight:800;color:var(--gold-light)"></div>' +
      '<button class="cal-nav-btn" onclick="GHQ.roMonth(1)"><i class="fa-solid fa-chevron-right"></i></button></div>' +
      '<div id="ro-pdf"></div>' +
      '<div class="sub-section-box"><div class="cal-weekdays"><span class="sun">Sun</span><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span></div>' +
      '<div class="cal-grid" id="ro-grid" style="margin-top:6px"></div></div>' +
      '<div id="ro-day"></div><div id="ro-chg"></div><div id="ro-legend"></div><div id="ro-admin"></div>');
    sec('screen-users',
      '<div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Back</button>' +
      '<div class="op-title-area"><h2><i class="fa-solid fa-users-gear"></i> Users</h2><p>Name + PIN logins</p></div></div>' +
      '<div class="sub-section-box"><div class="sub-section-header">Add / update user</div>' +
      '<input id="u-name" class="ghq-input" placeholder="Name (e.g. Sachin)">' +
      '<input id="u-pin" class="ghq-input" inputmode="numeric" placeholder="PIN (4–6 digits) — leave blank to keep old">' +
      '<div class="ghq-grid2"><select id="u-role" class="cal-select"><option value="staff">Staff</option><option value="admin">Admin</option><option value="engineer">Engineer</option><option value="ril">RIL</option><option value="pm">PM</option><option value="apm">APM</option><option value="supervisor">Supervisor</option></select>' +
      '<select id="u-work" class="cal-select"><option>Electrical</option><option>HVAC</option><option>Plumbing</option><option>Supervisor</option></select></div>' +
      '<button class="ghq-btn" onclick="GHQ.saveUser()">Save user</button><div class="ghq-note">Same name again = update PIN / role. Excel download: Admin, Engineer, RIL, PM, APM. RIL has all Admin powers except Users &amp; PIN. Ticket hold &amp; PPM equipment: Admin, RIL, Engineer, Supervisor.</div></div>' +
      '<div id="users-list" style="display:flex;flex-direction:column;gap:8px"></div>');
    sec('screen-backup',
      '<div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Back</button>' +
      '<div class="op-title-area"><h2><i class="fa-solid fa-shield-halved"></i> Backup & Restore</h2><p id="bk-sub"></p></div></div>' +
      '<div class="sub-section-box"><div class="sub-section-header">Connection status</div><div id="bk-status" class="ghq-note"></div>' +
      '<button class="ghq-btn ghost" onclick="GHQ.syncNow()">Sync now</button></div>' +
      '<div class="sub-section-box"><div class="sub-section-header">Google Drive backup</div>' +
      '<div class="ghq-note">Every night at ~2 AM the Google Sheet is copied to Drive folder <b>GHQ_OM_Backups</b> (last 30 kept).</div>' +
      '<button class="ghq-btn" onclick="GHQ.backupNow()">Backup now to Drive</button><div id="bk-msg" class="ghq-note"></div></div>' +
      '<div class="sub-section-box"><div class="sub-section-header">Download</div>' +
      '<button class="ghq-btn ghost" onclick="GHQ.downloadJSON()">Full backup (.json)</button>' +
      '<button class="ghq-btn ghost" onclick="GHQ.downloadReadings()">Readings (Excel / .csv)</button>' +
      '<button class="ghq-btn ghost" onclick="exportTicketsToExcel()">Tickets (Excel / .csv)</button></div>' +
      '<div class="sub-section-box"><div class="sub-section-header">Restore</div>' +
      '<div class="ghq-note">Choose a backup .json. Entries already present are skipped, so restoring twice is safe.</div>' +
      '<input type="file" id="bk-file" accept=".json,application/json" style="font-size:.75rem;color:var(--text-muted)">' +
      '<button class="ghq-btn danger" onclick="GHQ.restore()">Restore from file</button></div>');
  }

  function canFixReading(e) { return canHold() || (e.user === (session && session.name) && Date.now() - new Date(e.ts).getTime() < 3 * 864e5); }
  function rdFix(id) {
    var e = allEvents().filter(function (x) { return x.id === id; })[0]; if (!e || !canFixReading(e)) { toast('Not allowed'); return; }
    var d = e.d, u = READ[d.kind] ? READ[d.kind].unit : '';
    modal('<h3 class="ghq-h3">Correct reading</h3><div class="ghq-note">' + esc(d.feeder) + ' · ' + esc(d.panel) + '<br>Entered by ' + esc(e.user) + ' on ' + esc(fmt(e.ts)) + '<br>Previous reading: ' + (d.prev == null ? '— (opening)' : esc(d.prev)) + ' · Saved value: <b>' + esc(d.value) + '</b> ' + esc(u) + '</div>' +
      '<label class="ghq-lbl">Correct reading *</label><input id="rf-val" class="ghq-input" type="number" step="any" inputmode="decimal" placeholder="' + esc(d.value) + '">' +
      '<label class="ghq-lbl">Reason *</label><input id="rf-why" class="ghq-input" placeholder="e.g. typing mistake">' +
      '<div class="ghq-note">The old value stays in the history (who corrected, when, why). The consumption of this reading and the next one is recalculated.</div>' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.rdFixSave(\'' + esc(id) + '\')">Save correction</button></div>');
  }
  function rdFixSave(id) {
    var e = allEvents().filter(function (x) { return x.id === id; })[0]; if (!e) return;
    var v = parseFloat(($('rf-val') || {}).value), why = (($('rf-why') || {}).value || '').trim();
    if (isNaN(v)) { toast('Enter the correct reading'); return; }
    if (!why) { toast('Enter the reason'); return; }
    if (e.d.prev != null && v < e.d.prev && !confirm('New value is lower than the previous reading (' + e.d.prev + '). Save anyway?')) return;
    commit('reading.fix', { ref: id, kind: e.d.kind, panel: e.d.panel, feeder: e.d.feeder, old: e.d.value, value: v, reason: why }).then(function () { closeModal(); toast('✔ Reading corrected'); renderEntries(); });
  }
  function renderEntries() {
    var isAdmin = isAdm() || canHold(), sel = $('entries-user');
    $('entries-filter-wrap').style.display = isAdmin ? 'block' : 'none';
    var evs = allEvents().slice().reverse(), users = {};
    evs.forEach(function (e) { users[e.user] = 1; });
    if (isAdmin && sel && sel.options.length !== Object.keys(users).length + 1) {
      var cur = sel.value;
      sel.innerHTML = '<option value="">All users</option>' + Object.keys(users).sort().map(function (u) { return '<option>' + esc(u) + '</option>'; }).join('');
      sel.value = cur;
    }
    var who = isAdmin ? (sel ? sel.value : '') : session.name;
    var list = evs.filter(function (e) { return !who || e.user === who; }).slice(0, 150);
    $('entries-sub').textContent = (isAdmin ? (who || 'All users') : session.name) + ' · ' + list.length + ' recent';
    var pend = {}; queue.forEach(function (e) { pend[e.id] = 1; });
    $('entries-list').innerHTML = list.length ? list.map(function (e) {
      var fixBtn = e.type === 'reading' && canFixReading(e) ? ' <button class="btn-gold-solid" style="padding:2px 8px;font-size:.7rem" onclick="GHQ.rdFix(\'' + esc(e.id) + '\')">Correct</button>' : '';
      return '<div class="ghq-row"><b>' + esc(label(e)) + '</b><span>' + esc(e.user) + ' · ' + esc(fmt(e.ts)) + (pend[e.id] ? ' · <i class="pend">pending sync</i>' : '') + (e.d && e.d.fixed ? ' · <i class="pend">corrected (was ' + esc(e.d.orig) + ')</i>' : '') + fixBtn + '</span></div>';
    }).join('') : '<div class="ghq-note">No entries yet.</div>';
  }

  function renderUsers() {
    var box = $('users-list');
    if (LOCAL) { box.innerHTML = '<div class="ghq-note">Local test mode — connect the Google Script URL to manage users.</div>'; return; }
    box.innerHTML = '<div class="ghq-note">Loading…</div>';
    api('users_list').then(function (r) {
      if (!r.ok) throw new Error(r.error);
      box.innerHTML = r.users.filter(function (u) { return u.active; }).map(function (u) {
        return '<div class="ghq-row"><b>' + esc(u.name) + '</b><span>' + esc(u.role) + ' · ' + esc(u.work) + '</span>' +
          '<div class="ghq-grid2" style="margin-top:6px"><button class="ghq-btn ghost" onclick="GHQ.editUser(' + esc(JSON.stringify(JSON.stringify(u))) + ')">Edit</button>' +
          '<button class="ghq-btn danger" onclick="GHQ.removeUser(' + esc(JSON.stringify(u.name)) + ')">Remove</button></div></div>';
      }).join('') || '<div class="ghq-note">No users.</div>';
    }).catch(function (e) { box.innerHTML = '<div class="ghq-err">' + esc(e.message) + ' (internet required)</div>'; });
  }
  function editUser(json) { var u = JSON.parse(json); $('u-name').value = u.name; $('u-pin').value = ''; $('u-role').value = u.role; $('u-work').value = u.work || 'Electrical'; window.scrollTo({ top: 0, behavior: 'smooth' }); }
  function saveUser() {
    var u = { name: $('u-name').value.trim(), pin: $('u-pin').value.trim(), role: $('u-role').value, work: $('u-work').value };
    if (!u.name) { toast('Enter a name'); return; }
    if (u.pin && !/^\d{4,6}$/.test(u.pin)) { toast('PIN must be 4–6 digits'); return; }
    api('user_save', { u: u }).then(function (r) { if (!r.ok) throw new Error(r.error); toast('✔ User saved'); $('u-name').value = ''; $('u-pin').value = ''; renderUsers(); })
      .catch(function (e) { toast('Error: ' + e.message); });
  }
  function removeUser(name) {
    if (!confirm('Remove ' + name + '? (their old entries will stay)')) return;
    api('user_delete', { target: name }).then(function (r) { if (!r.ok) throw new Error(r.error); toast('Removed'); renderUsers(); })
      .catch(function (e) { toast('Error: ' + e.message); });
  }

  function renderBackup() {
    $('bk-sub').textContent = LOCAL ? 'Local test mode' : (queue.length + ' entries pending on this phone');
    $('bk-msg').textContent = '';
    var st = $('bk-status'); if (!st) return;
    if (LOCAL) { st.textContent = 'Local test mode (no server URL in config.js).'; return; }
    var t = function (x) { return x ? new Date(x).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—'; };
    st.innerHTML = 'User: <b>' + esc(session.name) + '</b> (' + esc(session.role) + ')<br>Last sync: <b>' + t(lastSyncAt) + '</b>' + (lastErr ? ' · <span style="color:#fca5a5">' + esc(lastErr) + '</span>' : '') +
      '<br>Pending on this phone: <b>' + queue.length + '</b><br>Feeders list: ' +
      (feedersInfo.err ? '<span style="color:#fca5a5">not loaded (' + esc(feedersInfo.err) + ') — redeploy Apps Script as a New version</span>'
        : feedersInfo.n === null ? 'not loaded yet — tap Sync now'
        : feedersInfo.n === 0 ? '<span style="color:#fbbf24">0 rows in the Feeders sheet — using the built-in list</span>'
        : '<b>' + feedersInfo.n + '</b> rows loaded from the Feeders sheet at ' + t(feedersInfo.at));
  }
  function backupNow() {
    if (LOCAL) { toast('No Drive in local test mode'); return; }
    $('bk-msg').textContent = 'Working…';
    api('backup_now').then(function (r) { if (!r.ok) throw new Error(r.error); $('bk-msg').textContent = '✔ Saved in Drive: ' + r.file; })
      .catch(function (e) { $('bk-msg').textContent = 'Error: ' + e.message; });
  }
  function downloadJSON() {
    var data = { app: 'ghq-om', v: 1, exported: new Date().toISOString(), by: session.name, events: allEvents().map(function (e) { var c = clone(e); delete c.seq; return c; }) };
    saveFile('GHQ_OM_Backup_' + stamp() + '.json', 'application/json', JSON.stringify(data));
  }
  function downloadReadings() {
    var rows = [['Time', 'User', 'Type', 'Panel', 'Feeder', 'Previous', 'Current', 'Consumption', 'Unit']];
    allEvents().filter(function (e) { return e.type === 'reading'; }).forEach(function (e) {
      var d = e.d; rows.push([fmt(e.ts), e.user, READ[d.kind] ? READ[d.kind].label : d.kind, d.panel, d.feeder, d.prev == null ? '' : d.prev, d.value, d.consumption, READ[d.kind] ? READ[d.kind].unit : '']);;
    });
    saveFile('Readings_' + stamp() + '.csv', 'text/csv', csv(rows));
  }
  function restore() {
    var f = $('bk-file').files && $('bk-file').files[0];
    if (!f) { toast('Choose a backup file'); return; }
    var fr = new FileReader();
    fr.onload = function () {
      var data; try { data = JSON.parse(fr.result); } catch (e) { toast('Invalid file'); return; }
      if (!data || data.app !== 'ghq-om' || !Array.isArray(data.events)) { toast('This is not a GHQ backup file'); return; }
      if (!confirm(data.events.length + ' entries will be restored. Continue?')) return;
      var evs = data.events.filter(function (e) { return e && e.id && e.type; });
      if (LOCAL) {
        var have = {}; allEvents().forEach(function (e) { have[e.id] = 1; });
        Promise.all(evs.filter(function (e) { return !have[e.id]; }).map(function (e) { queue.push(e); return qPut(e); })).then(function () { rebuild(); toast('✔ Restored'); });
        return;
      }
      var i = 0;
      (function next() {
        if (i >= evs.length) { toast('✔ Restored ' + evs.length); sync(); return; }
        var chunk = evs.slice(i, i + 20); i += 20;
        $('bk-msg').textContent = 'Restoring ' + Math.min(i, evs.length) + '/' + evs.length + '…';
        api('push', { events: chunk, restore: true }).then(function (r) { if (!r.ok) throw new Error(r.error); next(); })
          .catch(function (e) { $('bk-msg').textContent = 'Error: ' + e.message; });
      })();
    };
    fr.readAsText(f);
  }

  /* ---------- login / session ---------- */
  function loginHtml() {
    return '<div class="ghq-login-card"><img src="logo.png" alt="GHQ O&M" class="ghq-logo"><p style="text-align:center">Engineering Operations Suite — Login</p>' +
      '<div><label class="ghq-lbl">Name</label><input id="lg-name" class="ghq-input" type="text" autocomplete="username" autocapitalize="words" autocorrect="off" spellcheck="false" placeholder="Enter your name"></div>' +
      '<div><label class="ghq-lbl">PIN / Password</label><input id="lg-pin" class="ghq-input" type="password" autocomplete="current-password" maxlength="12" placeholder="••••"></div>' +
      '<div id="lg-err" class="ghq-err"></div><button id="lg-btn" class="ghq-btn" onclick="GHQ.login()">Login</button>' +
      '<div style="display:flex;justify-content:space-between;align-items:center"><a href="#" onclick="GHQ.checkServer();return false" class="ghq-note" style="color:var(--gold-primary)">Check connection</a>' + (natNotify() ? '<a href="#" onclick="GHQ.notifSetup();return false" class="ghq-note" style="color:var(--gold-primary)">Notifications</a>' : '') + '<span class="ghq-note">' + VERSION + '</span></div></div>';
  }
  function showLogin(msg) {
    var o = $('ghq-login');
    if (!o) {
      o = document.createElement('div'); o.id = 'ghq-login'; o.className = 'ghq-login'; o.innerHTML = loginHtml(); document.body.appendChild(o);
      ['lg-name', 'lg-pin'].forEach(function (id) { $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') login(); }); });
    }
    o.style.display = 'flex'; $('lg-err').textContent = msg || ''; $('lg-pin').value = '';
    $('lg-name').value = LS.get('ghq_last_user', '');
    if (NOT_CONFIGURED) { $('lg-err').textContent = 'This app is not connected to the server: no web app URL in config.js. Admin: fix config.js and build again.'; $('lg-btn').disabled = true; }
  }
  function checkServer() {
    var e = $('lg-err');
    if (NOT_CONFIGURED) { e.textContent = 'No web app URL in config.js.'; return; }
    e.style.color = '#fbbf24'; e.textContent = 'Checking…';
    api('ping', {}, {}).then(function (r) {
      e.textContent = r && r.pong ? (r.ready ? '✔ Server ' + (r.ver ? r.ver : 'OLD CODE (no version)') + ' · URL …' + String(API).slice(-14) : 'Server reachable, but setup was not run. Admin: run setup in Apps Script.') : 'Unexpected reply from server.';
    }).catch(function (x) {
      e.textContent = String(x && x.message) === 'BAD_REPLY'
        ? 'Server sent a web page instead of data. Admin: Deploy → Manage deployments → Who has access must be "Anyone", and use the latest version.'
        : 'Cannot reach the server. Check internet, and the URL in config.js.';
    }).then(function () { setTimeout(function () { e.style.color = ''; }, 4000); });
  }
  function login() {
    var name = $('lg-name').value.trim(), pin = $('lg-pin').value.trim(), btn = $('lg-btn');
    function err(t) { $('lg-err').textContent = t; }
    if (!name || !pin) { err('Enter your name and PIN'); return; }
    btn.disabled = true; err('');
    api('login', {}, { name: name, pin: pin }).then(function (r) {
      if (r.ok) {
        session = { name: r.name, pin: pin, role: r.role, work: r.work };
        LS.set('ghq_session', session); LS.set('ghq_last_user', r.name);
        $('ghq-login').style.display = 'none'; start(); return;
      }
      if (r.error === 'auth') err('Wrong name or PIN');
      else if (r.error === 'shift') err(r.msg || 'Login is allowed only during your shift.');
      else err('Server problem: ' + r.error + '. Admin: run setup in Apps Script and redeploy.');
    }).catch(function (e) {
      if (String(e && e.message) === 'BAD_REPLY') { err('Cannot talk to the server. Admin: check the web app URL in config.js and that the deployment access is "Anyone".'); return; }
      var prev = LS.get('ghq_session', null);                       // offline: allow same person on same phone
      if (prev && prev.name.toLowerCase() === name.toLowerCase() && prev.pin === pin) { session = prev; $('ghq-login').style.display = 'none'; start(); }
      else err('No internet — first login needs internet');
    }).then(function () { btn.disabled = false; });
  }
  function recheckShift() {                           // plain Staff who open the app after their shift ended are logged out (server decides)
    if (!session || session.role !== 'staff') return;
    api('login').then(function (r) { if (r && r.ok === false && r.error === 'shift') forceLogout(r.msg || 'Your shift is over.'); }).catch(function () {});
  }
  function forceLogout(msg) { var NP0 = natNotify(); if (NP0) try { NP0.clear().catch(function () {}); } catch (e) {} LS.del('ghq_session'); session = null; if (timer) clearInterval(timer); showLogin(msg); }
  function logout() {
    var n = mine().length;
    if (n && !confirm(n + ' entries are not synced yet. They stay on this phone and upload at your next login. Logout anyway?')) return;
    forceLogout('');
  }

  function injectMenus() {
    var menu = document.querySelector('.sidebar-menu');
    if (!menu || menu.querySelector('[data-ghq]')) return;
    function item(icon, text, js) { return '<div class="menu-item" data-ghq="1" onclick="' + js + '"><i class="fa-solid ' + icon + '"></i><span>' + text + '</span></div>'; }
    var h = '<div class="menu-group-label" data-ghq="1">My Account</div>' +
      item('fa-list-check', 'My Entries', "openModule('screen-entries')");
    if (isAdm()) h += '<div class="menu-group-label" data-ghq="1">Admin</div>' +
      (session.role === 'admin' ? item('fa-users-gear', 'Users & PIN', "openModule('screen-users')") : '') + item('fa-shield-halved', 'Backup & Restore', "openModule('screen-backup')");
    h += item('fa-right-from-bracket', 'Logout (' + esc(session.name) + ')', 'GHQ.logout()');
    menu.insertAdjacentHTML('beforeend', h);
  }

  function start() {
    try { paintPendDash(); } catch (e) {}
    var duty = $('duty-name'); if (duty) duty.textContent = session.name + (session.work ? ' (' + session.work + ')' : '');
    var ribbon = document.querySelectorAll('.status-ribbon span');
    var pill = $('ghq-pill');
    if (!pill) { var last = document.querySelector('.status-ribbon').lastElementChild; last.innerHTML = '<span id="ghq-pill" class="ghq-pill ok" onclick="GHQ.syncNow()"></span>'; }
    var m = document.querySelector('.sidebar-menu'); if (m) { m.querySelectorAll('[data-ghq]').forEach(function (n) { n.remove(); }); }
    ensureScreens(); injectMenus(); injectPr(); paintPrMenu(); injectReportBox(); injectFeederBox();
    document.querySelectorAll('.btn-excel-gen[onclick*="exportTicketsToExcel"]').forEach(function (b) { b.style.display = canDownload() ? '' : 'none'; });
    rebuild(); updatePill(); injectPpmAdd();
    try { injectOps(); injectHo(); hoMenu(); paintHoDash(); injectApr(); injectRc(); injectFs(); } catch (e) {}
    var NP = natNotify(); if (NP) { try { NP.ask().catch(function () {}); } catch (e) {} notifyCfg(null); }
    navStack = ['screen-dashboard'];
    openModule('screen-dashboard');
    sync(); recheckShift();
    if (timer) clearInterval(timer);
    timer = setInterval(sync, 60000);
  }

  window.addEventListener('online', function () { lastErr = ''; sync(); });
  window.addEventListener('offline', updatePill);
  document.addEventListener('visibilitychange', function () { if (!document.hidden && session) { sync(); checkUpdate(); } });


  /* ---------- PPM: equipment list (Google Sheet 'PPM') -> calendar, category lists, mark-done ---------- */
  var FREQ = { 'Weekly': { d: 7 }, 'Fortnightly': { d: 14 }, 'Monthly': { m: 1 }, 'Quarterly': { m: 3 }, 'Half-yearly': { m: 6 }, 'Yearly': { m: 12 } };
  var CATN = { elec: 'Electrical', hvac: 'HVAC', plumb: 'Plumbing' }, ppmMonth = null, ppmInit = false;
  function parseYmd(k) { var a = String(k).split('-'); return new Date(+a[0], +a[1] - 1, +a[2], 12); }
  function ymdOf(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }
  function addPeriod(d, freq) {
    var f = FREQ[freq] || FREQ.Monthly, x = new Date(d.getTime());
    if (f.d) { x.setDate(x.getDate() + f.d); return x; }
    var day = x.getDate(); x.setDate(1); x.setMonth(x.getMonth() + f.m);
    x.setDate(Math.min(day, new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate())); return x;
  }
  function eqKey(e) { return (e.name + '|' + (e.loc || '')).toLowerCase(); }
  function ppmEval(e) {                              // DONE only after the last approval; until then "waiting". Source: checklist list (all devices) + server state + own unsynced entries
    var k = eqKey(e), dates = [], pend = [], lim = ymdOf(new Date(Date.now() - 3 * 864e5)), seen = {};
    if (e.cdone) dates.push(e.cdone);
    clItems.forEach(function (x) {
      if (((x.eq || '') + '|' + (x.loc || '')).toLowerCase() !== k) return;
      seen[x.id] = 1;
      if (x.status === 'Approved') dates.push(x.date); else if (x.status !== 'Rejected') pend.push({ d: x.date, s: x.status });
    });
    (ppmLog[k] || []).forEach(function (d) {
      var id = ppmLogId[k + '|' + d];
      if (!id) { dates.push(d); return; }                                  // simple "Mark done" (no checklist)
      if (seen[id]) return;
      if (d >= lim) pend.push({ d: d, s: 'Pending Supervisor' });          // just submitted, not synced yet
      else dates.push(d);                                                  // old entry outside the list = already approved
    });
    dates.sort(); var mx = dates.length ? dates[dates.length - 1] : '', wait = '', wd = '';
    pend.forEach(function (x) { if (x.d > mx && x.d >= wd) { wait = x.s; wd = x.d; } });
    if (!wait && e.cwait && (!mx || (e.cdone || '') >= mx)) wait = e.cwait;
    return { dates: dates, wait: wait };
  }
  function doneDates(e) { var a = ppmEval(e).dates.slice(); if (e.last) a.push(e.last); return a.sort(); }
  function lastDone(e) { var a = doneDates(e); return a.length ? a[a.length - 1] : ''; }
  var GRACE = { 'Weekly': 3, 'Fortnightly': 7, 'Monthly': 15, 'Quarterly': 45, 'Half-yearly': 90, 'Yearly': 180 };
  function nextDue(e) {
    var ld = lastDone(e), d;
    if (e.last) {                                    // the date in the PPM sheet is the anchor: due dates stay on it (1 Nov -> 1 Dec -> 1 Jan ...), a checklist done on another day only closes that cycle
      var gr = GRACE[e.freq] === undefined ? 15 : GRACE[e.freq], ldD = ld ? parseYmd(ld) : null, g = 0;
      d = addPeriod(parseYmd(e.last), e.freq);
      while (ldD && g++ < 600 && ldD.getTime() >= d.getTime() - gr * 864e5) d = addPeriod(d, e.freq);
    } else d = ld ? addPeriod(parseYmd(ld), e.freq) : parseYmd(ymdOf(new Date()));
    if (ppmStart) { var s0 = parseYmd(ppmStart), g2 = 0; while (d < s0 && g2++ < 500) d = addPeriod(d, e.freq); }      // PPM runs from the start date: no backlog before it, same cycle after it
    return d;
  }
  function monthTasks(y, mo) {                         // {day: [{i, e, kind:'due'|'done'}]}
    var from = new Date(y, mo, 1, 12), to = new Date(y, mo + 1, 0, 12), out = {};
    function put(day, i, e, kind) { (out[day] = out[day] || []).push({ i: i, e: e, kind: kind }); }
    ppmRows.forEach(function (e, i) {
      var seenD = {};
      doneDates(e).forEach(function (k) { var d = parseYmd(k); if (d >= from && d <= to && !seenD[k]) { seenD[k] = 1; put(d.getDate(), i, e, 'done'); } });
      var d = nextDue(e), g = 0;
      var wt = ppmEval(e).wait, tdy = parseYmd(ymdOf(new Date()));
      while (d <= to && g++ < 500) { if (d >= from) put(d.getDate(), i, e, wt && d <= tdy ? 'wait' : 'due'); d = addPeriod(d, e.freq); }
    });
    return out;
  }
  function fillScheduled(y, mo) {
    Object.keys(scheduledTasks).forEach(function (k) { delete scheduledTasks[k]; });
    ppmMonth = monthTasks(y, mo);
    Object.keys(ppmMonth).forEach(function (day) {
      var L = ppmMonth[day], due = L.filter(function (t) { return t.kind === 'due'; }).length, wtn = L.filter(function (t) { return t.kind === 'wait'; }).length, done = L.length - due - wtn;
      var has = function (c) { return L.some(function (t) { return t.e.cat === c; }); };
      scheduledTasks[day] = { count: due ? due + (due > 1 ? ' Tasks' : ' Task') + ' Due' + (done ? ' · ' + done + ' Done' : '') + (wtn ? ' · ' + wtn + ' Waiting' : '') : wtn ? wtn + ' Waiting' + (done ? ' · ' + done + ' Done' : '') : done + ' Done', elec: has('elec'), hvac: has('hvac'), plumb: has('plumb') };
    });
  }
  function ppmCard(i, e, kind, dueD) {
    var today = parseYmd(ymdOf(new Date())), st;
    if (kind === 'done') st = '<span style="font-size:.72rem;color:#34d399">✔ Done</span>';
    else {
      var diff = Math.round((dueD - today) / 864e5);
      st = diff < 0 ? '<span style="font-size:.72rem;color:#f87171">Overdue ' + (-diff) + ' day' + (diff === -1 ? '' : 's') + ' · ' + fmtDate(ymdOf(dueD), '') + '</span>'
        : '<span style="font-size:.72rem;color:var(--gold-light)">Due: ' + (diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : 'in ' + diff + ' days') + ' · ' + fmtDate(ymdOf(dueD), '') + '</span>';
    }
    var wt = kind !== 'done' && dueD <= today ? (ppmEval(e).wait || (kind === 'wait' ? 'Pending Supervisor' : '')) : '';
    if (wt) st = '<span style="font-size:.72rem;color:var(--gold-light)">⏳ Waiting for ' + esc(clWaiting(wt)) + ' approval</span>';
    return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(e.freq) + ' PM</span>' + st + '</div>' +
      '<div class="op-item-title">' + esc(e.name) + (e.tag ? ' <span style="color:var(--cyan);font-size:.72rem">[' + esc(e.tag) + ']</span>' : '') + '</div><div class="op-item-desc">' + esc(e.loc || '') + '</div>' +
      '<div class="op-item-foot"><span><i class="fa-solid fa-user-gear"></i> ' + esc(e.team || '—') + '</span>' +
      (kind === 'done' || wt ? '' : (dueD - today) / 864e5 > 0.5 ? '<button class="btn-gold-solid" disabled style="opacity:.45">Opens on ' + esc(fmtDate(ymdOf(dueD), '')) + '</button>'
        : '<button class="btn-gold-solid" onclick="GHQ.ppmOpen(' + i + ')">' + (e.hasCl || (e.check && e.check.length) ? 'Open checklist' : 'Mark done') + '</button>') + '</div></div>';
  }
  function renderDayList() {
    var ban = $('cal-selected-banner'); if (!ban) return;
    var box = $('ppm-day-list');
    if (!box) { box = document.createElement('div'); box.id = 'ppm-day-list'; box.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:10px'; ban.insertAdjacentElement('afterend', box); }
    var L = (ppmMonth || {})[selectedCalDay] || [], y = +$('cal-year-select').value, mo = +$('cal-month-select').value;
    renderCatLists(); renderReports();
    if (!ppmRows.length) { box.innerHTML = '<div class="ghq-note">No equipment yet. ' + (canHold() ? 'Tap “Add equipment” above, or fill the PPM sheet in Google Sheets.' : 'Ask a Supervisor / Engineer to add equipment.') + '</div>'; return; }
    box.innerHTML = L.length ? L.map(function (t) { return ppmCard(t.i, t.e, t.kind, new Date(y, mo, selectedCalDay, 12)); }).join('') : '<div class="ghq-note">No PPM on this day.</div>';
  }
  function renderCatLists() {
    ['elec', 'hvac', 'plumb'].forEach(function (c) {
      var el = $('tab-ppm-' + c); if (!el) return;
      var y = +$('cal-year-select').value, mo = +$('cal-month-select').value, dd = new Date(y, mo, selectedCalDay, 12);
      var list = ((ppmMonth || {})[selectedCalDay] || []).filter(function (t) { return t.e.cat === c; });
      el.innerHTML = '<div class="section-title"><span>' + CATN[c] + ' PM Schedules · ' + esc(fmtDate(ymdOf(dd), '')) + '</span><span style="font-size:0.72rem; color:var(--cyan)">' + list.length + ' equipment</span></div>' +
        (list.length ? list.map(function (t) { return ppmCard(t.i, t.e, t.kind, dd); }).join('') : '<div class="ghq-note">No ' + CATN[c] + ' PPM on this date.</div>');
    });
  }
  function injectPpmAdd() {
    var old = $('ppm-add-box'); if (old) old.remove();
    var scr = $('screen-ppm'), hdr = scr && scr.querySelector('.op-screen-header');
    if (!hdr || !canHold()) return;
    var b = document.createElement('div'); b.id = 'ppm-add-box'; b.style.margin = '8px 0';
    b.innerHTML = '<button class="ghq-btn" onclick="GHQ.ppmAdd()"><i class="fa-solid fa-plus"></i> Add equipment</button>';
    hdr.insertAdjacentElement('afterend', b);
  }
  function renderPPM() {
    var ms = $('cal-month-select'), ys = $('cal-year-select'); if (!ms || !ys) return;
    if (!ppmInit) { var n = new Date(); ms.value = String(n.getMonth()); ys.value = String(n.getFullYear()); selectedCalDay = n.getDate(); ppmInit = true; }
    injectPpmAdd(); ppmReportBtn(); renderCalendar(); renderCatLists(); renderApprovals(); renderReports(); paintPpmDiag();
  }
  function paintPpmDiag() {                           // sheet vs app check, shown to Admin / Engineer / Supervisor
    var old = $('ppm-diag'); if (old) old.remove();
    var scr = $('screen-ppm'), hdr = scr && scr.querySelector('.op-screen-header'); if (!hdr || !canHold() || !ppmDiag) return; ppmDiag.skipped = ppmDiag.skipped || [];
    var by = { elec: 0, hvac: 0, plumb: 0 }; ppmRows.forEach(function (e) { if (by[e.cat] !== undefined) by[e.cat]++; });
    var h = 'PPM sheet: <b>' + ppmDiag.rows + '</b> equipment rows · shown in app: <b>' + ppmDiag.shown + '</b> (Electrical ' + by.elec + ' · HVAC ' + by.hvac + ' · Plumbing ' + by.plumb + ')';
    if (ppmStart) h += '<br>PPM schedule runs from <b>' + esc(fmtDate(ppmStart, ppmStart)) + '</b>. Earlier due dates are not counted.';
    if (ppmDiag.skipped.length) h += '<br><span style="color:#f87171">Not shown: ' + ppmDiag.skipped.map(function (x) { return 'row ' + x.row + ' ' + esc(x.name) + ' (' + esc(x.why) + ')'; }).join('; ') + '</span>';
    var d = document.createElement('div'); d.id = 'ppm-diag'; d.className = 'ghq-note'; d.style.margin = '6px 0'; d.innerHTML = h;
    hdr.insertAdjacentElement('afterend', d);
  }
  window.updateMonthlyTotals = function (month, year) {
    var mt = ppmMonth || monthTasks(year, month), c = { elec: [0, 0], hvac: [0, 0], plumb: [0, 0] }, tot = 0;
    Object.keys(mt).forEach(function (d) { mt[d].forEach(function (t) { c[t.e.cat][t.kind === 'done' ? 0 : 1]++; tot++; }); });
    function set(id, v) { var el = $(id); if (el) el.textContent = v; }
    set('total-monthly-ppm', tot + (tot === 1 ? ' Task' : ' Tasks'));
    Object.keys(c).forEach(function (k) { set('total-' + k + '-ppm', c[k][0] + c[k][1]); set('comp-' + k + '-ppm', c[k][0]); set('pend-' + k + '-ppm', c[k][1]); });
  };
  (function () {
    var rc = window.renderCalendar;
    window.renderCalendar = function () {
      var ms = $('cal-month-select'), ys = $('cal-year-select');
      if (ms && ys) fillScheduled(+ys.value, +ms.value);
      rc.apply(this, arguments);
      renderDayList();
    };
  })();


  /* ===== Phone Back button / gesture: goes back to the previous screen (like any mobile app); a dialog or the side menu closes first; on the Dashboard it leaves the app ===== */
  var navStack = ['screen-dashboard'], navPop = false, navOn = false, skipPop = 0;
  function backClose() {                                                    // dialog / side menu closes first
    var sb = $('sidebar');
    if ($('ghq-ov')) { closeModal(); return true; }
    if (sb && sb.classList.contains('open')) { sb.classList.remove('open'); var ov = $('overlay'); if (ov) ov.style.display = 'none'; return true; }
    return false;
  }
  function goBack(viaHistory) {                                             // returns true if the app handled Back (false = nothing to go back to -> phone minimizes)
    if (!session) return false;
    if (backClose()) return true;
    if (navStack.length < 2) return false;
    navStack.pop(); var id = navStack[navStack.length - 1];
    navPop = true; try { window.openModule(id); } finally { navPop = false; }
    return true;
  }
  function installBackNav() {
    if (navOn) return; navOn = true;
    try { history.replaceState({ ghq: 1 }, ''); history.pushState({ ghq: 2 }, ''); } catch (e) {}   // one spare entry so the browser's own Back button stays inside the app
    var inner = window.openModule;
    window.openModule = function (id, tab) {
      if (!navPop && session) {
        if (id === 'screen-dashboard') navStack = ['screen-dashboard'];      // Dashboard button = back to base
        else if (navStack[navStack.length - 1] !== id) navStack.push(id);
      }
      return inner.apply(this, arguments);
    };
    window.addEventListener('popstate', function () {                       // laptop / browser Back
      if (skipPop > 0) { skipPop--; return; }
      if (!session) return;
      var handled = goBack(true);
      try { history.pushState({ ghq: 2 }, ''); } catch (e) {}                // keep the spare entry so the app is never left by accident
    });
  }
  window.GHQ_back = function () { try { return goBack(false); } catch (e) { return false; } };
  /* ===== on-screen signature pad (finger / pen). Saved as a small PNG (base64) and printed above the name on the checklist PDF ===== */
  function sigPad(id) {
    return '<label class="ghq-lbl" style="margin-top:10px">Signature <span style="opacity:.7;font-weight:400">(sign with your finger)</span></label>' +
      '<canvas id="' + id + '" class="ghq-sig" width="360" height="120" style="width:100%;height:120px;background:#fff;border-radius:8px;touch-action:none;display:block"></canvas>' +
      '<button type="button" class="ghq-btn ghost" style="margin-top:4px;padding:4px 10px;font-size:.75rem" onclick="GHQ.sigClear(\'' + id + '\')">Clear signature</button>';
  }
  function sigClear(id) { var c = $(id); if (!c) return; c.getContext('2d').clearRect(0, 0, c.width, c.height); c.dataset.dirty = ''; }
  function sigGet(id) { var c = $(id); if (!c || c.dataset.dirty !== '1') return ''; var u = c.toDataURL('image/png'); return u.slice(u.indexOf(',') + 1); }
  (function sigEvents() {
    var cur = null, last = null;
    function pos(c, e) { var r = c.getBoundingClientRect(); return { x: (e.clientX - r.left) * c.width / r.width, y: (e.clientY - r.top) * c.height / r.height }; }
    document.addEventListener('pointerdown', function (e) {
      var c = e.target; if (!c || !c.classList || !c.classList.contains('ghq-sig')) return;
      cur = c; var x = c.getContext('2d');
      if (c.dataset.dirty !== '1') { x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }
      x.lineWidth = 3; x.lineCap = 'round'; x.lineJoin = 'round'; x.strokeStyle = '#111';
      last = pos(c, e); x.beginPath(); x.moveTo(last.x, last.y); x.lineTo(last.x + 0.1, last.y + 0.1); x.stroke(); c.dataset.dirty = '1';
      try { c.setPointerCapture(e.pointerId); } catch (er) {} e.preventDefault();
    });
    document.addEventListener('pointermove', function (e) {
      if (!cur) return; var p2_ = pos(cur, e), x = cur.getContext('2d'); x.beginPath(); x.moveTo(last.x, last.y); x.lineTo(p2_.x, p2_.y); x.stroke(); last = p2_; e.preventDefault();
    });
    ['pointerup', 'pointercancel'].forEach(function (n) { document.addEventListener(n, function () { cur = null; }); });
  })();
  function modal(html) {
    closeModal();
    var o = document.createElement('div'); o.id = 'ghq-ov'; o.className = 'ghq-ov';
    o.innerHTML = '<div class="ghq-ov-card">' + html + '</div>';
    o.addEventListener('click', function (ev) { if (ev.target === o) closeModal(); });
    document.body.appendChild(o);
  }
  function closeModal() { try { stopScan(); } catch (e) {} var o = $('ghq-ov'); if (o) o.remove(); }
  function ppmAdd() {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin can add equipment'); return; }
    modal('<h3 class="ghq-h3">Add equipment (PPM)</h3>' +
      '<label class="ghq-lbl">Category</label><select id="pe-cat" class="cal-select" style="width:100%"><option>Electrical</option><option>HVAC</option><option>Plumbing</option></select>' +
      '<label class="ghq-lbl">Equipment name *</label><input id="pe-name" class="ghq-input" placeholder="e.g. 11kV VCB Panel TR-01">' +
      '<label class="ghq-lbl">Equipment tag</label><input id="pe-tag" class="ghq-input" placeholder="e.g. VCB-01">' +
      '<label class="ghq-lbl">Location</label><input id="pe-loc" class="ghq-input" placeholder="e.g. Main Substation">' +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">Frequency</label><select id="pe-freq" class="cal-select" style="width:100%"><option>Weekly</option><option>Fortnightly</option><option selected>Monthly</option><option>Quarterly</option><option>Half-yearly</option><option>Yearly</option></select></div>' +
      '<div><label class="ghq-lbl">Last done date</label><input id="pe-last" type="date" class="ghq-input" max="' + ymdOf(new Date()) + '"></div></div>' +
      '<label class="ghq-lbl">Team / Vendor</label><input id="pe-team" class="ghq-input" placeholder="e.g. Electrical team / ABC Services">' +
      '<label class="ghq-lbl">Checklist Google Sheet link</label><input id="pe-link" class="ghq-input" placeholder="https://docs.google.com/spreadsheets/d/…">' +
      '<label class="ghq-lbl">Or simple checklist — one point per line</label><textarea id="pe-check" class="ghq-input" rows="4" placeholder="Dust cleaning&#10;Terminal tightening"></textarea>' +
      '<div class="ghq-grid2"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.ppmAddSubmit()">Save</button></div>');
  }
  function ppmAddSubmit() {
    var e = { cat: $('pe-cat').value, tag: $('pe-tag').value.trim(), link: $('pe-link').value.trim(), name: $('pe-name').value.trim(), loc: $('pe-loc').value.trim(), freq: $('pe-freq').value, last: $('pe-last').value, team: $('pe-team').value.trim(), check: $('pe-check').value.trim() };
    if (!e.name) { toast('Enter the equipment name'); return; }
    if (LOCAL) {
      ppmRows.push({ cat: { Electrical: 'elec', HVAC: 'hvac', Plumbing: 'plumb' }[e.cat], tag: e.tag, hasCl: false, name: e.name, loc: e.loc, freq: e.freq, last: e.last, team: e.team, check: e.check.split('\n').map(function (x) { return x.trim(); }).filter(Boolean) });
      LS.set('ghq_ppm', ppmRows); closeModal(); renderPPM(); toast('✔ Equipment added'); return;
    }
    api('ppm_add', { e: e }).then(function (r) { if (!r.ok) throw new Error(r.error === 'auth' ? 'Not allowed' : r.error); return pullPpm(); })
      .then(function () { closeModal(); renderPPM(); toast('✔ Equipment added'); })
      .catch(function (err) { toast(String(err && err.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (err && err.message)); });
  }
  function ppmSimple(i) {
    var e = ppmRows[i]; if (!e) return;
    var chk = (e.check || []).map(function (c, k) { return '<label style="display:flex;gap:8px;align-items:flex-start;font-size:.8rem;color:#e2e8f0;margin:4px 0"><input type="checkbox" style="margin-top:3px"> ' + esc(c) + '</label>'; }).join('');
    modal('<h3 class="ghq-h3">' + esc(e.name) + '</h3><div class="ghq-note">' + esc(e.loc || '') + ' · ' + esc(e.freq) + ' · ' + esc(e.team || '—') + '<br>Last done: ' + (lastDone(e) ? fmtDate(lastDone(e), '—') : '—') + ' · Next due: ' + fmtDate(ymdOf(nextDue(e)), '—') + '</div>' +
      (chk ? '<div class="sub-section-header" style="margin-top:8px">Checklist</div>' + chk : '<div class="ghq-note">No checklist added for this equipment.</div>') +
      '<label class="ghq-lbl" style="margin-top:8px">Done on</label><input id="pd-date" type="date" class="ghq-input" value="' + ymdOf(new Date()) + '" readonly>' +
      '<label class="ghq-lbl">Note (optional)</label><input id="pd-note" class="ghq-input" placeholder="Remarks">' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close</button><button class="ghq-btn" onclick="GHQ.ppmDone(' + i + ')">Mark done</button></div>');
  }
  var clCtx = null;
  function clShow(i, r) {
    var e = ppmRows[i]; if (!e) return;
    if (!r.items || !r.items.length) { ppmSimple(i); return; }
    clCtx = { i: i, e: e, title: r.title || '', items: r.items, fields: r.fields || [], cols: r.cols || null, opts: (r.opts && r.opts.length >= 2) ? r.opts : ['OK', 'Not OK', 'NA'] }; clForm();
  }
  function ppmOpen(i) {
    var e = ppmRows[i]; if (!e) return;
    if (ppmEval(e).wait) { toast('Checklist submitted — waiting for approval'); return; }
    if (nextDue(e) - parseYmd(ymdOf(new Date())) > 36e5) { toast('This checklist opens on ' + fmtDate(ymdOf(nextDue(e)), '')); return; }
    var ck = 'ghq_cl_' + eqKey(e), local = (e.check || []).map(function (t) { return { t: t }; });
    function show(r) { clShow(i, r); }
    if (!e.hasCl || LOCAL) { show({ items: local }); return; }
    var cached = LS.get(ck, null);
    modal('<h3 class="ghq-h3">' + esc(e.name) + '</h3><div class="ghq-note">Loading checklist…</div>');
    if (!navigator.onLine) { if (cached) show(cached); else { toast('Open once with internet to load this checklist'); closeModal(); } return; }
    api('checklist_get', { eq: e.name, loc: e.loc || '' }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      if (r.items && r.items.length) { LS.set(ck, r); show(r); }
      else { toast('Checklist sheet is empty — using the simple list'); show({ items: local }); }
    }).catch(function (err) {
      if (cached) show(cached);
      else { toast('Could not load the checklist: ' + (err && err.message || err)); show({ items: local }); }
    });
  }
  function clForm() {
    var c = clCtx, e = c.e, n = 0;
    var h = '<h3 class="ghq-h3">' + esc(e.name) + (e.tag ? ' <span style="color:var(--cyan)">[' + esc(e.tag) + ']</span>' : '') + '</h3>' +
      '<div class="ghq-note">' + esc(e.loc || '') + (c.title ? ' · ' + esc(c.title) : '') + '<br>Last done: ' + (lastDone(e) ? fmtDate(lastDone(e), '—') : '—') + ' · Next due: ' + fmtDate(ymdOf(nextDue(e)), '—') + '</div>' +
      '<button class="ghq-btn ghost" onclick="GHQ.clAllOk()">Mark all points OK</button>';
    (c.fields || []).forEach(function (f, k) {
      if (clAuto(f.l, e) !== null) return;                  // tag / location / date are filled automatically
      h += '<label class="ghq-lbl">' + esc(f.l) + '</label>' + (f.opts ? '<select class="cal-select cl-f" data-k="' + k + '" style="width:100%"><option value="">— select —</option>' + f.opts.map(function (o) { return '<option>' + esc(o) + '</option>'; }).join('') + '</select>' : '<input class="ghq-input cl-f" data-k="' + k + '">');
    });
    c.items.forEach(function (x, k) {
      if (x.h) { h += '<div class="sub-section-header" style="margin-top:8px">' + esc(x.h) + '</div>'; return; }
      n++;
      h += '<div class="cl-item" data-k="' + k + '" style="border-bottom:1px dashed rgba(212,175,55,.2);padding:8px 0"><div style="font-size:.82rem;color:#e2e8f0;margin-bottom:6px">' + esc(x.sr || n) + '. ' + esc(x.t) + '</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:6px;flex-wrap:wrap">' + c.opts.map(function (o) { return '<button type="button" class="cl-b" data-c="' + optKind(o) + '" data-s="' + esc(o) + '" onclick="GHQ.clSet(this)">' + esc(o) + '</button>'; }).join('') + '</div>' +
        '<div class="ghq-grid2"><input class="ghq-input cl-v" placeholder="Reading / value"><input class="ghq-input cl-r" placeholder="Remarks"></div></div>';
    });
    h += '<label class="ghq-lbl" style="margin-top:8px">Done on</label><input id="cl-date" type="date" class="ghq-input" value="' + ymdOf(new Date()) + '" readonly>' +
      '<label class="ghq-lbl">Overall remarks (optional)</label><input id="cl-note" class="ghq-input" placeholder="Remarks">' +
      sigPad('sig-cl') + '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close</button><button class="ghq-btn" onclick="GHQ.clSubmit()">Submit &amp; create PDF</button></div>';
    modal(h);
  }
  function optKind(o) { return /not\s*ok|nok|fail|defect|abnormal/i.test(o) ? 'bad' : /^(n\/?a|not applicable)$/i.test(o) ? 'na' : 'ok'; }
  function clAuto(label, e) {                           // value for header labels we can fill ourselves, else null
    var l = String(label).toLowerCase();
    if (/tag/.test(l)) return e.tag || '';
    if (/location|area/.test(l)) return e.loc || '';
    if (/date|time/.test(l)) return '@date';
    if (/equipment|asset/.test(l)) return e.name || '';
    return null;
  }
  function clSet(btn) {
    var row = btn.parentNode; Array.prototype.forEach.call(row.children, function (b) { b.classList.remove('on'); });
    btn.classList.add('on'); row.parentNode.style.background = '';
  }
  function clAllOk() {
    document.querySelectorAll('.cl-item').forEach(function (it) { if (!it.querySelector('.cl-b.on')) { var okb = it.querySelector('.cl-b[data-c="ok"]'); if (okb) clSet(okb); } });
  }
  function clSubmit() {
    var c = clCtx; if (!c) return;
    var out = c.items.map(function (x) { return x.h ? { h: x.h } : null; }), missing = 0, firstMissing = null;
    document.querySelectorAll('.cl-item').forEach(function (it) {
      var k = +it.getAttribute('data-k'), on = it.querySelector('.cl-b.on');
      if (!on) { missing++; it.style.background = 'rgba(248,113,113,.12)'; if (!firstMissing) firstMissing = it; return; }
      out[k] = { t: c.items[k].t, sr: c.items[k].sr || '', s: on.getAttribute('data-s'), v: it.querySelector('.cl-v').value.trim(), r: it.querySelector('.cl-r').value.trim() };
    });
    if (missing) { toast('Select OK / Not OK / NA for ' + missing + ' more point' + (missing > 1 ? 's' : '')); if (firstMissing) firstMissing.scrollIntoView({ block: 'center' }); return; }
    var date = $('cl-date').value;
    if (!date) { toast('Select the date'); return; }
    if (date > ymdOf(new Date())) { toast('Date cannot be in the future'); return; }
    var nowT = new Date(), flds = (c.fields || []).map(function (f, k) {
      var a = clAuto(f.l, c.e), v;
      if (a === '@date') v = date + ' ' + p2(nowT.getHours()) + ':' + p2(nowT.getMinutes());
      else if (a !== null) v = a;
      else { var inp = document.querySelector('.cl-f[data-k="' + k + '"]'); v = inp ? inp.value.trim() : ''; }
      return { l: f.l, v: v };
    });
    var sg = sigGet('sig-cl'); if (!sg && !confirm('You have not signed. Submit without signature?')) return;
    var d = { sig: sg, key: eqKey(c.e), eq: c.e.name, tag: c.e.tag || '', loc: c.e.loc || '', title: c.title, cols: c.cols || null, fields: flds, date: date, note: $('cl-note').value.trim(), items: out };
    if (JSON.stringify(d).length > 40000) { toast('Checklist is too long to save'); return; }
    if (c.resub) {
      if (!navigator.onLine) { toast('Internet required to resubmit'); return; }
      toast('Please wait…');
      api('cl_resubmit', { id: c.resub, d: d }).then(function (r) {
        if (!r.ok) throw new Error(r.error || 'error');
        closeModal(); clCtx = null; toast('✔ Checklist resubmitted — sent to Supervisor for approval');
        return pullChecklists().then(pullPpm).then(function () { renderPPM(); });
      }).catch(function (e2) { toast('Error: ' + (e2 && e2.message || e2)); });
      return;
    }
    commit('ppm.checklist', d).then(function () { closeModal(); clCtx = null; toast('✔ Checklist submitted — sent to Supervisor for approval'); });
  }

  /* completed checklists (PDF) — Admin / Engineer / RIL / PM / APM */
  var ppmReports = LS.get('ghq_ppm_rep', []);
  function renderReports() {
    var box = $('ppm-reports'), scr = $('screen-ppm');
    if (!scr || !canDownload()) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement('div'); box.id = 'ppm-reports'; box.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:14px'; scr.appendChild(box); }
    var selY = $('cal-year-select') ? +$('cal-year-select').value : 0, selM = $('cal-month-select') ? +$('cal-month-select').value : 0;
    var selK = selY ? selY + '-' + p2(selM + 1) + '-' + p2(selectedCalDay) : '';
    var rl = selK ? ppmReports.filter(function (r) { return String(r.date).slice(0, 10) === selK; }) : ppmReports;
    box.innerHTML = '<div class="section-title"><span>Approved checklists (PDF)' + (selK ? ' · ' + esc(fmtDate(selK, '')) : '') + '</span><span style="font-size:0.72rem; color:var(--cyan)">' + rl.length + '</span></div>' +
      (rl.length ? rl.map(function (r) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">PDF</span><span style="font-size:.72rem;color:var(--text-muted)">' + esc(fmtDate(r.date, r.date)) + '</span></div>' +
          '<div class="op-item-title">' + (r.no ? '<span style="color:var(--gold-light);font-size:.74rem">' + esc(r.no) + '</span><br>' : '') + esc(r.eq) + (r.tag ? ' <span style="color:var(--cyan);font-size:.72rem">[' + esc(r.tag) + ']</span>' : '') + '</div>' +
          '<div class="op-item-desc">By ' + esc(r.user) + ' · ' + (Number(r.bad) ? '<span style="color:#f87171">' + r.bad + ' NOT OK</span>' : 'All OK') + '</div>' +
          (r.id ? '<div class="op-item-foot"><a href="' + esc(r.url) + '" target="_blank" rel="noopener" style="color:var(--gold-light);font-size:.75rem">Open in Drive</a>' +
          '<button class="btn-gold-solid" onclick="GHQ.ppmPdf(\'' + esc(r.id) + '\')">Download PDF</button></div></div>' : '<div class="op-item-desc" style="color:#f87171">PDF not ready' + (r.err ? ': ' + esc(r.err) : '') + ' — will retry on next refresh</div></div>');
      }).join('') : '<div class="ghq-note">No approved checklist PDF for this date.</div>');
  }
  function ppmPdf(id) {
    if (!canDownload()) { toast('Download is for Admin / Engineer / RIL / PM / APM'); return; }
    toast('Preparing PDF…');
    api('ppm_pdf_file', { id: id }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var bin = atob(r.b64), bytes = new Uint8Array(bin.length); for (var k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
      return saveBytes(r.name || 'PPM_checklist.pdf', 'application/pdf', bytes);
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Could not download: ' + (e && e.message || e)); });
  }
  function pullReports() {
    if (LOCAL || !canDownload()) return Promise.resolve();
    return api('ppm_reports').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.reports)) return;
      ppmReports = r.reports; LS.set('ghq_ppm_rep', ppmReports);
      var sc = $('screen-ppm'); if (sc && sc.classList.contains('active')) renderReports();
    }).catch(function () {});
  }

  /* ---------- checklist approvals: Technician -> Supervisor -> Engineer -> PM / APM -> PDF ---------- */
  function clWaiting(st) { return st === 'Pending Supervisor' ? 'Supervisor' : st === 'Pending Engineer' ? 'Engineer' : st === 'Pending PM/APM' ? 'PM / APM' : ''; }
  function clTrail(r) {
    return [['Supervisor', r.sup], ['Engineer', r.eng], ['PM / APM', r.pm]].map(function (x) { return x[1] ? '<span style="color:#34d399">✔ ' + x[0] + ': ' + esc(x[1]) + '</span>' : ''; }).filter(Boolean).join(' · ');
  }
  function renderApprovals() {
    var box = $('ppm-approvals'), scr = $('screen-ppm'); if (!scr) return;
    if (!box) { box = document.createElement('div'); box.id = 'ppm-approvals'; box.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:14px'; scr.appendChild(box); }
    var me = session && session.name;
    var list = clItems.filter(function (r) { return r.status !== 'Approved' && (r.status !== 'Rejected' || r.by === me); });
    box.innerHTML = '<div class="section-title"><span>Checklist approvals</span><span style="font-size:0.72rem; color:var(--cyan)">' + list.filter(function (r) { return r.can; }).length + ' for you</span></div>' +
      (list.length ? list.map(function (r) {
        var rej = r.status === 'Rejected';
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(r.no || 'Checklist') + '</span>' +
          (rej ? '<span style="font-size:.72rem;color:#f87171">✖ Rejected</span>' : '<span style="font-size:.72rem;color:var(--gold-light)">⏳ Waiting for ' + esc(clWaiting(r.status)) + '</span>') + '</div>' +
          '<div class="op-item-title">' + esc(r.eq) + (r.tag ? ' <span style="color:var(--cyan);font-size:.72rem">[' + esc(r.tag) + ']</span>' : '') + '</div>' +
          '<div class="op-item-desc">' + esc(fmtDate(r.date, r.date)) + ' · By ' + esc(r.by) + ' · ' + (Number(r.bad) ? '<span style="color:#f87171">' + r.bad + ' NOT OK</span>' : 'All OK') + '</div>' +
          (clTrail(r) ? '<div class="op-item-desc" style="font-size:.7rem">' + clTrail(r) + '</div>' : '') +
          (rej && r.rem ? '<div class="op-item-desc" style="color:#f87171;font-size:.72rem">' + esc(r.rem) + '</div>' : '') +
          '<div class="op-item-foot"><span></span>' + (rej && r.by === me ? '<button class="btn-gold-solid" onclick="GHQ.clEdit(\'' + esc(r.id) + '\')">Edit &amp; resubmit</button>' : '<button class="btn-gold-solid" onclick="GHQ.clView(\'' + esc(r.id) + '\')">' + (r.can ? 'Review &amp; approve' : 'View') + '</button>') + '</div></div>';
      }).join('') : '<div class="ghq-note">No checklist is waiting for approval.</div>');
  }
  function clEdit(id) {                                // technician fixes a rejected checklist and sends it again
    if (!navigator.onLine) { toast('Internet required'); return; }
    modal('<div class="ghq-note">Loading…</div>');
    api('cl_get', { id: id }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var d = r.d || {};
      if (d.dkey) { closeModal(); dlOpen(d.shift, d.form === 'IT' ? 'IT' : 'Shift', d.date, { resub: id, d: d, rem: r.rem }); return; }
      var e = ppmRows.filter(function (x) { return eqKey(x) === d.key; })[0] || { name: d.eq, tag: d.tag, loc: d.loc, freq: 'Monthly' };
      var cached = LS.get('ghq_cl_' + (d.key || ''), null), opts = cached && cached.opts && cached.opts.length >= 2 ? cached.opts : ['OK', 'Not OK', 'NA'];
      (d.items || []).forEach(function (x) { if (!x.h && opts.indexOf(x.s) < 0) opts.push(x.s); });
      clCtx = { i: -1, e: e, title: d.title || '', items: d.items || [], fields: d.fields ? d.fields.map(function (f) { return { l: f.l }; }) : [], cols: d.cols || null, opts: opts, resub: id };
      clForm();
      var rm = document.querySelector('#ghq-ov .ghq-note'); if (rm) rm.innerHTML += '<br><b style="color:#f87171">Editing rejected checklist ' + esc(r.no || '') + '</b>' + (r.rem ? '<br><span style="color:#f87171">' + esc(r.rem) + '</span>' : '');
      document.querySelectorAll('.cl-item').forEach(function (it) {
        var x = clCtx.items[+it.getAttribute('data-k')]; if (!x) return;
        var b = Array.prototype.filter.call(it.querySelectorAll('.cl-b'), function (q) { return q.getAttribute('data-s') === x.s; })[0]; if (b) clSet(b);
        it.querySelector('.cl-v').value = x.v || ''; it.querySelector('.cl-r').value = x.r || '';
      });
      (d.fields || []).forEach(function (f, k) { var inp = document.querySelector('.cl-f[data-k="' + k + '"]'); if (inp) inp.value = f.v || ''; });
      if ($('cl-note')) $('cl-note').value = d.note || '';
      if ($('cl-date') && d.date) $('cl-date').value = d.date;
      var sb = document.querySelector('#ghq-ov button[onclick="GHQ.clSubmit()"]'); if (sb) sb.textContent = 'Resubmit for approval';
    }).catch(function (e) { closeModal(); toast('Could not open: ' + (e && e.message || e)); });
  }
  function clView(id) {
    if (!navigator.onLine) { toast('Internet required'); return; }
    modal('<div class="ghq-note">Loading…</div>');
    api('cl_get', { id: id }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var d = r.d || {}, n = 0, h = '<h3 class="ghq-h3">' + esc(r.no) + '</h3><div class="ghq-note"><b>' + esc(d.eq || '') + '</b>' + (d.tag ? ' [' + esc(d.tag) + ']' : '') + '<br>' + esc(d.loc || '') + ' · ' + esc(fmtDate(d.date, d.date)) + '<br>Submitted by ' + esc(r.by) + '<br>Status: <b>' + esc(r.status) + '</b>' +
        (clTrail({ sup: r.sup, eng: r.eng, pm: r.pm }) ? '<br>' + clTrail({ sup: r.sup, eng: r.eng, pm: r.pm }) : '') + (r.rem ? '<br><span style="color:#f87171">' + esc(r.rem) + '</span>' : '') + '</div>';
      (d.items || []).forEach(function (x) {
        if (x.h) { h += '<div class="sub-section-header" style="margin-top:8px">' + esc(x.h) + '</div>'; return; }
        n++; var bad = optKind(x.s) === 'bad';
        h += '<div style="border-bottom:1px dashed rgba(212,175,55,.2);padding:6px 0;font-size:.8rem;color:#e2e8f0"><div>' + esc(x.sr || n) + '. ' + esc(x.t) + '</div><div style="color:' + (bad ? '#f87171' : '#34d399') + ';font-weight:700">' + esc(x.s) + (x.v ? ' · ' + esc(x.v) : '') + '</div>' + (x.r ? '<div style="color:var(--text-muted)">' + esc(x.r) + '</div>' : '') + '</div>';
      });
      if (d.note) h += '<div class="ghq-note" style="margin-top:6px">Remarks: ' + esc(d.note) + '</div>';
      if (r.can) h += '<label class="ghq-lbl" style="margin-top:8px">Reason (needed only to reject)</label><input id="cv-note" class="ghq-input" placeholder="Reason">' + sigPad('sig-act') +
        '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.clAct(\'' + esc(id) + '\',\'reject\')">Reject</button><button class="ghq-btn" onclick="GHQ.clAct(\'' + esc(id) + '\',\'approve\')">Approve</button></div><button class="ghq-btn ghost" style="margin-top:6px" onclick="GHQ.closeModal()">Close</button>';
      else h += '<button class="ghq-btn ghost" style="margin-top:8px" onclick="GHQ.closeModal()">Close</button>';
      modal(h);
    }).catch(function (e) { closeModal(); toast('Could not open: ' + (e && e.message || e)); });
  }
  function clAct(id, act) {
    var note = ($('cv-note') || {}).value || '';
    if (act === 'reject' && !note.trim()) { toast('Enter the reason to reject'); return; }
    var sg = act === 'approve' ? sigGet('sig-act') : '';
    if (act === 'approve' && !sg && !confirm('You have not signed. Approve without signature?')) return;
    toast('Please wait…');
    api('cl_act', { id: id, act: act, note: note.trim(), sig: sg }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      closeModal();
      toast(r.status === 'Approved' ? '✔ Approved — final PDF created' : r.status === 'Rejected' ? 'Checklist rejected' : '✔ Approved — sent to ' + clWaiting(r.status));
      return pullChecklists().then(pullPpm).then(pullReports).then(function () { renderPPM(); });
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); });
  }
  /* Dashboard: "Pending Approvals" - everything waiting for this user's approval (checklists, DG trials, reports) */
  function paintPendDash() {
    var bdSec = $('bd-dash'); if (!bdSec || !session) return;
    var sec = $('pend-dash');
    if (!sec) { sec = document.createElement('div'); sec.id = 'pend-dash'; sec.className = bdSec.className; bdSec.parentNode.insertBefore(sec, bdSec); }
    var rows = [];
    clItems.forEach(function (x) { if (x.can) rows.push({ t: /^JWC-GHQ-(DL|IT)/.test(x.no) ? 'Daily Log' : 'PPM Checklist', no: x.no, n: x.eq + (x.tag ? ' [' + x.tag + ']' : ''), d: x.date, by: x.by, st: x.status, go: "GHQ.clView('" + x.id + "')" }); });
    dgItems.forEach(function (x) { if (x.can) rows.push({ t: 'DG Load Trial', no: x.no, n: x.dg || '', d: x.date, by: x.by || '', st: x.status, go: "GHQ.dgOpen('" + x.no + "')" }); });
    repItems.forEach(function (x) { if (x.can) rows.push({ t: x.type, no: x.no, n: x.type + ' ' + fmtDate(x.start, x.start), d: x.start, by: '', st: x.status, go: "GHQ.repOpen('" + x.no + "')" }); });
    sec.innerHTML = '<div class="section-title"><span>Pending Approvals</span><span style="color:' + (rows.length ? '#fbbf24' : '#34d399') + '">' + rows.length + ' for you</span></div>' +
      (rows.length ? rows.slice(0, 8).map(function (r) {
        return '<div class="task-card" onclick="' + esc(r.go) + '" style="background:var(--card-bg);border-radius:10px;padding:10px 12px;border:1px solid var(--border-gold);margin-bottom:8px;cursor:pointer"><div style="display:flex;justify-content:space-between;gap:8px"><b style="font-size:.84rem">' + esc(r.n) + '</b><span style="font-size:.68rem;color:var(--gold-light);white-space:nowrap">' + esc(r.st.replace('Pending ', 'Waiting: ')) + '</span></div><div style="font-size:.72rem;color:var(--text-muted)">' + esc(r.t) + ' · ' + esc(r.no) + (r.d ? ' · ' + esc(fmtDate(r.d, r.d)) : '') + (r.by ? ' · by ' + esc(r.by) : '') + '</div>' + notesHtml(r.no) + '</div>';
      }).join('') + (rows.length > 8 ? '<div class="ghq-note">+ ' + (rows.length - 8) + ' more — tap the bell</div>' : '') : '<div class="ghq-note" style="color:#34d399">Nothing is waiting for your approval ✔</div>');
  }
  function updateBell() {
    try { paintPendDash(); } catch (e) {}
    try { paintLateDash(); lateScan(); paintHoDash(); } catch (e) {}
    var b = document.querySelector('.action-btn .fa-bell'); b = b && b.parentNode; if (!b) return;
    var c = clItems.filter(function (r) { return r.can; }).length + dgItems.filter(function (r) { return r.can; }).length + repItems.filter(function (r) { return r.can; }).length, bd = b.querySelector('.ghq-badge');
    if (!b._ghq) { b._ghq = 1; b.style.position = 'relative'; b.setAttribute('onclick', ''); b.onclick = function () { if (!clItems.some(function (r) { return r.can; }) && dgItems.some(function (r) { return r.can; })) { openModule('screen-dg'); return; } if (!clItems.some(function (r) { return r.can; }) && repItems.some(function (r) { return r.can; })) { openModule('screen-reports'); return; } openModule('screen-ppm'); setTimeout(function () { var a = $('ppm-approvals'); if (a) a.scrollIntoView({ behavior: 'smooth' }); }, 150); }; }
    if (!bd) { bd = document.createElement('span'); bd.className = 'ghq-badge'; b.appendChild(bd); }
    bd.textContent = c > 9 ? '9+' : c; bd.style.display = c ? 'flex' : 'none';
  }
  function pullChecklists() {
    if (LOCAL || !session) return Promise.resolve();
    pullNotes(); pullRel(); hoPull();
    return api('cl_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.list)) return;
      clItems = r.list; LS.set('ghq_cl_items', clItems);
      clRej = {}; clItems.forEach(function (x) { if (x.status === 'Rejected') clRej[(x.eq + '|' + (x.loc || '')).toLowerCase() + '|' + x.date] = 1; });
      var seenN = LS.get('ghq_cl_seen', null), first = !seenN, todo = 0, msgs = [];
      seenN = seenN || {};
      clItems.forEach(function (x) {
        if (x.can && seenN['a' + x.id] !== x.status) { todo++; seenN['a' + x.id] = x.status; }
        if (session && x.by === session.name) {
          var prev = seenN['m' + x.id];
          if (prev !== x.status && (x.status === 'Approved' || x.status === 'Rejected') && !(first && !prev)) msgs.push(x.no + ' ' + x.status.toLowerCase());
          seenN['m' + x.id] = x.status;
        }
      });
      LS.set('ghq_cl_seen', seenN);
      if (todo) { toast('🔔 ' + todo + ' checklist' + (todo > 1 ? 's' : '') + ' waiting for your approval'); pushNotify('Checklist waiting for approval', todo + ' checklist' + (todo > 1 ? 's are' : ' is') + ' waiting for your approval', 101); }
      if (msgs.length) { if (!todo) toast('🔔 ' + msgs.join(', ')); pushNotify('Your checklist', msgs.join(', '), 102); }
      notifyCfg(seenN);
      updateBell(); rebuildPpmViews();
    }).catch(function () {});
  }

  /* ---------- tray notifications (native Android plugin "Notify"; harmless when it is not there) ---------- */
  function natNotify() { var c = window.Capacitor; return c && c.isNativePlatform && c.isNativePlatform() && c.Plugins && c.Plugins.Notify; }
  function pushNotify(title, body, id) { var P = natNotify(); if (P) try { P.show({ title: title, body: body, id: id || 0 }).catch(function () {}); } catch (e) {} }
  function notifyCfg(seenN) {                         // tells the background check who is logged in, which build is installed, and what was already notified
    var P = natNotify(); if (!P || LOCAL || !session) return;
    var bs = [window.GHQ_BUILD, (LS.get('ghq_bundle', null) || {}).version, BUILD].filter(function (x) { return x && /^\d+$/.test(String(x)); }).map(String).sort().pop() || '';
    var o = { api: API, name: session.name, pin: session.pin, upd: window.GHQ_UPDATE_URL || '', build: bs };
    if (seenN) o.seen = JSON.stringify(seenN);
    try { P.config(o).catch(function () {}); } catch (e) {}
  }
  function notifSetup() {
    var P = natNotify(); if (!P) { toast('Notifications work only in the installed app'); return; }
    P.status().then(function (r) {
      if (r && r.enabled) { toast('✔ Notifications are ON'); pushNotify('GHQ O&M', 'Test: notifications are working', 104); return; }
      return P.ask().then(function () { return new Promise(function (ok) { setTimeout(ok, 2500); }); }).then(function () { return P.status(); }).then(function (r2) {
        if (r2 && r2.enabled) { toast('✔ Notifications are ON'); return; }
        toast('Turn on "Allow notifications" in the settings page'); P.settings();
      });
    }).catch(function () { try { P.settings(); } catch (e) {} });
  }
  function rebuildPpmViews() { var sc = $('screen-ppm'); if (sc && sc.classList.contains('active')) { try { renderPPM(); } catch (e) {} } }

  /* ---------- DG & Fuel: monthly DG load trial checklist (Engineer/Admin/PM/APM start -> Supervisor fills -> Engineer -> PM/APM -> PDF) ---------- */
  var DGT = LS.get('ghq_dg_t', null), dgCtx = null;
  function dgWait(st) { return st === 'Awaiting readings' ? 'Supervisor (readings)' : st === 'Pending Engineer' ? 'Engineer' : st === 'Pending PM/APM' ? 'PM / APM' : ''; }
  function dgNum(x) { var v = parseFloat(String(x == null ? '' : x).replace(',', '.')); return isNaN(v) ? null : v; }
  function dgR(v, n) { return v == null || !isFinite(v) ? '' : Number(v.toFixed(n)); }
  function dgCalc(d) {                                     // same formulas as the Excel sheet
    var V = function (k) { var x = (d.vals || {})[k]; return x ? dgNum(x.v) : null; };
    function avg(a) { var t = a.filter(function (x) { return x != null; }); return t.length ? t.reduce(function (p, c) { return p + c; }, 0) / t.length : null; }
    var dur = null, m1 = /^(\d{1,2}):(\d\d)/.exec(d.start || ''), m2 = /^(\d{1,2}):(\d\d)/.exec(d.stop || '');
    if (m1 && m2) { dur = (+m2[1] * 60 + +m2[2]) - (+m1[1] * 60 + +m1[2]); if (dur < 0) dur += 1440; }
    var mf = dgNum(d.mf); if (mf == null) mf = 10;
    var units = (V(10) != null && V(9) != null) ? (V(10) - V(9)) * mf : null, dsl = (V(15) != null && V(16) != null) ? V(15) - V(16) : null;
    return { dur: dur == null ? '' : dur, avgV: dgR(avg([V(1), V(2), V(3)]), 1), avgI: dgR(avg([V(4), V(5), V(6)]), 1), units: dgR(units, 2), diesel: dgR(dsl, 2), upl: (units != null && dsl) ? dgR(units / dsl, 2) : '', ekw: (V(7) != null && dur != null) ? dgR(V(7) * dur / 60, 2) : '' };
  }
  function calcBlock(d) {
    var c = dgCalc(d);
    function row(l, u, v) { return '<div style="display:flex;justify-content:space-between;font-size:.8rem;padding:3px 0;color:#e2e8f0"><span>' + l + '</span><b style="color:var(--gold-light)">' + (v === '' ? '—' : esc(v)) + ' <small style="color:var(--text-muted)">' + u + '</small></b></div>'; }
    return '<div class="sub-section-header" style="margin-top:8px">Calculations (auto)</div>' + row('Trial duration', 'min', c.dur) + row('Average voltage', 'V', c.avgV) + row('Average current', 'A', c.avgI) +
      row('Total units generated', 'kWh', c.units) + row('Diesel consumed', 'ltr', c.diesel) + row('Units per litre', 'kWh/ltr', c.upl) + row('Energy check: kW × hours', 'kWh', c.ekw);
  }
  function renderDG() {
    var el = $('tab-dg-trial'); if (!el) return;
    var me = session && session.name, open = dgItems.filter(function (r) { return r.status !== 'Approved'; }), done = dgItems.filter(function (r) { return r.status === 'Approved'; });
    var h = '<div class="section-title"><span>DG Load Trial — monthly checklist</span><span style="font-size:0.72rem; color:var(--gold-primary)">' + open.filter(function (r) { return r.can; }).length + ' for you</span></div>';
    if (dgCanStart) h += '<button class="ghq-btn" style="margin:6px 0" onclick="GHQ.dgStart()"><i class="fa-solid fa-play"></i> Start load trial</button>';
    h += '<div class="sub-section-header" style="margin-top:8px">In progress</div>';
    h += open.length ? open.map(function (r) {
      return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-trial">' + esc(r.no) + '</span><span style="font-size:.72rem;color:var(--gold-light)">⏳ Waiting for ' + esc(dgWait(r.status)) + '</span></div>' +
        '<div class="op-item-title">' + esc(r.dg) + ' — Load trial</div><div class="op-item-desc">' + esc(fmtDate(r.date, r.date)) + ' · ' + esc(r.start) + ' · Started by ' + esc(r.by) + '</div>' +
        (r.fby ? '<div class="op-item-desc" style="font-size:.7rem;color:#34d399">✔ Supervisor: ' + esc(r.fby) + (r.eng ? ' · Engineer: ' + esc(r.eng) : '') + '</div>' : '') +
        (r.rem ? '<div class="op-item-desc" style="color:#f87171;font-size:.72rem">' + esc(r.rem) + '</div>' : '') +
        '<div class="op-item-foot"><span></span><button class="btn-gold-solid" onclick="GHQ.dgOpen(\'' + esc(r.no) + '\')">' + (r.can ? (r.status === 'Awaiting readings' ? 'Fill checklist' : 'Review &amp; approve') : 'View') + '</button></div></div>';
    }).join('') : '<div class="ghq-note">No load trial in progress.' + (dgCanStart ? '' : ' Engineer / Admin / PM / APM start a trial.') + '</div>';
    h += '<div class="sub-section-header" style="margin-top:14px">Completed (month wise)</div>';
    if (!done.length) h += '<div class="ghq-note">Approved checklists appear here.</div>';
    var MN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'], groups = {}, order = [];
    done.forEach(function (r) { var k = String(r.date).slice(0, 7); if (!groups[k]) { groups[k] = []; order.push(k); } groups[k].push(r); });
    order.sort().reverse().forEach(function (k) {
      h += '<div class="section-title" style="margin-top:8px"><span>' + MN[+k.slice(5, 7) - 1] + ' ' + k.slice(0, 4) + '</span><span style="font-size:.72rem;color:var(--cyan)">' + groups[k].length + '</span></div>';
      h += groups[k].map(function (r) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-trial">' + esc(r.no) + '</span><span style="font-size:.72rem;color:#34d399">✔ Approved</span></div>' +
          '<div class="op-item-title">' + esc(r.dg) + '</div><div class="op-item-desc">' + esc(fmtDate(r.date, r.date)) + ' · ' + esc(r.start) + ' · Supervisor ' + esc(r.fby) + ' · Eng ' + esc(r.eng) + ' · PM/APM ' + esc(r.pm) + '</div>' +
          '<div class="op-item-foot"><button class="btn-gold-outline" onclick="GHQ.dgOpen(\'' + esc(r.no) + '\')">View</button>' + (r.pdf ? '<button class="btn-gold-solid" onclick="GHQ.ppmPdf(\'' + esc(r.pdf) + '\')">Download PDF</button>' : '<span></span>') + '</div></div>';
      }).join('');
    });
    el.innerHTML = h;
  }
  function dgStart() {
    var n = new Date();
    modal('<h3 class="ghq-h3">Start DG load trial</h3><div class="ghq-note">A separate checklist opens for each DG. The Supervisor will fill it.</div>' +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">Trial date</label><input id="dg-date" type="date" class="ghq-input" value="' + ymdOf(n) + '"></div><div><label class="ghq-lbl">Start time</label><input id="dg-time" type="time" class="ghq-input" value="' + p2(n.getHours()) + ':' + p2(n.getMinutes()) + '"></div></div>' +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">DG No. 1</label><input id="dg-1" class="ghq-input" value="DG-01"></div><div><label class="ghq-lbl">DG No. 2 (optional)</label><input id="dg-2" class="ghq-input" value="DG-02"></div></div>' +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.dgStartSubmit()">Open checklists</button></div>');
  }
  function dgStartSubmit() {
    var dgs = [$('dg-1').value, $('dg-2').value].map(function (x) { return x.trim(); }).filter(Boolean);
    if (!dgs.length) { toast('Enter the DG number'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    api('dg_start', { date: $('dg-date').value, start: $('dg-time').value, dgs: dgs }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      closeModal(); toast('✔ ' + r.nos.join(', ') + ' opened for the Supervisor'); return pullDg();
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); });
  }
  function dgOpen(no) {
    if (!navigator.onLine) { toast('Internet required'); return; }
    modal('<div class="ghq-note">Loading…</div>');
    api('dg_get', { no: no }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      DGT = r.t; LS.set('ghq_dg_t', DGT);
      var d = r.d || {}, draft = LS.get('ghq_dg_draft_' + no, null);
      if (r.status === 'Awaiting readings' && r.can && draft) d = draft;
      dgCtx = { no: no, r: r, d: d, edit: r.status === 'Awaiting readings' && r.can };
      dgForm();
    }).catch(function (e) { closeModal(); toast('Could not open: ' + (e && e.message || e)); });
  }
  function dgForm() {
    var c = dgCtx, r = c.r, d = c.d, t = DGT, ed = c.edit; d.vals = d.vals || {};
    var h = '<h3 class="ghq-h3">' + esc(r.no) + '</h3><div class="ghq-note"><b>' + esc(t.title) + '</b><br>Status: <b>' + esc(r.status) + '</b>' + (r.fby ? '<br>✔ Supervisor: ' + esc(r.fby) : '') + (r.eng ? ' · ✔ Engineer: ' + esc(r.eng) : '') + (r.pm ? ' · ✔ PM/APM: ' + esc(r.pm) : '') + (r.rem ? '<br><span style="color:#f87171">' + esc(r.rem) + '</span>' : '') + '</div>' +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">Date</label><input class="ghq-input" value="' + esc(d.date) + '" readonly></div><div><label class="ghq-lbl">DG No.</label><input class="ghq-input" value="' + esc(d.dg) + '" readonly></div></div>' +
      '<label class="ghq-lbl">Location</label><input class="ghq-input" value="' + esc(d.loc || t.loc) + '" readonly>' +
      '<div class="ghq-grid2"><div><label class="ghq-lbl">Start time</label><input id="dgf-start" type="time" class="ghq-input dg-in" value="' + esc(d.start || '') + '"' + (ed ? '' : ' readonly') + '></div><div><label class="ghq-lbl">Stop time</label><input id="dgf-stop" type="time" class="ghq-input dg-in" value="' + esc(d.stop || '') + '"' + (ed ? '' : ' readonly') + '></div></div>';
    t.sections.forEach(function (sec) {
      h += '<div class="sub-section-header" style="margin-top:8px">' + esc(sec.h) + '</div>';
      sec.items.forEach(function (it) {
        var x = d.vals[it.sr] || {};
        h += '<div class="dg-item" data-sr="' + it.sr + '" style="border-bottom:1px dashed rgba(212,175,55,.2);padding:8px 0"><div style="font-size:.82rem;color:#e2e8f0">' + it.sr + '. ' + esc(it.p) + (it.u ? ' <small style="color:var(--text-muted)">(' + esc(it.u) + ')</small>' : '') + '</div>' +
          (it.ref ? '<div style="font-size:.68rem;color:var(--text-muted);margin-bottom:4px">Reference: ' + esc(it.ref) + '</div>' : '') +
          '<input class="ghq-input dg-v dg-in" inputmode="decimal" placeholder="Reading" value="' + esc(x.v || '') + '"' + (ed ? '' : ' readonly') + '>' +
          '<div style="display:flex;gap:6px;margin:6px 0">' + ['OK', 'NOT OK', 'N/A'].map(function (o) { return '<button type="button" class="cl-b' + (x.s === o ? ' on' : '') + '" data-c="' + (o === 'NOT OK' ? 'bad' : o === 'N/A' ? 'na' : 'ok') + '" data-s="' + o + '"' + (ed ? ' onclick="GHQ.dgSet(this)"' : ' disabled') + '>' + o + '</button>'; }).join('') + '</div>' +
          '<input class="ghq-input dg-r dg-in" placeholder="Remarks" value="' + esc(x.r || '') + '"' + (ed ? '' : ' readonly') + '></div>';
      });
    });
    h += '<label class="ghq-lbl" style="margin-top:8px">Meter multiplying factor (MF)</label><input id="dgf-mf" class="ghq-input dg-in" inputmode="decimal" value="' + esc(d.mf == null ? t.mf : d.mf) + '"' + (ed ? '' : ' readonly') + '>' +
      '<div id="dg-calc">' + calcBlock(d) + '</div>' +
      '<label class="ghq-lbl" style="margin-top:8px">Overall remarks (optional)</label><input id="dgf-note" class="ghq-input dg-in" value="' + esc(d.note || '') + '"' + (ed ? '' : ' readonly') + '>';
    if (ed) h += sigPad('sig-dg') + '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close (draft saved)</button><button class="ghq-btn" onclick="GHQ.dgSubmit()">Submit for approval</button></div>';
    else if (r.can) h += '<label class="ghq-lbl" style="margin-top:8px">Reason (needed only to send back)</label><input id="cv-note" class="ghq-input" placeholder="Reason">' + sigPad('sig-dg') +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.dgAct(\'reject\')">Send back</button><button class="ghq-btn" onclick="GHQ.dgAct(\'approve\')">Approve</button></div><button class="ghq-btn ghost" style="margin-top:6px" onclick="GHQ.closeModal()">Close</button>';
    else h += '<button class="ghq-btn ghost" style="margin-top:8px" onclick="GHQ.closeModal()">Close</button>';
    modal(h);
    if (ed) document.querySelectorAll('.ghq-ov-card .dg-in').forEach(function (i) { i.addEventListener('input', dgLive); });
  }
  function dgRead() {                                      // current form -> data object
    var d = JSON.parse(JSON.stringify(dgCtx.d)); d.vals = {};
    d.start = $('dgf-start').value; d.stop = $('dgf-stop').value; d.mf = $('dgf-mf').value; d.note = $('dgf-note').value.trim();
    document.querySelectorAll('.dg-item').forEach(function (it) {
      var on = it.querySelector('.cl-b.on');
      d.vals[it.getAttribute('data-sr')] = { v: it.querySelector('.dg-v').value.trim(), s: on ? on.getAttribute('data-s') : '', r: it.querySelector('.dg-r').value.trim() };
    });
    return d;
  }
  function dgLive() {
    if (!dgCtx || !dgCtx.edit) return;
    var d = dgRead(); LS.set('ghq_dg_draft_' + dgCtx.no, d);
    var b = $('dg-calc'); if (b) b.innerHTML = calcBlock(d);
  }
  function dgSet(btn) { var row = btn.parentNode; Array.prototype.forEach.call(row.children, function (b) { b.classList.remove('on'); }); btn.classList.add('on'); row.parentNode.style.background = ''; dgLive(); }
  function dgSubmit() {
    var d = dgRead(), bad = 0, first = null;
    if (!d.start || !d.stop) { toast('Enter the start and stop time'); return; }
    document.querySelectorAll('.dg-item').forEach(function (it) {
      var x = d.vals[it.getAttribute('data-sr')], miss = !x.s || (x.s !== 'N/A' && x.v === '');
      it.style.background = miss ? 'rgba(248,113,113,.12)' : ''; if (miss) { bad++; if (!first) first = it; }
    });
    if (bad) { toast('Fill reading and OK / NOT OK for ' + bad + ' more point' + (bad > 1 ? 's' : '')); if (first) first.scrollIntoView({ block: 'center' }); return; }
    var sg = sigGet('sig-dg'); if (!sg && !confirm('You have not signed. Submit without signature?')) return;
    d.sig = sg;
    if (!navigator.onLine) { toast('Internet required to submit — draft is saved'); return; }
    api('dg_submit', { no: dgCtx.no, d: d }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      LS.set('ghq_dg_draft_' + dgCtx.no, null); closeModal(); dgCtx = null; toast('✔ Submitted — sent to Engineer for approval'); return pullDg();
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required — draft is saved' : 'Error: ' + (e && e.message || e)); });
  }
  function dgAct(act) {
    var note = ($('cv-note') || {}).value || '';
    if (act === 'reject' && !note.trim()) { toast('Enter the reason to send back'); return; }
    var sg = act === 'approve' ? sigGet('sig-dg') : '';
    if (act === 'approve' && !sg && !confirm('You have not signed. Approve without signature?')) return;
    toast('Please wait…');
    api('dg_act', { no: dgCtx.no, act: act, note: note.trim(), sig: sg }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      closeModal(); dgCtx = null;
      toast(r.status === 'Approved' ? '✔ Approved — final PDF created' : act === 'reject' ? 'Sent back to the Supervisor' : '✔ Approved — sent to PM / APM');
      return pullDg();
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); });
  }
  function pullDg() {
    if (LOCAL || !session) return Promise.resolve();
    return api('dg_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.list)) return;
      dgItems = r.list; dgCanStart = !!r.canStart; LS.set('ghq_dg_items', dgItems);
      var seenN = LS.get('ghq_dg_seen', {}), todo = 0;
      dgItems.forEach(function (x) { if (x.can && seenN[x.no] !== x.status) { todo++; seenN[x.no] = x.status; } });
      LS.set('ghq_dg_seen', seenN);
      if (todo) toast('🔔 ' + todo + ' DG load trial checklist' + (todo > 1 ? 's' : '') + ' need your action');
      updateBell();
      var sc = $('screen-dg'); if (sc && sc.classList.contains('active')) renderDG();
    }).catch(function () {});
  }

  /* ---------- O&M Reports: DSR / WSR / MMR (auto draft -> Engineer checks & edits -> PM/APM approves -> PDF + Excel) ---------- */
  var repItems = LS.get('ghq_rep_items', []), repInfo = LS.get('ghq_rep_info', { canGen: false, canDl: false, tpl: {} }), repCtx = null, repExtra = {};
  var P6 = ['GHQ', 'NMAEYC', 'HELIPAD', 'Facade Light & Logo', 'MMR Room', 'EV Charging'], PC = ['B', 'C', 'D', 'E', 'F', 'G'];
  var EQ_OPTS = P6.concat(['Transformer', 'LT Panel', 'APFC Panel', 'UPS', 'HVAC', 'Lift', 'Fire Fighting', 'Other']);
  var REPN = { DSR: 'Daily Status Report', WSR: 'Weekly Status Report', MMR: 'Monthly Maintenance Report' };
  function canRepDl() { return !!session && !(session.role === 'staff' && !isSupervisor()); }
  function repWait(st) { return st === 'Pending Engineer' ? 'Engineer' : st === 'Pending PM/APM' ? 'PM / APM' : ''; }
  function renderRep() {
    try {                                              // DSR is discontinued: hide its tab, open WSR
      var db = document.querySelector('#screen-reports .cat-tab-btn[onclick*="tab-rep-dsr"]'), wb = document.querySelector('#screen-reports .cat-tab-btn[onclick*="tab-rep-wsr"]');
      if (db && db.style.display !== 'none') { db.style.display = 'none'; var dp = $('tab-rep-dsr'); if (dp) { dp.classList.remove('active'); dp.style.display = 'none'; } if (wb && window.switchTab) window.switchTab('screen-reports', 'tab-rep-wsr', wb); }
    } catch (e) {}
    ['WSR', 'MMR'].forEach(function (t) {
      var el = $('tab-rep-' + t.toLowerCase()); if (!el) return;
      var list = repItems.filter(function (r) { return r.type === t; }), now = new Date(), h = '';
      h += '<div class="section-title"><span>' + REPN[t] + '</span><span style="font-size:.72rem;color:var(--cyan)">' + list.filter(function (r) { return r.can; }).length + ' for you</span></div>';
      if ((t === 'DSR' || t === 'WSR') && repInfo.start && ymdOf(now) < repInfo.start) {          // DSR / WSR switched off until the start date
        el.innerHTML = h + '<div class="ghq-note">' + REPN[t] + ' will start from <b>' + esc(fmtDate(repInfo.start, repInfo.start)) + '</b>. Nothing to fill in until then.</div>'; return;
      }
      if (repInfo.canGen) {
        var inp = t === 'MMR' ? '<input id="rg-' + t + '" type="month" class="ghq-input" value="' + now.getFullYear() + '-' + p2(now.getMonth() + 1) + '">' : '<input id="rg-' + t + '" type="date" class="ghq-input" value="' + ymdOf(now) + '">';
        h += '<div class="ghq-note">A draft is created automatically every morning. To make one now, choose ' + (t === 'DSR' ? 'the date' : t === 'WSR' ? 'the Monday of the week' : 'the month') + ':</div><div class="ghq-grid2">' + inp + '<button class="ghq-btn" onclick="GHQ.repGen(\'' + t + '\')">Generate draft</button></div>';
        if (!(repInfo.tpl || {})[t]) h += '<div class="ghq-note" style="color:#f87171">Template link for ' + t + ' is missing (ReportTemplates tab) — PDF / Excel cannot be created yet.</div>';
      }
      h += list.length ? list.map(function (r) {
        var per = r.type === 'DSR' ? fmtDate(r.start, r.start) : fmtDate(r.start, r.start) + ' → ' + fmtDate(r.end, r.end);
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(r.no) + '</span>' +
          (r.status === 'Approved' ? '<span style="font-size:.72rem;color:#34d399">✔ Approved</span>' : '<span style="font-size:.72rem;color:var(--gold-light)">⏳ Waiting for ' + esc(repWait(r.status)) + '</span>') + '</div>' +
          '<div class="op-item-title">' + esc(per) + '</div>' +
          (r.eng ? '<div class="op-item-desc" style="font-size:.7rem;color:#34d399">✔ Engineer: ' + esc(r.eng) + (r.pm ? ' · PM/APM: ' + esc(r.pm) : '') + '</div>' : '') +
          (r.rem ? '<div class="op-item-desc" style="color:#f87171;font-size:.72rem">' + esc(r.rem) + '</div>' : '') +
          '<div class="op-item-foot"><button class="btn-gold-outline" onclick="GHQ.repOpen(\'' + esc(r.no) + '\')">' + (r.can ? (r.canEdit ? 'Check &amp; edit' : 'Review') : 'View') + '</button>' +
          (r.status === 'Approved' && !r.files && ['admin', 'ril', 'engineer', 'pm', 'apm'].indexOf(session && session.role) >= 0 ? '<button class="btn-gold-solid" onclick="GHQ.repRegen(\'' + esc(r.no) + '\')">Create files again</button>' : '') + (r.status === 'Approved' && r.files && canRepDl() ? '<span style="display:flex;gap:6px"><button class="btn-gold-solid" onclick="GHQ.repDl(\'' + esc(r.no) + '\',\'pdf\')">PDF</button><button class="btn-gold-solid" onclick="GHQ.repDl(\'' + esc(r.no) + '\',\'xlsx\')">Excel</button></span>' : '<span></span>') + '</div></div>';
      }).join('') : '<div class="ghq-note">No report yet.</div>';
      el.innerHTML = h;
    });
  }
  function repGen(t) {
    var v = ($('rg-' + t) || {}).value; if (!v) { toast('Select the date / month'); return; }
    toast('Creating draft…');
    api('rep_generate', { type: t, start: t === 'MMR' ? v + '-01' : v }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error'); toast('✔ Draft ' + r.no + ' created'); return pullRep();
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); });
  }
  function pullRep() {
    if (LOCAL || !session) return Promise.resolve();
    return api('rep_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.list)) return;
      repItems = r.list; repInfo = { canGen: !!r.canGen, canDl: !!r.canDl, tpl: r.tpl || {}, start: r.start || '' }; LS.set('ghq_rep_items', repItems); LS.set('ghq_rep_info', repInfo);
      var seenN = LS.get('ghq_rep_seen', {}), todo = 0;
      repItems.forEach(function (x) { if (x.can && seenN[x.no] !== x.status) { todo++; seenN[x.no] = x.status; } });
      LS.set('ghq_rep_seen', seenN);
      if (todo) toast('🔔 ' + todo + ' report' + (todo > 1 ? 's' : '') + ' waiting for your approval');
      updateBell();
      var sc = $('screen-reports'); if (sc && sc.classList.contains('active') && !repCtx) renderRep();
    }).catch(function () {});
  }
  function repRegen(no) {
    toast('Creating PDF and Excel — please wait…');
    api('rep_regen', { no: no }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); toast(r.fileError ? 'Some files failed: ' + r.fileError : '✔ PDF and Excel are ready'); return pullRep().then(renderRep); }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function repDl(no, kind) {
    if (!canRepDl()) { toast('Download is not allowed'); return; }
    toast('Preparing ' + (kind === 'xlsx' ? 'Excel' : 'PDF') + '…');
    api('rep_file', { no: no, kind: kind }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var bin = atob(r.b64), bytes = new Uint8Array(bin.length); for (var k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
      return saveBytes(r.name, r.mime || 'application/octet-stream', bytes);
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Could not download: ' + (e && e.message || e)); });
  }
  /* --- editor --- */
  function rcv(a) { var v = repCtx.cells[a]; return v == null ? '' : String(v).replace(/^[dt]:/, ''); }
  function rnum(a) { var v = repCtx.cells[a]; if (v === '' || v == null) return null; var n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.')); return isNaN(n) ? null : n; }
  function rtm(a) { var m = /^t:(\d{1,2}):(\d\d)$/.exec(String(repCtx.cells[a] || '')); return m ? +m[1] * 60 + +m[2] : null; }
  function rfld(a, l, t, opts, wide) {
    var ro = !repCtx.edit, h = '<div' + (wide ? ' style="grid-column:1/-1"' : '') + '><label class="ghq-lbl" style="font-size:.66rem">' + esc(l) + '</label>';
    if (t === 'sel') { var cur = rcv(a), list = opts.slice(); if (cur && list.indexOf(cur) < 0) list.push(cur); h += '<select class="cal-select rp" data-a="' + a + '" data-t="sel" style="width:100%"' + (ro ? ' disabled' : '') + '><option value=""></option>' + list.map(function (o) { return '<option' + (cur === o ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>'; }
    else if (t === 'area') h += '<textarea class="ghq-input rp" data-a="' + a + '" data-t="text" rows="2"' + (ro ? ' readonly' : '') + '>' + esc(rcv(a)) + '</textarea>';
    else h += '<input class="ghq-input rp" data-a="' + a + '" data-t="' + (t === 'eq' ? 'text' : t || 'text') + '"' + (t === 'num' ? ' inputmode="decimal"' : '') + (t === 'date' ? ' type="date"' : t === 'time' ? ' type="time"' : '') + (t === 'eq' ? ' list="rp-eq"' : '') + ' value="' + esc(rcv(a)) + '"' + (ro ? ' readonly' : '') + '>';
    return h + '</div>';
  }
  function rcalc(key, label, unit) { return '<div style="display:flex;justify-content:space-between;font-size:.76rem;color:#e2e8f0;padding:2px 0"><span>' + esc(label) + '</span><b style="color:var(--gold-light)"><span class="rc" data-c="' + key + '">—</span> <small style="color:var(--text-muted)">' + (unit || '') + '</small></b></div>'; }
  function rhead(t) { return '<div class="sub-section-header" style="margin-top:12px">' + esc(t) + '</div>'; }
  function rcard(title, inner) { return '<div style="border:1px solid rgba(212,175,55,.18);border-radius:10px;padding:8px;margin:6px 0"><div style="font-size:.78rem;color:var(--gold-light);margin-bottom:4px">' + title + '</div><div class="ghq-grid2">' + inner + '</div></div>'; }
  function rrows(sec, r0, max, cols) {                 // how many repeating rows to show (filled ones + 1 blank + added)
    var last = -1; for (var i = 0; i < max; i++) { if (cols.some(function (c) { return rcv(c + (r0 + i)) !== ''; })) last = i; }
    return Math.min(max, last + 2 + (repExtra[sec] || 0));
  }
  function raddBtn(sec) { return repCtx.edit ? '<button class="ghq-btn ghost" style="margin-top:4px" onclick="GHQ.repAddRow(\'' + sec + '\')">+ Add row</button>' : ''; }
  function rgrid(r0, days, startDate) {
    var h = '<div style="overflow-x:auto"><table style="border-collapse:collapse;font-size:.7rem;color:#e2e8f0"><tr><th style="padding:3px 6px;text-align:left">Date</th>' + P6.map(function (p) { return '<th style="padding:3px 4px;min-width:78px">' + esc(p) + '</th>'; }).join('') + '<th style="padding:3px 6px">Total</th></tr>';
    for (var i = 0; i < days; i++) {
      var d = new Date(parseYmd(startDate).getTime() + i * 864e5), r = r0 + i;
      h += '<tr><td style="padding:2px 6px;white-space:nowrap">' + ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + p2(d.getDate()) + '</td>' + PC.map(function (c) { return '<td style="padding:1px"><input class="ghq-input rp" style="padding:4px;width:78px" inputmode="decimal" data-a="' + c + r + '" data-t="num" value="' + esc(rcv(c + r)) + '"' + (repCtx.edit ? '' : ' readonly') + '></td>'; }).join('') + '<td style="padding:2px 6px"><b class="rc" data-c="rt' + r + '">—</b></td></tr>';
    }
    return h + '<tr><td style="padding:3px 6px"><b>TOTAL</b></td>' + PC.map(function (c) { return '<td style="padding:3px;text-align:center"><b class="rc" data-c="ct' + c + '">—</b></td>'; }).join('') + '<td style="padding:3px 6px"><b class="rc" data-c="ctall">—</b></td></tr></table></div>';
  }
  function rform() {
    var c = repCtx, t = c.type, h = '<datalist id="rp-eq">' + EQ_OPTS.map(function (o) { return '<option value="' + esc(o) + '">'; }).join('') + '</datalist>';
    h += '<h3 class="ghq-h3">' + esc(c.no) + '</h3><div class="ghq-note"><b>' + esc(REPN[t]) + '</b> · ' + esc(fmtDate(c.start, c.start)) + (t === 'DSR' ? '' : ' → ' + esc(fmtDate(c.end, c.end))) + '<br>Status: <b>' + esc(c.status) + '</b>' + (c.eng ? '<br>✔ Engineer: ' + esc(c.eng) : '') + (c.pm ? ' · ✔ PM/APM: ' + esc(c.pm) : '') + (c.rem ? '<br><span style="color:#f87171">' + esc(c.rem) + '</span>' : '') +
      (c.edit ? '<br>Numbers are filled automatically from the app. Check them and correct anything that is wrong.' : '') + '</div>';
    var pairs = '<div class="ghq-grid2">' + (t === 'DSR' ? rfld('E3', 'Shift', 'sel', ['General', 'Morning', 'Evening', 'Night']) : '') + rfld('B4', 'Prepared by', 'text') + (t === 'DSR' ? '' : rfld('E4', 'Checked by', 'text')) + '</div>';
    h += pairs;
    if (t === 'DSR') {
      h += rhead('A. Meter readings & energy consumption');
      P6.forEach(function (p, i) { var r = 8 + i; h += rcard(esc(p) + ' — consumption <b class="rc" data-c="dc' + r + '">—</b> kWh', rfld('B' + r, 'Opening (kWh)', 'num') + rfld('C' + r, 'Closing (kWh)', 'num') + rfld('E' + r, 'Max demand (kVA)', 'num') + rfld('F' + r, 'Avg PF', 'num') + rfld('G' + r, 'Avg voltage (V)', 'num') + rfld('H' + r, 'Status', 'sel', ['Running', 'Standby', 'Off', 'Under Maintenance', 'Breakdown']) + rfld('I' + r, 'Remarks', 'text', null, true)); });
      h += rcalc('dtot', 'TOTAL consumption', 'kWh');
      h += rhead('B. Breakdown / fault log');
      var nf = rrows('f', 18, 5, ['A', 'B']); for (var i = 0; i < nf; i++) { var r = 18 + i; h += rcard('Fault ' + (i + 1) + ' — downtime <b class="rc" data-c="fd' + r + '">—</b> hrs', rfld('A' + r, 'Point / equipment', 'eq', null, true) + rfld('B' + r, 'Fault / complaint', 'text', null, true) + rfld('C' + r, 'Start time', 'time') + rfld('D' + r, 'End time', 'time') + rfld('F' + r, 'Root cause', 'text') + rfld('G' + r, 'Action taken', 'text') + rfld('H' + r, 'Attended by', 'text') + rfld('I' + r, 'Status', 'sel', ['Open', 'Closed'])); }
      h += raddBtn('f') + rcalc('fcount', 'Total breakdowns', 'nos') + rcalc('fdt', 'Total downtime', 'hrs');
      h += rhead('C. Preventive maintenance done today');
      var np = rrows('p', 27, 4, ['A', 'B']); for (var j = 0; j < np; j++) { var q = 27 + j; h += rcard('PM ' + (j + 1), rfld('A' + q, 'Point / equipment', 'eq', null, true) + rfld('B' + q, 'PM activity', 'text', null, true) + rfld('E' + q, 'Status', 'sel', ['Planned', 'Done', 'Pending']) + rfld('F' + q, 'Done by', 'text') + rfld('G' + q, 'Remarks', 'text', null, true)); }
      h += raddBtn('p');
      h += rhead('D. Equipment status');
      ['Transformer', 'LT Panel', 'APFC Panel', 'UPS', 'HVAC', 'Lift', 'Fire Fighting System', 'EV Chargers', 'Helipad Lights'].forEach(function (n, i) { var r2 = 34 + i; h += rcard(esc(n), rfld('B' + r2, 'Status', 'sel', ['Running', 'Standby', 'Off', 'Under Maintenance', 'Breakdown']) + rfld('C' + r2, 'Remarks', 'text')); });
      h += rhead('E. Complaints, safety & manpower') + '<div class="ghq-grid2">' + [['Complaints received (nos)', 45], ['Complaints closed (nos)', 46], ['Complaints open (nos)', 47], ['Safety incidents (nos)', 48], ['Near misses (nos)', 49], ['Permit to Work issued (nos)', 50], ['Manpower present (nos)', 51], ['Manpower absent (nos)', 52]].map(function (x) { return rfld('B' + x[1], x[0], 'num'); }).join('') + '</div>';
      h += rhead('F. Other') + rfld('B55', 'Spares / consumables used', 'area') + rfld('B56', 'General remarks', 'area') + rfld('B57', 'Plan for tomorrow', 'area');
    } else {
      var W = t === 'WSR', days = W ? 7 : dayCount(c.start, c.end), r0 = W ? 20 : 44, fr = W ? 30 : 54, fmax = W ? 8 : 15, pr = W ? 41 : 72, pmax = W ? 10 : 15;
      h += rhead('A. Daily energy consumption (kWh)') + rgrid(9, days, c.start);
      h += rhead('B. Point-wise summary');
      P6.forEach(function (p, i) { var r = r0 + i; h += rcard(esc(p) + ' — total <b class="rc" data-c="pt' + i + '">—</b> kWh', rfld('H' + r, W ? 'Previous week (kWh)' : 'Previous month (kWh)', 'num') + '<div style="font-size:.7rem;color:var(--text-muted)">Avg/day <b class="rc" data-c="pa' + i + '">—</b> · Peak day <b class="rc" data-c="pk' + i + '">—</b> · Share <b class="rc" data-c="ps' + i + '">—</b> · Change <b class="rc" data-c="pc' + i + '">—</b></div>'); });
      h += rcalc('ptall', 'TOTAL consumption (all points)', 'kWh');
      h += rhead(W ? 'C. Breakdown summary' : 'C. Breakdown analysis');
      var nf2 = rrows('f', fr, fmax, ['C', 'D']); for (var k = 0; k < nf2; k++) { var r3 = fr + k; h += rcard('Breakdown ' + (k + 1), rfld('B' + r3, 'Date', 'date') + rfld('C' + r3, 'Point / equipment', 'eq') + rfld('D' + r3, 'Fault / complaint', 'text', null, true) + rfld('E' + r3, 'Downtime (hrs)', 'num') + rfld('F' + r3, 'Root cause', 'text') + rfld('G' + r3, 'Action taken', 'text') + rfld('H' + r3, 'Status', 'sel', ['Open', 'Closed'])); }
      h += raddBtn('f');
      h += rhead('D. Preventive maintenance — planned vs actual');
      var np2 = rrows('p', pr, pmax, ['C', 'D']); for (var m = 0; m < np2; m++) { var r4 = pr + m; h += rcard('PM ' + (m + 1), rfld('B' + r4, 'Planned date', 'date') + rfld('C' + r4, 'Point / equipment', 'eq') + rfld('D' + r4, 'PM activity', 'text', null, true) + rfld('E' + r4, 'Status', 'sel', ['Planned', 'Done', 'Pending']) + rfld('F' + r4, 'Done by', 'text') + rfld('G' + r4, 'Remarks', 'text', null, true)); }
      h += raddBtn('p');
      h += rhead('KPIs (automatic)') + rfld(W ? 'C53' : 'C89', 'Number of points / critical equipment monitored', 'num', null, true) + rcalc('k1', 'Breakdown count', 'nos') + rcalc('k2', 'Total downtime', 'hrs') + rcalc('k3', 'MTTR', 'hrs') + (W ? '' : rcalc('k4', 'MTBF', 'hrs')) + rcalc('k5', 'Equipment availability', '') + rcalc('k6', 'Open jobs', 'nos') + rcalc('k7', 'PM planned', 'nos') + rcalc('k8', 'PM done', 'nos') + rcalc('k9', 'PM compliance', '');
      if (W) {
        h += rhead('E. Pending / open jobs'); var no = rrows('o', 65, 6, ['B', 'D']); for (var o = 0; o < no; o++) { var r5 = 65 + o; h += rcard('Job ' + (o + 1), rfld('B' + r5, 'Job description', 'text', null, true) + rfld('D' + r5, 'Point / equipment', 'eq') + rfld('E' + r5, 'Reason for delay', 'text') + rfld('G' + r5, 'Target date', 'date') + rfld('H' + r5, 'Responsible', 'text') + rfld('I' + r5, 'Remarks', 'text', null, true)); }
        h += raddBtn('o') + rhead('F. Complaints, safety, spares & plan');
        [['Complaints received / closed (nos)', 73], ['Average complaint response time (hrs)', 74], ['Safety observations / toolbox talk', 75], ['Spares requirement / indent', 76], ['Remarks', 77], ['Plan for next week', 78]].forEach(function (x) { h += rfld('D' + x[1], x[0], 'area'); });
      } else {
        h += rhead('E. Maintenance cost (Rs)'); ['Spares & consumables', 'AMC / contractor', 'Repairs', 'Other'].forEach(function (n, i) { var r6 = 102 + i; h += rcard(esc(n) + ' — variance <b class="rc" data-c="cv' + r6 + '">—</b>', rfld('B' + r6, 'Budget (Rs)', 'num') + rfld('C' + r6, 'Actual (Rs)', 'num') + rfld('E' + r6, 'Remarks', 'text', null, true)); });
        h += rhead('F. Statutory / AMC compliance'); ['Fire safety / fire NOC', 'Lift inspection & licence', 'Transformer / HT testing', 'Earth pit testing', 'Thermography of panels', 'Meter / instrument calibration', 'EV charger service', 'AMC contracts review'].forEach(function (n, i) { var r7 = 110 + i; h += rcard(esc(n), rfld('B' + r7, 'Due date', 'date') + rfld('C' + r7, 'Done date', 'date') + rfld('D' + r7, 'Status', 'sel', ['Done', 'Pending', 'Not Due']) + rfld('E' + r7, 'Remarks', 'text')); });
        h += rhead('G. Other reporting'); ['Executive summary', 'Root cause analysis & corrective actions', 'Inventory / spares status', 'Safety report (incidents, audits, training)', 'Manpower (attendance, overtime, training)', 'Improvement / energy-saving proposals', 'Plan for next month'].forEach(function (n, i) { h += rfld('B' + (120 + i), n, 'area'); });
      }
    }
    if (c.edit) h += '<div class="ghq-grid2" style="margin-top:12px"><button class="ghq-btn ghost" onclick="GHQ.repSave()">Save changes</button><button class="ghq-btn" onclick="GHQ.repAct(\'approve\')">Approve → PM / APM</button></div><button class="ghq-btn ghost" style="margin-top:6px" onclick="GHQ.repClose()">Close</button>';
    else if (c.can) h += '<label class="ghq-lbl" style="margin-top:12px">Reason (needed only to send back)</label><input id="cv-note" class="ghq-input" placeholder="Reason"><div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.repAct(\'reject\')">Send back</button><button class="ghq-btn" onclick="GHQ.repAct(\'approve\')">Approve &amp; create PDF + Excel</button></div><button class="ghq-btn ghost" style="margin-top:6px" onclick="GHQ.repClose()">Close</button>';
    else h += '<button class="ghq-btn ghost" style="margin-top:12px" onclick="GHQ.repClose()">Close</button>';
    modal(h);
    var card = document.querySelector('.ghq-ov-card'); if (card) { card.style.maxWidth = '640px'; card.style.width = '96vw'; }
    document.querySelectorAll('.ghq-ov-card .rp').forEach(function (i) { i.addEventListener('input', repLive); i.addEventListener('change', repLive); });
    repLive();
  }
  function dayCount(a, b) { return Math.round((parseYmd(b) - parseYmd(a)) / 864e5) + 1; }
  function repCollect() {
    var cl = JSON.parse(JSON.stringify(repCtx.cells));
    document.querySelectorAll('.ghq-ov-card .rp').forEach(function (i) {
      var a = i.getAttribute('data-a'), t = i.getAttribute('data-t'), v = (i.value || '').trim();
      if (t === 'num') { var n = parseFloat(v.replace(',', '.')); v = v !== '' && !isNaN(n) ? n : v; }
      else if (i.type === 'date') v = v ? 'd:' + v : '';
      else if (i.type === 'time') v = v ? 't:' + v : '';
      cl[a] = v;
    });
    repCtx.cells = cl; return cl;
  }
  function repLive() {
    if (!repCtx) return; if (repCtx.edit) repCollect();
    var R = {}, W = repCtx.type === 'WSR', M = repCtx.type === 'MMR';
    function f(v, n) { return v === '' || v == null || !isFinite(v) ? '—' : String(Math.round(v * Math.pow(10, n === undefined ? 2 : n)) / Math.pow(10, n === undefined ? 2 : n)); }
    function pct(v) { return v === '' || v == null || !isFinite(v) ? '—' : (Math.round(v * 1000) / 10) + '%'; }
    if (repCtx.type === 'DSR') {
      var tot = 0; for (var r = 8; r <= 13; r++) { var o = rnum('B' + r), cl = rnum('C' + r); R['dc' + r] = (o == null || cl == null) ? '—' : f(cl - o); if (o != null && cl != null) tot += cl - o; }
      R.dtot = f(tot); var cnt = 0, dt = 0;
      for (var q = 18; q <= 22; q++) { var a = rtm('C' + q), b = rtm('D' + q); if (rcv('A' + q) !== '') cnt++; if (a != null && b != null) { var h2 = Math.round((((b - a) % 1440 + 1440) % 1440) / 60 * 100) / 100; R['fd' + q] = f(h2); dt += h2; } else R['fd' + q] = '—'; }
      R.fcount = String(cnt); R.fdt = f(dt);
    } else {
      var days = W ? 7 : dayCount(repCtx.start, repCtx.end), colT = [0, 0, 0, 0, 0, 0], colN = [0, 0, 0, 0, 0, 0], colMax = [null, null, null, null, null, null], all = 0, rowTots = [];
      for (var i = 0; i < days; i++) { var rr = 9 + i, rs = 0, rn = 0; PC.forEach(function (c, j) { var v = rnum(c + rr); if (v != null) { colT[j] += v; colN[j]++; rs += v; rn++; if (colMax[j] == null || v > colMax[j]) colMax[j] = v; } }); R['rt' + rr] = rn ? f(rs) : '—'; if (rn) { rowTots.push(rs); all += rs; } }
      PC.forEach(function (c, j) { R['ct' + c] = f(colT[j]); }); R.ctall = f(all); R.ptall = f(all);
      var r0 = W ? 20 : 44, mx = null, pf = [], prev = 0;
      P6.forEach(function (p, i) {
        R['pt' + i] = f(colT[i]); R['pa' + i] = colN[i] ? f(colT[i] / colN[i]) : '—'; R['pk' + i] = f(colMax[i]); R['ps' + i] = all ? pct(colT[i] / all) : '—';
        var pv = rnum('H' + (r0 + i)); R['pc' + i] = pv ? pct(colT[i] / pv - 1) : '—';
      });
      var fr = W ? 30 : 54, fmax = W ? 8 : 15, pr = W ? 41 : 72, pmax = W ? 10 : 15, n = rnum(W ? 'C53' : 'C89'), hours = days * 24, bc = 0, bd = 0, op = 0, pl = 0, pd = 0;
      for (var x = 0; x < fmax; x++) { var rw = fr + x; if (rcv((W ? 'C' : 'D') + rw) !== '') bc++; var dv = rnum('E' + rw); if (dv != null) bd += dv; if (rcv('H' + rw) === 'Open') op++; }
      for (var y = 0; y < pmax; y++) { var rp = pr + y; if (rcv((W ? 'C' : 'D') + rp) !== '') pl++; if (rcv('E' + rp) === 'Done') pd++; }
      R.k1 = String(bc); R.k2 = f(bd); R.k3 = bc ? f(bd / bc) : '—'; R.k4 = bc && n ? f((hours * n - bd) / bc) : '—'; R.k5 = n ? pct(1 - bd / (hours * n)) : '—'; R.k6 = String(op); R.k7 = String(pl); R.k8 = String(pd); R.k9 = pl ? pct(pd / pl) : '—';
      if (M) for (var z = 102; z <= 105; z++) { var bu = rnum('B' + z), ac = rnum('C' + z); R['cv' + z] = (bu == null && ac == null) ? '—' : f((ac || 0) - (bu || 0)); }
    }
    document.querySelectorAll('.ghq-ov-card .rc').forEach(function (el) { var k = el.getAttribute('data-c'); if (R[k] !== undefined) el.textContent = R[k]; });
  }
  function repAddRow(sec) { repCollect(); repExtra[sec] = (repExtra[sec] || 0) + 1; rform(); }
  function repOpen(no) {
    if (!navigator.onLine) { toast('Internet required'); return; }
    modal('<div class="ghq-note">Loading…</div>');
    api('rep_get', { no: no }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      repExtra = {}; repCtx = { no: no, type: r.type, start: r.start, end: r.end, status: r.status, eng: r.eng, pm: r.pm, rem: r.rem, can: r.can, edit: !!r.canEdit, cells: r.cells || {} };
      rform();
    }).catch(function (e) { closeModal(); toast('Could not open: ' + (e && e.message || e)); });
  }
  function repClose() { repCtx = null; closeModal(); renderRep(); }
  function repSave(quiet) {
    var cells = repCollect();
    return api('rep_save', { no: repCtx.no, cells: cells }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); if (!quiet) toast('✔ Changes saved'); }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); throw e; });
  }
  function repAct(act) {
    var note = ($('cv-note') || {}).value || '';
    if (act === 'reject' && !note.trim()) { toast('Enter the reason to send back'); return; }
    var go = function () {
      toast(act === 'approve' && !repCtx.edit ? 'Creating PDF and Excel — please wait…' : 'Please wait…');
      return api('rep_act', { no: repCtx.no, act: act, note: note.trim() }).then(function (r) {
        if (!r.ok) throw new Error(r.error || 'error');
        repCtx = null; closeModal();
        toast(r.status === 'Approved' ? (r.fileError ? '✔ Approved, but files failed: ' + r.fileError : '✔ Approved — PDF and Excel are ready') : r.status === 'Pending Engineer' ? 'Sent back to Engineer' : '✔ Approved — sent to PM / APM');
        return pullRep().then(renderRep);
      });
    };
    (repCtx.edit ? repSave(true) : Promise.resolve()).then(go).catch(function (e) { if (e && e.message) toast(String(e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + e.message); });
  }

  /* ---------- Assets: equipment register per category, QR labels, QR scan ---------- */
  var LOGO_B64 = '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';
  try { var lb = atob(LOGO_B64), lu = new Uint8Array(lb.length); for (var li = 0; li < lb.length; li++) lu[li] = lb.charCodeAt(li); if (window.XlsxLite) window.XlsxLite.logo = lu; } catch (e) {}
  var assets = LS.get('ghq_assets', { cats: ['Electrical', 'HVAC', 'Plumbing', 'VT', 'Other'], items: [], canEdit: false }), astCat = null, astQ = '', scanStream = null, scanTimer = null;
  var AST_STATUS = ['Running', 'Standby', 'Under Maintenance', 'Breakdown', 'Scrapped'];
  function pullAssets() {
    if (LOCAL || !session) return Promise.resolve();
    return api('asset_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.items)) return;
      assets = { cats: r.cats, items: r.items, canEdit: !!r.canEdit, canSld: !!r.canSld }; LS.set('ghq_assets', assets); fsPull();
      var sc = $('screen-assets'); if (sc && sc.classList.contains('active') && !$('ghq-ov')) renderAssets();
    }).catch(function () {});
  }
  function astItems() {
    var q = astQ.toLowerCase();
    return assets.items.filter(function (a) { return (!astCat || a.cat === astCat) && (!q || [a.tag, a.name, a.loc, a.id, a.make, a.model, a.serial].join(' ').toLowerCase().indexOf(q) >= 0); });
  }
  function renderAssets() {
    var scr = $('screen-assets'); if (!scr) return;
    ['assets-category-view', 'assets-sheet-view'].forEach(function (id) { var e = $(id); if (e) e.style.display = 'none'; });
    var root = $('ast-root'); if (!root) { root = document.createElement('div'); root.id = 'ast-root'; root.style.cssText = 'display:flex;flex-direction:column;gap:10px'; scr.appendChild(root); }
    var h = '<div class="ghq-grid2"><button class="ghq-btn" onclick="GHQ.astScan()"><i class="fa-solid fa-qrcode"></i> Scan QR</button>' + (assets.canEdit || canHold() ? '<button class="ghq-btn ghost" onclick="GHQ.astForm()"><i class="fa-solid fa-plus"></i> Add equipment</button>' : '<span></span>') + '</div>';
    h += '<input class="ghq-input" placeholder="Search tag, name, location, ID…" value="' + esc(astQ) + '" oninput="GHQ.astSearch(this.value)">';
    if (!astCat && !astQ) {
      h += '<div class="section-title"><span>Asset categories</span><span style="font-size:.72rem;color:var(--gold-primary)">' + assets.items.length + ' equipment</span></div>';
      h += assets.cats.map(function (c) { var n = assets.items.filter(function (a) { return a.cat === c; }).length; return '<div class="op-item-card" onclick="GHQ.astOpen(\'' + esc(c) + '\')" style="cursor:pointer"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(c) + '</span><span style="font-size:.72rem;color:var(--cyan)">' + n + ' equipment</span></div><div class="op-item-title">' + esc(c) + ' assets</div></div>'; }).join('');
    } else {
      var list = astItems();
      h += '<div class="section-title"><span>' + (astCat ? '<a href="javascript:GHQ.astOpen(null)" style="color:var(--gold-light)">← All</a> · ' + esc(astCat) : 'Search results') + '</span><span style="font-size:.72rem;color:var(--cyan)">' + list.length + '</span></div>';
      if (astCat && list.length) h += '<button class="ghq-btn ghost" onclick="GHQ.astLabels()">Download QR labels (this category)</button>';
      h += list.length ? list.map(function (a) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(a.tag || a.id) + '</span><span style="font-size:.72rem;color:' + (a.status === 'Breakdown' ? '#f87171' : a.status === 'Running' ? '#34d399' : 'var(--gold-light)') + '">' + esc(a.status || '') + '</span></div>' +
          '<div class="op-item-title">' + esc(a.name) + '</div><div class="op-item-desc">' + esc(a.loc || '') + (a.make ? ' · ' + esc(a.make) : '') + '</div>' +
          '<div class="op-item-foot"><span style="font-size:.66rem;color:var(--text-muted)">' + esc(a.id) + '</span><button class="btn-gold-solid" onclick="GHQ.astShow(\'' + esc(a.id) + '\')">Details &amp; QR</button></div></div>';
      }).join('') : '<div class="ghq-note">No equipment found.</div>';
    }
    root.innerHTML = h;
  }
  function astSearch(v) { astQ = v; var root = $('ast-root'), pos = root && root.querySelector('input.ghq-input'); renderAssets(); var i = $('ast-root').querySelector('input.ghq-input'); if (i) { i.focus(); try { i.setSelectionRange(v.length, v.length); } catch (e) {} } }
  function astImport() {
    if (!navigator.onLine) { toast('Internet required'); return; }
    if (!confirm('Copy all equipment from the PPM sheet into Assets? Existing ones are skipped.')) return;
    toast('Importing…');
    api('asset_import').then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); toast('✔ ' + r.added + ' added, ' + r.skipped + ' already there'); return pullAssets(); }).then(renderAssets).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function astOpen(c) { astCat = c; astQ = ''; renderAssets(); }
  /* QR */
  function qrCanvas(text, px) {
    var qr = qrcode(0, 'M'); qr.addData(text); qr.make();
    var n = qr.getModuleCount(), m = 3, sc = Math.max(2, Math.floor(px / (n + 2 * m))), size = (n + 2 * m) * sc, c = document.createElement('canvas'); c.width = c.height = size;
    var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, size, size); x.fillStyle = '#000';
    for (var r = 0; r < n; r++) for (var q = 0; q < n; q++) if (qr.isDark(r, q)) x.fillRect((q + m) * sc, (r + m) * sc, sc, sc);
    return c;
  }
  var logoImg = null; (function () { var i = new Image(); i.onload = function () { logoImg = i; }; i.src = 'data:image/png;base64,' + LOGO_B64; })();
  function labelCanvas(a, w, h) {                        // sticker: QR + names + logo
    var c = document.createElement('canvas'); c.width = w; c.height = h; var x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.strokeStyle = '#999'; x.lineWidth = 2; x.strokeRect(1, 1, w - 2, h - 2);
    var q = qrCanvas('GHQ-ASSET:' + a.id, h - 20); x.drawImage(q, 10, 10, h - 20, h - 20);
    var tx = h, fs = Math.round(h / 11); x.fillStyle = '#000'; x.textBaseline = 'top';
    if (logoImg) { var lh = Math.round(h * 0.24), lw = Math.round(lh * logoImg.width / logoImg.height); x.drawImage(logoImg, tx, 12, lw, lh); }
    function wrap(t, y, size, bold, maxLines) { x.font = (bold ? 'bold ' : '') + size + 'px Arial'; var words = String(t).split(' '), line = '', lines = 0; for (var i = 0; i < words.length; i++) { var test = line ? line + ' ' + words[i] : words[i]; if (x.measureText(test).width > w - tx - 12 && line) { x.fillText(line, tx, y); y += size * 1.2; line = words[i]; if (++lines >= maxLines) return y; } else line = test; } x.fillText(line, tx, y); return y + size * 1.2; }
    var y = Math.round(h * 0.32);
    y = wrap(a.name, y, fs * 1.25, true, 2); if (a.tag) y = wrap('Tag: ' + a.tag, y, fs, true, 1); y = wrap(a.id, y, fs * 0.85, false, 1); if (a.loc) wrap(a.loc, y, fs * 0.85, false, 2);
    return c;
  }
  function canvasBytes(c) { return new Promise(function (res) { c.toBlob(function (b) { var fr = new FileReader(); fr.onload = function () { res(new Uint8Array(fr.result)); }; fr.readAsArrayBuffer(b); }, 'image/png'); }); }
  function astLabel(id) { var a = assets.items.filter(function (x) { return x.id === id; })[0]; if (!a) return; canvasBytes(labelCanvas(a, 900, 360)).then(function (b) { return saveBytes('QR_' + (a.tag || a.id).replace(/[^\w\-]+/g, '_') + '.png', 'image/png', b); }); }
  function astLabels() {
    var list = astItems(), per = 12, pages = Math.ceil(list.length / per), chain = Promise.resolve();
    for (var p = 0; p < pages; p++) (function (p) {
      chain = chain.then(function () {
        var W = 1240, H = 1754, c = document.createElement('canvas'); c.width = W; c.height = H; var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
        list.slice(p * per, p * per + per).forEach(function (a, i) { var lc = labelCanvas(a, 580, 250); x.drawImage(lc, 40 + (i % 2) * 600, 40 + Math.floor(i / 2) * 280); });
        return canvasBytes(c).then(function (b) { return saveBytes('QR_labels_' + astCat + '_p' + (p + 1) + '.png', 'image/png', b); });
      });
    })(p);
    toast('Preparing ' + pages + ' page' + (pages > 1 ? 's' : '') + ' of QR labels…');
  }
  /* details */
  function astShow(id) {
    var cached = assets.items.filter(function (x) { return x.id === id; })[0];
    function draw(a) {
      var row = function (l, v) { return v ? '<div style="display:flex;justify-content:space-between;gap:8px;font-size:.78rem;padding:3px 0;border-bottom:1px dashed rgba(212,175,55,.15)"><span style="color:var(--text-muted)">' + l + '</span><b style="color:#e2e8f0;text-align:right">' + esc(v) + '</b></div>' : ''; };
      var today = ymdOf(new Date()), p = a.ppm, h = '<h3 class="ghq-h3">' + esc(a.name) + '</h3><div class="ghq-note">' + esc(a.cat) + ' · ' + esc(a.id) + '</div><div style="text-align:center"><canvas id="ast-qr" style="max-width:190px;width:60%;border:6px solid #fff;border-radius:6px"></canvas></div>' +
        row('Tag', a.tag) + row('Make', a.make) + row('Model', a.model) + row('Serial no', a.serial) + row('Capacity / rating', a.cap) + row('Location', a.loc) + row('Floor', fsAssetFloor(a)) + row('Installed on', a.inst ? fmtDate(a.inst, a.inst) : '') + row('Vendor / AMC', a.vendor) + row('Status', a.status) + row('Remarks', a.rem);
      h += fsAssetSld(a);
      h += '<div class="sub-section-header" style="margin-top:10px">Preventive maintenance</div>';
      if (a.ppm === undefined) h += '<div class="ghq-note">Open with internet to see PPM details.</div>';
      else if (!p) h += '<div class="ghq-note">No PPM scheduled for this equipment.</div>';
      else h += row('Frequency', p.freq) + row('Team / vendor', p.team) + row('Last PPM', p.last ? fmtDate(p.last, p.last) : 'Not done yet') + '<div style="display:flex;justify-content:space-between;font-size:.78rem;padding:3px 0"><span style="color:var(--text-muted)">Next PPM due</span><b style="color:' + (p.next && p.next < today ? '#f87171' : '#34d399') + '">' + (p.next ? fmtDate(p.next, p.next) + (p.next < today ? ' (overdue)' : '') : 'Today / not scheduled') + '</b></div>' +
        (p.history && p.history.length ? '<div class="ghq-note" style="margin-top:4px">Recent: ' + p.history.map(function (x) { return esc(fmtDate(x.date, x.date)) + ' (' + esc(x.by) + ')'; }).join(' · ') + '</div>' : '');
      if (a.tickets && a.tickets.length) h += '<div class="sub-section-header" style="margin-top:10px">Recent tickets</div>' + a.tickets.map(function (t) { return '<div style="font-size:.76rem;color:#e2e8f0;padding:2px 0">' + esc(t.id) + ' · ' + esc(t.title) + ' <span style="color:' + (t.status === 'Closed' ? '#34d399' : '#f87171') + '">' + esc(t.status) + '</span></div>'; }).join('');
      h += '<div class="ghq-grid2" style="margin-top:12px"><button class="ghq-btn ghost" onclick="GHQ.astLabel(\'' + esc(a.id) + '\')">Download QR</button>' + (a.canEdit || canHold() ? '<button class="ghq-btn ghost" onclick="GHQ.astForm(\'' + esc(a.id) + '\')">Edit</button>' : '<span></span>') + '</div><button class="ghq-btn" style="margin-top:6px" onclick="GHQ.closeModal()">Close</button>';
      modal(h); var cv = $('ast-qr'); if (cv) { var q = qrCanvas('GHQ-ASSET:' + a.id, 380); cv.width = q.width; cv.height = q.height; cv.getContext('2d').drawImage(q, 0, 0); }
    }
    if (!navigator.onLine || LOCAL) { if (cached) draw(cached); else toast('Not found'); return; }
    modal('<div class="ghq-note">Loading…</div>');
    api('asset_get', { id: id }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); draw(r); }).catch(function (e) { if (cached) draw(cached); else { closeModal(); toast('Could not open: ' + (e && e.message || e)); } });
  }
  /* add / edit */
  function astForm(id) {
    if (!canHold()) { toast('Only Supervisor / Engineer / Admin can add equipment'); return; }
    var a = id ? assets.items.filter(function (x) { return x.id === id; })[0] : null, e = a || { cat: astCat || 'Electrical', status: 'Running' };
    function f(i, l, v, ph, t) { return '<label class="ghq-lbl">' + l + '</label><input id="af-' + i + '" class="ghq-input"' + (t ? ' type="' + t + '"' : '') + ' value="' + esc(v || '') + '" placeholder="' + esc(ph || '') + '">'; }
    var h = '<h3 class="ghq-h3">' + (a ? 'Edit equipment' : 'Add equipment') + '</h3>' +
      '<label class="ghq-lbl">Category</label><select id="af-cat" class="cal-select" style="width:100%"' + (a ? ' disabled' : '') + '>' + assets.cats.map(function (c) { return '<option' + (c === e.cat ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      f('name', 'Equipment name *', e.name, 'e.g. Chiller 1') + f('tag', 'Tag no.', e.tag, 'e.g. CH-01') + '<div class="ghq-grid2"><div>' + f('make', 'Make', e.make) + '</div><div>' + f('model', 'Model', e.model) + '</div></div>' +
      '<div class="ghq-grid2"><div>' + f('serial', 'Serial no.', e.serial) + '</div><div>' + f('cap', 'Capacity / rating', e.cap, 'e.g. 500 TR') + '</div></div>' + f('loc', 'Location', e.loc, 'e.g. Office Tower / L-11') +
      '<div class="ghq-grid2"><div>' + f('inst', 'Installed on', e.inst, '', 'date') + '</div><div><label class="ghq-lbl">Status</label><select id="af-status" class="cal-select" style="width:100%">' + AST_STATUS.map(function (s) { return '<option' + (s === e.status ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></div></div>' +
      f('vendor', 'Vendor / AMC', e.vendor) + f('rem', 'Remarks', e.rem) +
      '<div class="sub-section-header" style="margin-top:10px">Add to PPM schedule (optional — Electrical / HVAC / Plumbing)</div><div class="ghq-grid2"><div><label class="ghq-lbl">PPM frequency</label><select id="af-pf" class="cal-select" style="width:100%"><option value="">No PPM</option><option>Weekly</option><option>Fortnightly</option><option>Monthly</option><option>Quarterly</option><option>Half-yearly</option><option>Yearly</option></select></div><div>' + f('pl', 'Last PPM done', '', '', 'date') + '</div></div>' + f('pt', 'PPM team / vendor', '') + (canAdmin() ? f('plink', 'Checklist Google Sheet link or name (Admin only)', '') : '') +
      '<div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.astSave(' + (a ? '\'' + esc(a.id) + '\'' : '') + ')">Save</button></div>';
    modal(h);
  }
  function astSave(id) {
    var g = function (k) { return ($('af-' + k) || {}).value || ''; }, e = { cat: g('cat'), name: g('name').trim(), tag: g('tag').trim(), make: g('make').trim(), model: g('model').trim(), serial: g('serial').trim(), cap: g('cap').trim(), loc: g('loc').trim(), inst: g('inst'), vendor: g('vendor').trim(), status: g('status'), rem: g('rem').trim(), ppmFreq: g('pf'), ppmLast: g('pl'), team: g('pt').trim(), link: canAdmin() ? g('plink').trim() : '' };
    if (!e.name) { toast('Enter the equipment name'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    api(id ? 'asset_update' : 'asset_add', id ? { id: id, e: e } : { e: e }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      toast(r.ppmError ? 'Saved. PPM not added: ' + r.ppmError : '✔ Saved' + (r.ppm ? ' · added to PPM' : ''));
      closeModal(); return Promise.all([pullAssets(), r.ppm ? pullPpm() : null]).then(function () { renderAssets(); if (!id && r.id) astShow(r.id); });
    }).catch(function (er) { toast(String(er && er.message) === 'Failed to fetch' ? 'Internet required' : /unknown action/.test(String(er && er.message)) ? String(er.message) + ' · app ' + VERSION.replace(/ · build.*/, '') + ' · URL …' + String(API).slice(-14) : 'Error: ' + (er && er.message || er)); });
  }
  /* QR scan */
  function stopScan() { if (scanTimer) { clearInterval(scanTimer); scanTimer = null; } if (scanStream) { scanStream.getTracks().forEach(function (t) { t.stop(); }); scanStream = null; } }
  function astScan() {
    modal('<h3 class="ghq-h3">Scan equipment QR</h3><video id="scan-v" playsinline muted style="width:100%;border-radius:10px;background:#000;max-height:50vh"></video><div class="ghq-note" id="scan-msg">Starting camera…</div>' +
      '<label class="ghq-lbl">Or type the Asset ID / Tag</label><div class="ghq-grid2"><input id="scan-id" class="ghq-input" placeholder="JWC-GHQ-EL-0001 or CH-01"><button class="ghq-btn" onclick="GHQ.astFind()">Find</button></div><button class="ghq-btn ghost" style="margin-top:6px" onclick="GHQ.closeModal()">Close</button>');
    var v = $('scan-v'), cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $('scan-msg').textContent = 'Camera not available — type the ID below.'; return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }).then(function (st) {
      scanStream = st; v.srcObject = st; v.play(); $('scan-msg').textContent = 'Point the camera at the QR sticker';
      scanTimer = setInterval(function () {
        if (!v.videoWidth) return; cv.width = v.videoWidth; cv.height = v.videoHeight; cx.drawImage(v, 0, 0);
        var im = cx.getImageData(0, 0, cv.width, cv.height), code = jsQR(im.data, im.width, im.height, { inversionAttempts: 'dontInvert' });
        if (code && /^GHQ-ASSET:/.test(code.data)) { var id = code.data.replace('GHQ-ASSET:', '').trim(); stopScan(); closeModal(); astShow(id); }
      }, 250);
    }).catch(function (er) { var m = $('scan-msg'); if (m) m.textContent = 'Could not open the camera (' + (er && er.name || 'error') + '). Allow Camera permission, or type the ID below.'; });
  }
  function astFind() {
    var q = (($('scan-id') || {}).value || '').trim().toLowerCase(); if (!q) return;
    var a = assets.items.filter(function (x) { return x.id.toLowerCase() === q || (x.tag && x.tag.toLowerCase() === q); })[0];
    if (!a) { toast('No equipment found for “' + q + '”'); return; } stopScan(); closeModal(); astShow(a.id);
  }
  function ppmDone(i) {
    var e = ppmRows[i]; if (!e) return;
    var date = $('pd-date').value, note = $('pd-note').value.trim();
    if (!date) { toast('Select the date'); return; }
    if (date > ymdOf(new Date())) { toast('Date cannot be in the future'); return; }
    commit('ppm.done', { key: eqKey(e), eq: e.name, loc: e.loc || '', date: date, note: note }).then(function () { closeModal(); toast('✔ PPM marked done: ' + e.name); });
  }
  function pullPpm() {
    return api('ppm_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.equipment)) return;
      ppmRows = r.equipment; LS.set('ghq_ppm', ppmRows);
      ppmStart = r.start || ''; LS.set('ghq_ppm_start', ppmStart); ppmDiag = { rows: r.sheetRows || 0, shown: r.equipment.length, skipped: r.skipped || [] }; LS.set('ghq_ppm_diag', ppmDiag);
      var sc = $('screen-ppm'); if (sc && sc.classList.contains('active')) renderPPM();
    }).catch(function () {});
  }


  /* ---------- Duty Shift Roster: Admin uploads Excel/CSV (+ PDF); everyone sees PDF, calendar and who is on which shift ---------- */
  var roY = new Date().getFullYear(), roM = new Date().getMonth(), roDay = new Date().getDate(), roInit = false;
  var PALETTE = ['#38bdf8', '#34d399', '#fbbf24', '#c084fc', '#fb7185', '#2dd4bf', '#f97316', '#a3e635'];
  var OFF_CODES = ['WO', 'W/O', 'OFF', 'L', 'H', 'PH', 'CO', 'LV', 'SL', 'CL', 'PL', '-'];
  function isOff(c) { return OFF_CODES.indexOf(c) >= 0; }
  function monthKey() { return roY + '-' + p2(roM + 1); }
  function shiftColor(code) {
    if (isOff(code)) return '#94a3b8';
    var order = shiftsInfo.map(function (x) { return x.code; }), i = order.indexOf(code);
    if (i < 0) { i = 0; for (var k = 0; k < code.length; k++) i += code.charCodeAt(k); }
    return PALETTE[i % PALETTE.length];
  }
  function chip(code, big) {
    var c = shiftColor(code);
    return '<span style="display:inline-block;min-width:' + (big ? 26 : 18) + 'px;text-align:center;padding:' + (big ? '2px 7px' : '0 4px') + ';border-radius:6px;font-weight:800;font-size:' + (big ? '.8rem' : '.62rem') + ';color:#0b0f19;background:' + c + '">' + esc(code) + '</span>';
  }
  function shiftLabel(code) {
    var x = shiftsInfo.filter(function (s) { return s.code === code; })[0];
    return x ? ((x.name || '') + (x.timing ? ' · ' + x.timing : '')) : '';
  }
  function meOf(r) { var n = String(session && session.name || '').toLowerCase(); return r.people.filter(function (pp) { return String(pp.n).toLowerCase() === n; })[0]; }

  function dayOfCell(v) {
    if (typeof v === 'number') {
      if (v >= 1 && v <= 31 && Math.floor(v) === v) return v;
      if (v > 30000) return new Date(Math.round((v - 25569) * 864e5)).getUTCDate();
      return 0;
    }
    var t = String(v).trim(), m = /^(\d{1,2})$/.exec(t);
    if (!m) m = /^(\d{1,2})[-\/ .]([A-Za-z]{3,}|\d{1,2})/.exec(t);
    if (!m) return 0;
    var n = +m[1]; return n >= 1 && n <= 31 ? n : 0;
  }
  function parseRoster(rows) {                           // rows: array of arrays -> {people:[{n, c:[31 codes]}]}
    var hdr = -1, map = null;
    for (var r = 0; r < Math.min(rows.length, 15) && hdr < 0; r++) {
      var mp = {}, cnt = 0;
      (rows[r] || []).forEach(function (v, c) { var d = dayOfCell(v); if (d && !mp[d]) { mp[d] = c; cnt++; } });
      if (cnt >= 25) { hdr = r; map = mp; }
    }
    if (hdr < 0) throw new Error('Day numbers (1, 2, 3 … 31) not found in a header row');
    var minCol = Math.min.apply(null, Object.keys(map).map(function (k) { return map[k]; })), people = [], seen = {};
    for (var i = hdr + 1; i < rows.length; i++) {
      var row = rows[i] || [], name = '';
      for (var c = 0; c < minCol; c++) { var t = String(row[c] === undefined ? '' : row[c]).trim(); if (t && /[A-Za-zऀ-ॿ]/.test(t)) { name = t; break; } }
      if (!name) continue;
      var codes = [], any = false;
      for (var d = 1; d <= 31; d++) {
        var cell = map[d] === undefined ? '' : row[map[d]];
        var code = String(cell === undefined || cell === null ? '' : cell).trim().toUpperCase();
        codes.push(code); if (code) any = true;
      }
      if (!any) continue;
      if (seen[name.toLowerCase()]) continue; seen[name.toLowerCase()] = 1;
      people.push({ n: name, c: codes });
    }
    if (!people.length) throw new Error('No names with shifts found');
    return { people: people };
  }
  function parseCsv(text) {
    var rows = [], row = [], cur = '', q = false;
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var delim = (text.split('\n')[0].split(';').length > text.split('\n')[0].split(',').length) ? ';' : ',';
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === delim) { row.push(cur); cur = ''; }
      else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (ch !== '\r') cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  /* ---------- shift changes: Supervisor / Engineer enter name + date + shift; it overrides the roster for that day and everyone sees it ---------- */
  function withShiftChanges(key, r) {
    if (!r) return r;
    var out = { people: r.people.map(function (pp) { return { n: pp.n, c: pp.c.slice() }; }) };
    shChg.forEach(function (x) {
      if (String(x.date).slice(0, 7) !== key) return;
      var di = +String(x.date).slice(8, 10) - 1, nm = String(x.name).toLowerCase(), pp = out.people.filter(function (q) { return String(q.n).toLowerCase() === nm; })[0];
      if (!pp) { pp = { n: x.name, c: [] }; out.people.push(pp); }
      while (pp.c.length < 31) pp.c.push('');
      pp.c[di] = x.code;
    });
    return out;
  }
  function paintShiftChg(key) {
    var box = $('ro-chg'); if (!box) return;
    var list = shChg.filter(function (x) { return String(x.date).slice(0, 7) === key; }), h = '';
    if (canHold()) {
      var codes = shiftsInfo.map(function (x) { return x.code; }).concat(OFF_CODES.filter(function (c) { return c !== '-' && shiftsInfo.every(function (x) { return x.code !== c; }); }).slice(0, 3));
      var names = unames.length ? unames : [];
      h += '<div class="sub-section-box"><div class="sub-section-header">Shift change</div>' +
        '<div class="ghq-note">If a shift changes, select the staff, the date and the new shift. It is applied from that day and everyone sees it.</div>' +
        '<label class="ghq-lbl">Staff name</label><select id="sc-name" class="cal-select" style="width:100%"><option value="">— Select —</option>' + names.map(function (n) { return '<option>' + esc(n) + '</option>'; }).join('') + '</select>' +
        '<div class="ghq-grid2"><div><label class="ghq-lbl">Date</label><input id="sc-date" type="date" class="ghq-input" value="' + ymdOf(new Date(roY, roM, roDay)) + '"></div>' +
        '<div><label class="ghq-lbl">Shift</label><select id="sc-code" class="cal-select" style="width:100%">' + codes.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('') + '</select></div></div>' +
        '<button class="ghq-btn" onclick="GHQ.shChgSave()">Apply shift change</button></div>';
    }
    h += '<div class="sub-section-box"><div class="sub-section-header">Shift changes · ' + esc($('ro-title').textContent) + '</div>' +
      (list.length ? list.map(function (x) {
        return '<div style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px dashed rgba(212,175,55,.15)">' + chip(x.code, true) +
          '<div style="flex:1;font-size:.82rem;color:#e2e8f0"><b>' + esc(x.name) + '</b> · ' + esc(fmtDate(x.date, x.date)) + '<div style="font-size:.7rem;color:var(--text-muted)">' + esc(shiftLabel(x.code) || (isOff(x.code) ? 'Off / leave' : '')) + (x.by ? ' · by ' + esc(x.by) : '') + '</div></div>' +
          (canHold() ? '<button class="ghq-btn ghost" style="width:auto;padding:4px 10px" onclick="GHQ.shChgDel(\'' + esc(x.date) + '\',\'' + esc(x.name).replace(/\'/g, '') + '\')">Remove</button>' : '') + '</div>';
      }).join('') : '<div class="ghq-note">No shift changes this month.</div>') + '</div>';
    box.innerHTML = h;
  }
  function shChgSave() {
    var name = $('sc-name').value, date = $('sc-date').value, code = $('sc-code').value;
    if (!name) { toast('Select the staff name'); return; }
    if (!date) { toast('Select the date'); return; }
    api('shiftchg_add', { who: name, date: date, code: code }).then(function (r) {
      if (!r.ok) throw new Error(r.error === 'auth' ? 'Not allowed' : r.error);
      toast('✔ Shift changed: ' + name + ' · ' + fmtDate(date, date) + ' · ' + code); return pullShifts();
    }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); });
  }
  function shChgDel(date, name) {
    if (!confirm('Remove this shift change? The roster shift applies again.')) return;
    api('shiftchg_del', { date: date, who: name }).then(function (r) { if (!r.ok) throw new Error(r.error); return pullShifts(); })
      .catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function renderRoster() {
    if (!roInit) { var n = new Date(); roY = n.getFullYear(); roM = n.getMonth(); roDay = n.getDate(); roInit = true; }
    var key = monthKey(), r = withShiftChanges(key, rosterSrv[key] ? { people: rosterSrv[key] } : roster[key]), n = new Date(roY, roM + 1, 0).getDate(), first = new Date(roY, roM, 1).getDay();
    if (roDay > n) roDay = n;
    $('ro-title').textContent = new Date(roY, roM, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    $('ro-sub').textContent = r ? r.people.length + ' people' : 'No roster uploaded for this month';

    // my shift today / selected
    var mine = r && meOf(r), mineBox = $('ro-mine');
    var todayD = new Date(), isCur = todayD.getFullYear() === roY && todayD.getMonth() === roM;
    var mc = mine && isCur ? (mine.c[todayD.getDate() - 1] || '') : '';
    mineBox.innerHTML = mc ? '<div class="sub-section-box" style="padding:8px 12px"><div class="ghq-note" style="margin:0">Your shift today</div><div style="margin-top:4px">' + chip(mc, true) + ' <span style="font-size:.78rem;color:var(--text-muted)">' + esc(shiftLabel(mc)) + '</span></div></div>' : '';

    // PDF
    var pdf = rosterPdf[key], pbox = $('ro-pdf');
    pbox.innerHTML = pdf ? '<div class="sub-section-box" style="padding:10px 12px"><div style="display:flex;gap:8px;align-items:center;justify-content:space-between"><span style="font-size:.82rem;font-weight:700;color:var(--gold-light)"><i class="fa-solid fa-file-pdf"></i> Roster PDF</span>' +
      '<span><button class="ghq-btn ghost" style="width:auto;padding:6px 10px" onclick="GHQ.roTogglePdf()">View</button> <a class="ghq-btn ghost" style="width:auto;padding:6px 10px;text-decoration:none;display:inline-block" target="_blank" rel="noopener" href="https://drive.google.com/file/d/' + esc(pdf.id) + '/view">Open</a></span></div>' +
      '<div id="ro-pdf-frame"></div></div>' : '';

    // calendar
    var g = '';
    for (var i = 0; i < first; i++) g += '<div class="cal-day empty"></div>';
    for (var d = 1; d <= n; d++) {
      var cls = 'cal-day' + (isCur && d === todayD.getDate() ? ' today' : '') + (d === roDay ? ' selected' : '');
      var mycode = mine ? (mine.c[d - 1] || '') : '';
      g += '<div class="' + cls + '" onclick="GHQ.roPick(' + d + ')"><span class="cal-day-num">' + d + '</span>' + (mycode ? chip(mycode, false) : '') + '</div>';
    }
    $('ro-grid').innerHTML = g;

    // selected day: who is on which shift
    var dbox = $('ro-day');
    if (!r) dbox.innerHTML = '<div class="ghq-note">' + (canAdmin() ? 'Upload the roster below.' : 'Roster not uploaded yet — Admin will upload it.') + '</div>';
    else {
      var groups = {}, order = [];
      r.people.forEach(function (pp) { var c = pp.c[roDay - 1] || ''; if (!c) return; if (!groups[c]) { groups[c] = []; order.push(c); } groups[c].push(pp.n); });
      var known = shiftsInfo.map(function (x) { return x.code; });
      order.sort(function (a, b) { var oa = isOff(a) ? 1 : 0, ob = isOff(b) ? 1 : 0; if (oa !== ob) return oa - ob; var ia = known.indexOf(a), ib = known.indexOf(b); if (ia < 0) ia = 99; if (ib < 0) ib = 99; return ia - ib || (a < b ? -1 : 1); });
      var dt = new Date(roY, roM, roDay);
      dbox.innerHTML = '<div class="sub-section-box"><div class="sub-section-header">' + dt.toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' }) + '</div>' +
        (order.length ? order.map(function (c) {
          return '<div style="display:flex;gap:10px;align-items:flex-start;padding:6px 0;border-bottom:1px dashed rgba(212,175,55,.15)">' + chip(c, true) +
            '<div style="flex:1"><div style="font-size:.7rem;color:var(--text-muted)">' + esc(shiftLabel(c) || (isOff(c) ? 'Off / leave' : '')) + '</div>' +
            '<div style="font-size:.85rem;color:#e2e8f0;font-weight:600">' + groups[c].map(function (x) { return esc(x); }).join(', ') + '</div></div></div>';
        }).join('') : '<div class="ghq-note">No shifts entered for this day.</div>') + '</div>';
    }

    // legend
    var used = {}; if (r) r.people.forEach(function (pp) { pp.c.forEach(function (c) { if (c) used[c] = 1; }); });
    var codes = Object.keys(used);
    $('ro-legend').innerHTML = codes.length ? '<div class="ghq-note" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' + codes.map(function (c) { return chip(c, false) + ' ' + esc(shiftLabel(c)); }).join(' &nbsp; ') + '</div>' : '';

    paintShiftChg(key);
    // admin tools
    var ab = $('ro-admin');
    ab.innerHTML = !canAdmin() ? '' : '<div class="sub-section-box"><div class="sub-section-header">Admin — ' + esc($('ro-title').textContent) + '</div>' +
      '<div class="ghq-note">1) Download the template, fill names (left) and shift codes (A, A1, B, C, G, WO…) under each date. 2) Upload it here. Uploading again replaces this month.</div>' +
      '<button class="ghq-btn ghost" onclick="GHQ.roTemplate()">Download template (Excel)</button>' +
      '<label class="ghq-lbl">Roster file (.xlsx or .csv)</label><input type="file" id="ro-file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" style="font-size:.75rem;color:var(--text-muted)">' +
      '<button class="ghq-btn" onclick="GHQ.roUpload()">Upload roster</button>' +
      '<label class="ghq-lbl">Roster PDF (for everyone to view)</label><input type="file" id="ro-pdf-file" accept=".pdf,application/pdf" style="font-size:.75rem;color:var(--text-muted)">' +
      '<button class="ghq-btn" onclick="GHQ.roUploadPdf()">Upload PDF</button></div>';
  }
  function canAdmin() { return isAdm(); }
  function roMonth(delta) { roM += delta; if (roM < 0) { roM = 11; roY--; } if (roM > 11) { roM = 0; roY++; } roDay = 1; renderRoster(); }
  function roPick(d) { roDay = d; renderRoster(); }
  function roTogglePdf() {
    var pdf = rosterPdf[monthKey()], box = $('ro-pdf-frame'); if (!pdf || !box) return;
    box.innerHTML = box.innerHTML ? '' : '<iframe src="https://drive.google.com/file/d/' + esc(pdf.id) + '/preview" style="width:100%;height:440px;border:0;margin-top:8px;border-radius:8px;background:#fff"></iframe>';
  }
  function roTemplate() {
    var n = new Date(roY, roM + 1, 0).getDate(), H = function (t) { return { v: t, s: 1 }; };
    var head = [H('Name')], wd = ['Day'], WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], cols = [18];
    for (var d = 1; d <= n; d++) { head.push(H(d)); wd.push(WD[new Date(roY, roM, d).getDay()]); cols.push(5); }
    var rows = [head, wd];
    ['Name 1', 'Name 2', 'Name 3'].forEach(function (x) { rows.push([x]); });
    saveBytes('Roster_template_' + monthKey() + '.xlsx', XLSX_MIME, XlsxLite.build([{ name: monthKey(), cols: cols, rows: rows, freeze: { r: 1, c: 1 }, noLogo: true }]));
  }
  function readFile(file, asText) {
    return new Promise(function (res, rej) {
      var fr = new FileReader(); fr.onload = function () { res(fr.result); }; fr.onerror = function () { rej(new Error('Could not read the file')); };
      asText ? fr.readAsText(file) : fr.readAsArrayBuffer(file);
    });
  }
  function roUpload() {
    if (!canAdmin()) { toast('Only Admin can upload the roster'); return; }
    var f = $('ro-file') && $('ro-file').files[0]; if (!f) { toast('Choose the roster file'); return; }
    var isCsv = /\.csv$/i.test(f.name);
    (isCsv ? readFile(f, true).then(parseCsv) : readFile(f, false).then(XlsxRead.parse))
      .then(function (rows) { return parseRoster(rows); })
      .then(function (res) {
        var key = monthKey();
        return commit('roster.set', { month: key, people: res.people }).then(function () { toast('✔ Roster saved for ' + new Date(roY, roM, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) + ': ' + res.people.length + ' people'); renderRoster(); });
      }).catch(function (e) { toast('Roster not saved: ' + (e && e.message || e)); });
  }
  function roUploadPdf() {
    if (!canAdmin()) { toast('Only Admin can upload the PDF'); return; }
    var f = $('ro-pdf-file') && $('ro-pdf-file').files[0]; if (!f) { toast('Choose the PDF file'); return; }
    if (f.size > 6 * 1024 * 1024) { toast('PDF is too big (max 6 MB)'); return; }
    if (LOCAL) { toast('PDF upload needs the server connection'); return; }
    var key = monthKey();
    readFile(f, false).then(function (buf) { return api('roster_pdf', { month: key, b64: toB64(new Uint8Array(buf)) }); })
      .then(function (r) { if (!r.ok) throw new Error(r.error); return commit('roster.pdf', { month: key, id: r.id, name: f.name }); })
      .then(function () { toast('✔ PDF uploaded'); renderRoster(); })
      .catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'PDF not saved: ' + (e && e.message || e)); });
  }
  function mkOf(d) { var x = new Date(); x.setDate(1); x.setMonth(x.getMonth() + d); return x.getFullYear() + '-' + p2(x.getMonth() + 1); }
  function pullShifts() {
    return Promise.all([
      api('shifts_list').then(function (r) { if (r && r.ok && Array.isArray(r.shifts)) { shiftsInfo = r.shifts; LS.set('ghq_shifts', shiftsInfo); } }).catch(function () {}),
      api('roster_get', { months: [mkOf(0), mkOf(1)] }).then(function (r) { if (r && r.ok && r.rosters) { Object.keys(r.rosters).forEach(function (k) { rosterSrv[k] = r.rosters[k]; }); LS.set('ghq_rosterSrv', rosterSrv); } }).catch(function () {}),
      api('shiftchg_list').then(function (r) { if (r && r.ok && Array.isArray(r.list)) { shChg = r.list; LS.set('ghq_shchg', shChg); } }).catch(function () {}),
      canHold() ? api('users_public').then(function (r) { if (r && r.ok && Array.isArray(r.users)) { unames = r.users; LS.set('ghq_unames', unames); } }).catch(function () {}) : null
    ]).then(function () { var sc = $('screen-roster'); if (sc && sc.classList.contains('active')) renderRoster(); });
  }

  /* ---------- auto-update: new app files are published to GitHub Pages; the app fetches and runs them (no new APK) ---------- */
  function showUpdateBanner() {
    if ($('ghq-upd')) return;
    var b = document.createElement('div'); b.id = 'ghq-upd'; b.className = 'ghq-upd';
    b.innerHTML = '<i class="fa-solid fa-circle-arrow-up"></i> New version ready — tap to update';
    b.onclick = function () { location.href = 'index.html'; };
    document.body.appendChild(b);
  }
  function checkUpdate() {
    var U = window.GHQ_UPDATE_URL;
    if (!U || !navigator.onLine || !window.GHQ_BUILD || window.GHQ_WEB) return;
    fetch(U + 'version.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (v) {
      var have = (LS.get('ghq_bundle', null) || {}).version || '0';
      if (!v || !v.version || v.version <= window.GHQ_BUILD || v.version <= have || v.version <= BUILD) return;
      return fetch(U + 'bundle.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (b) {
        if (b && b.html && b.version === v.version) { LS.set('ghq_bundle', b); showUpdateBanner(); if (LS.get('ghq_upd_notified', '') !== v.version) { LS.set('ghq_upd_notified', v.version); pushNotify('GHQ O&M update', 'A new version is ready. Open the app and tap the update bar.', 103); } }
      });
    }).catch(function () {});
  }

  /* ---------- public API + boot ---------- */
  /* ================= PPM Report (done / pending / overdue) ================= */
  var ppmRepM = null;
  function ppmReportBtn() {
    var scr = $('screen-ppm'), hdr = scr && scr.querySelector('.op-screen-header'); if (!hdr || $('ppm-rep-btn')) return;
    var b = document.createElement('button'); b.id = 'ppm-rep-btn'; b.className = 'btn-gold-solid'; b.style.cssText = 'margin-left:auto;font-size:.72rem;padding:5px 10px'; b.textContent = '📊 PPM Report'; b.onclick = function () { ppmReport(); };
    hdr.appendChild(b);
    if (canDownload() && !$('ppm-xl-btn')) { var x = document.createElement('button'); x.id = 'ppm-xl-btn'; x.className = 'btn-gold-solid'; x.style.cssText = 'margin-left:6px;font-size:.72rem;padding:5px 10px'; x.textContent = '📥 Excel'; x.onclick = function () { ppmExcel(); }; hdr.appendChild(x); }
  }
  function ppmReport(y, mo) {
    var n = new Date(); if (y == null) { y = ppmRepM ? ppmRepM.y : n.getFullYear(); mo = ppmRepM ? ppmRepM.m : n.getMonth(); }
    ppmRepM = { y: y, m: mo };
    var today = parseYmd(ymdOf(n)), M = monthTasks(y, mo), CATS = { elec: 'Electrical', hvac: 'HVAC', plumb: 'Plumbing' }, by = {}, tot = { done: 0, pend: 0, over: 0, wait: 0 }, overL = [];
    Object.keys(CATS).forEach(function (c) { by[c] = { done: 0, pend: 0, over: 0, wait: 0 }; });
    Object.keys(M).forEach(function (day) {
      M[day].forEach(function (t) {
        var c = by[t.e.cat] || (by[t.e.cat] = { done: 0, pend: 0, over: 0, wait: 0 }), d = new Date(y, mo, +day, 12), k = t.kind === 'done' ? 'done' : t.kind === 'wait' ? 'wait' : d < today ? 'over' : 'pend';
        c[k]++; tot[k]++;
        if (k === 'over' || k === 'wait') overL.push({ e: t.e, d: d, k: k });
      });
    });
    var allOver = 0; ppmRows.forEach(function (e) { var ev = ppmEval(e); if (!ev.wait && nextDue(e) < today) allOver++; });
    var mn = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    var sel = '<select class="ghq-input" onchange="GHQ.ppmReport(+this.value.split(\'-\')[0],+this.value.split(\'-\')[1])">';
    for (var i = 0; i < 12; i++) { var dd = new Date(n.getFullYear(), n.getMonth() - i, 1); sel += '<option value="' + dd.getFullYear() + '-' + dd.getMonth() + '"' + (dd.getFullYear() === y && dd.getMonth() === mo ? ' selected' : '') + '>' + mn[dd.getMonth()] + ' ' + dd.getFullYear() + '</option>'; }
    sel += '</select>';
    var tile = function (l, v, c) { return '<div style="flex:1;min-width:70px;text-align:center;border:1px solid var(--border-gold);border-radius:10px;padding:8px 4px"><div style="font-size:1.3rem;font-weight:800;color:' + c + '">' + v + '</div><div style="font-size:.68rem;color:var(--text-muted)">' + l + '</div></div>'; };
    var h = '<h3 class="ghq-h3">PPM Report</h3>' + sel + '<div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">' + tile('Total', tot.done + tot.pend + tot.over + tot.wait, '#e2e8f0') + tile('Done', tot.done, '#34d399') + tile('Pending', tot.pend, 'var(--gold-light)') + tile('Overdue', tot.over, '#f87171') + (tot.wait ? tile('Waiting approval', tot.wait, '#fbbf24') : '') + '</div>';
    h += '<div class="ghq-note" style="margin-top:8px">All overdue PPM till today (all months): <b style="color:#f87171">' + allOver + '</b></div>';
    h += '<div class="sub-section-header" style="margin-top:8px">By category</div>';
    Object.keys(by).forEach(function (c) { var o = by[c]; if (!(o.done + o.pend + o.over + o.wait)) return; h += '<div style="display:flex;justify-content:space-between;font-size:.8rem;padding:4px 0;border-bottom:1px dashed rgba(212,175,55,.2)"><span>' + esc(CATS[c] || c) + '</span><span><span style="color:#34d399">' + o.done + ' done</span> · <span style="color:var(--gold-light)">' + o.pend + ' pending</span> · <span style="color:#f87171">' + o.over + ' overdue</span>' + (o.wait ? ' · <span style="color:#fbbf24">' + o.wait + ' waiting</span>' : '') + '</span></div>'; });
    if (overL.length) {
      h += '<div class="sub-section-header" style="margin-top:8px">Overdue / waiting this month</div>';
      overL.sort(function (a, b) { return a.d - b.d; }).slice(0, 40).forEach(function (x) { var dd = Math.round((today - x.d) / 864e5); h += '<div style="font-size:.78rem;padding:4px 0;border-bottom:1px dashed rgba(212,175,55,.2)">' + esc(x.e.name) + (x.e.tag ? ' [' + esc(x.e.tag) + ']' : '') + ' <span style="color:' + (x.k === 'over' ? '#f87171' : '#fbbf24') + '">' + (x.k === 'over' ? 'Overdue ' + dd + ' d' : 'Waiting approval') + '</span> <span style="color:var(--text-muted)">· ' + esc(fmtDate(ymdOf(x.d), '')) + ' · ' + esc(x.e.freq) + '</span></div>'; });
    }
    h += '<button class="ghq-btn ghost" style="margin-top:10px" onclick="GHQ.closeModal()">Close</button>';
    modal(h);
  }

  /* ================= Daily Log: Admin / RIL release of a missed checklist ================= */
  var dlRel = LS.get('ghq_dl_rel', {});
  function pullRel() {
    if (LOCAL || !session) return Promise.resolve();
    return api('dl_rel_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.rel)) return;
      dlRel = {}; r.rel.forEach(function (x) { dlRel[dlKey(x.date, x.shift, x.kind)] = x.by; }); LS.set('ghq_dl_rel', dlRel);
      var sc = $('screen-dlog'); if (sc && sc.classList.contains('active')) renderDlog();
    }).catch(function () {});
  }
  function dlEnded(sh, date) {                        // has this shift (that started on `date`) already finished?
    var d = parseYmd(date), s = hm(sh.s), e = hm(sh.e), end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + (e <= s ? 1 : 0), Math.floor(e / 60), e % 60);
    return end <= new Date();
  }
  function dlMissed() {                               // last 7 days, finished shifts with nothing filled
    var out = [], n = new Date();
    for (var i = 0; i < 7; i++) {
      var date = ymdOf(new Date(n.getTime() - i * 864e5));
      SHIFTS.slice().reverse().forEach(function (sh) { if (!dlEnded(sh, date)) return; ['Shift', 'IT'].forEach(function (kind) { if (!dlStatus(kind, sh.k, date)) out.push({ sh: sh, kind: kind, date: date, rel: dlRel[dlKey(date, sh.k, kind)] || '' }); }); });
    }
    return out;
  }
  function dlMissedHtml() {
    var L = dlMissed(), adm = canAdmin(); if (!adm) L = L.filter(function (x) { return x.rel; });
    if (!L.length) return '';
    var h = '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + (adm ? 'Missed checklists' : 'Released for you') + '</span><span style="font-size:.72rem;color:#f87171">' + L.length + '</span></div>';
    if (adm) h += '<div class="ghq-note" style="margin:0 0 4px">Last 7 days — not filled. Tap Release so staff can fill it for that same date.</div>';
    L.slice(0, 14).forEach(function (x) {
      var lab = (x.kind === 'IT' ? 'IT Room Temp' : 'Checklist') + ' · ' + x.sh.k + ' · ' + fmtDate(x.date, '');
      h += '<div class="op-item-foot" style="padding:6px 0;border-top:1px dashed rgba(212,175,55,.2)"><span style="font-size:.8rem;color:#e2e8f0">' + esc(lab) + '</span><span>' +
        (x.rel ? '<span style="font-size:.7rem;color:#34d399">Released ✔</span> <button class="btn-gold-solid" onclick="GHQ.dlOpen(\'' + x.sh.k + '\',\'' + x.kind + '\',\'' + x.date + '\')">Fill</button>'
          : '<button class="btn-gold-solid" onclick="GHQ.dlRelease(\'' + x.sh.k + '\',\'' + x.kind + '\',\'' + x.date + '\')">Release</button>') + '</span></div>';
    });
    return h + '</div>';
  }
  function dlRelease(sh, kind, date) {
    if (!navigator.onLine) { toast('Internet required'); return; }
    api('dl_release', { shift: sh, kind: kind, date: date }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      dlRel[dlKey(date, sh, kind)] = session.name; LS.set('ghq_dl_rel', dlRel); toast('✔ Released — staff can fill it for ' + fmtDate(date, '')); renderDlog();
    }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }

  /* ================= Approvals pending 3 h+: alarm to Admin / RIL, their comment reaches the approver ================= */
  var apNotes = LS.get('ghq_notes', []), LATE_MS = 3 * 36e5;
  function pullNotes() {
    if (LOCAL || !session) return Promise.resolve();
    return api('notes_list').then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.notes)) return;
      apNotes = r.notes; LS.set('ghq_notes', apNotes); updateBell();
    }).catch(function () {});
  }
  function sinceMs(s) { var m = /^(\d+)-(\d+)-(\d+)[ T](\d+):(\d+)/.exec(String(s || '')); return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : 0; }
  function pendAll() {                                // every approval still waiting, with its age
    var out = [], now = Date.now();
    function add(t, x, ref, n, can) { var ms = sinceMs(x.since); out.push({ t: t, no: ref, n: n, st: x.status, by: x.by || '', can: can, age: ms ? now - ms : 0, go: t === 'DG Load Trial' ? "GHQ.dgOpen('" + x.no + "')" : t.indexOf('Report') >= 0 || /^(DSR|WSR|MSR)/i.test(ref) ? "GHQ.repOpen('" + x.no + "')" : "GHQ.clView('" + x.id + "')" }); }
    clItems.forEach(function (x) { if (['Pending Supervisor', 'Pending Engineer', 'Pending PM/APM'].indexOf(x.status) >= 0) add(/^JWC-GHQ-(DL|IT)/.test(x.no) ? 'Daily Log' : 'PPM Checklist', x, x.no, x.eq + (x.tag ? ' [' + x.tag + ']' : ''), x.can); });
    dgItems.forEach(function (x) { if (['Pending Engineer', 'Pending PM/APM'].indexOf(x.status) >= 0) add('DG Load Trial', x, x.no, x.dg || '', x.can); });
    repItems.forEach(function (x) { if (['Pending Engineer', 'Pending PM/APM'].indexOf(x.status) >= 0) add(x.type + ' Report', x, x.no, x.type + ' ' + fmtDate(x.start, x.start), x.can); });
    return out;
  }
  function notesOf(no) { return apNotes.filter(function (n) { return n.ref === no; }); }
  function notesHtml(no) {
    return notesOf(no).slice(-2).map(function (n) { return '<div style="font-size:.72rem;color:#fbbf24;margin-top:3px">💬 ' + esc(n.by) + ': ' + esc(n.text) + '</div>'; }).join('');
  }
  function lateList() { return pendAll().filter(function (r) { return r.age >= LATE_MS; }); }
  function lateScan() {                               // Admin / RIL: alarm once for every approval that crosses 3 hours; everybody: new comment on my pending items
    if (!session) return;
    var seen = LS.get('ghq_late_seen', {}), fresh = [];
    if (canAdmin()) lateList().forEach(function (r) { var k = r.no + '|' + r.st; if (!seen[k]) { seen[k] = 1; fresh.push(r); } });
    pendAll().forEach(function (r) { if (!r.can) return; var c = notesOf(r.no).length, k = 'n|' + r.no; if (c && seen[k] !== c) { var first = seen[k] === undefined && !LS.get('ghq_late_init', 0); seen[k] = c; if (!first) { var nt = notesOf(r.no).pop(); toast('💬 ' + nt.by + ': ' + nt.text); pushNotify('Comment on ' + r.no, nt.by + ': ' + nt.text, 104); } } });
    LS.set('ghq_late_init', 1); LS.set('ghq_late_seen', seen);
    if (fresh.length) {
      try { var ac = new (window.AudioContext || window.webkitAudioContext)(), o = ac.createOscillator(); o.frequency.value = 880; o.connect(ac.destination); o.start(); setTimeout(function () { try { o.stop(); } catch (e) {} }, 600); } catch (e) {}
      pushNotify('⏰ Approval pending 3 h+', fresh.length + ' approval' + (fresh.length > 1 ? 's are' : ' is') + ' waiting more than 3 hours', 103);
      lateAlarm();
    }
  }
  function lateAlarm() {
    var L = lateList(); if (!L.length) return;
    var h = '<h3 class="ghq-h3" style="color:#f87171">⏰ Approvals pending 3 h+</h3>';
    L.slice(0, 15).forEach(function (r) { h += lateRow(r); });
    modal(h + '<button class="ghq-btn ghost" style="margin-top:8px" onclick="GHQ.closeModal()">Close</button>');
  }
  function lateRow(r) {
    var hrs = Math.floor(r.age / 36e5);
    return '<div style="border-bottom:1px dashed rgba(212,175,55,.25);padding:6px 0"><div style="font-size:.82rem"><b>' + esc(r.n) + '</b> <span style="color:var(--text-muted)">' + esc(r.t) + ' · ' + esc(r.no) + '</span></div>' +
      '<div style="font-size:.74rem;color:#f87171">Waiting ' + hrs + ' h for ' + esc(clWaiting(r.st)) + (r.by ? ' · by ' + esc(r.by) : '') + '</div>' + notesHtml(r.no) +
      '<div style="margin-top:4px"><button class="btn-gold-solid" onclick="GHQ.apNote(\'' + esc(r.no) + '\',\'' + esc(r.t) + '\')">Comment</button></div></div>';
  }
  function apNote(no, type) {
    modal('<h3 class="ghq-h3">Comment on ' + esc(no) + '</h3><div class="ghq-note">The person who has to approve will see this comment.</div>' + notesHtml(no) +
      '<textarea id="ap-txt" class="ghq-input" rows="3" maxlength="500" placeholder="e.g. Please approve today"></textarea><div class="ghq-grid2" style="margin-top:8px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.apNoteSave(\'' + esc(no) + '\',\'' + esc(type) + '\')">Send</button></div>');
  }
  function apNoteSave(no, type) {
    var t = (($('ap-txt') || {}).value || '').trim(); if (!t) { toast('Enter the comment'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    api('note_add', { ref: no, type: type, text: t }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast('✔ Comment sent'); return pullNotes(); }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function paintLateDash() {                          // Admin / RIL dashboard card
    var bdSec = $('bd-dash'), old = $('late-dash'); if (old) old.remove();
    if (!bdSec || !session || !canAdmin()) return;
    var L = lateList(); if (!L.length) return;
    var sec = document.createElement('div'); sec.id = 'late-dash'; sec.className = bdSec.className;
    sec.innerHTML = '<div class="section-title"><span style="color:#f87171">⏰ Pending 3 h+</span><span style="color:#f87171">' + L.length + '</span></div>' + L.slice(0, 6).map(lateRow).join('') + (L.length > 6 ? '<div class="ghq-note">+ ' + (L.length - 6) + ' more</div>' : '');
    var pd = $('pend-dash'); (pd || bdSec).parentNode.insertBefore(sec, pd || bdSec);
  }
  /* ================= Handover & Takeover (shift to shift) - Admin / RIL switch it on ================= */
  var hoCache = LS.get('ghq_ho', []), hoOn = LS.get('ghq_ho_on', false);
  function curShift() {                                // shift running right now (Night > Second > Morning when they overlap)
    var o = ['Night', 'Second', 'Morning'].map(function (k) { return SHIFTS.filter(function (z) { return z.k === k; })[0]; });
    for (var i = 0; i < o.length; i++) { var st = shiftNow(o[i]); if (st.open) return { k: o[i].k, date: st.date }; }
    return { k: 'Morning', date: ymdOf(new Date()) };
  }
  var HO_NEXT = { Morning: 'General', General: 'A1', A1: 'Second', Second: 'Night', Night: 'Morning' };
  var HO_SHIFTS = [                                    // handover shifts (Daily Log keeps its own 3 shifts)
    { k: 'Morning', s: '07:00', e: '16:00' }, { k: 'General', s: '09:00', e: '18:00' }, { k: 'A1', s: '11:00', e: '20:00' },
    { k: 'Second', s: '14:00', e: '23:00' }, { k: 'Night', s: '22:30', e: '07:30' }
  ];
  var HO_EXTRA = 30;                                   // a handover can be written until 30 min after the shift ends
  var hoTab = 'Staff';                                 // 'Staff' | 'Supervisor'
  function hoSupOk() { return !!session && (isSupervisor() || ['engineer', 'pm', 'apm', 'ril', 'admin'].indexOf(session.role) >= 0); }   // may see the Supervisor handover
  function hoEnd(sh) { var e = (hm(sh.e) + HO_EXTRA) % 1440; return p2(Math.floor(e / 60)) + ':' + p2(e % 60); }
  function hoOpenShifts() {                            // every shift whose handover window (shift time + 30 min) is open right now
    var out = [];
    HO_SHIFTS.forEach(function (z) { var st = shiftNow({ k: z.k, s: z.s, e: hoEnd(z) }); if (st.open) out.push({ k: z.k, date: st.date, s: z.s, e: hoEnd(z), se: z.e }); });
    return out;
  }
  function hoIsOpen(shift, date) { return hoOpenShifts().some(function (o) { return o.k === shift && o.date === date; }); }
  function hoVisible(x) { return (x.kind || 'Staff') !== 'Supervisor' || hoSupOk(); }
  function hoMenu() {
    Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) {
      if (!/Fire\s*&(amp;)?\s*Life Safety|Handover/i.test(el.textContent)) return;
      var sp = el.querySelector('span:not(.ho-ico)'); if (sp) sp.textContent = 'Handover & Takeover';
      var ic = el.querySelector('i'); if (ic && !el.querySelector('.ho-ico')) ic.outerHTML = hoIcon();
      el.setAttribute('onclick', "openModule('screen-ho')"); el.style.display = hoOn || canAdmin() ? '' : 'none';
    });
  }
  function hoIcon(sz) {                                // a book with a pen
    sz = sz || 1.05;
    return '<span class="ho-ico" style="position:relative;display:inline-block;width:22px;flex:0 0 22px;text-align:center"><i class="fa-solid fa-book" style="font-size:' + sz + 'rem;width:auto;color:var(--gold-primary)"></i><i class="fa-solid fa-pen" style="position:absolute;right:-3px;bottom:-5px;font-size:' + (sz * .62) + 'rem;width:auto;color:#fff;text-shadow:0 0 3px #000,0 0 3px #000"></i></span>';
  }
  function hoPull() {
    if (LOCAL || !session) return Promise.resolve();
    return api('ho_list').then(function (r) {
      if (!r || !r.ok) return;
      hoOn = !!r.on; hoCache = (r.list || []).filter(hoVisible); LS.set('ghq_ho_on', hoOn); LS.set('ghq_ho', hoCache);
      var seen = LS.get('ghq_ho_seen', null), first = seen === null; seen = seen || {}, n = 0;
      hoCache.forEach(function (x) { if (x.status === 'Handed over' && x.by !== session.name && !seen[x.id]) { seen[x.id] = 1; if (!first) n++; } });
      LS.set('ghq_ho_seen', seen);
      if (n) { toast('🔔 Handover waiting — please read and sign'); pushNotify('Handover & Takeover', 'Previous shift has written a handover for you', 105); }
      hoMenu(); try { paintHoDash(); injectApr(); } catch (e) {} var sc = $('screen-ho'); if (sc && sc.classList.contains('active')) renderHo();
    }).catch(function () {});
  }
  function injectHo() {
    if ($('screen-ho')) return;
    var anchor = $('screen-bd') || $('screen-ptw') || $('screen-dlog') || $('screen-readings'); if (!anchor) return;
    anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-ho"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2>' + hoIcon(1) + ' Handover &amp; Takeover</h2><p>Shift to shift</p></div></div><div id="ho-body" style="padding:0 0 80px"></div></section>');
    hoMenu();
  }
  function hoCard(x) {
    var taken = x.status === 'Taken over', mine = session && x.by === session.name, can = !taken && !mine || (!taken && canAdmin());
    return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + ((x.kind || 'Staff') === 'Supervisor' ? 'SUP · ' : '') + esc(x.shift) + ' → ' + esc(x.to) + '</span><span style="font-size:.72rem;color:' + (taken ? '#34d399' : '#fbbf24') + '">' + (taken ? '✔ Taken over' : '⏳ Waiting for ' + esc(x.to) + ' shift') + '</span></div>' +
      '<div class="op-item-desc">' + esc(fmtDate(x.date, x.date)) + ' · Written by ' + esc(x.by) + (x.aby ? ' · Taken over by ' + esc(x.aby) : '') + '</div>' +
      '<div class="op-item-desc" style="font-size:.74rem;white-space:pre-wrap;max-height:3.6em;overflow:hidden">' + esc(x.done) + '</div>' +
      '<div class="op-item-foot"><span></span><span>' + (!taken && mine && x.by === (session && session.name) && hoIsOpen(x.shift, x.date) ? '<button class="btn-gold-outline" onclick="GHQ.hoForm(\'' + esc(x.shift) + '\',\'' + esc(x.date) + '\',\'' + esc(x.kind || 'Staff') + '\')">Edit</button> ' : '') + (taken && hoAdmin() ? '<button class="btn-gold-outline" onclick="GHQ.hoPdf(\'' + esc(x.id) + '\')"><i class="fa-solid fa-file-pdf"></i> PDF</button> ' : '') + '<button class="btn-gold-solid" onclick="GHQ.hoView(\'' + esc(x.id) + '\')">' + (can ? 'Read &amp; take over' : 'View') + '</button></span></div></div>';
  }
  function renderHo() {
    var el = $('ho-body'); if (!el) return;
    var h = '';
    if (canAdmin()) h += '<div class="op-item-card" style="padding:8px 12px"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><span style="font-size:.8rem">Handover &amp; Takeover is <b style="color:' + (hoOn ? '#34d399' : '#f87171') + '">' + (hoOn ? 'ON' : 'OFF') + '</b> for everyone</span><button class="btn-gold-solid" onclick="GHQ.hoToggle()">Switch ' + (hoOn ? 'OFF' : 'ON') + '</button></div></div>';
    if (hoAdmin()) {
      var pm = new Date(); pm = new Date(pm.getFullYear(), pm.getMonth() - 1, 1);
      h += '<div class="op-item-card" style="padding:8px 12px"><div class="sub-section-header" style="margin:0 0 6px"><i class="fa-solid fa-file-zipper"></i> Month ZIP (PDF of every handover) · Admin</div><div class="ghq-grid2" style="align-items:end"><input type="month" id="ho-zmon" class="ghq-input" value="' + pm.getFullYear() + '-' + p2(pm.getMonth() + 1) + '"><button class="ghq-btn" id="ho-zbtn" onclick="GHQ.hoZip()"><i class="fa-solid fa-download"></i> Download ZIP</button></div></div>';
    }
    if (!hoOn) { el.innerHTML = h + '<div class="ghq-note">Handover &amp; Takeover is not switched on yet. Admin / RIL can switch it on.</div>'; return; }
    if (hoSupOk()) h += '<div style="display:flex;gap:6px;margin:8px 0"><button class="' + (hoTab === 'Staff' ? 'btn-gold-solid' : 'btn-gold-outline') + '" style="flex:1" onclick="GHQ.hoSetTab(\'Staff\')">Staff handover</button><button class="' + (hoTab === 'Supervisor' ? 'btn-gold-solid' : 'btn-gold-outline') + '" style="flex:1" onclick="GHQ.hoSetTab(\'Supervisor\')">Supervisor handover</button></div>';
    else hoTab = 'Staff';
    var kind = hoTab, list = hoCache.filter(function (x) { return (x.kind || 'Staff') === kind && hoVisible(x); });
    if (kind === 'Supervisor') h += '<div class="ghq-note">Supervisor handover is visible only to Supervisor, Engineer, PM / APM, RIL and Admin.</div>';
    var ops = hoOpenShifts();
    if (!ops.length) h += '<div class="ghq-note" style="margin:8px 0">No handover window is open now. A handover can be written from the shift start until 30 minutes after it ends: ' + HO_SHIFTS.map(function (z) { return z.k + ' ' + z.s + '–' + hoEnd(z); }).join(' · ') + '.</div>';
    ops.forEach(function (cs) { var mineNow = list.filter(function (x) { return x.date === cs.date && x.shift === cs.k; })[0];
      h += '<button class="ghq-btn" style="margin:8px 0 0" onclick="GHQ.hoForm(\'' + cs.k + '\',\'' + cs.date + '\',\'' + kind + '\')">' + (mineNow ? 'Edit' : 'Write') + ' ' + (kind === 'Supervisor' ? 'supervisor ' : '') + 'handover — ' + cs.k + ' shift → ' + HO_NEXT[cs.k] + '</button><div class="ghq-note" style="margin:2px 0 8px">Open until ' + cs.e + ' (shift ' + cs.s + '–' + cs.se + ' + 30 min)</div>'; });
    var wait = list.filter(function (x) { return x.status !== 'Taken over'; });
    if (wait.length) h += '<div class="section-title"><span style="color:#fbbf24">Waiting for take-over</span><span>' + wait.length + '</span></div>' + wait.map(hoCard).join('');
    var done = list.filter(function (x) { return x.status === 'Taken over'; }).slice(0, 30);
    h += '<div class="section-title"><span>Taken over</span><span>' + done.length + '</span></div>' + (done.length ? done.map(hoCard).join('') : '<div class="ghq-note">Nothing yet.</div>');
    el.innerHTML = h;
  }
  function hoAdmin() { return !!session && session.role === 'admin'; }
  function b64u8(b64) { var bin = atob(b64), u = new Uint8Array(bin.length); for (var k = 0; k < bin.length; k++) u[k] = bin.charCodeAt(k); return u; }
  function hoPdf(id) {
    if (!hoAdmin()) { toast('Only Admin can download the handover PDF'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    toast('Preparing PDF…');
    api('ho_pdf_file', { id: id }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); return saveBytes(r.name || 'Handover.pdf', 'application/pdf', b64u8(r.b64)); }).catch(function (e) { toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Could not download: ' + (e && e.message || e)); });
  }
  /* ZIP of the PDFs of one month: only = 'ho' (handovers) | 'cl' (checklists) | '' (both) */
  function packZip(mon, only, fname, btn) {
    if (!hoAdmin()) { toast('Only Admin can download this'); return; }
    if (!/^\d{4}-\d{2}$/.test(mon || '')) { toast('Select a month'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var old = btn ? btn.innerHTML : '', set = function (t) { if (btn) { btn.disabled = !!t; btn.innerHTML = t || old; } };
    set('Preparing…'); toast('Preparing ZIP… keep the app open');
    api('pack_list', { month: mon, only: only }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var items = r.items || [], ents = [], used = {}, enc = new TextEncoder(), bad = 0, i = 0;
      if (!items.length) { set(''); toast('Nothing to download for ' + mon + (r.missing ? ' (' + r.missing + ' without PDF)' : '')); return; }
      var step = function () {
        if (i >= items.length) {
          set('');
          if (!ents.length) { toast('No files could be read'); return; }
          return saveBytes(fname, 'application/zip', zipWrite(ents)).then(function () { toast('✔ ' + ents.length + ' PDF in the ZIP' + (bad ? ' · ' + bad + ' failed' : '') + (r.missing ? ' · ' + r.missing + ' checklist(s) have no PDF yet' : '')); });
        }
        var chunk = items.slice(i, i + 5); i += 5; set('Preparing ' + Math.min(i, items.length) + '/' + items.length + '…');
        return api('pack_files', { items: chunk }).then(function (x) {
          if (!x.ok) throw new Error(x.error || 'error');
          (x.files || []).forEach(function (f) {
            if (!f.b64 || !f.name) { bad++; return; }
            var nm = (f.k ? f.k + '_' + mon + '/' : '') + f.name; while (used[nm]) nm = nm.replace(/(\.pdf)?$/, '_2$1'); used[nm] = 1;
            var b = b64u8(f.b64); ents.push({ name: nm, method: 0, crc: crc32b(b), csize: b.length, usize: b.length, raw: b });
          });
        }).then(step);
      };
      return step();
    }).catch(function (e) { set(''); toast(String(e && e.message) === 'Failed to fetch' ? 'Internet required' : 'Error: ' + (e && e.message || e)); });
  }
  function hoZip() { var m = ($('ho-zmon') || {}).value; packZip(m, 'ho', 'GHQ_Handover_Takeover_' + m + '.zip', $('ho-zbtn')); }
  function hoSetTab(k) { hoTab = k === 'Supervisor' && hoSupOk() ? 'Supervisor' : 'Staff'; renderHo(); }
  function hoToggle() {
    if (!navigator.onLine) { toast('Internet required'); return; }
    api('ho_cfg_set', { on: !hoOn }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); hoOn = !!r.on; LS.set('ghq_ho_on', hoOn); toast('Handover & Takeover is now ' + (hoOn ? 'ON' : 'OFF')); hoMenu(); renderHo(); return hoPull(); }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function hoForm(shift, date, kind) {
    kind = kind === 'Supervisor' ? 'Supervisor' : 'Staff';
    if (!hoIsOpen(shift, date)) { toast('Outside ' + shift + ' shift time (+30 min) — handover cannot be written now'); return; }
    var ex = hoCache.filter(function (x) { return x.date === date && x.shift === shift && (x.kind || 'Staff') === kind; })[0] || {};
    if (ex.status === 'Taken over') { toast('Already taken over'); return; }
    modal('<h3 class="ghq-h3">' + (kind === 'Supervisor' ? 'Supervisor handover' : 'Handover') + ' — ' + esc(shift) + ' → ' + esc(HO_NEXT[shift]) + '</h3><div class="ghq-note">' + esc(fmtDate(date, date)) + ' · ' + esc(session ? session.name : '') + '</div>' +
      '<label class="ghq-lbl">Work done in this shift *</label><textarea id="ho-done" class="ghq-input" rows="5" maxlength="3000">' + esc(ex.done || '') + '</textarea>' +
      '<label class="ghq-lbl">Pending work / instructions for next shift</label><textarea id="ho-pend" class="ghq-input" rows="4" maxlength="3000">' + esc(ex.pend || '') + '</textarea>' +
      '<label class="ghq-lbl">Remarks</label><input id="ho-rem" class="ghq-input" maxlength="500" value="' + esc(ex.rem || '') + '">' + sigPad('sig-ho') +
      '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.hoSave(\'' + esc(shift) + '\',\'' + esc(date) + '\',\'' + kind + '\')">Sign &amp; hand over</button></div>');
  }
  function hoSave(shift, date, kind) {
    var g = function (k) { return (($('ho-' + k) || {}).value || '').trim(); }, sg = sigGet('sig-ho');
    if (!g('done')) { toast('Write the work done in this shift'); return; }
    if (!sg) { toast('Please sign'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    toast('Please wait…');
    api('ho_save', { shift: shift, date: date, kind: kind === 'Supervisor' ? 'Supervisor' : 'Staff', done: g('done'), pend: g('pend'), rem: g('rem'), sig: sg }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast('✔ Handover saved — ' + HO_NEXT[shift] + ' shift can read and sign'); return hoPull(); }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function hoView(id) {
    if (!navigator.onLine) { toast('Internet required'); return; }
    modal('<div class="ghq-note">Loading…</div>');
    api('ho_get', { id: id }).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'error');
      var taken = r.status === 'Taken over', mine = session && r.by === session.name, img = function (b) { return b ? '<img src="data:image/png;base64,' + b + '" style="height:60px;background:#fff;border-radius:6px;display:block;margin-top:4px">' : ''; };
      var h = '<h3 class="ghq-h3">' + esc(r.shift) + ' → ' + esc(r.to) + ' · ' + esc(fmtDate(r.date, r.date)) + '</h3>' +
        '<div class="sub-section-header">Work done</div><div style="font-size:.82rem;white-space:pre-wrap;color:#e2e8f0">' + esc(r.done) + '</div>' +
        (r.pend ? '<div class="sub-section-header" style="margin-top:8px">Pending / instructions</div><div style="font-size:.82rem;white-space:pre-wrap;color:#e2e8f0">' + esc(r.pend) + '</div>' : '') + (r.rem ? '<div class="ghq-note">' + esc(r.rem) + '</div>' : '') +
        '<div class="ghq-note" style="margin-top:8px">✔ Handed over by <b>' + esc(r.by) + '</b> · ' + esc(r.at) + img(r.sig) + '</div>';
      if (taken) h += '<div class="ghq-note">✔ Taken over by <b>' + esc(r.aby) + '</b> · ' + esc(r.aat) + (r.arem ? '<br>' + esc(r.arem) : '') + img(r.asig) + '</div>' + (hoAdmin() ? '<button class="ghq-btn" style="margin-bottom:6px;width:100%" onclick="GHQ.hoPdf(\'' + esc(id) + '\')"><i class="fa-solid fa-file-pdf"></i> Download PDF</button>' : '') + '<button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close</button>';
      else if (!mine || canAdmin()) h += '<label class="ghq-lbl" style="margin-top:8px">Remarks (optional)</label><input id="ho-arem" class="ghq-input" maxlength="500">' + sigPad('sig-hoa') + '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close</button><button class="ghq-btn" onclick="GHQ.hoAck(\'' + esc(id) + '\')">I have read — Sign &amp; take over</button></div>';
      else h += '<div class="ghq-note">Waiting for the ' + esc(r.to) + ' shift to read and sign.</div><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close</button>';
      modal(h);
    }).catch(function (e) { closeModal(); toast('Could not open: ' + (e && e.message || e)); });
  }
  function hoAck(id) {
    var sg = sigGet('sig-hoa'); if (!sg) { toast('Please sign to take over'); return; }
    api('ho_ack', { id: id, rem: (($('ho-arem') || {}).value || '').trim(), sig: sg }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); closeModal(); toast('✔ Taken over'); return hoPull(); }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  function paintHoDash() {
    var old = $('ho-dash'); if (old) old.remove();
    var bdSec = $('bd-dash'); if (!bdSec || !session || !hoOn) return;
    var vis = hoCache.filter(function (x) { return (x.kind || 'Staff') === 'Staff'; }), wait = vis.filter(function (x) { return x.status !== 'Taken over'; });
    var h = vis.slice(0, 3).map(function (x) { return '<div style="display:flex;justify-content:space-between;font-size:.78rem;padding:5px 0;border-bottom:1px dashed rgba(212,175,55,.2)"><span>' + esc(fmtDate(x.date, x.date)) + ' · ' + esc(x.shift) + ' → ' + esc(x.to) + '</span><span style="color:' + (x.status === 'Taken over' ? '#34d399' : '#fbbf24') + '">' + (x.status === 'Taken over' ? '✔ ' + esc(x.aby) : '⏳ waiting') + '</span></div>'; }).join('') || '<div class="ghq-note">No handover yet.</div>';
    var sec = document.createElement('div'); sec.id = 'ho-dash'; sec.className = bdSec.className; sec.style.cursor = 'pointer'; sec.setAttribute('onclick', "openModule('screen-ho')");
    sec.innerHTML = '<div class="section-title"><span>Handover &amp; Takeover</span><span style="color:' + (wait.length ? '#fbbf24' : '#34d399') + '">' + (wait.length ? wait.length + ' waiting' : 'all taken over') + '</span></div>' + h;
    bdSec.parentNode.insertBefore(sec, bdSec);
  }
  /* ================= Approval Report (Admin / RIL only): who has which approval pending ================= */
  var aprUsers = LS.get('ghq_apr_users', { supervisor: [], engineer: [], pm: [] });
  function injectApr() {
    if (!session || !canAdmin()) { Array.prototype.forEach.call(document.querySelectorAll('#menu-apr'), function (n) { n.remove(); }); return; }
    if (!$('screen-apr')) {
      var anchor = $('screen-ho') || $('screen-bd') || $('screen-dlog'); if (!anchor) return;
      anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-apr"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2>Approval Report</h2><p>Who has what pending</p></div></div><div id="apr-body" style="padding:0 0 80px"></div></section>');
    }
    if (!$('menu-apr')) {
      var ref = null; Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/Handover/i.test(el.textContent)) ref = el; });
      var html = '<div class="menu-item" id="menu-apr" onclick="openModule(\'screen-apr\')"><i class="fa-solid fa-list-check"></i><span>Approval Report</span></div>';
      if (ref) ref.insertAdjacentHTML('afterend', html); else { var m = document.querySelector('.sidebar-menu'); if (m) m.insertAdjacentHTML('beforeend', html); }
    }
  }
  function aprPull() {
    var P = [pullChecklists, pullDg, pullRep].map(function (f) { try { return typeof f === 'function' ? Promise.resolve(f()).catch(function () {}) : Promise.resolve(); } catch (e) { return Promise.resolve(); } });
    if (!LOCAL) P.push(api('apr_users').then(function (r) { if (r && r.ok) { aprUsers = r.users; LS.set('ghq_apr_users', aprUsers); } }).catch(function () {}));
    return Promise.all(P);
  }
  function renderApr() {
    var el = $('apr-body'); if (!el) return;
    if (!canAdmin()) { el.innerHTML = '<div class="ghq-note">Only Admin / RIL can see this report.</div>'; return; }
    var L = pendAll().sort(function (a, b) { return b.age - a.age; }), late = L.filter(function (r) { return r.age >= LATE_MS; }).length;
    var STG = [['Pending Supervisor', 'Supervisor', 'supervisor'], ['Pending Engineer', 'Engineer', 'engineer'], ['Pending PM/APM', 'PM / APM', 'pm']];
    var tile = function (l, v, c) { return '<div style="flex:1;min-width:70px;text-align:center;border:1px solid var(--border-gold);border-radius:10px;padding:8px 4px"><div style="font-size:1.3rem;font-weight:800;color:' + c + '">' + v + '</div><div style="font-size:.66rem;color:var(--text-muted)">' + l + '</div></div>'; };
    var h = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + tile('Total pending', L.length, '#e2e8f0') + tile('Pending 3 h+', late, late ? '#f87171' : '#34d399') + STG.map(function (g) { return tile(g[1], L.filter(function (r) { return r.st === g[0]; }).length, 'var(--gold-light)'); }).join('') + '</div>';
    h += '<button class="ghq-btn ghost" style="margin-bottom:8px" onclick="GHQ.aprRefresh()">↻ Refresh</button>';
    STG.forEach(function (g) {
      var rows = L.filter(function (r) { return r.st === g[0]; }), names = (aprUsers && aprUsers[g[2]]) || [];
      h += '<div class="section-title"><span>Waiting for ' + g[1] + '</span><span style="color:' + (rows.length ? '#fbbf24' : '#34d399') + '">' + rows.length + '</span></div>' + (names.length ? '<div class="ghq-note" style="margin:0 0 4px">' + names.map(esc).join(', ') + '</div>' : '');
      if (!rows.length) { h += '<div class="ghq-note">Nothing pending ✔</div>'; return; }
      rows.forEach(function (r) {
        var hrs = r.age ? (r.age >= 36e5 * 24 ? Math.floor(r.age / 864e5) + ' d ' + Math.floor(r.age % 864e5 / 36e5) + ' h' : Math.floor(r.age / 36e5) + ' h ' + Math.floor(r.age % 36e5 / 6e4) + ' m') : '—';
        h += '<div class="op-item-card" onclick="' + r.go + '" style="cursor:pointer"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(r.t) + '</span><span style="font-size:.74rem;color:' + (r.age >= LATE_MS ? '#f87171' : 'var(--gold-light)') + '">⏳ ' + hrs + '</span></div>' +
          '<div class="op-item-title">' + esc(r.n) + '</div><div class="op-item-desc" style="font-size:.72rem">' + esc(r.no) + (r.by ? ' · by ' + esc(r.by) : '') + '</div>' + notesHtml(r.no) +
          '<div class="op-item-foot"><span></span><button class="btn-gold-solid" onclick="event.stopPropagation();GHQ.apNote(\'' + esc(r.no) + '\',\'' + esc(r.t) + '\')">Comment</button></div></div>';
      });
    });
    el.innerHTML = h;
  }
  function aprRefresh() { toast('Refreshing…'); aprPull().then(function () { renderApr(); }); }
  /* ================= NMAEYC HLP report (Excel made from the client's own format: formulas untouched, only readings are filled) ================= */
  var NM_TPL = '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';
  function b64bytes(b) { var s = atob(b), u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
  function zipRead(u) {                                  // -> [{name, method, crc, csize, usize, raw}]
    var dv = new DataView(u.buffer, u.byteOffset, u.byteLength), e = u.length - 22; while (e > 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    var n = dv.getUint16(e + 10, true), p = dv.getUint32(e + 16, true), out = [], dec = new TextDecoder();
    for (var i = 0; i < n; i++) {
      var nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
      var ent = { name: dec.decode(u.subarray(p + 46, p + 46 + nl)), method: dv.getUint16(p + 10, true), crc: dv.getUint32(p + 16, true), csize: dv.getUint32(p + 20, true), usize: dv.getUint32(p + 24, true) };
      var ds = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true); ent.raw = u.subarray(ds, ds + ent.csize); out.push(ent); p += 46 + nl + xl + cl;
    }
    return out;
  }
  var CRCT = null;
  function crc32b(b) { if (!CRCT) { CRCT = []; for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; CRCT[n] = c >>> 0; } } var c2 = 0xFFFFFFFF; for (var i = 0; i < b.length; i++) c2 = CRCT[(c2 ^ b[i]) & 255] ^ (c2 >>> 8); return (c2 ^ 0xFFFFFFFF) >>> 0; }
  function zipWrite(ents) {
    var enc = new TextEncoder(), parts = [], cen = [], off = 0;
    function u16(v) { return [v & 255, v >> 8 & 255]; } function u32(v) { return [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255]; }
    ents.forEach(function (f) {
      var nm = enc.encode(f.name), h = new Uint8Array([].concat(u32(0x04034b50), u16(20), u16(0x0800), u16(f.method), u16(0), u16(0x21), u32(f.crc), u32(f.csize), u32(f.usize), u16(nm.length), u16(0)));
      parts.push(h, nm, f.raw);
      cen.push(new Uint8Array([].concat(u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(f.method), u16(0), u16(0x21), u32(f.crc), u32(f.csize), u32(f.usize), u16(nm.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(off))), nm);
      off += h.length + nm.length + f.raw.length;
    });
    var cs = 0; cen.forEach(function (c) { cs += c.length; });
    var end = new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(ents.length), u16(ents.length), u32(cs), u32(off), u16(0)));
    var all = parts.concat(cen, [end]), tot = 0; all.forEach(function (a) { tot += a.length; });
    var o = new Uint8Array(tot), q = 0; all.forEach(function (a) { o.set(a, q); q += a.length; }); return o;
  }
  function inflateRaw(b) { return new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer().then(function (x) { return new Uint8Array(x); }); }
  function xSet(xml, ref, val) {                         // put a number into an (empty) styled cell without touching anything else
    var re = new RegExp('<c r="' + ref + '"([^>]*?)(?:/>|>[\\s\\S]*?</c>)');
    return xml.replace(re, function (m, a) { return '<c r="' + ref + '"' + a.replace(/\s+t="[^"]*"/, '').replace(/\s*\/$/, '') + '><v>' + val + '</v></c>'; });
  }
  function nmSeries(c, y, mo, nDays) {                   // 32 values: [day before the month, day 1 … day 31]; gaps carry the last reading forward
    var h = c.h || [], base, by = {}, bk = dayKey(new Date(y, mo, 0).getTime() + 12 * 36e5), pre = y + '-' + p2(mo + 1);
    h.forEach(function (x) { if (x.day <= bk) base = x.v; else if (x.day.slice(0, 7) === pre) by[x.day] = x.v; });
    var out = [base], prev = base;
    for (var d = 1; d <= 31; d++) { var k = pre + '-' + p2(d), v = d <= nDays ? by[k] : undefined; if (v !== undefined && !isNaN(v)) prev = v; out.push(prev); }
    return out;
  }
  function nmCands(kind, data, hist) {
    var out = []; Object.keys(data || {}).forEach(function (p) { (data[p] || []).forEach(function (f) { out.push({ p: p, np: nz(p), n: nz(f.name), h: hist[kind + '|' + p + '|' + f.name] || [] }); }); });
    return out;
  }
  function nmFind(cands, tokens, not) {                   // first meter whose name has every token (and none of the 'not'); NMAEYC panels first
    var ok = function (c) { return tokens.every(function (t) { return c.n.indexOf(t) >= 0; }) && !(not || []).some(function (t) { return c.n.indexOf(t) >= 0; }); };
    return cands.filter(function (c) { return ok(c) && c.np.indexOf('nmaeyc') >= 0; })[0] || cands.filter(function (c) { return ok(c) && c.n.indexOf('nmaeyc') >= 0; })[0] || cands.filter(ok)[0] || null;
  }
  function nmaeycHlp(mArg) {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var m = typeof mArg === 'string' ? mArg : ($('rep-month') || {}).value; if (!/^\d{4}-\d{2}$/.test(m)) { toast('Select a month'); return; }
    if (typeof DecompressionStream === 'undefined') { toast('Please update Android System WebView / Chrome to use this report'); return; }
    var y = +m.slice(0, 4), mo = +m.slice(5, 7) - 1, nDays = new Date(y, mo + 1, 0).getDate(), hist = {};
    allEvents().filter(function (e) { return e.type === 'reading'; }).forEach(function (e) { var d = e.d, k = d.kind + '|' + d.panel + '|' + d.feeder; (hist[k] = hist[k] || []).push({ day: dayKey(e.ts), v: Number(d.value) }); });
    Object.keys(hist).forEach(function (k) { hist[k].sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; }); });
    var E = nmCands('elec', elecData, hist), W = nmCands('water', waterData, hist), B = nmCands('btu', btuData, hist), miss = [], got = 0;
    var ELE = [['C', ['meteringpanel']], ['D', ['commonareapanel1']], ['E', ['hvacpanel1']], ['F', ['commonareapanel2']], ['G', ['hvacpanel2']], ['H', ['outdoorunit']], ['I', ['hrwb3']], ['J', ['hrwb8']], ['K', ['hrwc9']], ['L', ['hrwc5']], ['M', ['os4a']], ['N', ['os5a']], ['O', ['op5a']], ['P', ['op5b']]];
    var WAT = [['D', ['dws', 'l04'], ['ghq']], ['G', ['dws', 'l05', 'nzone'], ['ghq']], ['J', ['dws', 'l05', 'mzone'], ['ghq']], ['N', ['fws', 'l05', 'nzone'], ['ghq']], ['Q', ['fws', 'l05', 'mzone'], ['ghq']]];
    var BTU = [['I', 'J', ['btumeter1']], ['L', 'M', ['btumeter2']], ['O', 'P', ['btumeter3']]];
    var GHQW = [['V', 'W', W, ['dws', 'ghq']], ['Y', 'Z', W, ['fws', 'ghq']]];
    var ser = function (c) { if (!c) return null; var s = nmSeries(c, y, mo, nDays); return s.some(function (v) { return v !== undefined; }) ? s : null; };
    toast('Preparing NMAEYC HLP Excel…');
    var zin = zipRead(b64bytes(NM_TPL)), find = function (n) { return zin.filter(function (z) { return z.name === n; })[0]; };
    var s1 = find('xl/worksheets/sheet1.xml'), s2 = find('xl/worksheets/sheet2.xml');
    Promise.all([inflateRaw(s1.raw), inflateRaw(s2.raw)]).then(function (r) {
      var dec = new TextDecoder(), water = dec.decode(r[0]), ele = dec.decode(r[1]), put = function (which, ref, v) { if (v === undefined || v === null || isNaN(v)) return; if (which === 'w') water = xSet(water, ref, v); else ele = xSet(ele, ref, v); got++; };
      var serial0 = serialOf(y, mo, 0), serial1 = serialOf(y, mo, 1);
      put('w', 'B6', serial0); put('w', 'U5', serial1); put('e', 'B38', serial0); put('e', 'B5', serial1);
      ELE.forEach(function (x) { var c = nmFind(E, x[1]), s = ser(c); if (!s) { miss.push('Elec ' + x[1][0]); return; } for (var i = 0; i < 32; i++) put('e', x[0] + (38 + i), s[i]); });
      WAT.forEach(function (x) { var c = nmFind(W, x[1], x[2]), s = ser(c); if (!s) { miss.push('Water ' + x[1].join(' ')); return; } for (var i = 0; i < 32; i++) put('w', x[0] + (6 + i), s[i]); });
      BTU.forEach(function (x) { var c = nmFind(B, x[2]), s = ser(c); if (!s) { miss.push('BTU ' + x[2][0]); return; } put('e', x[0] + '5', s[0]); for (var i = 1; i <= 31; i++) put('e', x[1] + (4 + i), s[i]); });
      GHQW.forEach(function (x) { var c = nmFind(x[2], x[3]), s = ser(c); if (!s) { miss.push('GHQ ' + x[3].join(' ')); return; } put('w', x[0] + '5', s[0]); for (var i = 1; i <= 31; i++) put('w', x[1] + (4 + i), s[i]); });
      var enc = new TextEncoder(), ents = zin.map(function (z) {
        var nb = z === s1 ? enc.encode(water) : z === s2 ? enc.encode(ele) : null;
        return nb ? { name: z.name, method: 0, crc: crc32b(nb), csize: nb.length, usize: nb.length, raw: nb } : z;
      });
      if (!got) { toast('No NMAEYC readings found for this month'); return; }
      saveBytes('NMAEYC_HLP_Report_' + new Date(y, mo, 1).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }).replace(' ', '_') + '.xlsx', XLSX_MIME, zipWrite(ents));
      if (miss.length) setTimeout(function () { toast('Not found in Feeders: ' + miss.slice(0, 4).join(', ') + (miss.length > 4 ? ' +' + (miss.length - 4) : '')); }, 1800);
    }).catch(function (e) { toast('Error: ' + (e && e.message || e)); });
  }
  /* ================= Weekly package (Sunday - Saturday): every Excel file in one ZIP - Admin only ================= */
  function weekRange(any) {                              // week (Sun..Sat) that contains `any` (yyyy-mm-dd)
    var d = parseYmd(any), st = new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay()), en = new Date(st.getFullYear(), st.getMonth(), st.getDate() + 6), f = function (x) { return x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); };
    return { st: st, en: en, n: 7, label: f(st) + ' – ' + f(en), s: ymdOf(st), e: ymdOf(en) };
  }
  function weeklyPackage(dateArg, btnArg) {
    if (!session || session.role !== 'admin') { toast('Only Admin can make the weekly package'); return; }
    var any = dateArg || ($('wk-date') || {}).value; if (!/^\d{4}-\d{2}-\d{2}$/.test(any || '')) { toast('Select a date'); return; }
    if (typeof DecompressionStream === 'undefined') { toast('Please update Android System WebView / Chrome'); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    var wk = weekRange(any), mon = wk.e.slice(0, 7), caps = [], realSave = saveBytes, saved = { ptwTab: ptwTab, misMonth: misMonth }, btn = btnArg || $('wk-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Preparing…'; }
    toast('Preparing weekly package… keep the app open');
    var wait = function (n0, ms) { return new Promise(function (res) { var t0 = Date.now(), iv = setInterval(function () { if (caps.length > n0 || Date.now() - t0 > ms) { clearInterval(iv); res(); } }, 150); }); };
    var run = function (fn, ms) { return function () { var n0 = caps.length; try { fn(); } catch (e) {} return wait(n0, ms || 3000); }; };
    var pulls = [ptwPull, bdPull, prPull, spPull].map(function (f) { try { return Promise.resolve(f()).catch(function () {}); } catch (e) { return Promise.resolve(); } });
    saveBytes = function (name, mime, bytes) { caps.push({ name: name, bytes: bytes }); return Promise.resolve(); };
    var amcIn = $('amc-month'), tmp = null, amcOld = amcIn ? amcIn.value : '';
    if (!amcIn) { tmp = document.createElement('input'); tmp.id = 'amc-month'; tmp.type = 'hidden'; document.body.appendChild(tmp); amcIn = tmp; }
    amcIn.value = mon; misMonth = mon;
    Promise.all(pulls).then(function () {
      var evs = allEvents().filter(function (e) { return e.type === 'reading'; }), sh = buildPanelSheets(wk.st.getFullYear(), wk.st.getMonth(), evs, wk);
      if (sh.length) caps.push({ name: 'Readings_Week_' + wk.s + '_to_' + wk.e + '.xlsx', bytes: XlsxLite.build(sh) });
      var steps = [run(function () { nmaeycHlp(mon); }, 8000), run(function () { window.exportTicketsToExcel(); }), run(function () { ptwTab = 'ptw'; ptwExcel(); }), run(function () { ptwTab = 'loto'; ptwExcel(); }), run(bdExcel), run(prExcel), run(spExcel, 12000), run(amcExcel, 15000), run(ctExcel), run(misExcel), run(function () { pptReport(null, any); }, 10000)];
      Object.keys(OPS).forEach(function (k) { if (mwList(k).length) steps.push(run(function () { mwExcelAll(k); })); });
      return steps.reduce(function (p, f) { return p.then(f); }, Promise.resolve());
    }).catch(function () {}).then(function () {
      saveBytes = realSave; ptwTab = saved.ptwTab; misMonth = saved.misMonth; if (tmp) tmp.remove(); else amcIn.value = amcOld;
      if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-box-archive"></i> Make weekly ZIP'; }
      if (!caps.length) { toast('Nothing to export'); return; }
      var enc = new TextEncoder(), used = {}, ents = caps.map(function (c) {
        var nm = c.name; while (used[nm]) nm = nm.replace(/(\.xlsx)$/, '_2$1'); used[nm] = 1;
        var b = c.bytes instanceof Uint8Array ? c.bytes : new Uint8Array(c.bytes); return { name: nm, method: 0, crc: crc32b(b), csize: b.length, usize: b.length, raw: b };
      });
      return realSave('GHQ_Weekly_' + wk.s + '_to_' + wk.e + '.zip', 'application/zip', zipWrite(ents)).then(function () { toast('✔ ' + ents.length + ' Excel files in the ZIP'); });
    });
  }

  /* ---------- PPM calendar Excel (month-wise) ---------- */
  function ppmExcel(y, mo) {
    if (!canDownload()) { toast('Excel download is for Admin / Engineer / RIL / PM / APM'); return; }
    var ys = $('cal-year-select'), ms = $('cal-month-select');
    if (y == null) { y = ys ? +ys.value : new Date().getFullYear(); mo = ms ? +ms.value : new Date().getMonth(); }
    var M = monthTasks(y, mo), today = parseYmd(ymdOf(new Date())), nd = new Date(y, mo + 1, 0).getDate(), CAT = { elec: 'Electrical', hvac: 'HVAC', plumb: 'Plumbing' };
    var H = function (t) { return { v: t, s: 1 }; }, DN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var stOf = function (t, d) { if (t.kind === 'done') return 'Done'; if (t.kind === 'wait') return 'Waiting approval'; return parseYmd(ymdOf(d)) < today ? 'Overdue' : 'Due'; };
    var list = [['Date', 'Day', 'Department', 'Equipment', 'Tag', 'Location', 'Frequency', 'Team', 'Status'].map(H)], tot = { Done: 0, Due: 0, Overdue: 0, 'Waiting approval': 0 };
    var days = Object.keys(M).map(Number).sort(function (a, b) { return a - b; });
    days.forEach(function (dd) {
      var d = new Date(y, mo, dd, 12);
      M[dd].slice().sort(function (a, b) { return (a.e.cat + a.e.name) < (b.e.cat + b.e.name) ? -1 : 1; }).forEach(function (t) {
        var st = stOf(t, d); tot[st]++;
        list.push([fmtDate(ymdOf(d), ''), DN[d.getDay()], CAT[t.e.cat] || t.e.cat, t.e.name, t.e.tag || '', t.e.loc || '', t.e.freq || '', t.e.team || '', st]);
      });
    });
    var head = [H('Department'), H('Equipment'), H('Tag'), H('Frequency')], dayHdr = [];
    for (var k = 1; k <= nd; k++) dayHdr.push(H(k + ' ' + DN[new Date(y, mo, k, 12).getDay()]));
    var grid = [head.concat(dayHdr)], byEq = {};
    days.forEach(function (dd) { var d = new Date(y, mo, dd, 12); M[dd].forEach(function (t) { var key = t.i + '|' + t.e.name; (byEq[key] = byEq[key] || { e: t.e, d: {} }).d[dd] = stOf(t, d); }); });
    Object.keys(byEq).sort(function (a, b) { var x = byEq[a].e, z = byEq[b].e; return (x.cat + x.name) < (z.cat + z.name) ? -1 : 1; }).forEach(function (key) {
      var q = byEq[key], r = [CAT[q.e.cat] || q.e.cat, q.e.name, q.e.tag || '', q.e.freq || ''];
      for (var k2 = 1; k2 <= nd; k2++) { var v = q.d[k2]; r.push(v === 'Done' ? '✔' : v === 'Overdue' ? '!' : v === 'Waiting approval' ? '⏳' : v === 'Due' ? '●' : ''); }
      grid.push(r);
    });
    var sum = [[H('Status'), H('Count')], ['Done', tot.Done], ['Due', tot.Due], ['Overdue', tot.Overdue], ['Waiting approval', tot['Waiting approval']], ['Total', tot.Done + tot.Due + tot.Overdue + tot['Waiting approval']],
      ['', ''], ['Legend', '✔ Done · ● Due · ! Overdue · ⏳ Waiting approval']];
    var gc = [14, 34, 14, 12]; for (var q2 = 0; q2 < nd; q2++) gc.push(6);
    var tag = y + '-' + p2(mo + 1);
    saveBytes('PPM_Calendar_' + tag + '.xlsx', XLSX_MIME, XlsxLite.build([
      { name: 'PPM List', cols: [12, 6, 12, 34, 14, 26, 12, 18, 16], rows: list, freeze: true },
      { name: 'Calendar', cols: gc, rows: grid, freeze: true },
      { name: 'Summary', cols: [20, 44], rows: sum }]));
    toast('PPM calendar Excel · ' + (list.length - 1) + ' tasks');
  }

  /* ---------- Reports Centre (Admin only): every report download in one place ---------- */
  var rcBusy = null;
  function rcIsAdmin() { return !!session && session.role === 'admin'; }
  function injectRc() {
    if (!rcIsAdmin()) { Array.prototype.forEach.call(document.querySelectorAll('#menu-rc'), function (n) { n.remove(); }); return; }
    if (!$('screen-rc')) {
      var anchor = $('screen-apr') || $('screen-ho') || $('screen-dlog'); if (!anchor) return;
      anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-rc"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2>Reports Centre</h2><p>All downloads · Admin</p></div></div><div id="rc-body" style="padding:0 0 80px"></div></section>');
    }
    if (!$('menu-rc')) {
      var ref = $('menu-apr') || null, html = '<div class="menu-item" id="menu-rc" onclick="openModule(\'screen-rc\')"><i class="fa-solid fa-folder-open"></i><span>Reports Centre</span></div>';
      if (!ref) Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/Handover/i.test(el.textContent)) ref = el; });
      if (ref) ref.insertAdjacentHTML('afterend', html); else { var m = document.querySelector('.sidebar-menu'); if (m) m.insertAdjacentHTML('beforeend', html); }
    }
  }
  var RC_MON = '', RC_DAY = '';
  function rcItems() {
    return [['Readings (panel-wise)', 'readings', 1], ['NMAEYC HLP (client format)', 'nm', 1], ['PPM Calendar', 'ppm', 1], ['Spares & Consumables', 'sp', 1], ['AMC PPM', 'amc', 1], ['MIS', 'mis', 1],
      ['E-Tickets', 'tix', 0], ['PTW Register', 'ptw', 0], ['LOTO Register', 'loto', 0], ['Equipment Breakdown', 'bd', 0], ['PR Tracker', 'pr', 0], ['DLP / AMC / Inspection', 'ct', 0]]
      .concat(Object.keys(OPS).map(function (k) { return ['Major Work · ' + OPS[k].name, 'mw:' + k, 0]; }));
  }
  function renderRc() {
    var el = $('rc-body'); if (!el) return;
    if (!rcIsAdmin()) { el.innerHTML = '<div class="ghq-note">Only Admin can open the Reports Centre.</div>'; return; }
    var now = new Date(), cur = now.getFullYear() + '-' + p2(now.getMonth() + 1), pw = new Date(now.getTime() - 7 * 864e5);
    RC_MON = RC_MON || cur; RC_DAY = RC_DAY || ymdOf(pw);
    var pptBtn = '<button class="ghq-btn" style="font-size:.8rem;padding:10px 6px;grid-column:1/-1" onclick="GHQ.rcRun(\'ppt\')"><i class="fa-solid fa-file-powerpoint"></i> Full monthly report · PowerPoint</button>';
    var btn = function (i) { return '<button class="ghq-btn" style="font-size:.74rem;padding:8px 6px" onclick="GHQ.rcRun(\'' + i[1] + '\')"><i class="fa-solid fa-file-excel"></i> ' + esc(i[0]) + (i[2] ? ' <span style="opacity:.7">· month</span>' : '') + '</button>'; };
    var h = '<div class="sub-section-box"><div class="sub-section-header"><i class="fa-solid fa-calendar"></i> Month</div>' +
      '<input type="month" id="rc-month" class="ghq-input" value="' + esc(RC_MON) + '" onchange="GHQ.rcMon(this.value)"><div class="ghq-note">Used for the items marked "month". The other Excel files are always the full current list.</div></div>' +
      '<div class="sub-section-box"><div class="sub-section-header"><i class="fa-solid fa-file-excel"></i> Excel files</div><div class="ghq-grid2">' + pptBtn + rcItems().map(btn).join('') + '</div></div>' +
      '<div class="sub-section-box"><div class="sub-section-header"><i class="fa-solid fa-box-archive"></i> Weekly package (Sunday – Saturday)</div><div class="ghq-grid2" style="align-items:end"><div><label class="ghq-lbl">Any date in the week</label><input type="date" id="rc-wk" class="ghq-input" value="' + esc(RC_DAY) + '" onchange="GHQ.rcDay(this.value)"></div>' +
      '<button class="ghq-btn" id="rc-wk-btn" onclick="GHQ.rcRun(\'week\')"><i class="fa-solid fa-box-archive"></i> Make weekly ZIP</button></div><button class="ghq-btn" style="margin-top:8px;width:100%" onclick="GHQ.rcRun(\'wppt\')"><i class="fa-solid fa-file-powerpoint"></i> Weekly report · PowerPoint</button><div class="ghq-note" id="rc-wk-lbl">Week: ' + esc(weekRange(RC_DAY).label) + '</div></div>';
    h += '<div class="sub-section-box"><div class="sub-section-header"><i class="fa-solid fa-file-zipper"></i> Month PDF · ' + esc(RC_MON) + '</div><div class="ghq-note">Each one downloads as its own ZIP (its own folder) with the approved PDFs of the month above.</div>' +
      [['ppm', 'PPM checklists'], ['dl', 'Daily Log checklists'], ['it', 'Inspection tour'], ['dg', 'DG load trials'], ['ho', 'Handover & Takeover']].map(function (x) { return '<button class="ghq-btn" id="rc-zip_' + x[0] + '" style="margin-top:6px;width:100%" onclick="GHQ.rcRun(\'zip_' + x[0] + '\')"><i class="fa-solid fa-file-zipper"></i> ' + esc(x[1]) + ' · ZIP</button>'; }).join('') + '</div>';
    var done = repItems.filter(function (r) { return r.status === 'Approved'; });
    h += '<div class="section-title"><span>Approved WSR / MMR</span><span style="color:var(--cyan)">' + done.length + '</span></div>' +
      (done.length ? done.map(function (r) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">' + esc(r.no) + '</span><span style="font-size:.72rem;color:#34d399">✔ Approved</span></div><div class="op-item-title">' + esc(fmtDate(r.start, r.start) + (r.end ? ' → ' + fmtDate(r.end, r.end) : '')) + '</div>' +
          '<div class="op-item-foot"><span></span>' + (r.files ? '<span style="display:flex;gap:6px"><button class="btn-gold-outline" onclick="GHQ.repDl(\'' + esc(r.no) + '\',\'xlsx\')">Excel</button><button class="btn-gold-solid" onclick="GHQ.repDl(\'' + esc(r.no) + '\',\'pdf\')">PDF</button></span>' : '<span style="font-size:.72rem;color:#f87171">Files not created yet</span>') + '</div></div>';
      }).join('') : '<div class="ghq-note">No approved report yet.</div>');
    var pm = ppmReports.filter(function (r) { return String(r.date).slice(0, 7) === RC_MON && r.id; });
    h += '<div class="section-title"><span>Approved PPM checklists (PDF) · ' + esc(RC_MON) + '</span><span style="color:var(--cyan)">' + pm.length + '</span></div>' +
      (pm.length ? pm.map(function (r) {
        return '<div class="op-item-card"><div class="op-item-top"><span class="tag-badge tag-pm">PDF</span><span style="font-size:.72rem;color:var(--text-muted)">' + esc(fmtDate(r.date, r.date)) + '</span></div><div class="op-item-title">' + esc(r.eq) + (r.tag ? ' <span style="color:var(--cyan);font-size:.72rem">[' + esc(r.tag) + ']</span>' : '') + '</div>' +
          '<div class="op-item-foot"><span class="op-item-desc">' + esc(r.no || '') + '</span><button class="btn-gold-solid" onclick="GHQ.ppmPdf(\'' + esc(r.id) + '\')">Download PDF</button></div></div>';
      }).join('') : '<div class="ghq-note">No approved checklist PDF in this month.</div>') +
      '<button class="ghq-btn ghost" style="margin-top:8px" onclick="GHQ.rcRefresh()">↻ Refresh lists</button>';
    var keepScroll = el.scrollTop; el.innerHTML = h; el.scrollTop = keepScroll;
  }
  function rcPull() { return Promise.all([pullRep(), pullReports()].map(function (f) { return Promise.resolve(f).catch(function () {}); })); }
  function rcRun(key) {
    if (!rcIsAdmin()) { toast('Only Admin'); return; }
    if (key === 'wppt') { pptReport(null, $('rc-wk') && $('rc-wk').value); return; }
    if (key === 'week') { weeklyPackage($('rc-wk') && $('rc-wk').value, $('rc-wk-btn')); return; }
    var mon = ($('rc-month') || {}).value || RC_MON;
    if (!/^\d{4}-\d{2}$/.test(mon)) { toast('Select a month'); return; }
    if (/^zip_/.test(key)) { var zk = key.slice(4); packZip(mon, zk, 'GHQ_' + { ppm: 'PPM_Checklists', dl: 'Daily_Log', it: 'Inspection_Tour', dg: 'DG_Load_Trial', ho: 'Handover_Takeover' }[zk] + '_' + mon + '.zip', $('rc-' + key)); return; }
    var y = +mon.slice(0, 4), mo = +mon.slice(5, 7) - 1;
    var amcIn = $('amc-month'), tmpA = null, amcOld = amcIn ? amcIn.value : '', repIn = $('rep-month'), tmpR = null, repOld = repIn ? repIn.value : '';
    if (rcBusy) { rcBusy.t = clearTimeout(rcBusy.t); }
    var oldSp = rcBusy ? rcBusy.sp : spMonth, oldMis = rcBusy ? rcBusy.mis : misMonth, oldTab = rcBusy ? rcBusy.tab : ptwTab; rcBusy = { sp: oldSp, mis: oldMis, tab: oldTab };
    if (!amcIn) { tmpA = document.createElement('input'); tmpA.id = 'amc-month'; tmpA.type = 'hidden'; document.body.appendChild(tmpA); amcIn = tmpA; }
    if (!repIn) { tmpR = document.createElement('input'); tmpR.id = 'rep-month'; tmpR.type = 'hidden'; document.body.appendChild(tmpR); repIn = tmpR; }
    amcIn.value = mon; repIn.value = mon; spMonth = mon; misMonth = mon;
    var restore = function () { spMonth = oldSp; misMonth = oldMis; ptwTab = oldTab; var a2 = $('amc-month'), r2 = $('rep-month'); if (tmpA) { if (a2 === tmpA) tmpA.remove(); } else if (a2) a2.value = amcOld; if (tmpR) { if (r2 === tmpR) tmpR.remove(); } else if (r2) r2.value = repOld; rcBusy = null; };
    var pre = Promise.resolve();
    if (/^(ptw|loto)$/.test(key)) pre = Promise.resolve(ptwPull()); else if (key === 'bd') pre = Promise.resolve(bdPull()); else if (key === 'pr') pre = Promise.resolve(prPull()); else if (key === 'sp') pre = Promise.resolve(spPull());
    else if (key === 'ct' || key === 'amc' || key === 'mis') pre = Promise.all([bdPull(), ptwPull(), spPull()]);
    toast('Preparing…');
    pre.catch(function () {}).then(function () {
      try {
        if (key === 'ppt') pptReport(mon); else if (key === 'readings') monthlyReport(); else if (key === 'nm') nmaeycHlp(mon); else if (key === 'ppm') ppmExcel(y, mo); else if (key === 'sp') spExcel(); else if (key === 'amc') amcExcel(); else if (key === 'mis') misExcel();
        else if (key === 'tix') window.exportTicketsToExcel(); else if (key === 'ptw') { ptwTab = 'ptw'; ptwExcel(); } else if (key === 'loto') { ptwTab = 'loto'; ptwExcel(); }
        else if (key === 'bd') bdExcel(); else if (key === 'pr') prExcel(); else if (key === 'ct') ctExcel(); else if (key.indexOf('mw:') === 0) mwExcelAll(key.slice(3));
      } catch (e) { toast('Error: ' + (e && e.message || e)); }
      rcBusy.t = setTimeout(restore, 15000);
    });
  }
  /* ---------- Monthly report as PowerPoint (.pptx) — built inside the app, no library ---------- */
  var PPT = { bg: '0F172A', card: '1E293B', gold: 'D4AF37', txt: 'E2E8F0', mut: '94A3B8', ok: '34D399', bad: 'F87171', cy: '22D3EE', warn: 'FBBF24' };
  function pptX(s) { return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function pptCut(s, n) { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  var pptAmcLog = [];
  function pptReport(monArg, weekAny) {
    if (!canDownload()) { toast('PPT download is for Admin / Engineer / RIL / PM / APM'); return; }
    var mon = monArg || ($('mis-month') || {}).value || misMonth, wk = null;
    if (weekAny) { if (!/^\d{4}-\d{2}-\d{2}$/.test(weekAny)) { toast('Select a date'); return; } wk = weekRange(weekAny); }
    else if (!/^\d{4}-\d{2}$/.test(mon)) { toast('Select a month'); return; }
    toast('Preparing PowerPoint…'); pptAmcLog = [];
    var amcMonths = wk ? (wk.s.slice(0, 7) === wk.e.slice(0, 7) ? [wk.s.slice(0, 7)] : [wk.s.slice(0, 7), wk.e.slice(0, 7)]) : [mon];
    var amcP = LOCAL || !navigator.onLine ? Promise.resolve() : Promise.all(amcMonths.map(function (m) { return api('amcppm_log', { month: m }).then(function (r) { if (r && r.ok) pptAmcLog = pptAmcLog.concat(r.log || []); }).catch(function () {}); }));
    var oldSpM = spMonth; if (!wk) spMonth = mon;
    Promise.all([amcP, bdPull(), ptwPull(), spPull(), prPull(), pullContracts(), pullAmcPpm(), wk ? 0 : spMonthPull(), Promise.resolve().then(function () { return LOCAL ? 0 : pullAll(); }).catch(function () {})].map(function (p) { return Promise.resolve(p).catch(function () {}); })).then(function () {
      spMonth = oldSpM;
      try { pptBuild(mon, wk); } catch (e) { toast('PPT error: ' + (e && e.message || e)); }
    });
  }
  function pptBuild(mon, wk) {
    var y = +mon.slice(0, 4), mo = +mon.slice(5, 7) - 1, label = wk ? wk.label : new Date(y, mo, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }), E = 914400, slides = [], KIND = wk ? 'Weekly' : 'Monthly';
    var em = function (i) { return Math.round(i * E); }, id = 1;
    function fill(c) { return '<a:solidFill><a:srgbClr val="' + c + '"/></a:solidFill>'; }
    function box(x, yy, w, h, o) {                      // text box / tile; o: {text|paras, sz, b, c, bg, line, al, anchor}
      o = o || {}; var paras = o.paras || [{ t: o.text || '', sz: o.sz, b: o.b, c: o.c }];
      var ps = paras.map(function (p) { return '<a:p><a:pPr algn="' + (p.al || o.al || 'l') + '"/>' + (p.t === '' ? '' : '<a:r><a:rPr lang="en-US" sz="' + Math.round((p.sz || o.sz || 14) * 100) + '" b="' + ((p.b != null ? p.b : o.b) ? 1 : 0) + '" dirty="0">' + fill(p.c || o.c || PPT.txt) + '<a:latin typeface="Calibri"/></a:rPr><a:t>' + pptX(p.t) + '</a:t></a:r>') + '<a:endParaRPr lang="en-US" sz="' + Math.round((p.sz || o.sz || 14) * 100) + '"/></a:p>'; }).join('');
      return '<p:sp><p:nvSpPr><p:cNvPr id="' + (++id) + '" name="Box ' + id + '"/><p:cNvSpPr' + (o.bg || o.line ? '' : ' txBox="1"') + '/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="' + em(x) + '" y="' + em(yy) + '"/><a:ext cx="' + em(w) + '" cy="' + em(h) + '"/></a:xfrm><a:prstGeom prst="' + (o.bg || o.line ? 'roundRect' : 'rect') + '"><a:avLst>' + (o.bg || o.line ? '<a:gd name="adj" fmla="val 8000"/>' : '') + '</a:avLst></a:prstGeom>' + (o.bg ? fill(o.bg) : '<a:noFill/>') + (o.line ? '<a:ln w="12700">' + fill(o.line) + '</a:ln>' : '<a:ln><a:noFill/></a:ln>') + '</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="91440" rIns="91440" tIns="45720" bIns="45720" anchor="' + (o.anchor || 't') + '"><a:normAutofit/></a:bodyPr><a:lstStyle/>' + ps + '</p:txBody></p:sp>';
    }
    function table(x, yy, widths, rows, o) {            // rows[0] = header; every cell is text; o: {sz, rh}
      o = o || {}; var sz = Math.round((o.sz || 11) * 100), rh = o.rh || 0.36, W = widths.reduce(function (a, b) { return a + b; }, 0);
      var trs = rows.map(function (r, ri) {
        var hd = ri === 0; return '<a:tr h="' + em(rh) + '">' + r.map(function (c, ci) {
          var col = hd ? PPT.bg : (c && c.c) || PPT.txt, txt = c && typeof c === 'object' ? c.t : c;
          return '<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="' + (o.al && o.al[ci] || 'l') + '"/><a:r><a:rPr lang="en-US" sz="' + sz + '" b="' + (hd ? 1 : 0) + '" dirty="0">' + fill(col) + '<a:latin typeface="Calibri"/></a:rPr><a:t>' + pptX(txt) + '</a:t></a:r></a:p></a:txBody><a:tcPr marL="72000" marR="72000" marT="36000" marB="36000" anchor="ctr"><a:lnB w="6350">' + fill('334155') + '</a:lnB>' + fill(hd ? PPT.gold : ri % 2 ? PPT.card : '17233A') + '</a:tcPr></a:tc>';
        }).join('') + '</a:tr>';
      }).join('');
      return '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="' + (++id) + '" name="Table ' + id + '"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="' + em(x) + '" y="' + em(yy) + '"/><a:ext cx="' + em(W) + '" cy="' + em(rh * rows.length) + '"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>' + widths.map(function (w) { return '<a:gridCol w="' + em(w) + '"/>'; }).join('') + '</a:tblGrid>' + trs + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
    }
    function slide(title, sub, body) {
      var n = slides.length + 1;
      slides.push(box(0.5, 0.28, 11.6, 0.7, { text: title, sz: 28, b: 1, c: PPT.gold, anchor: 'ctr' }) + (sub ? box(0.5, 0.92, 11.6, 0.35, { text: sub, sz: 12, c: PPT.mut }) : '') +
        '<p:sp><p:nvSpPr><p:cNvPr id="' + (++id) + '" name="Rule"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="' + em(0.5) + '" y="' + em(1.3) + '"/><a:ext cx="' + em(12.33) + '" cy="' + em(0.03) + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' + fill(PPT.gold) + '<a:ln><a:noFill/></a:ln></p:spPr></p:sp>' +
        body + box(0.5, 7.0, 12.3, 0.35, { text: 'GHQ Engineering O&M · ' + label + ' · Page ' + n, sz: 10, c: PPT.mut }));
    }
    function tiles(items, x0, y0, w, h, per) {          // items: [[label, value, color]]
      var gap = 0.2, cw = (12.33 - gap * (per - 1)) / per, out = '';
      items.forEach(function (it, i) { var c = i % per, r = Math.floor(i / per); out += box(x0 + c * (cw + gap), y0 + r * (h + gap), cw, h, { bg: PPT.card, line: '334155', paras: [{ t: String(it[1]), sz: 30, b: 1, c: it[2] || PPT.gold, al: 'ctr' }, { t: it[0], sz: 12, c: PPT.mut, al: 'ctr' }], anchor: 'ctr' }); });
      return out;
    }
    function paged(title, sub, widths, head, rows, o, per) {   // long tables: continue on the next slide
      per = per || 11; if (!rows.length) { slide(title, sub, box(0.5, 1.6, 12.3, 0.6, { text: 'No data in this period.', sz: 16, c: PPT.mut })); return; }
      for (var i = 0; i < rows.length; i += per) slide(title + (i ? ' (cont.)' : ''), sub, table(0.5, 1.55, widths, [head].concat(rows.slice(i, i + per)), o));
    }
    // 1 — title
    slides.push(box(0, 0, 13.333, 7.5, { bg: PPT.bg }) + box(0.8, 2.1, 11.7, 1.2, { text: 'GHQ Engineering O&M', sz: 48, b: 1, c: PPT.gold, anchor: 'ctr' }) + box(0.8, 3.3, 11.7, 0.8, { text: KIND + ' Report · ' + label, sz: 28, c: PPT.txt }) +
      box(0.8, 4.3, 11.7, 0.5, { text: 'Electrical · HVAC · Plumbing · Civil · VT — operations, utilities, PPM, breakdowns and approvals', sz: 14, c: PPT.mut }) + box(0.8, 6.6, 11.7, 0.4, { text: 'Generated ' + new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + (session ? ' · ' + session.name : ''), sz: 11, c: PPT.mut }));
    // 2 — utilities
    var list = wk ? misConsR(wk.s, wk.e) : misCons(y, mo), U = misUtil(list), body = '';
    U.forEach(function (s, i) { body += box(0.5, 1.5 + i * 2.7, 12.3, 0.4, { text: s.site + ' · consumption', sz: 16, b: 1, c: PPT.cy }) + tiles(s.rows.map(function (r) { return [r[0] + (r[1] ? ' (' + r[1] + ')' : ''), r[2] === null ? '—' : r[2].toLocaleString(undefined, { maximumFractionDigits: 2 })]; }), 0.5, 1.95 + i * 2.7, 0, 1.45, 4); });
    slide('Utilities consumption', label, body);
    // 3 — operations summary
    var inM = wk ? function (d) { var k = String(d || '').slice(0, 10); return k >= wk.s && k <= wk.e; } : function (d) { return String(d || '').slice(0, 7) === mon; }, ops = misOps(inM); body = ''; var oy = 1.5;
    ops.forEach(function (g, i) { var col = i % 2, row = Math.floor(i / 2); body += box(0.5 + col * 6.25, 1.5 + row * 1.85, 6.05, 1.65, { bg: PPT.card, line: '334155' }) + box(0.65 + col * 6.25, 1.55 + row * 1.85, 5.8, 0.38, { text: g[0], sz: 14, b: 1, c: PPT.gold }) + g[1].map(function (r, k) { var w = 5.8 / g[1].length; return box(0.65 + col * 6.25 + k * w, 1.95 + row * 1.85, w, 1.1, { paras: [{ t: String(r[1]), sz: 26, b: 1, c: PPT.txt, al: 'ctr' }, { t: r[0], sz: 10, c: PPT.mut, al: 'ctr' }], anchor: 'ctr' }); }).join(''); });
    slide('Operations summary', label, body);
    // 4 — PPM status
    var pl = [], today = parseYmd(ymdOf(new Date())), CATS = { elec: 'Electrical', hvac: 'HVAC', plumb: 'Plumbing' }, by = {}, tot = { done: 0, due: 0, over: 0, wait: 0 };
    Object.keys(CATS).forEach(function (k) { by[k] = { done: 0, due: 0, over: 0, wait: 0 }; });
    var mths = wk ? [[wk.st.getFullYear(), wk.st.getMonth()], [wk.en.getFullYear(), wk.en.getMonth()]] : [[y, mo]]; if (wk && mths[0][1] === mths[1][1]) mths.pop();
    mths.forEach(function (ym) { var M = monthTasks(ym[0], ym[1]); Object.keys(M).forEach(function (d) { var dt = new Date(ym[0], ym[1], +d, 12); if (wk && (ymdOf(dt) < wk.s || ymdOf(dt) > wk.e)) return; M[d].forEach(function (t) { var c = by[t.e.cat]; if (!c) return; var k = t.kind === 'done' ? 'done' : t.kind === 'wait' ? 'wait' : parseYmd(ymdOf(dt)) < today ? 'over' : 'due'; c[k]++; tot[k]++; pl.push([ymdOf(dt), fmtDate(ymdOf(dt), ''), CATS[t.e.cat], pptCut(t.e.name, 34), pptCut(t.e.tag || '', 14), pptCut(t.e.freq || '', 10), { t: k === 'done' ? 'Done' : k === 'wait' ? 'Waiting approval' : k === 'over' ? 'Overdue' : 'Due', c: k === 'done' ? PPT.ok : k === 'over' ? PPT.bad : k === 'wait' ? PPT.cy : PPT.warn }]); }); }); });
    pl.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    var pr = Object.keys(CATS).map(function (k) { var c = by[k], t = c.done + c.due + c.over + c.wait; return [CATS[k], String(t), { t: String(c.done), c: PPT.ok }, String(c.due), { t: String(c.over), c: c.over ? PPT.bad : PPT.txt }, String(c.wait)]; });
    var tt = tot.done + tot.due + tot.over + tot.wait; pr.push([{ t: 'Total', c: PPT.gold }, { t: String(tt), c: PPT.gold }, { t: String(tot.done), c: PPT.ok }, String(tot.due), { t: String(tot.over), c: tot.over ? PPT.bad : PPT.txt }, String(tot.wait)]);
    slide('PPM status', label + ' · scheduled preventive maintenance', tiles([['Total', tt, PPT.txt], ['Done', tot.done, PPT.ok], ['Pending (due)', tot.due, PPT.warn], ['Overdue', tot.over, tot.over ? PPT.bad : PPT.ok], ['Waiting approval', tot.wait, PPT.cy]], 0.5, 1.5, 0, 1.4, 5) + table(0.5, 3.4, [3.6, 1.7, 1.7, 1.7, 1.7, 1.93], [['Department', 'Total', 'Done', 'Due', 'Overdue', 'Waiting']].concat(pr), { sz: 14, rh: 0.5, al: ['l', 'ctr', 'ctr', 'ctr', 'ctr', 'ctr'] }));
    paged('PPM calendar · task list', label, [1.5, 1.7, 3.8, 1.5, 1.3, 2.53], ['Date', 'Department', 'Equipment', 'Tag', 'Frequency', 'Status'], pl.map(function (r) { return r.slice(1); }), { sz: 11 }, 12);
    // 5 — panel-wise consumption
    var frow = list.map(function (m) { return [pptCut(m.panel, 34), pptCut(m.feeder, 36), (READ[m.kind] || {}).label || m.kind, String(m.n), m.cons === null ? '—' : fmtN(m.cons, m.unit)]; });
    paged('Readings · feeder-wise', label + ' · ' + list.length + ' meters with readings', [3.6, 3.9, 1.9, 1.1, 1.83], ['Panel', 'Feeder', 'Type', 'Entries', 'Consumption'], frow, { sz: 11, al: ['l', 'l', 'l', 'ctr', 'r'] }, 12);
    var nmL = list.filter(function (m) { return nz(m.panel).indexOf('nmaeyc') >= 0; });
    slide('NMAEYC HLP', label + ' · NMAEYC electrical, water and BTU', tiles((U[1] ? U[1].rows : []).map(function (r) { return [r[0] + (r[1] ? ' (' + r[1] + ')' : ''), r[2] === null ? '—' : r[2].toLocaleString(undefined, { maximumFractionDigits: 2 })]; }), 0.5, 1.55, 0, 1.3, 4) +
      (nmL.length ? table(0.5, 3.15, [4.0, 4.6, 1.8, 1.93], [['Panel', 'Feeder', 'Type', 'Consumption']].concat(nmL.slice(0, 9).map(function (m) { return [pptCut(m.panel, 30), pptCut(m.feeder, 40), (READ[m.kind] || {}).label || m.kind, m.cons === null ? '—' : fmtN(m.cons, m.unit)]; })), { sz: 11, rh: 0.36, al: ['l', 'l', 'l', 'r'] }) + (nmL.length > 9 ? box(0.5, 6.5, 12, 0.4, { text: '+ ' + (nmL.length - 9) + ' more meters — see "Readings · feeder-wise" or the NMAEYC HLP Excel', sz: 11, c: PPT.mut }) : '') : box(0.5, 3.2, 12, 0.5, { text: 'No NMAEYC readings in this period.', sz: 14, c: PPT.mut })));
    // 6 — breakdowns
    var bd = bdCache.filter(function (x) { return inM(x.date); });
    paged('Breakdowns', label + ' · ' + bd.length + ' incident' + (bd.length === 1 ? '' : 's'), [1.5, 1.2, 2.5, 4.2, 1.5, 1.43], ['Incident', 'Date', 'Equipment', 'Issue', 'Downtime (min)', 'Status'], bd.map(function (x) { return [pptCut(x.id, 14), fmtDate(x.date, x.date), pptCut(x.equip, 28), pptCut(x.issue, 60), String(x.mins || ''), { t: x.status || '', c: x.status === 'Closed' ? PPT.ok : PPT.warn }]; }), { sz: 11 }, 10);
    // 7 — tickets
    var tk = ticketDatabase.filter(function (t) { return inM(t.date) || !/clos|resolv|done/i.test(t.status || ''); });
    paged('E-Tickets', label + ' · ' + tk.length + ' (raised in period + still open)', [1.5, 3.6, 1.4, 1.3, 1.5, 3.03], ['Ticket', 'Title', 'Dept', 'Priority', 'Status', 'Technician / closed by'], tk.map(function (t) { return [pptCut(t.id, 16), pptCut(t.title, 46), pptCut(t.dept, 12), pptCut(t.priority, 10), { t: t.status || '', c: /clos|resolv|done/i.test(t.status) ? PPT.ok : PPT.warn }, pptCut(t.tech || t.closedBy || '', 30)]; }), { sz: 11 }, 10);
    // 8 — PTW, LOTO, PR, contracts, major works per department
    var pw = ptwCache.filter(function (x) { return inM(x.date); });
    paged('Permit to Work register', label + ' · ' + pw.length + ' permit' + (pw.length === 1 ? '' : 's'), [1.2, 1.6, 1.1, 3.6, 2.0, 1.4, 1.43], ['Date', 'PTW No', 'Dept', 'Job', 'Vendor', 'Persons', 'Status'], pw.map(function (x) { return [fmtDate(x.date, x.date), pptCut(x.no, 16), pptCut(x.dept, 10), pptCut(x.job, 48), pptCut(x.vendor, 20), String(x.people || ''), { t: x.status || '', c: x.status === 'Closed' ? PPT.ok : x.status === 'Cancelled' ? PPT.bad : PPT.warn }]; }), { sz: 11 }, 10);
    paged('LOTO register', 'Active isolation records (current)', [1.3, 3.2, 1.8, 1.8, 2.4, 1.83], ['LOTO ID', 'Equipment', 'PTW No', 'Area', 'Isolation point', 'Status'], lotoCache.filter(function (x) { return !x.status || x.status === 'Active' || x.status === 'Under Review'; }).map(function (x) { return [pptCut(x.id, 10), pptCut(x.equip, 36), pptCut(x.ptw, 16), pptCut(x.area, 18), pptCut(x.ipid, 26), pptCut(x.status || 'Active', 14)]; }), { sz: 11 }, 11);
    ['svc', 'mat'].forEach(function (k) {
      var all = (prCache[k] || []).slice().reverse(), op = all.filter(function (x) { return x.status === 'HOLD' || x.status === 'WIP'; }).length;
      paged('PR tracker · ' + PR_DEF[k].name + ' (all)', all.length + ' PR' + (all.length === 1 ? '' : 's') + ' · ' + op + ' open (Hold + WIP)', [1.5, 3.8, 0.8, 1.2, 1.5, 1.3, 1.0, 1.23], ['PR No', 'Description', 'Area', 'PR date', 'PO No', 'Status', 'Aging', 'Assigned'], all.map(function (x) { return [pptCut(x.prno, 14), pptCut(x.desc, 50), pptCut(x.area, 8), x.prdate ? fmtDate(x.prdate, x.prdate) : '', pptCut(x.pono, 14), { t: x.status || '', c: x.status === 'RELEASED' ? PPT.ok : x.status ? PPT.warn : PPT.txt }, String(x.aging2 !== undefined && x.aging2 !== '' ? x.aging2 : x.aging || ''), pptCut(x.assign, 10)]; }), { sz: 10, rh: 0.33 }, 15);
    });
    [['dlp', 'DLP'], ['amc', 'AMC'], ['tpi', 'Third-party inspection']].forEach(function (c) {
      var L = (ctData[c[0]] || []).slice().sort(function (a, b) { return a.r - b.r; });
      paged('Contracts · ' + c[1], L.length + ' record' + (L.length === 1 ? '' : 's') + ' (current)', [4.2, 3.0, 1.4, 1.3, 2.43], ['Scope / equipment', 'Vendor', 'End / expiry', 'Days left', 'Status'], L.map(function (x) { return [pptCut(x.scope, 50), pptCut(x.vendor, 30), x.end ? fmtDate(x.end, x.end) : '', String(x.days === undefined ? '' : x.days), { t: x.status || '', c: /expir|over/i.test(x.status || '') ? PPT.bad : PPT.txt }]; }), { sz: 11 }, 11);
    });
    var mwSum = Object.keys(OPS).map(function (k) { var L = mwList(k), a = L.filter(function (w) { return inM(w.date); }), dn = a.filter(function (w) { return w.status === 'done'; }).length; return [OPS[k].name, String(a.length), { t: String(dn), c: PPT.ok }, String(a.length - dn), String(L.filter(function (w) { return w.status !== 'done'; }).length)]; });
    slide('Major works · by department', label, table(0.5, 1.6, [4.0, 2.0, 2.0, 2.2, 2.13], [['Department', 'Raised', 'Completed', 'In progress', 'All open (today)']].concat(mwSum), { sz: 14, rh: 0.5, al: ['l', 'ctr', 'ctr', 'ctr', 'ctr'] }));
    Object.keys(OPS).forEach(function (k) {
      var L = mwList(k).filter(function (w) { return inM(w.date) || w.status !== 'done'; });
      if (L.length) paged('Major works · ' + OPS[k].name, L.length + ' (raised in period + still open)', [2.4, 1.3, 2.4, 4.2, 1.43], ['Order No.', 'Date', 'Location', 'Description', 'Status'], L.map(function (w) { return [pptCut(w.no, 22), fmtDate(w.date, w.date), pptCut(w.loc, 24), pptCut(w.desc, 60), { t: w.status === 'done' ? 'Completed' : 'In progress', c: w.status === 'done' ? PPT.ok : PPT.warn }]; }), { sz: 11 }, 10);
    });
    // 9 — spares: complete stock list
    var spAll = spItems.slice().sort(function (a, b) { return (spLow(a) ? 0 : 1) - (spLow(b) ? 0 : 1) || (String(a.cat) + a.name < String(b.cat) + b.name ? -1 : 1); });
    slide('Spares & consumables · summary', 'Current stock position', tiles([['Items', spAll.length, PPT.txt], ['Low stock', spAll.filter(spLow).length, spAll.some(spLow) ? PPT.bad : PPT.ok], ['Out of stock', spAll.filter(function (x) { return Number(x.stock) <= 0; }).length, PPT.warn]], 0.5, 1.6, 0, 1.4, 3));
    paged('Spares & consumables · all items', spAll.length + ' items · low stock shown first', [1.7, 4.8, 1.7, 1.1, 1.0, 2.03], ['Item No', 'Material', 'Category', 'In stock', 'Min', 'Status'], spAll.map(function (x) { var lo = spLow(x); return [pptCut(x.code, 16), pptCut(x.name, 54), pptCut(x.cat, 16), { t: String(x.stock), c: lo ? PPT.bad : PPT.txt }, String(x.min), { t: Number(x.stock) <= 0 ? 'Out of stock' : lo ? 'Low' : 'OK', c: lo ? PPT.bad : PPT.ok }]; }), { sz: 10, rh: 0.33, al: ['l', 'l', 'l', 'ctr', 'ctr', 'l'] }, 15);
    var issSrc = !wk && spMon && spMon.log && spMon.log.length ? spMon.log : spLog, iss = issSrc.filter(function (l) { return l.type === 'Issue' && inM(l.date); });
    paged('Spares & consumables · issued', label + ' · ' + iss.length + ' issue entries', [1.3, 1.5, 4.0, 0.9, 2.8, 1.83], ['Date', 'Item No', 'Material', 'Qty', 'Used for / equipment', 'Person'], iss.map(function (l) { return [fmtDate(l.date, l.date), pptCut(l.code, 14), pptCut(l.name, 44), String(l.qty), pptCut(l['for'], 30), pptCut(l.person || l.by, 18)]; }), { sz: 11, al: ['l', 'l', 'l', 'ctr', 'l', 'l'] }, 11);
    var amEnd = wk ? wk.e : mon + '-31', amSt = wk ? wk.s : mon + '-01', amDone = {}, amRows = [];
    pptAmcLog.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (x) { if (String(x.date).slice(0, 10) < amSt || String(x.date).slice(0, 10) > amEnd) return; amDone[x.id] = 1; amRows.push([pptCut(x.cat, 10), pptCut(x.vendor, 22), pptCut(x.equip, 34), pptCut(x.tag, 12), fmtDate(x.date, x.date), { t: 'Done', c: PPT.ok }]); });
    amcPpmCache.forEach(function (a) { if (amDone[a.id] || a.next > amEnd) return; amRows.push([pptCut(a.cat, 10), pptCut(a.vendor, 22), pptCut(a.equip, 34), pptCut(a.tag, 12), fmtDate(a.next, a.next), { t: a.next < ymdOf(new Date()) ? 'Overdue' : 'Due', c: a.next < ymdOf(new Date()) ? PPT.bad : PPT.warn }]); });
    paged('AMC PPM', label + ' · vendor preventive maintenance' + (LOCAL || navigator.onLine ? '' : ' (offline: completed list not loaded)'), [1.4, 2.6, 3.9, 1.6, 1.6, 1.23], ['Category', 'Vendor', 'Equipment', 'Tag', 'PPM / next date', 'Status'], amRows, { sz: 11 }, 11);
    // 10 — pending approvals
    var P = pendAll().sort(function (a, b) { return b.age - a.age; }), hrs = function (ms) { return ms ? (ms >= 864e5 ? Math.floor(ms / 864e5) + ' d ' + Math.floor(ms % 864e5 / 36e5) + ' h' : Math.floor(ms / 36e5) + ' h') : '—'; };
    paged('Pending approvals', 'Right now · ' + P.length + ' waiting · ' + P.filter(function (r) { return r.age >= LATE_MS; }).length + ' over 3 hours', [2.0, 2.5, 3.6, 2.2, 2.03], ['Type', 'Number', 'Item', 'Waiting for', 'Pending'], P.map(function (r) { return [pptCut(r.t, 20), pptCut(r.no, 24), pptCut(r.n, 44), pptCut(String(r.st).replace('Pending ', ''), 18), { t: hrs(r.age), c: r.age >= LATE_MS ? PPT.bad : PPT.txt }]; }), { sz: 11 }, 11);
    // ---- package ----
    var NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"', H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', enc = new TextEncoder(), files = [];
    var REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    function add(n, s) { files.push({ n: n, s: s }); }
    add('[Content_Types].xml', H + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' + slides.map(function (_, i) { return '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'; }).join('') + '</Types>');
    add('_rels/.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="ppt/presentation.xml"/></Relationships>');
    add('ppt/presentation.xml', H + '<p:presentation ' + NS + '><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>' + slides.map(function (_, i) { return '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>'; }).join('') + '</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>');
    add('ppt/_rels/presentation.xml.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/slideMaster" Target="slideMasters/slideMaster1.xml"/>' + slides.map(function (_, i) { return '<Relationship Id="rId' + (i + 2) + '" Type="' + REL + '/slide" Target="slides/slide' + (i + 1) + '.xml"/>'; }).join('') + '<Relationship Id="rId' + (slides.length + 2) + '" Type="' + REL + '/theme" Target="theme/theme1.xml"/></Relationships>');
    var TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
    add('ppt/slideMasters/slideMaster1.xml', H + '<p:sldMaster ' + NS + '><p:cSld><p:bg><p:bgPr>' + fill(PPT.bg) + '<a:effectLst/></p:bgPr></p:bg><p:spTree>' + TREE + '</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>');
    add('ppt/slideMasters/_rels/slideMaster1.xml.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="' + REL + '/theme" Target="../theme/theme1.xml"/></Relationships>');
    add('ppt/slideLayouts/slideLayout1.xml', H + '<p:sldLayout ' + NS + ' type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>' + TREE + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>');
    add('ppt/slideLayouts/_rels/slideLayout1.xml.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>');
    var cs = function (n, c) { return '<a:' + n + '><a:srgbClr val="' + c + '"/></a:' + n + '>'; }, ln = '<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>', sf = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
    add('ppt/theme/theme1.xml', H + '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="GHQ"><a:themeElements><a:clrScheme name="GHQ"><a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' + cs('dk2', '1E293B') + cs('lt2', 'E2E8F0') + cs('accent1', 'D4AF37') + cs('accent2', '22D3EE') + cs('accent3', '34D399') + cs('accent4', 'FBBF24') + cs('accent5', 'F87171') + cs('accent6', '94A3B8') + cs('hlink', '22D3EE') + cs('folHlink', '94A3B8') + '</a:clrScheme><a:fontScheme name="GHQ"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="GHQ"><a:fillStyleLst>' + sf + sf + sf + '</a:fillStyleLst><a:lnStyleLst>' + ln + ln + ln + '</a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>' + sf + sf + sf + '</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>');
    slides.forEach(function (s, i) {
      add('ppt/slides/slide' + (i + 1) + '.xml', H + '<p:sld ' + NS + '><p:cSld><p:bg><p:bgPr>' + fill(PPT.bg) + '<a:effectLst/></p:bgPr></p:bg><p:spTree>' + TREE + s + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>');
      add('ppt/slides/_rels/slide' + (i + 1) + '.xml.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>');
    });
    var ents = files.map(function (f) { var b = enc.encode(f.s); return { name: f.n, method: 0, crc: crc32b(b), csize: b.length, usize: b.length, raw: b }; });
    saveBytes(wk ? 'GHQ_OM_Weekly_' + wk.s + '_to_' + wk.e + '.pptx' : 'GHQ_OM_Report_' + mon + '.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zipWrite(ents)).then(function () { toast('✔ PowerPoint ready · ' + slides.length + ' slides'); });
  }


  /* ---------- Floor-wise SLD: Basement 4..1, Ground, 1..15 x Electrical / HVAC / Plumbing.
     A floor is a set of boxes (riser → tap-off → ATS → panels → LDB / PDB) drawn as a tree. Tap an LDB / PDB to open its circuit schedule.
     Everyone views, only Admin edits. ---------- */
  var FS_FLOORS = ['B4', 'B3', 'B2', 'B1', 'G', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15'], FS_DISC = ['Electrical', 'HVAC', 'Plumbing', 'VT', 'Other'];
  var FS_ICON = { Electrical: 'fa-bolt', HVAC: 'fa-fan', Plumbing: 'fa-droplet', VT: 'fa-elevator', Other: 'fa-gear' }, fsl = LS.get('ghq_fsld', { slds: [], eq: [], sch: [], canEdit: false }), fsDisc = 'Electrical', fsFloor = 'G', fsCur = [], fsCurE = null, fsCurS = null, fsFormFloor = 'G';
  if (!fsl.slds) fsl.slds = []; if (!fsl.eq) fsl.eq = []; if (!fsl.sch) fsl.sch = [];
  var FS_PH = { R: ['#ef4444', 'R-Phase'], Y: ['#eab308', 'Y-Phase'], B: ['#3b82f6', 'B-Phase'] };
  function fsName(f) { return f === 'G' ? 'Ground floor' : /^B\d/.test(f) ? 'Basement ' + f.slice(1) : 'Floor ' + f; }
  function fsCode(f) { return /^\d+$/.test(f) ? 'L' + p2(+f) : f === 'G' ? 'GF' : f; }
  function fsAdmin() { return !!session && session.role === 'admin'; }
  function fsNum(a, b) { return String(a).localeCompare(String(b), undefined, { numeric: true }); }
  function fsEquip(f, d) { return fsl.eq.filter(function (e) { return e.floor === f && e.disc === d; }).sort(function (a, b) { return fsNum(a.name, b.name); }); }
  function fsSldOf(id) { return fsl.slds.filter(function (x) { return x.id === id; })[0] || null; }
  function fsEqOf(id) { return fsl.eq.filter(function (x) { return x.id === id; })[0] || null; }
  function fsLinkOf(a) { return a ? fsl.eq.filter(function (e) { return e.aid === a.id; })[0] || null : null; }
  function fsAstOf(id) { return id ? assets.items.filter(function (a) { return a.id === id; })[0] || null : null; }
  function fsSch(sid, node) { var k = String(node).toLowerCase(); return fsl.sch.filter(function (x) { return x.sid === sid && String(x.node).toLowerCase() === k; })[0] || null; }
  function fsIsDb(n) { return /(^|[^a-z])(l?db|pdb|db|distribution)([^a-z]|$)/i.test(n.type || ''); }
  function fsSldFloor(sid) { var e = fsl.eq.filter(function (x) { return x.sld === sid; })[0]; return e ? e.floor : ''; }
  function fsSldLabel(x) { var us = fsl.eq.filter(function (e) { return e.sld === x.id; }); return (x.title || 'SLD') + ' — ' + us.slice(0, 3).map(function (e) { return e.name; }).join(', ') + (us.length > 3 ? ' +' + (us.length - 3) : ''); }
  function injectFs() {
    if (!session) return;
    if (!$('screen-fsld')) {
      var anchor = $('screen-assets') || $('screen-dlog'); if (!anchor) return;
      anchor.insertAdjacentHTML('afterend', '<section class="screen-view" id="screen-fsld"><div class="op-screen-header"><button class="op-back-btn" onclick="openModule(\'screen-dashboard\')"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><div class="op-title-area" style="text-align:right"><h2>Floor SLD</h2><p>Floor · Electrical · HVAC · Plumbing · VT · Other</p></div></div><div id="fs-body" style="padding:0 0 80px"></div></section>');
    }
    if (!$('menu-fsld')) {
      var ref = null; Array.prototype.forEach.call(document.querySelectorAll('.menu-item'), function (el) { if (/Handover/i.test(el.textContent)) ref = el; });
      var html = '<div class="menu-item" id="menu-fsld" onclick="openModule(\'screen-fsld\')"><i class="fa-solid fa-building"></i><span>Floor SLD</span></div>';
      if (ref) ref.insertAdjacentHTML('afterend', html); else { var m = document.querySelector('.sidebar-menu'); if (m) m.insertAdjacentHTML('beforeend', html); }
    }
  }
  function fsPull() {
    if (LOCAL || !session || !navigator.onLine) return Promise.resolve();
    return api('fsld_list').then(function (r) { if (r && r.ok && Array.isArray(r.slds)) { fsl = { slds: r.slds, eq: r.eq || [], sch: r.sch || [], canEdit: !!r.canEdit }; LS.set('ghq_fsld', fsl); } }).catch(function () {});
  }
  /* "Name | Type | Location | Fed from (a ; b) | Rating" per line → boxes */
  function fsParse(t) {
    var nodes = [], idx = {}, tr = function (x) { return String(x || '').trim(); };
    String(t || '').split('\n').forEach(function (l) {
      l = tr(l); if (!l || l.charAt(0) === '#') return;
      var p = l.split('|').map(tr), k = p[0].toLowerCase(); if (!p[0] || idx[k] !== undefined) return;
      idx[k] = nodes.length; nodes.push({ name: p[0], type: p[1] || 'Panel', loc: p[2] || '', from: (p[3] || '').split(';').map(tr).filter(function (x) { return x; }), rating: p[4] || '' });
    });
    nodes.forEach(function (n, i) {
      n.parents = []; n.bad = [];
      n.from.forEach(function (f) { var j = idx[f.toLowerCase()]; if (j === undefined) n.bad.push(f); else if (j !== i && n.parents.indexOf(j) < 0) n.parents.push(j); });
    });
    return nodes;
  }
  function fsLayout(nodes) {
    var lv = [], vis = [], W = 132, H = 58, GX = 16, GY = 42, PX = 10, PY = 10;
    function go(i) { if (lv[i] !== undefined) return lv[i]; if (vis[i]) return 0; vis[i] = 1; var m = -1; nodes[i].parents.forEach(function (p) { m = Math.max(m, go(p)); }); vis[i] = 0; return (lv[i] = m + 1); }
    nodes.forEach(function (n, i) { go(i); });
    var mx = -1; nodes.forEach(function (n, i) { if (!n.last) mx = Math.max(mx, lv[i]); });
    nodes.forEach(function (n, i) { if (n.last) lv[i] = mx + 1; });
    var rows = []; nodes.forEach(function (n, i) { (rows[lv[i]] = rows[lv[i]] || []).push(i); });
    var maxN = Math.max.apply(null, rows.map(function (r) { return r.length; })), totalW = Math.max(300, maxN * (W + GX) - GX + PX * 2), pos = {};
    rows.forEach(function (r, li) {
      if (li > 0) {
        var key = function (i) { var ps = nodes[i].parents.filter(function (p) { return pos[p]; }); return ps.length ? ps.reduce(function (a, p) { return a + pos[p].x; }, 0) / ps.length : 1e9; };
        r.sort(function (a, b) { return key(a) - key(b) || a - b; });
      }
      var rowW = r.length * (W + GX) - GX, x0 = (totalW - rowW) / 2;
      r.forEach(function (i, k) { pos[i] = { x: x0 + k * (W + GX), y: PY + li * (H + GY) }; });
    });
    return { pos: pos, W: W, H: H, GY: GY, w: totalW, h: rows.length * (H + GY) - GY + PY * 2 };
  }
  function fsWrap(s, n) {
    var w = String(s).split(/\s+/), lines = [], cur = '';
    w.forEach(function (x) { if ((cur + ' ' + x).trim().length <= n) cur = (cur + ' ' + x).trim(); else { if (cur) lines.push(cur); cur = x; } });
    if (cur) lines.push(cur);
    if (lines.length > 2) { lines = lines.slice(0, 2); lines[1] = lines[1].slice(0, n - 1) + '…'; }
    return lines.map(function (l) { return l.length > n + 3 ? l.slice(0, n) + '…' : l; });
  }
  function fsTone(n) {
    var t = (n.type + ' ' + n.name).toLowerCase();
    return n.hi ? '#d4af37' : n.virt ? '#60a5fa' : fsIsDb(n) ? '#34d399' : /riser|source|rm-|transformer|dg|ups/.test(t) ? '#fbbf24' : /tap/.test(t) ? '#fb923c' : /ats|changeover/.test(t) ? '#22d3ee' : /hvac|chiller|ahu|pump|tank|riser/.test(t) ? '#a78bfa' : '#e2e8f0';
  }
  function fsKey(x) { return String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  /* boxes of an SLD; the box named like this equipment (or its Assets tag / name) is shown in gold */
  function fsNodesOf(e) {
    var s = e && fsSldOf(e.sld), nodes = s ? fsParse(s.text) : [], as = e && fsAstOf(e.aid), me = [e && e.name, as && as.tag, as && as.name].filter(function (x) { return x; }).map(fsKey);
    nodes.forEach(function (n) { if (me.indexOf(fsKey(n.name)) >= 0) n.hi = true; });
    return nodes;
  }
  function fsSvg(nodes) {
    var L = fsLayout(nodes), o = [], e = [], sid = fsCurS ? fsCurS.id : '';
    nodes.forEach(function (n, i) {
      n.parents.forEach(function (p) {
        var a = L.pos[p], b = L.pos[i], x1 = a.x + L.W / 2, y1 = a.y + L.H, x2 = b.x + L.W / 2, y2 = b.y, my = y2 - L.GY / 2;
        e.push('<path d="M' + x1 + ' ' + y1 + ' V' + my + ' H' + x2 + ' V' + (y2 - 5) + '" fill="none" stroke="rgba(226,232,240,.55)" stroke-width="1.4"/><path d="M' + (x2 - 4) + ' ' + (y2 - 6) + ' L' + x2 + ' ' + y2 + ' L' + (x2 + 4) + ' ' + (y2 - 6) + ' Z" fill="rgba(226,232,240,.8)"/>');
      });
    });
    nodes.forEach(function (n, i) {
      var q = L.pos[i], c = fsTone(n), db = fsIsDb(n), has = db && !!fsSch(sid, n.name), nm = fsWrap(n.name, 19), sub = [n.loc ? '(' + n.loc + ')' : '', n.rating].filter(function (x) { return x; }).join(' · ');
      var tx = q.x + L.W / 2, ty = q.y + 14 + (nm.length === 1 ? 5 : 0);
      o.push('<g onclick="GHQ.fsNode(' + i + ')" style="cursor:pointer"><rect x="' + q.x + '" y="' + q.y + '" width="' + L.W + '" height="' + L.H + '" rx="6" fill="' + c + '" fill-opacity="' + (db || n.hi ? .16 : .08) + '" stroke="' + c + '" stroke-width="' + (db || n.hi ? 1.8 : 1.3) + '"' + (n.bad.length ? ' stroke-dasharray="4 3"' : '') + '/>' +
        nm.map(function (l, k) { return '<text x="' + tx + '" y="' + (ty + k * 12) + '" text-anchor="middle" font-size="10.5" font-weight="700" fill="#e2e8f0">' + esc(l) + '</text>'; }).join('') +
        (sub ? '<text x="' + tx + '" y="' + (q.y + L.H - 7) + '" text-anchor="middle" font-size="9" fill="#94a3b8">' + esc(sub.length > 26 ? sub.slice(0, 25) + '…' : sub) + '</text>' : '') +
        (db ? '<text x="' + (q.x + L.W - 5) + '" y="' + (q.y + 11) + '" text-anchor="end" font-size="9" fill="' + (has ? '#34d399' : '#94a3b8') + '">' + (has ? '▦✔' : '▦') + '</text>' : '') + '</g>');
    });
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + L.w + '" height="' + L.h + '" viewBox="0 0 ' + L.w + ' ' + L.h + '" style="display:block;margin:0 auto">' + e.join('') + o.join('') + '</svg>';
  }
  /* the SLD of one equipment entry: used by Floor SLD and by Asset details (QR) of the Assets equipment linked to it */
  function fsSldBlock(e) {
    fsCurE = e; fsCurS = fsSldOf(e.sld); var nodes = fsNodesOf(e), has = nodes.length, n = fsl.eq.filter(function (x) { return x.sld === e.sld; }).length; fsCur = nodes;
    return '<div class="sub-section-header" style="margin-top:10px">Power supply · SLD' + (fsAdmin() && fsCurS ? ' <a href="javascript:GHQ.fsSldForm(\'' + esc(e.sld) + '\')" style="float:right;color:var(--gold-light);font-size:.74rem">✎ Edit SLD' + (n > 1 ? ' (shared by ' + n + ')' : '') + '</a>' : '') + '</div>' +
      (has ? '<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;background:rgba(0,0,0,.18);border-radius:10px;padding:8px 4px">' + fsSvg(nodes) + '</div><div class="ghq-note" style="font-size:.66rem">Swipe sideways for the whole diagram. Tap a box for details. Green ▦ boxes (LDB / PDB) open the circuit schedule.</div>' + (fsCurS.by ? '<div class="ghq-note" style="font-size:.66rem">Updated by ' + esc(fsCurS.by) + (fsCurS.at ? ' · ' + esc(fsCurS.at) : '') + '</div>' : '') : '<div class="ghq-note">SLD is not available.</div>');
  }
  /* Asset details (opened from QR): shows the SLD only if the equipment is linked in Floor SLD */
  function fsAssetSld(a) {
    var e = fsLinkOf(a);
    if (!e) return '<div class="sub-section-header" style="margin-top:10px">Power supply · SLD</div><div class="ghq-note">No SLD is linked to this equipment.' + (fsAdmin() ? ' Admin: add it in Floor SLD and link this equipment.' : '') + '</div>';
    return fsSldBlock(e);
  }
  function fsAssetFloor(a) { var e = fsLinkOf(a); return e ? fsName(e.floor) : ''; }
  function renderFs() {
    var el = $('fs-body'); if (!el) return;
    if (FS_DISC.indexOf(fsDisc) < 0) fsDisc = 'Electrical'; if (FS_FLOORS.indexOf(fsFloor) < 0) fsFloor = 'G';
    var eq = fsEquip(fsFloor, fsDisc);
    var h = '<div class="sub-section-header" style="margin:0 0 4px">1 · Floor</div><div style="display:flex;gap:6px;overflow-x:auto;padding:2px 0 8px;margin-bottom:4px;-webkit-overflow-scrolling:touch">' + FS_FLOORS.map(function (f) {
      var on = f === fsFloor, has = fsl.eq.some(function (e) { return e.floor === f; });
      return '<button onclick="GHQ.fsSel(\'f\',\'' + f + '\')" style="flex:0 0 auto;min-width:42px;padding:8px 10px;border-radius:8px;border:1.5px solid ' + (on ? 'var(--gold-primary)' : 'rgba(226,232,240,.3)') + ';background:' + (on ? 'rgba(212,175,55,.22)' : 'rgba(255,255,255,.04)') + ';color:' + (on ? 'var(--gold-light)' : '#e2e8f0') + ';font-weight:700;font-size:.8rem;position:relative">' + f + (has ? '<span style="position:absolute;top:2px;right:4px;width:6px;height:6px;border-radius:50%;background:#34d399"></span>' : '') + '</button>';
    }).join('') + '</div>';
    h += '<div class="sub-section-header" style="margin:0 0 4px">2 · Type</div><div style="display:flex;gap:6px;overflow-x:auto;margin-bottom:8px;-webkit-overflow-scrolling:touch">' + FS_DISC.map(function (x) {
      var on = x === fsDisc, n = fsEquip(fsFloor, x).length;
      return '<button class="ghq-btn' + (on ? '' : ' ghost') + '" style="flex:0 0 auto;font-size:.76rem;padding:9px 12px;white-space:nowrap" onclick="GHQ.fsSel(\'d\',\'' + x + '\')"><i class="fa-solid ' + FS_ICON[x] + '"></i> ' + x + (n ? ' · ' + n : '') + '</button>';
    }).join('') + '</div>';
    h += '<div class="section-title"><span>' + esc(fsName(fsFloor)) + ' · ' + esc(fsDisc) + '</span><span style="font-size:.72rem;color:var(--cyan)">' + eq.length + ' equipment</span></div>';
    if (!eq.length) h += '<div class="ghq-note">No ' + esc(fsDisc) + ' equipment is added on ' + esc(fsName(fsFloor)) + ' yet.' + (fsAdmin() ? '' : ' Admin can add it.') + '</div>';
    else h += '<div style="display:flex;flex-direction:column;gap:6px;margin-top:6px">' + eq.map(function (e) {
      var as = fsAstOf(e.aid);
      return '<div onclick="GHQ.fsEqSld(\'' + esc(e.id) + '\')" style="cursor:pointer;display:flex;align-items:center;gap:10px;border:1.5px solid #34d399;background:rgba(52,211,153,.07);border-radius:8px;padding:10px 12px"><div style="flex:1;min-width:0"><div style="font-size:.86rem;font-weight:700;color:#e2e8f0;overflow-wrap:anywhere">' + esc(e.name) + '</div>' + (as ? '<div style="font-size:.7rem;color:var(--text-muted);overflow-wrap:anywhere">🔗 ' + esc((as.tag ? as.tag + ' · ' : '') + as.name) + '</div>' : '') + '</div><span style="color:#34d399;font-size:.8rem;white-space:nowrap">SLD ›</span></div>';
    }).join('') + '</div><div class="ghq-note" style="font-size:.66rem">Tap an equipment to open its SLD.</div>';
    if (fsAdmin()) h += '<button class="ghq-btn" style="margin-top:10px;width:100%" onclick="GHQ.fsAddForm()"><i class="fa-solid fa-plus"></i> Add equipment · ' + esc(fsName(fsFloor)) + ' · ' + esc(fsDisc) + '</button>';
    el.innerHTML = h;
  }
  function fsSel(k, v) { if (k === 'd') fsDisc = v; else fsFloor = v; try { LS.set('ghq_fsel', [fsDisc, fsFloor]); } catch (e) { } renderFs(); }
  /* SLD of one equipment in a popup */
  function fsEqSld(eid) {
    var e = fsEqOf(eid); if (!e) return; var as = fsAstOf(e.aid);
    closeModal();
    modal('<h3 class="ghq-h3">' + esc(e.name) + '</h3><div class="ghq-note">' + esc(fsName(e.floor) + ' · ' + e.disc) + (as ? ' · Assets: ' + esc(as.tag || as.name) : ' · not linked to Assets') + '</div>' + fsSldBlock(e) +
      (fsAdmin() ? '<button class="ghq-btn ghost" style="margin-top:10px;width:100%" onclick="GHQ.fsEqForm(\'' + esc(e.id) + '\')"><i class="fa-solid fa-pen"></i> Edit equipment / link to Assets</button>' : '') + '<button class="ghq-btn ghost" style="margin-top:6px;width:100%" onclick="GHQ.closeModal()">Close</button>');
  }
  /* a box of the diagram was tapped */
  function fsNode(i) {
    var n = fsCur[i], e = fsCurE, s = fsCurS; if (!n || !e || !s) return;
    var kids = fsCur.filter(function (x) { return x.parents.indexOf(i) >= 0; }), sc = fsIsDb(n) ? fsSch(s.id, n.name) : null, row = function (l, v) { return v ? '<div style="display:flex;justify-content:space-between;gap:8px;font-size:.78rem;padding:3px 0;border-bottom:1px dashed rgba(212,175,55,.15)"><span style="color:var(--text-muted)">' + l + '</span><b style="color:#e2e8f0;text-align:right">' + esc(v) + '</b></div>' : ''; };
    var h = '<h3 class="ghq-h3">' + esc(n.name) + '</h3><div class="ghq-note">' + esc(e.name) + ' · ' + esc(fsName(e.floor)) + '</div>' + row('Type', n.type) + row('Location', n.loc) + row('Rating', n.rating) + row('Fed from', n.from.join(', ')) + row('Feeds', kids.map(function (k) { return k.name; }).join(', '));
    if (n.bad.length) h += '<div class="ghq-note" style="color:#fbbf24">Not found in this diagram: ' + esc(n.bad.join(', ')) + '</div>';
    if (fsIsDb(n)) {
      h += '<div class="sub-section-header" style="margin-top:10px">DB schedule' + (fsAdmin() ? ' <a href="javascript:GHQ.fsSchForm(' + i + ')" style="float:right;color:var(--gold-light);font-size:.74rem">' + (sc ? '✎ Edit' : '+ Add') + '</a>' : '') + '</div>';
      h += sc ? fsSchHtml(sc.data, n) + '<div class="ghq-note" style="font-size:.66rem">Updated by ' + esc(sc.by || '') + (sc.at ? ' · ' + esc(sc.at) : '') + '</div>' : '<div class="ghq-note">Schedule is not added yet.</div>';
    }
    h += '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.fsEqSld(\'' + esc(e.id) + '\')">‹ Back to SLD</button><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Close</button></div>';
    closeModal(); modal(h);
  }
  function fsSchTotals(s) { var t = { R: 0, Y: 0, B: 0 }; (s.groups || []).forEach(function (g) { (g.rows || []).forEach(function (r) { t[g.ph] = (t[g.ph] || 0) + (Number(r.load) || 0); }); }); return t; }
  function fsSchHtml(s, n) {
    var hd = s.hdr || {}, th = 'padding:4px 6px;background:#1d4ed8;color:#fff;font-size:.62rem;border:1px solid rgba(255,255,255,.25);white-space:nowrap', td = 'padding:3px 6px;font-size:.68rem;border:1px solid rgba(255,255,255,.18);color:#e2e8f0;white-space:nowrap';
    var info = function (l, v) { return v ? '<div style="font-size:.72rem;padding:2px 0"><span style="color:var(--text-muted)">' + l + ':</span> <b style="color:#e2e8f0">' + esc(v) + '</b></div>' : ''; };
    var h = info('Business area', hd.area) + info('Location', hd.loc) + info('DB name', hd.db || n.name) + info('DB type', hd.type) + info('Incomer breaker', hd.inc);
    h += '<div style="overflow-x:auto;margin-top:6px"><table style="border-collapse:collapse;min-width:640px"><tr>' + ['Sub incomer', 'Outgoing breaker', 'Ckt', 'Wire size', 'Description', 'Location', 'Switch / MCB', 'Qty', 'R', 'Y', 'B'].map(function (c) { return '<th style="' + th + '">' + c + '</th>'; }).join('') + '</tr>';
    (s.groups || []).forEach(function (g) {
      var col = (FS_PH[g.ph] || FS_PH.R)[0], rows = g.rows || []; if (!rows.length) return;
      rows.forEach(function (r, k) {
        h += '<tr>' + (k ? '' : '<td rowspan="' + rows.length + '" style="' + td + ';background:' + col + ';color:#111;font-weight:700;white-space:normal;max-width:70px;text-align:center">' + esc(g.label || '') + '<div style="font-size:.56rem">' + g.ph + '</div></td>') +
          [r.mcb, r.ckt, r.wire, r.desc, r.loc, r.sw, r.qty].map(function (v) { return '<td style="' + td + '">' + esc(v == null ? '' : v) + '</td>'; }).join('') +
          ['R', 'Y', 'B'].map(function (p) { return '<td style="' + td + ';text-align:right">' + (g.ph === p && r.load !== '' && r.load != null ? esc(r.load) : '') + '</td>'; }).join('') + '</tr>';
      });
    });
    var t = fsSchTotals(s);
    h += '<tr><td colspan="8" style="' + td + ';text-align:right;font-weight:700">Total load (Watts)</td>' + ['R', 'Y', 'B'].map(function (p) { return '<td style="' + td + ';background:' + FS_PH[p][0] + ';color:#111;font-weight:700;text-align:right">' + (t[p] || 0) + '</td>'; }).join('') + '</tr></table></div>';
    return h;
  }
  function fsSchForm(i) {
    if (!fsAdmin()) { toast('Only Admin can edit the DB schedule'); return; }
    var n = fsCur[i]; if (!n) return;
    var cur = (fsSch(fsCurS.id, n.name) || {}).data || { hdr: { db: n.name, loc: n.loc }, groups: [] }, hd = cur.hdr || {}, g = function (ph) { return (cur.groups || []).filter(function (x) { return x.ph === ph; })[0] || { ph: ph, label: '', rows: [] }; };
    var inp = function (id, l, v) { return '<label class="ghq-lbl">' + l + '</label><input id="' + id + '" class="ghq-input" value="' + esc(v || '') + '">'; };
    var grp = function (ph) {
      var x = g(ph), col = FS_PH[ph][0];
      return '<div style="border-left:4px solid ' + col + ';padding-left:8px;margin-top:10px"><b style="font-size:.8rem;color:' + col + '">' + FS_PH[ph][1] + ' group</b>' + inp('ds-l' + ph, 'Sub incomer label (e.g. 32A DB RCBO 32mA)', x.label) +
        '<label class="ghq-lbl">Circuits — one per line: Outgoing breaker | Ckt | Wire size | Description | Location | Switch/MCB | Qty | Load (W)</label><textarea id="ds-r' + ph + '" class="ghq-input" rows="5" style="font-size:.72rem" placeholder="10A SP MCB | R1 | 2.5 sq.mm | Light | Pantry | SW | 8 | 296">' +
        esc((x.rows || []).map(function (r) { return [r.mcb, r.ckt, r.wire, r.desc, r.loc, r.sw, r.qty, r.load].map(function (v) { return v == null ? '' : v; }).join(' | '); }).join('\n')) + '</textarea></div>';
    };
    closeModal();
    modal('<h3 class="ghq-h3">DB schedule · ' + esc(n.name) + '</h3><div class="ghq-note">You can paste rows straight from Excel (tab separated) or type them with " | ". Total load per phase is calculated for you.</div>' +
      inp('ds-area', 'Business area', hd.area) + inp('ds-loc', 'Location', hd.loc) + inp('ds-db', 'DB name', hd.db || n.name) + inp('ds-type', 'DB type (e.g. 6 Way TPN)', hd.type) + inp('ds-inc', 'Incomer breaker (e.g. 40A FP MCB)', hd.inc) + grp('R') + grp('Y') + grp('B') +
      '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.fsNode(' + i + ')">Cancel</button><button class="ghq-btn" onclick="GHQ.fsSchSave(' + i + ')">Save schedule</button></div>');
  }
  function fsSchSave(i) {
    var n = fsCur[i], e = fsCurE, s = fsCurS; if (!n || !e || !s) return;
    var v = function (k) { return (($(k) || {}).value || '').trim(); };
    var data = { hdr: { area: v('ds-area'), loc: v('ds-loc'), db: v('ds-db'), type: v('ds-type'), inc: v('ds-inc') }, groups: [] };
    ['R', 'Y', 'B'].forEach(function (ph) {
      var rows = v('ds-r' + ph).split('\n').map(function (l) { return l.split(/\t|\|/).map(function (c) { return c.trim(); }); }).filter(function (c) { return c.join('') !== ''; }).map(function (c) {
        var q = c[6] === undefined || c[6] === '' ? '' : (isNaN(+c[6]) ? c[6] : +c[6]), ld = c[7] === undefined || c[7] === '' ? '' : (isNaN(+c[7]) ? 0 : +c[7]);
        return { mcb: c[0] || '', ckt: c[1] || '', wire: c[2] || '', desc: c[3] || '', loc: c[4] || '', sw: c[5] || '', qty: q, load: ld };
      });
      data.groups.push({ ph: ph, label: v('ds-l' + ph), rows: rows });
    });
    var name = n.name, sid = s.id, eid = e.id;
    var back = function () { var x = fsEqOf(eid); if (!x) return; fsCurE = x; fsCurS = fsSldOf(x.sld); fsCur = fsNodesOf(x); var j = fsCur.map(function (q) { return q.name; }).indexOf(name); if (j >= 0) fsNode(j); };
    fsRun('dbs_save', { sid: sid, node: name, data: data }, function () {
      fsl.sch = fsl.sch.filter(function (x) { return !(x.sid === sid && String(x.node).toLowerCase() === name.toLowerCase()); }); fsl.sch.push({ sid: sid, node: name, data: data, by: session.name, at: '' });
    }, back);
  }
  /* save to the server (or only on this device in preview / test mode) */
  function fsRun(route, body, local, after) {
    if (LOCAL) { local(); LS.set('ghq_fsld', fsl); toast('✔ Saved (this device only)'); after(); return; }
    if (!navigator.onLine) { toast('Internet required'); return; }
    api(route, body).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); toast('✔ Saved'); return fsPull(); }).then(after).catch(function (er) { toast('Error: ' + (er && er.message || er)); });
  }
  function fsGcLocal() { var u = {}; fsl.eq.forEach(function (x) { u[x.sld] = 1; }); fsl.slds = fsl.slds.filter(function (x) { return u[x.id]; }); fsl.sch = fsl.sch.filter(function (x) { return u[x.sid]; }); }
  function fsLocalEq(b) {
    var t = Date.now(), sid = b.sld;
    if (!sid) { sid = 'SLD-L' + t; fsl.slds.push({ id: sid, title: b.newSld.title, text: b.newSld.text, by: session.name, at: '' }); }
    var unlink = function (aid, ex) { if (aid) fsl.eq.forEach(function (x) { if (x.aid === aid && x.id !== ex) x.aid = ''; }); };
    if (b.id) fsl.eq.forEach(function (x) { if (x.id === b.id) { x.name = b.name; x.sld = sid; x.aid = b.aid || ''; unlink(b.aid, b.id); } });
    else (b.names || []).forEach(function (nm, i) { var id = 'FE-L' + t + i; fsl.eq.push({ id: id, floor: b.floor, disc: b.disc, name: nm, sld: sid, aid: b.aid || '' }); unlink(b.aid, id); });
    fsGcLocal();
  }
  function fsLinkOpts(d, cur, eid) {
    var as = assets.items.slice().sort(function (a, b) { return (a.cat === d ? 0 : 1) - (b.cat === d ? 0 : 1) || fsNum(a.tag || a.name, b.tag || b.name); });
    return '<option value="">— not linked —</option>' + as.map(function (a) { var l = fsLinkOf(a); return '<option value="' + esc(a.id) + '"' + (a.id === cur ? ' selected' : '') + '>' + esc((a.cat !== d ? '[' + a.cat + '] ' : '') + (a.tag ? a.tag + ' · ' : '') + a.name + (l && l.id !== eid ? ' (now: ' + l.name + ')' : '')) + '</option>'; }).join('');
  }
  var FS_HELP = '<div class="ghq-note">One box per line: <b>Name | Type | Location | Fed from | Rating</b>. "Fed from" is the name of the box above it; for two sources separate with <b>;</b> (e.g. RM-03 (W) ; RM-04 (S)). Type: Source, Transformer, Riser, Tap-off, ATS, Panel, LDB, PDB … LDB / PDB boxes open a circuit schedule. A box named like the equipment is shown in gold.</div>';
  function fsDrawArea(text) {
    var all = fsl.slds.slice().sort(function (a, b) { return fsNum(a.title, b.title); });
    return '<label class="ghq-lbl">SLD title (optional)</label><input id="fs-stitle" class="ghq-input" placeholder="e.g. Driver panels SLD">' + FS_HELP +
      '<div class="ghq-grid2" style="margin-top:4px"><button class="ghq-btn ghost" style="font-size:.72rem" onclick="GHQ.fsEx()">Insert example</button>' +
      (all.length ? '<select class="cal-select" style="width:100%" onchange="GHQ.fsCopy(this.value)"><option value="">Copy from…</option>' + all.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(fsSldLabel(x)) + '</option>'; }).join('') + '</select>' : '<span></span>') + '</div>' +
      '<textarea id="fs-text" class="ghq-input" rows="11" style="font-size:.72rem;white-space:pre" placeholder="HT PANEL | Source&#10;TR-16 | Transformer | | HT PANEL&#10;L06 ATS PANEL-1 | ATS | L06M09 | TR-16">' + esc(text || '') + '</textarea>';
  }
  function fsAddForm() {
    if (!fsAdmin()) { toast('Only Admin can add equipment'); return; }
    fsFormFloor = fsFloor;
    var all = fsl.slds.slice().sort(function (a, b) { return fsNum(a.title, b.title); });
    closeModal();
    modal('<h3 class="ghq-h3">Add equipment</h3><div class="ghq-note">' + esc(fsName(fsFloor) + ' · ' + fsDisc) + '</div>' +
      '<label class="ghq-lbl">Equipment name — one per line *</label><textarea id="fs-names" class="ghq-input" rows="3" placeholder="DRIVER 01&#10;DRIVER 02&#10;DRIVER 03" oninput="GHQ.fsNamesChg()"></textarea>' +
      '<label class="ghq-lbl">SLD *</label><select id="fs-sldsel" class="cal-select" style="width:100%" onchange="GHQ.fsPickSld(this.value)"><option value="">➕ New SLD (draw below)</option>' + all.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(fsSldLabel(x)) + '</option>'; }).join('') + '</select>' +
      '<div class="ghq-note" style="font-size:.66rem">Same SLD for 3 or more equipment? Pick that SLD here and just write all the names above.</div>' +
      '<div id="fs-new">' + fsDrawArea('') + '</div>' +
      '<label class="ghq-lbl">Link to Assets equipment (optional)</label><select id="fs-link" class="cal-select" style="width:100%">' + fsLinkOpts(fsDisc, '', '') + '</select><div id="fs-linknote" class="ghq-note" style="font-size:.66rem">When linked, this SLD also shows when the equipment QR is scanned.</div>' +
      '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.closeModal()">Cancel</button><button class="ghq-btn" onclick="GHQ.fsAddSave()">Save</button></div>');
  }
  function fsNamesChg() {
    var n = (($('fs-names') || {}).value || '').split('\n').filter(function (x) { return x.trim(); }).length, l = $('fs-link'), t = $('fs-linknote'); if (!l) return;
    l.disabled = n > 1; if (n > 1) l.value = ''; if (t) t.textContent = n > 1 ? 'Linking works for one equipment at a time. Save the names first, then open each one and link it.' : 'When linked, this SLD also shows when the equipment QR is scanned.';
  }
  function fsPickSld(v) { var d = $('fs-new'); if (d) d.style.display = v ? 'none' : 'block'; }
  function fsAddSave() {
    var names = (($('fs-names') || {}).value || '').split('\n').map(function (x) { return x.trim(); }).filter(function (x) { return x; });
    if (!names.length) { toast('Enter the equipment name'); return; }
    var sid = ($('fs-sldsel') || {}).value || '', body = { floor: fsFloor, disc: fsDisc, names: names, aid: names.length === 1 ? (($('fs-link') || {}).value || '') : '' };
    if (sid) body.sld = sid;
    else {
      var text = (($('fs-text') || {}).value || '').split('\n').map(function (x) { return x.trim(); }).filter(function (x) { return x; }).join('\n');
      if (!text) { toast('Draw the SLD or pick an existing one'); return; }
      var bad = []; fsParse(text).forEach(function (n) { n.bad.forEach(function (b) { bad.push(n.name + ' ← ' + b); }); });
      if (bad.length && !confirm('These "Fed from" names are not in the diagram:\n' + bad.slice(0, 6).join('\n') + '\n\nSave anyway?')) return;
      body.newSld = { title: (($('fs-stitle') || {}).value || '').trim() || names[0], text: text };
    }
    fsRun('fsld_eq_save', body, function () { fsLocalEq(body); }, function () { closeModal(); renderFs(); });
  }
  function fsEqForm(eid) {
    if (!fsAdmin()) { toast('Only Admin can edit'); return; }
    var e = fsEqOf(eid); if (!e) return; fsFormFloor = e.floor;
    closeModal();
    modal('<h3 class="ghq-h3">Edit equipment</h3><div class="ghq-note">' + esc(fsName(e.floor) + ' · ' + e.disc) + '</div>' +
      '<label class="ghq-lbl">Equipment name *</label><input id="fs-ename" class="ghq-input" value="' + esc(e.name) + '">' +
      '<label class="ghq-lbl">SLD</label><select id="fs-sldsel" class="cal-select" style="width:100%">' + fsl.slds.slice().sort(function (a, b) { return fsNum(a.title, b.title); }).map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.id === e.sld ? ' selected' : '') + '>' + esc(fsSldLabel(x)) + '</option>'; }).join('') + '</select>' +
      '<label class="ghq-lbl">Link to Assets equipment</label><select id="fs-link" class="cal-select" style="width:100%">' + fsLinkOpts(e.disc, e.aid, e.id) + '</select><div class="ghq-note" style="font-size:.66rem">When linked, this SLD also shows when the equipment QR is scanned.</div>' +
      '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.fsEqSld(\'' + esc(e.id) + '\')">Cancel</button><button class="ghq-btn" onclick="GHQ.fsEqSave(\'' + esc(e.id) + '\')">Save</button></div>' +
      '<button class="ghq-btn ghost" style="margin-top:6px;width:100%;color:#f87171;border-color:#f87171" onclick="GHQ.fsEqDel(\'' + esc(e.id) + '\')">Delete this equipment from Floor SLD</button>');
  }
  function fsEqSave(eid) {
    var e = fsEqOf(eid); if (!e) return; var nm = (($('fs-ename') || {}).value || '').trim(); if (!nm) { toast('Enter the equipment name'); return; }
    var body = { id: eid, floor: e.floor, disc: e.disc, name: nm, sld: ($('fs-sldsel') || {}).value || e.sld, aid: ($('fs-link') || {}).value || '' };
    fsRun('fsld_eq_save', body, function () { fsLocalEq(body); }, function () { renderFs(); fsEqSld(eid); });
  }
  function fsEqDel(eid) {
    var e = fsEqOf(eid); if (!e || !confirm('Delete "' + e.name + '" from Floor SLD? (The Assets equipment is not deleted.)')) return;
    fsRun('fsld_eq_del', { id: eid }, function () { fsl.eq = fsl.eq.filter(function (x) { return x.id !== eid; }); fsGcLocal(); }, function () { closeModal(); renderFs(); });
  }
  /* edit the diagram of an existing SLD (every equipment that shares it sees the change) */
  function fsSldForm(sid) {
    if (!fsAdmin()) { toast('Only Admin can edit the SLD'); return; }
    var s = fsSldOf(sid); if (!s) return; fsFormFloor = fsSldFloor(sid) || fsFloor; var us = fsl.eq.filter(function (e) { return e.sld === sid; });
    closeModal();
    modal('<h3 class="ghq-h3">Edit SLD</h3><div class="ghq-note">Used by ' + us.length + ': ' + esc(us.map(function (e) { return e.name; }).join(', ')) + '</div>' + fsDrawArea(s.text) +
      '<div class="ghq-grid2" style="margin-top:10px"><button class="ghq-btn ghost" onclick="GHQ.fsBack()">Cancel</button><button class="ghq-btn" onclick="GHQ.fsSldSave(\'' + esc(sid) + '\')">Save SLD</button></div>');
    if ($('fs-stitle')) $('fs-stitle').value = s.title || '';
  }
  function fsBack() { if (fsCurE) fsEqSld(fsCurE.id); else closeModal(); }
  function fsSldSave(sid) {
    var text = (($('fs-text') || {}).value || '').split('\n').map(function (x) { return x.trim(); }).filter(function (x) { return x; }).join('\n'); if (!text) { toast('The diagram is empty'); return; }
    var bad = []; fsParse(text).forEach(function (n) { n.bad.forEach(function (b) { bad.push(n.name + ' ← ' + b); }); });
    if (bad.length && !confirm('These "Fed from" names are not in the diagram:\n' + bad.slice(0, 6).join('\n') + '\n\nSave anyway?')) return;
    var body = { id: sid, title: (($('fs-stitle') || {}).value || '').trim(), text: text };
    fsRun('fsld_sld_save', body, function () { fsl.slds.forEach(function (x) { if (x.id === sid) { x.title = body.title || x.title; x.text = text; x.by = session.name; x.at = ''; } }); }, function () { renderFs(); fsBack(); });
  }
  function fsEx() { var t = $('fs-text'); if (t && (!t.value.trim() || confirm('Replace the text with the example?'))) t.value = fsExample(fsCode(fsFormFloor)); }
  function fsCopy(src) {
    var o = fsSldOf(src); if (!o || !$('fs-text')) return;
    var oc = fsSldFloor(src), A = oc ? fsCode(oc) : '', B = fsCode(fsFormFloor), t = o.text;
    if (A && A !== B) t = t.split(A).join(B);          // L06 … → L07 … (names, locations)
    if ($('fs-text').value.trim() && !confirm('Replace the text with this SLD?')) return;
    $('fs-text').value = t;
  }
  function fsExample(c) {
    return ['HT PANEL | Source', 'TR-16 | Transformer | | HT PANEL', 'TR-18 | Transformer | | HT PANEL', 'RM-03 (W) | Riser | | TR-16', 'RM-04 (S) | Riser | | TR-18',
      c + ' TAP-OFF BOX (W) | Tap-off | | RM-03 (W) | 630A', c + ' TAP-OFF BOX (S) | Tap-off | | RM-04 (S) | 630A',
      c + ' ATS PANEL-1 | ATS | ' + c + 'M09 | ' + c + ' TAP-OFF BOX (W) ; ' + c + ' TAP-OFF BOX (S)',
      c + ' COMMON PANEL-1 | Panel | ' + c + 'Q02 | ' + c + ' ATS PANEL-1', c + ' HVAC PANEL-1 | Panel | ' + c + 'Q02 | ' + c + ' ATS PANEL-1',
      'LDB-1/' + c + '-1 | LDB | ' + c + 'Q02 | ' + c + ' COMMON PANEL-1', 'PDB-1/' + c + '-1 | PDB | ' + c + 'Q02 | ' + c + ' COMMON PANEL-1'].join('\n');
  }

  window.GHQ = {
    fsSel: fsSel, fsEqSld: fsEqSld, fsAddForm: fsAddForm, fsAddSave: fsAddSave, fsNamesChg: fsNamesChg, fsPickSld: fsPickSld, fsEqForm: fsEqForm, fsEqSave: fsEqSave, fsEqDel: fsEqDel, fsSldForm: fsSldForm, fsSldSave: fsSldSave, fsBack: fsBack, fsCopy: fsCopy, fsNode: fsNode, fsSchForm: fsSchForm, fsSchSave: fsSchSave, fsEx: fsEx, _fs: function () { return [!!$('screen-fsld'), !!$('menu-fsld')]; },
    pptReport: pptReport, ppmExcel: ppmExcel, rcRun: rcRun, rcMon: function (v) { if (/^\d{4}-\d{2}$/.test(v)) { RC_MON = v; renderRc(); } }, rcDay: function (v) { if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { RC_DAY = v; var l = $('rc-wk-lbl'); if (l) l.textContent = 'Week: ' + weekRange(v).label; } }, rcRefresh: function () { toast('Refreshing…'); rcPull().then(renderRc); }, repDl: repDl, ppmPdf: ppmPdf, _rc: function () { return [rcIsAdmin(), !!$('screen-rc'), !!$('menu-rc')]; },
    weeklyPackage: weeklyPackage, wkLabel: function (v) { var el = $('wk-lbl'); if (el && /^\d{4}-\d{2}-\d{2}$/.test(v)) el.textContent = 'Week: ' + weekRange(v).label; },
    nmaeycHlp: nmaeycHlp, _nmData: function (e, w, b, evs) { [[elecData, e], [waterData, w], [btuData, b]].forEach(function (x) { Object.keys(x[0]).forEach(function (k) { delete x[0][k]; }); Object.keys(x[1]).forEach(function (k) { x[0][k] = x[1][k]; }); }); evs.forEach(function (v) { events.push(v); }); },
    opsSet: opsSet, mwDept: mwDept,
    aprRefresh: aprRefresh,
    hoToggle: hoToggle, hoSetTab: hoSetTab, hoPdf: hoPdf, hoZip: hoZip, hoForm: hoForm, hoSave: hoSave, hoView: hoView, hoAck: hoAck,
    _late: function () { paintLateDash(); lateScan(); paintHoDash(); }, _pend: function () { try { return [canAdmin(), pendAll(), lateList().length, !!$('bd-dash')]; } catch (e) { return String(e); } }, ppmReport: ppmReport, dlRelease: dlRelease, apNote: apNote, apNoteSave: apNoteSave,
    saveReading: saveReading, login: login, logout: logout, syncNow: function () { lastErr = ''; sync().then(function () { toast(lastErr ? 'Sync error: ' + lastErr : feedersInfo.err ? 'Feeders list not loaded: ' + feedersInfo.err : '✔ Synced' + (feedersInfo.n ? ' · ' + feedersInfo.n + ' feeders' : '')); var b = $('bk-status'); if (b) renderBackup(); }); },
    monthlyReport: monthlyReport, addFeeders: addFeeders, checkServer: checkServer, renderEntries: renderEntries, saveUser: saveUser, editUser: editUser, removeUser: removeUser,
    spSetMonth: spSetMonth, spIssueForm: spIssueForm, spIssueLookup: spIssueLookup, spCodeHint: spCodeHint, prNew: prNew, prForm: prForm, prSave: prSave, prFilter: prFilter, prKindF: prKindF, prSearch: prSearch, prExcel: prExcel, shChgSave: shChgSave, shChgDel: shChgDel, roMonth: roMonth, roPick: roPick, roTogglePdf: roTogglePdf, roTemplate: roTemplate, roUpload: roUpload, roUploadPdf: roUploadPdf, _parseRoster: parseRoster, _parseCsv: parseCsv, _clShow: clShow, _lastEvent: function () { return events[events.length - 1] || queue[queue.length - 1] || null; }, clSet: clSet, clAllOk: clAllOk, clSubmit: clSubmit, clView: clView, _ppmTest: function (rows, evs, items) { ppmRows = rows; ppmLog = {}; ppmLogId = {}; evs.forEach(apply); clItems = items; var out = {}; rows.forEach(function (e) { var ev = ppmEval(e); out[e.name] = { dates: ev.dates, wait: ev.wait, last: lastDone(e), next: ymdOf(nextDue(e)) }; }); return out; }, _astTest: function (items) { assets = { cats: ['Electrical', 'HVAC', 'Plumbing', 'VT', 'Other'], items: items, canEdit: true }; renderAssets(); }, astScan: astScan, astImport: astImport, astFind: astFind, astForm: astForm, astSave: astSave, astShow: astShow, astOpen: astOpen, astSearch: astSearch, astLabel: astLabel, astLabels: astLabels, _repTest: function (t, st, en, cells, edit) { repExtra = {}; repCtx = { no: 'TEST', type: t, start: st, end: en, status: 'Pending Engineer', can: true, edit: !!edit, cells: cells }; rform(); }, repGen: repGen, repOpen: repOpen, repClose: repClose, repSave: repSave, repAct: repAct, repAddRow: repAddRow, repDl: repDl, repRegen: repRegen, dgStart: dgStart, dgStartSubmit: dgStartSubmit, dgOpen: dgOpen, dgSet: dgSet, dgSubmit: dgSubmit, dgAct: dgAct, _dgCalc: dgCalc, clAct: clAct, clEdit: clEdit, notifSetup: notifSetup, amcCat: amcCat, ctNew: ctNew, ctForm: ctForm, ctSave: ctSave, ctFilter: ctFilter, ctRender: ctRenderMaster, ctExcel: ctExcel, _ctSet: function (d) { ctData = d; renderAMCDashboard(); renderAMCMaster(); }, spSet: spSet, spItemForm: spItemForm, spItemSave: spItemSave, spTxnForm: spTxnForm, spTxnSave: spTxnSave, spExcel: spExcel, misSet: misSet, misExcel: misExcel, _spSet: function (a, b) { spItems = a; spLog = b || []; renderSp(); }, _misMonth: function (m) { misMonth = m; renderMis(); }, bdGo: bdGo, bdForm: bdForm, bdSave: bdSave, bdExcel: bdExcel, bdFilter: bdFilter, bdSearch: bdSearch, _bdSet: function (a) { bdCache = a; renderBd(); paintBdDash(); }, ptwGo: ptwGo, ptwSwitch: ptwSwitch, ptwSearch: ptwSearch, ptwForm: ptwForm, ptwSave: ptwSave, ptwClose: ptwClose, ptwReopen: ptwReopen, ptwSet: ptwSet, lotoForm: lotoForm, lotoSave: lotoSave, ptwExcel: ptwExcel, _ptwSet: function (a, b) { ptwCache = a; lotoCache = b; renderPtw(); }, amcPick: amcPick, amcUpload: amcUpload, amcAddForm: amcAddForm, amcAddSave: amcAddSave, amcExcel: amcExcel, _amcSet: function (l) { amcPpmCache = l; amcApply(); }, dlOpen: dlOpen, sigClear: sigClear, rdFix: rdFix, rdFixSave: rdFixSave, dlSetDate: dlSetDate, dlDraft: dlDraft, dlSubmit: dlSubmit, _dlSet: function (t) { dailyTpl = t; renderDlog(); }, mwForm: mwForm, mwSave: mwSave, mwDone: mwDone, mwDoneSave: mwDoneSave, mwExcel: mwExcel, mwExcelAll: mwExcelAll, _ops: renderOps, _ghqCards: renderGhqCards, ppmPdf: ppmPdf, ppmAdd: ppmAdd, ppmAddSubmit: ppmAddSubmit, ppmOpen: ppmOpen, ppmDone: ppmDone, closeModal: closeModal, backupNow: backupNow, downloadJSON: downloadJSON, downloadReadings: downloadReadings, restore: restore,
    _buildSheets: buildPanelSheets, _monthTasks: monthTasks, _state: function () { return { session: session, queue: queue.length, events: events.length }; }
  };

  installBackNav(); try { paintPendDash(); } catch (e) {} try { paintLateDash(); lateScan(); paintHoDash(); } catch (e) {} paintTicketBadge(); setInterval(paintTicketBadge, 15000); injectDailyLog(); injectPtw(); injectBd(); injectHo(); injectPr(); injectSpares(); injectMis(); injectAmc(); injectPhotoFields(); injectReportBox(); checkUpdate(); window.__GHQ_BOOTED = true;
  idbOpen().then(qAll).then(function (q) {
    queue = q;
    if (NOT_CONFIGURED) { showLogin(''); return; }
    if (LOCAL) { session = { name: 'Local Admin', pin: '', role: 'admin', work: 'Supervisor' }; start(); return; }
    if (session) start(); else showLogin('');
  });
})();
