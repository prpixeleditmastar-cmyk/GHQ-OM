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
    if (fsDisc === 'HVAC') h += '<div class="section-title"><span>Schematics</span></div><button class="ghq-btn' + (hvOpen ? '' : ' ghost') + '" style="width:100%;margin:4px 0" onclick="GHQ.fsFan()"><i class="fa-solid fa-fan"></i> Staircase Fan ' + (hvOpen ? '▾' : '▸') + '</button>' + (hvOpen ? '<div id="hv-host"></div>' : '');
    var rsOn = fsDisc === 'Electrical';
    if (rsOn) h += '<div id="rs-host"></div><details style="margin-top:12px"><summary style="cursor:pointer;color:var(--gold-light);font-size:.8rem">Equipment list (individual SLDs)</summary>';
    h += '<div class="section-title"><span>' + esc(fsName(fsFloor)) + ' · ' + esc(fsDisc) + '</span><span style="font-size:.72rem;color:var(--cyan)">' + eq.length + ' equipment</span></div>';
    if (!eq.length) h += '<div class="ghq-note">No ' + esc(fsDisc) + ' equipment is added on ' + esc(fsName(fsFloor)) + ' yet.' + (fsAdmin() ? '' : ' Admin can add it.') + '</div>';
    else h += '<div style="display:flex;flex-direction:column;gap:6px;margin-top:6px">' + eq.map(function (e) {
      var as = fsAstOf(e.aid);
      return '<div onclick="GHQ.fsEqSld(\'' + esc(e.id) + '\')" style="cursor:pointer;display:flex;align-items:center;gap:10px;border:1.5px solid #34d399;background:rgba(52,211,153,.07);border-radius:8px;padding:10px 12px"><div style="flex:1;min-width:0"><div style="font-size:.86rem;font-weight:700;color:#e2e8f0;overflow-wrap:anywhere">' + esc(e.name) + '</div>' + (as ? '<div style="font-size:.7rem;color:var(--text-muted);overflow-wrap:anywhere">🔗 ' + esc((as.tag ? as.tag + ' · ' : '') + as.name) + '</div>' : '') + '</div><span style="color:#34d399;font-size:.8rem;white-space:nowrap">SLD ›</span></div>';
    }).join('') + '</div><div class="ghq-note" style="font-size:.66rem">Tap an equipment to open its SLD.</div>';
    if (fsAdmin()) h += '<button class="ghq-btn" style="margin-top:10px;width:100%" onclick="GHQ.fsAddForm()"><i class="fa-solid fa-plus"></i> Add equipment · ' + esc(fsName(fsFloor)) + ' · ' + esc(fsDisc) + '</button>';
    if (rsOn) h += '</details>';
    el.innerHTML = h;
    if (rsOn) rsMount('Electrical');
    if (fsDisc === 'HVAC' && hvOpen) hvMount();
  }
  /* ================= Riser drawings (Floor SLD): the whole-building riser, tap a panel for details / DB schedule =================
     The drawing itself is built into the app (compressed). Whatever Admin types on it (Sr. No., feeders, DB schedules) is saved to the Sheet ("Riser Data") and shared with everyone. */
  var RS_CSS = '#rs-wrap{position:relative;border:1.5px solid rgba(212,175,55,.5);border-radius:10px;overflow:hidden;background:#fff;margin-top:6px}#rs-wrap.rs-full{position:fixed;inset:0;z-index:9000;margin:0;border-radius:0;display:flex;flex-direction:column}' +
    '#rs-bar{background:#0b305e;color:#fff;padding:6px}#rs-bar .r{display:flex;gap:6px}#rs-bar input{font-size:16px;padding:6px;border:0;border-radius:6px;min-width:0;width:100%}#rs-bar button{font:700 13px system-ui,Roboto,Arial,sans-serif;border:0;border-radius:6px;padding:7px 10px;background:#f9c823;color:#111;flex:none}' +
    '#rs-fl{display:flex;gap:6px;padding-top:6px;overflow-x:auto}#rs-fl button{background:#fff;border:3px solid #fff;padding:6px 10px}#rs-fl button.on{border-color:#facc15;background:#fef9c3}' +
    '#rs-v{overflow:hidden;touch-action:none;background:#fff;position:relative;height:66vh}#rs-wrap.rs-full #rs-v{flex:1;height:auto}#rs-s{position:absolute;left:0;top:0;display:block;font-family:system-ui,Roboto,Arial,sans-serif}#rs-s .p{cursor:pointer}' +
    '#rs-s.f-normal .w:not(.normal):not(.base),#rs-s.f-normal .p:not(.normal),#rs-s.f-eldb .p:not(.eldb),#rs-s.f-ups .p:not(.ups),#rs-s.f-ldb .p:not(.ldb),#rs-s.f-pdb .p:not(.pdb){opacity:.07;pointer-events:none}#rs-s .p.hit rect{stroke:#facc15;stroke-width:6}' +
    '#rs-sd{position:fixed;inset:0;z-index:9500;background:rgba(15,23,42,.6);display:none;padding:6px}#rs-sd.on{display:flex}#rs-sd .in{background:#fff;color:#000;border-radius:10px;flex:1;display:flex;flex-direction:column;padding:8px;min-width:0}' +
    '.rs-sb{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding-bottom:8px}.rs-sb b{flex:1;color:#0b305e}.rs-sb input,.rs-sb select{width:90px;border:1px solid #64748b;font-size:14px;padding:5px;background:#fff;color:#000}.rs-sb button{padding:7px 12px;border:0;border-radius:6px;background:#f9c823;font-weight:700;color:#111}' +
    '.rs-sw{flex:1;overflow:auto}table.sc{width:1180px;table-layout:fixed;border-collapse:collapse;font-size:12px;background:#fff}.sc td,.sc th{border:1px solid #334155;padding:0;width:auto;color:#000;text-align:center;vertical-align:middle;height:22px;overflow-wrap:anywhere}' +
    '.sc .g{background:#9bbb59;font-weight:700}.sc .l{text-align:right;padding-right:4px}.sc th{padding:3px;background:#e5e7eb}.sc input,.sc textarea{width:100%;border:0;border-radius:0;background:transparent;font:inherit;color:#000;text-align:center;padding:2px;margin:0}.sc input:focus,.sc textarea:focus{background:#fef9c3;outline:2px solid #0b305e;outline-offset:-2px}' +
    '.sc .t input,.sc .t .v{text-align:left;padding-left:4px}.sc .R{background:#e06666}.sc .Y{background:#f1c232}.sc .B{background:#6fa8dc}.sc .gap td{height:12px}.sc .vt{writing-mode:vertical-rl;transform:rotate(180deg);resize:none;height:200px;width:36px;overflow:hidden;font-weight:700;white-space:pre-wrap;display:inline-block}' +
    '#rs-dt table{width:100%;border-collapse:collapse;font-size:13px}#rs-dt td{border-bottom:1px solid rgba(226,232,240,.2);padding:5px;vertical-align:top;overflow-wrap:anywhere}#rs-dt td:first-child{color:#94a3b8;width:30%}#rs-dt input{width:100%}#rs-dt .fr{display:grid;grid-template-columns:1fr 1fr auto;gap:4px;border-bottom:2px solid rgba(226,232,240,.25);padding:6px 0}#rs-dt .fr input[data-c="1"]{grid-column:1/-1;order:-1}';
  var RISER_GZ = {};   // { type: base64 gzip of {svg,P,LV,box} }
  RISER_GZ.Electrical = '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';
  var rsCache = {}, rsData = {}, rsDirty = {}, rsTimers = {}, rsT = null;
  function rsLs(t) { return 'ghq_riser_' + t; }
  function rsLoad(type) {
    if (rsCache[type]) return Promise.resolve(rsCache[type]);
    var g = RISER_GZ[type]; if (!g) return Promise.reject(new Error('No drawing for ' + type));
    if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('Please update Android System WebView (Play Store) to open the drawing'));
    var bin = atob(g), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).text().then(function (t) { rsCache[type] = JSON.parse(t); return rsCache[type]; });
  }
  function rsPull(type) {
    rsData[type] = rsData[type] || LS.get(rsLs(type), {});
    if (LOCAL || !session || !navigator.onLine) return Promise.resolve();
    return api('riser_get', { type: type }).then(function (r) {
      if (!r || !r.ok) return; var d = r.data || {}; Object.keys(rsDirty).forEach(function (k) { if (k.indexOf(type + '|') === 0) d[k.slice(type.length + 1)] = rsData[type][k.slice(type.length + 1)]; });
      rsData[type] = d; LS.set(rsLs(type), d);
    }).catch(function () {});
  }
  function rsGet(type, key) { var d = rsData[type] || (rsData[type] = LS.get(rsLs(type), {})); return d[key]; }
  function rsSet(type, key, val) {                       // Admin only; saved after a short pause
    var d = rsData[type] || (rsData[type] = LS.get(rsLs(type), {})); if (val) d[key] = val; else delete d[key]; LS.set(rsLs(type), d);
    var k = type + '|' + key; rsDirty[k] = 1; clearTimeout(rsTimers[k]);
    rsTimers[k] = setTimeout(function () { rsFlush(type, key); }, 900);
  }
  function rsFlush(type, key) {
    var k = type + '|' + key; if (!rsDirty[k]) return;
    if (LOCAL) { delete rsDirty[k]; return; }
    if (!navigator.onLine) { toast('Offline — will save when internet returns'); return; }
    api('riser_set', { type: type, key: key, val: rsGet(type, key) || '' }).then(function (r) { if (!r.ok) throw new Error(r.error || 'error'); delete rsDirty[k]; }).catch(function (e) { toast('Could not save: ' + (e && e.message || e)); });
  }
  window.addEventListener('online', function () { Object.keys(rsDirty).forEach(function (k) { var i = k.indexOf('|'); rsFlush(k.slice(0, i), k.slice(i + 1)); }); });
  function rsLevel(f) { return f === 'G' ? 'L00' : /^B\d/.test(f) ? 'B01' : 'L' + p2(+f); }
  function rsMount(type) {
    var host = $('rs-host'); if (!host) return;
    if (!$('rs-css')) { var st = document.createElement('style'); st.id = 'rs-css'; st.textContent = RS_CSS; document.head.appendChild(st); }
    host.innerHTML = '<div class="ghq-note">Loading the ' + esc(type) + ' riser drawing…</div>';
    Promise.all([rsLoad(type), rsPull(type)]).then(function (a) { if ($('rs-host') === host) rsBuild(host, type, a[0]); }).catch(function (e) { host.innerHTML = '<div class="ghq-note" style="color:#f87171">' + esc(e && e.message || e) + '</div>'; });
  }
  function rsBuild(host, type, D) {
    var P = D.P, LV = D.LV, X = D.box[0], Y = D.box[1], W = D.box[2], H = D.box[3], adm = fsAdmin();
    host.innerHTML = '<div id="rs-wrap"><div id="rs-bar"><div class="r"><input id="rs-q" type="search" placeholder="Search panel"><button id="rs-zi">+</button><button id="rs-zo">−</button><button id="rs-ft">Full</button><button id="rs-ex">⤢</button></div>' +
      '<div id="rs-fl"><button data-f="" class="on">All</button><button data-f="normal">Normal</button><button data-f="ldb" style="color:#1d4ed8">LDB</button><button data-f="pdb" style="color:#1d4ed8">PDB</button><button data-f="eldb" style="color:#db2777">ELDB</button><button data-f="ups" style="color:#15803d">UPSDB</button></div></div>' +
      '<div id="rs-v">' + D.svg.replace('<svg ', '<svg id="rs-s" ') + '</div></div><div class="ghq-note" style="margin-top:4px">Pinch / scroll to zoom, drag to move. Tap a panel for details; tap an LDB / PDB / ELDB / UPSDB box to open its schedule.' + (adm ? '' : ' (View only — Admin can edit.)') + '</div>';
    var v = $('rs-v'), s = $('rs-s'), G = Array.prototype.slice.call(s.querySelectorAll('.p')), z = 1, x = 0, y = 0, SR = {}, hits = [], cur = 0;
    var id = function (i) { return P[i].n + '@' + P[i].x + ',' + P[i].y; };
    var draw = function () { s.style.width = W * z + 'px'; s.style.height = H * z + 'px'; s.style.transform = 'translate(' + x + 'px,' + y + 'px)'; };
    function fit() { z = Math.min(v.clientWidth / W, v.clientHeight / H); x = (v.clientWidth - W * z) / 2; y = (v.clientHeight - H * z) / 2; draw(); }
    function zoom(f, cx, cy) { cx = cx == null ? v.clientWidth / 2 : cx; cy = cy == null ? v.clientHeight / 2 : cy; var n = Math.min(6, Math.max(.1, z * f)); x = cx - (cx - x) * n / z; y = cy - (cy - y) * n / z; z = n; draw(); }
    function go(px, py, n) { z = n; x = v.clientWidth / 2 - (px - X) * z; y = v.clientHeight / 2 - (py - Y) * z; draw(); }
    function left(py) { z = Math.max(v.clientWidth / 750, .55); x = 0; y = v.clientHeight / 2 - (py - Y) * z; draw(); }
    function floorLeft(f) { var lv = LV.filter(function (l) { return l[0] === rsLevel(f); })[0]; left(lv ? lv[1] : 600); }
    function paint() { var d = rsData[type] || {}; G.forEach(function (g, i) { var t = g.querySelector('.sr'), k = 'sr:' + id(i); if (t) t.textContent = d[k] ? 'Sr: ' + d[k] : ''; }); }
    rsT = { floorLeft: floorLeft, fit: fit };
    var isDb = function (n) { return /^(ELDB|UPSDB|LDB|PDB)-/.test(n); };
    /* ---- panel details ---- */
    function show(i) {
      if (isDb(P[i].n)) return sched(i);
      var p = P[i], key = 'sr:' + id(i), rows = [['Location', p.room], ['Fed from', p.frm], ['Feeds', p.feeds], ['Rating', /ATS/.test(p.n) ? '630A ATS; tap-off box 630A' : '']].filter(function (r) { return r[1]; });
      modal('<div id="rs-dt"><h3 class="ghq-h3">' + esc(p.n) + '</h3><table><tr><td>Sr. No.</td><td>' + (adm ? '<input id="rs-sr" class="ghq-input" placeholder="Enter here" autocomplete="off">' : '<b>' + esc(rsGet(type, key) || '—') + '</b>') + '</td></tr>' + rows.map(function (r) { return '<tr><td>' + r[0] + '</td><td><b>' + esc(r[1]) + '</b></td></tr>'; }).join('') + '</table><div id="rs-fd"></div><button class="ghq-btn ghost" style="width:100%;margin-top:10px" onclick="GHQ.closeModal()">Close</button></div>');
      if (adm) { var e = $('rs-sr'); e.value = rsGet(type, key) || ''; e.oninput = function () { rsSet(type, key, e.value.trim()); paint(); }; }
      feeders(i);
    }
    var DEF = ['Busduct Zone M (Working) 4000A', 'Busduct Zone M (Standby) 4000A', 'Busduct Zone Q (Working) 4000A', 'Busduct Zone Q (Standby) 4000A', 'MAIN COMMON AREA PANEL(OF)', 'MAIN EMERGENCY PANEL-OFFICE', 'APFC PANEL-1 (OF)', 'APFC PANEL-2(OF)', 'APFC PANEL-3(OF)'].map(function (n) { return ['', n, '']; });
    var EX = { '80kVA INVERTER (EMG LIGHTING)(OF)': 'SDB EMG. LIGHTING PANEL(OF)', '80kVA UPS(IBMS & SECURITY)(OF)': 'SDB UPS PANEL-SEC & IBMS(OF)' };
    function feeders(i) {
      var p = P[i], mltp = p.n === 'MLTP OFFICE', K = 'fd:' + (mltp ? 'MLTP' : id(i)), F = null, raw = rsGet(type, K);
      try { F = raw ? JSON.parse(raw) : null; } catch (e) { F = null; }
      F = F || (mltp ? DEF.map(function (r) { return r.slice(); }) : (p.feeds || EX[p.n] || '').split(', ').filter(Boolean).map(function (n) { return ['', n, '']; }));
      var box = $('rs-fd'); if (!box) return; var save = function () { rsSet(type, K, JSON.stringify(F)); };
      if (!adm && !F.length) return;
      var list = function () {
        box.innerHTML = '<h3 class="ghq-h3" style="margin-top:12px">Feeders</h3>' + F.map(function (r, n) { return '<div class="fr">' + ['Feeder No.', 'Feeder Name', 'Rating'].map(function (h, j) { return '<input class="ghq-input" data-r="' + n + '" data-c="' + j + '" placeholder="' + h + '"' + (adm ? '' : ' readonly') + '>'; }).join('') + (adm ? '<button type="button" class="ghq-btn ghost" data-del="' + n + '">✕</button>' : '<span></span>') + '</div>'; }).join('') + (adm ? '<button type="button" class="ghq-btn ghost" data-add="1" style="margin-top:6px">+ Feeder</button>' : '');
        Array.prototype.forEach.call(box.querySelectorAll('input'), function (e) { e.value = F[e.dataset.r][e.dataset.c]; });
      };
      box.oninput = function (e) { if (!adm || e.target.dataset.r == null) return; F[e.target.dataset.r][e.target.dataset.c] = e.target.value; save(); };
      box.onclick = function (e) { var t = e.target.dataset; if (!adm) return; if (t.del != null && t.del !== '') { F.splice(+t.del, 1); save(); list(); } if (t.add) { F.push(['', '', '']); save(); list(); } };
      list();
    }
    /* ---- DB schedule ---- */
    var S = {}, SP = null, SK = '', sd = $('rs-sd');
    if (!sd) { sd = document.createElement('div'); sd.id = 'rs-sd'; document.body.appendChild(sd); }
    var ways = function () { return +S.ways || 12; };
    var val = function (k) { var a = S[k]; return a != null ? a : ({ name: SP.n, loc: SP.room, from: SP.frm }[k] || ''); };
    var calc = function () { var t = ['R', 'Y', 'B'].map(function (c) { var n = 0; 'RYB'.split('').forEach(function (g) { for (var i = 1; i <= ways(); i++) n += parseFloat(S[g + i + '_' + c]) || 0; }); return n; }); return { t: t, kw: t[0] + t[1] + t[2] }; };
    function table() {
      var n = ways(), c0 = calc(), t = c0.t, kw = c0.kw;
      var ro = adm ? '' : ' readonly';
      var f = function (k, x) { return '<input data-k="' + k + '" autocomplete="off" aria-label="' + k + '" ' + (x || '') + ro + '>'; };
      var vt = function (k) { return '<textarea class="vt" data-k="' + k + '" aria-label="' + k + '" rows="1"' + ro + '></textarea>'; };
      var head = function (a, ak, b, bk, c) { return '<tr class="g"><td colspan="2" class="l">' + a + ' :</td><td colspan="4" class="t">' + f(ak) + '</td><td class="l">' + b + ' :</td>' + (c ? '<td id="rs-kw">' + (kw ? (kw / 1000).toFixed(3) : '') + '</td><td class="l">D.L (KW)</td><td>' + f('dl', 'inputmode="decimal"') + '</td><td colspan="2"></td>' : '<td colspan="5" class="t">' + f(bk) + '</td>') + '</tr>'; };
      var h = '<table class="sc"><colgroup>' + [48, 48, 54, 52, 140, 210, 170, 66, 46, 62, 62, 62].map(function (w) { return '<col style="width:' + (w / 10.2).toFixed(2) + '%">'; }).join('') + '</colgroup>' +
        head('DB Name', 'name', 'I/C. Supply From', 'from') + head('Type', 'type', 'I/C Cable Size', 'cable') + head('Location', 'loc', 'Connected Load (KW)', '', 1) +
        '<tr><th rowspan="2">I/C</th><th rowspan="2">Sub I/C</th><th rowspan="2">Rating</th><th rowspan="2">Ckt. No.</th><th rowspan="2">Wire Size</th><th rowspan="2">Description</th><th rowspan="2">Location</th><th rowspan="2">Switch / MCB</th><th rowspan="2">Qty.</th><th colspan="3">Load</th></tr><tr><th>R- Phase</th><th>Y- Phase</th><th>B- Phase</th></tr>';
      'RYB'.split('').forEach(function (g, gi) {
        if (gi) h += '<tr class="gap">' + '<td></td>'.repeat(11) + '</tr>';
        for (var i = 1; i <= n; i++) {
          var k = g + i; h += '<tr>';
          if (!gi && i === 1) h += '<td rowspan="' + (3 * n + 2) + '">' + vt('ic') + '</td>';
          if (i === 1) h += '<td rowspan="' + n + '" class="' + g + '">' + vt('sub' + g) + '</td>';
          h += '<td>' + f(k + '_a') + '</td><td><b>' + k + '</b></td>' + ['w', 'd', 'l', 's', 'q', 'R', 'Y', 'B'].map(function (c) { return '<td' + (c === 'w' || c === 'd' ? ' class="t"' : '') + '>' + f(k + '_' + c, 'qRYB'.indexOf(c) >= 0 ? 'inputmode="decimal"' : '') + '</td>'; }).join('') + '</tr>';
        }
      });
      return h + '<tr class="g"><td colspan="9" class="l">Total Load</td>' + t.map(function (q, i) { return '<td id="rs-t' + i + '">' + (q ? +q.toFixed(2) : '') + '</td>'; }).join('') + '</tr></table>';
    }
    function sRender() { var w = sd.querySelector('.rs-sw'); w.innerHTML = table(); Array.prototype.forEach.call(w.querySelectorAll('[data-k]'), function (e) { e.value = val(e.dataset.k); }); }
    function sched(i) {
      SP = P[i]; SK = 'sc:' + id(i); var raw = rsGet(type, SK); try { S = raw ? JSON.parse(raw) : {}; } catch (e) { S = {}; }
      sd.innerHTML = '<div class="in"><div class="rs-sb"><b>' + esc(SP.n) + '</b><label>Sr. No. <input id="rs-ssr" autocomplete="off"' + (adm ? '' : ' readonly') + '></label><label>Ways <select id="rs-sw"' + (adm ? '' : ' disabled') + '>' + [4, 6, 8, 10, 12, 14, 16, 18].map(function (n) { return '<option' + (n === ways() ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select></label><button type="button" id="rs-sx">Close</button></div><div class="rs-sw"></div></div>';
      sRender(); sd.classList.add('on');
      var r = $('rs-ssr'); r.value = rsGet(type, 'sr:' + id(i)) || '';
      if (adm) { r.oninput = function () { rsSet(type, 'sr:' + id(i), r.value.trim()); paint(); }; $('rs-sw').onchange = function (e) { S.ways = e.target.value; rsSet(type, SK, JSON.stringify(S)); sRender(); }; }
      $('rs-sx').onclick = function () { sd.classList.remove('on'); sd.innerHTML = ''; };
    }
    sd.oninput = function (e) {
      var k = e.target.dataset && e.target.dataset.k; if (!k || !adm) return; S[k] = e.target.value; rsSet(type, SK, JSON.stringify(S));
      var c = calc(); c.t.forEach(function (q, i) { var n = $('rs-t' + i); if (n) n.textContent = q ? +q.toFixed(2) : ''; }); var kw = $('rs-kw'); if (kw) kw.textContent = c.kw ? (c.kw / 1000).toFixed(3) : '';
    };
    sd.onkeydown = function (e) {
      var k = e.target.dataset && e.target.dataset.k, m = k && k.match(/^([RYB])(\d+)_(\w)$/); if (e.key !== 'Enter' || !m) return; e.preventDefault();
      var g = 'RYB'.indexOf(m[1]), n = +m[2] + 1; if (n > ways()) { n = 1; g++; } if (g < 3) { var nx = sd.querySelector('[data-k="' + 'RYB'[g] + n + '_' + m[3] + '"]'); if (nx) nx.focus(); }
    };
    /* ---- toolbar, search, pan / zoom ---- */
    $('rs-fl').onclick = function (e) { var b = e.target.closest('button'); if (!b) return; s.setAttribute('class', b.dataset.f ? 'f-' + b.dataset.f : ''); Array.prototype.forEach.call($('rs-fl').children, function (c) { c.classList.toggle('on', c === b); }); };
    var norm = function (t) { return t.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); };
    function find() {
      G.forEach(function (g) { g.classList.remove('hit'); }); var w = norm($('rs-q').value).split(' ').filter(Boolean);
      hits = w.length ? P.map(function (p, i) { return i; }).filter(function (i) { return w.every(function (k) { return norm(P[i].n).indexOf(k) >= 0; }); }) : [];
      hits.sort(function (a, b) { return (norm(P[b].n) === w.join(' ')) - (norm(P[a].n) === w.join(' ')); }); hits.forEach(function (i) { G[i].classList.add('hit'); }); cur = 0; if (hits[0] != null) go(P[hits[0]].x, P[hits[0]].y, 1.6);
    }
    $('rs-q').oninput = find; $('rs-q').onkeydown = function (e) { if (e.key === 'Enter' && hits.length) { cur = (cur + 1) % hits.length; go(P[hits[cur]].x, P[hits[cur]].y, 1.6); } };
    $('rs-zi').onclick = function () { zoom(1.4); }; $('rs-zo').onclick = function () { zoom(1 / 1.4); }; $('rs-ft').onclick = fit;
    $('rs-ex').onclick = function () { var w = $('rs-wrap'); w.classList.toggle('rs-full'); $('rs-ex').textContent = w.classList.contains('rs-full') ? '✕' : '⤢'; setTimeout(function () { var f = fsFloor; floorLeft(f); }, 50); };
    var T = {}, d = 0, moved = 0;
    v.onpointerdown = function (e) { v.setPointerCapture(e.pointerId); if (!Object.keys(T).length) moved = 0; T[e.pointerId] = [e.clientX, e.clientY]; d = 0; };
    v.onpointermove = function (e) {
      var o = T[e.pointerId]; if (!o) return; T[e.pointerId] = [e.clientX, e.clientY]; moved += Math.abs(e.clientX - o[0]) + Math.abs(e.clientY - o[1]);
      var ks = Object.keys(T);
      if (ks.length === 1) { x += e.clientX - o[0]; y += e.clientY - o[1]; draw(); }
      else { moved = 99; var a = T[ks[0]], b = T[ks[1]], n = Math.hypot(a[0] - b[0], a[1] - b[1]), r = v.getBoundingClientRect(); if (d) zoom(n / d, (a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top); d = n; }
    };
    v.onpointerup = function (e) { delete T[e.pointerId]; d = 0; if (moved < 10 && !Object.keys(T).length) { var el = document.elementFromPoint(e.clientX, e.clientY), g = el && el.closest && el.closest('.p'); if (g) setTimeout(function () { show(+g.dataset.i); }, 0); } };
    v.onpointercancel = function (e) { delete T[e.pointerId]; d = 0; };
    v.onwheel = function (e) { e.preventDefault(); var r = v.getBoundingClientRect(); zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left, e.clientY - r.top); };
    paint(); floorLeft(fsFloor);
  }
  /* ================= HVAC · Staircase Fan schematic (Floor SLD → HVAC). Drawing is generated in the app; details typed on a fan are saved to the Sheet ("Riser Data") ================= */
  var HV_S = (function () {
    var range = function (a, b, v) { var o = {}; for (var f = a; f <= b; f++) o[f] = v; return o; }, A = ['700x750', 11000], B = ['600x700', 7500], C = ['500x350', 1225];
    var S = [
      { st: 33, tag: 'SPF-L11OF-SL2', cfm: 11000, fl: 11, top: 14, shaft: 'MEP-ZL-26', duct: '800x750', riser: '800x750', lo: 1, hi: 18, g: Object.assign(range(2, 17, A), { 3: C, 4: C }) },
      { st: 22, tag: 'SPF-L11OF-SL1', cfm: 7500, fl: 11, top: 13, shaft: 'M-ZL-225', duct: '700x600', riser: '700x600', lo: 5, hi: 18, g: range(5, 16, B) },
      { st: 29, tag: 'SPF-L11OF-SL3', cfm: 11000, fl: 11, top: 14, shaft: 'M-ZM-240', duct: '800x750', riser: '800x750', lo: 0, hi: 18, g: Object.assign(range(0, 17, A), { 3: C, 4: C }) },
      { st: 28, tag: 'SPF-L11OF-SL5', cfm: 11000, fl: 11, top: 11, shaft: 'M-ZQ-254', duct: '800x750', riser: '800x750', lo: 0, hi: 15, g: Object.assign(range(5, 14, A), { 4: ['500x450', 1550], 3: ['500x450', 1600], 2: ['500x300', 1030], 1: ['700x750', 1290], 0: ['500x450', 1670] }) },
      { st: 34, tag: 'SPF-L11OF-SL4', cfm: 11000, fl: 11, top: 11, shaft: 'M-ZQ-249', duct: '800x750', riser: '', lo: 3, hi: 15, g: range(3, 14, A) },
      { st: 42, tag: 'SPF-L11OF-SL6', cfm: 11000, fl: 11, top: 11, shaft: 'M-ZN-267', duct: '1000x550', riser: '', lo: 4, hi: 15, g: range(4, 14, A) }];
    S.forEach(function (s) { s.hi = s.top + 1; for (var f in s.g) if (+f > s.top) delete s.g[f]; });
    return S;
  })();
  var HV_EXTRA = ['Fan make', 'Model', 'Fan serial no.', 'Static pressure (Pa / mm WG)', 'Fan RPM', 'Motor make', 'Motor kW / HP', 'Voltage / Phase', 'Full load current (A)', 'Running current (A)', 'Starter / Panel name', 'Power fed from', 'Cable size', 'Vibration isolator', 'Installation date', 'Last PPM date', 'Next PPM date', 'Status (Working / Not working)'];
  var hvOpen = false;
  function hvOrd(n) { return n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'); }
  function hvFname(f) { return f === 0 ? 'Ground' : hvOrd(f); }
  function hvSvgMarkup() {
    var S = HV_S, RH = 92, CW = 430, L = 80, TOP = 50, y = function (f) { return TOP + (15 - f) * RH; }, W = L + CW * S.length, H = y(0) + 50;
    var T = function (x, yy, t, x2) { return '<text x="' + x + '" y="' + yy + '" ' + (x2 || '') + '>' + esc(t) + '</text>'; };
    var ln = function (d, c, w, e) { return '<path d="' + d + '" fill="none" stroke="' + (c || '#111') + '" stroke-width="' + (w || 1.5) + '" ' + (e || '') + '/>'; };
    var o = '<svg id="hv-svg" viewBox="0 0 ' + W + ' ' + H + '" font-size="11" fill="#0f172a">';
    for (var f = 0; f <= 15; f++) o += ln('M6 ' + y(f) + 'H' + W, '#cbd5e1', 1) + T(8, y(f) - 6, hvFname(f) + ' Fl.', 'font-size="12" fill="#475569"');
    S.forEach(function (s, i) {
      var x = L + i * CW, w = x + 105, r = x + 135, fy = y(s.fl) - 24;
      o += T(x + 150, 28, 'STAIRCASE-' + s.st, 'font-size="17" font-weight="700" text-anchor="middle"') + '<rect x="' + w + '" y="' + y(s.hi) + '" width="55" height="' + (y(s.lo) - y(s.hi)) + '" fill="#f1f5f9" stroke="#64748b"/>' + T(w + 27, y(s.lo) + 16, s.shaft, 'text-anchor="middle" font-weight="700"');
      var fs = Object.keys(s.g).map(Number), hiG = Math.max.apply(null, fs), loG = Math.min.apply(null, fs), gy = function (ff) { return y(ff) - 55; };
      o += ln('M' + r + ' ' + Math.min(gy(hiG), fy - 14) + 'V' + gy(loG), '#1d4ed8', 2.5);
      fs.forEach(function (ff) { var g = s.g[ff], Y = gy(ff); o += ln('M' + w + ' ' + Y + 'H' + r, '#1d4ed8') + '<rect x="' + (w - 4) + '" y="' + (Y - 14) + '" width="8" height="28" fill="#111"/>' + T(w - 10, Y - 8, g[0] + ' ⇐', 'text-anchor="end"') + T(w - 10, Y + 4, 'PRESS. GRILLE', 'text-anchor="end"') + T(w - 10, Y + 16, g[1] + ' CFM', 'text-anchor="end"'); });
      if (s.riser) o += T(r + 13, gy(loG) - 40, s.riser + ' riser', 'transform="rotate(-90 ' + (r + 13) + ' ' + (gy(loG) - 40) + ')" fill="#1d4ed8"');
      o += '<g class="fan" data-i="' + i + '" style="cursor:pointer"><rect class="hb" x="' + (x + 170) + '" y="' + (fy - 60) + '" width="235" height="80" rx="6" fill="#fef9c3" stroke="#ca8a04" stroke-width="1.5"/>' +
        T(x + 178, fy - 45, 'AXIAL FAN – ' + hvOrd(s.fl) + ' FLOOR', 'font-weight="700"') + T(x + 178, fy - 32, s.tag, 'font-size="13" font-weight="700" fill="#0b305e"') + T(x + 178, fy - 19, s.cfm + ' CFM · ' + s.duct + ' FA duct') +
        ln('M' + r + ' ' + fy + 'H' + (x + 330), '#111', 2) + ln('M' + (x + 200) + ' ' + fy + 'V' + (fy - 8) + 'm-7 0h14v-5h-14z') + T(x + 210, fy - 6, '⇧ relief', 'font-size="9"') +
        '<rect x="' + (x + 276) + '" y="' + (fy - 11) + '" width="6" height="22" fill="#fff" stroke="#111"/><circle cx="' + (x + 346) + '" cy="' + fy + '" r="16" fill="#fff" stroke="#111" stroke-width="2"/>' +
        [0, 120, 240].map(function (a) { return '<path d="M' + (x + 346) + ' ' + fy + 'q10 -5 6 -13q-8 2 -6 13" fill="#0b305e" transform="rotate(' + a + ' ' + (x + 346) + ' ' + fy + ')"/>'; }).join('') +
        ln('M' + (x + 362) + ' ' + fy + 'l24 -14q12 14 0 28z') + T(x + 240, fy + 4, '⇦', 'font-size="15"') + '</g>';
    });
    return { svg: o + '</svg>', W: W, H: H, L: L, CW: CW, y: y };
  }
  function hvMount() {
    var host = $('hv-host'); if (!host) return;
    if (!$('rs-css')) { var st = document.createElement('style'); st.id = 'rs-css'; st.textContent = RS_CSS; document.head.appendChild(st); }
    rsPull('HVAC').then(function () { if ($('hv-host') === host) hvBuild(host); });
  }
  function hvBuild(host) {
    var M = hvSvgMarkup(), S = HV_S, adm = fsAdmin(), z = 1;
    host.innerHTML = '<div id="rs-wrap"><div id="rs-bar"><div id="rs-fl" style="padding:0 0 6px">' + S.map(function (s, i) { return '<button data-go="' + i + '">ST-' + s.st + '</button>'; }).join('') + '</div><div class="r"><button id="hv-zi">＋</button><button id="hv-zo">－</button><button id="hv-ft">Fit</button></div></div><div id="hv-v" style="overflow:auto;background:#fff;height:62vh;-webkit-overflow-scrolling:touch">' + M.svg + '</div></div><div class="ghq-note" style="margin-top:4px">Tap a fan box to see its details' + (adm ? ' and fill in the fan data.' : '. (View only — Admin can fill the data.)') + ' Six staircases · lobby pressurization · floors 0–15.</div>';
    var v = $('hv-v'), svg = $('hv-svg');
    function zoom(n) { var cx = (v.scrollLeft + v.clientWidth / 2) / z, cy = (v.scrollTop + v.clientHeight / 2) / z; z = Math.min(2.5, Math.max(.2, n)); svg.style.width = M.W * z + 'px'; svg.style.height = M.H * z + 'px'; v.scrollLeft = cx * z - v.clientWidth / 2; v.scrollTop = cy * z - v.clientHeight / 2; }
    function goto(i) { v.scrollTo((M.L + i * M.CW) * z - 10, M.y(S[i].fl) * z - v.clientHeight / 2); }
    $('hv-zi').onclick = function () { zoom(z * 1.25); }; $('hv-zo').onclick = function () { zoom(z / 1.25); }; $('hv-ft').onclick = function () { zoom(Math.min(v.clientWidth / M.W, v.clientHeight / M.H)); v.scrollTo(0, 0); };
    $('rs-fl').onclick = function (e) { var b = e.target.closest('button'); if (b) goto(+b.dataset.go); };
    svg.onclick = function (e) { var g = e.target.closest('.fan'); if (g) hvFan(+g.dataset.i); };
    zoom(window.innerWidth < 700 ? .75 : 1); goto(0);
  }
  function hvFan(i) {
    var s = HV_S[i], adm = fsAdmin(), key = 'fan:' + s.tag, m = null;
    try { m = JSON.parse(rsGet('HVAC', key) || 'null'); } catch (e) { m = null; } m = m || { v: {}, x: [], r: '' }; m.v = m.v || {}; m.x = m.x || [];
    var save = function () { rsSet('HVAC', key, JSON.stringify(m)); };
    var fl = Object.keys(s.g).map(Number), dw = { 'Fan tag': s.tag, 'Staircase': 'ST-' + s.st, 'Fan location (floor)': hvOrd(s.fl) + ' Floor', 'Type': 'Axial flow fan – lobby pressurization', 'Air quantity': s.cfm + ' CFM', 'FA duct size': s.duct, 'Riser duct size': s.riser || '', 'Shaft no.': s.shaft, 'Staircase up to': hvOrd(s.top) + ' Floor', 'Floors served': hvFname(Math.min.apply(null, fl)) + ' to ' + hvFname(Math.max.apply(null, fl)), 'No. of grilles': fl.length };
    var ro = adm ? '' : ' readonly', row = function (k) { return '<div class="fr" style="grid-template-columns:40% 1fr"><label style="color:#94a3b8;font-size:.8rem">' + esc(k) + '</label><input class="ghq-input" data-k="' + esc(k) + '"' + ro + '></div>'; };
    modal('<div id="rs-dt"><h3 class="ghq-h3">' + esc(s.tag) + ' · ST-' + s.st + '</h3><div class="sub-section-header">Drawing details</div>' + Object.keys(dw).map(row).join('') + '<div class="sub-section-header" style="margin-top:10px">Additional details' + (adm ? ' (fill in)' : '') + '</div>' + HV_EXTRA.map(row).join('') + '<div id="hv-x"></div>' + (adm ? '<button type="button" class="ghq-btn ghost" id="hv-add" style="margin-top:8px">+ Add field</button>' : '') +
      '<div class="sub-section-header" style="margin-top:10px">Remarks</div><textarea id="hv-rm" class="ghq-input" rows="3"' + ro + '></textarea><button class="ghq-btn ghost" style="width:100%;margin-top:10px" onclick="GHQ.closeModal()">Close</button></div>');
    Array.prototype.forEach.call(document.querySelectorAll('#rs-dt input[data-k]'), function (e) { var k = e.dataset.k; e.value = m.v[k] != null ? m.v[k] : (dw[k] != null ? dw[k] : ''); if (adm) e.oninput = function () { m.v[k] = e.value; save(); }; });
    var rm = $('hv-rm'); rm.value = m.r || ''; if (adm) rm.oninput = function () { m.r = rm.value; save(); };
    var extra = function () {
      var bx = $('hv-x'); bx.innerHTML = m.x.map(function () { return '<div class="fr"><input class="ghq-input" placeholder="Field name"' + ro + '><input class="ghq-input" placeholder="Value"' + ro + '>' + (adm ? '<button type="button" class="ghq-btn ghost">✕</button>' : '<span></span>') + '</div>'; }).join('');
      Array.prototype.forEach.call(bx.children, function (el, n) { var a = el.children[0], b = el.children[1], c = el.children[2]; a.value = m.x[n][0]; b.value = m.x[n][1]; if (!adm) return; a.oninput = function () { m.x[n][0] = a.value; save(); }; b.oninput = function () { m.x[n][1] = b.value; save(); }; c.onclick = function () { m.x.splice(n, 1); save(); extra(); }; });
    };
    extra(); if (adm) $('hv-add').onclick = function () { m.x.push(['', '']); save(); extra(); };
  }
  function fsFanToggle() { hvOpen = !hvOpen; renderFs(); }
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
    hoToggle: hoToggle, hoSetTab: hoSetTab, fsFan: fsFanToggle, hoPdf: hoPdf, hoZip: hoZip, hoForm: hoForm, hoSave: hoSave, hoView: hoView, hoAck: hoAck,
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
