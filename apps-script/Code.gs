/**
 * Умная аптечка: сервер (Google Apps Script, привязан к Google Таблице на Диске владельца).
 * Развёртывание: веб-приложение, «Запуск от имени: я», «Доступ: все».
 * Пускает только тех, кто вошёл через Google и чей email есть на листе «Семья» (владелец пускается всегда).
 */
var CLIENT_ID = '40855097002-9cjvld1k8m0pr392tv7t2of63f6n4ehi.apps.googleusercontent.com';
var SHEET_ID = '1--NHflJEWBaENLxHKB_-icSxKYrmjPXrAP2tJQGBlFs';
var SHEET = 'Лекарства', LOG = 'История', FAMILY = 'Семья';
var COLS = ['ID', 'Название', 'Категория', 'Назначение', 'Остаток', 'Рецепт', 'Годен до', 'Примечания', 'Изменил', 'Изменено', 'Детям'];
var HEAD = {};
HEAD[SHEET] = COLS;
HEAD[LOG] = ['Когда', 'Кто', 'Действие', 'Лекарство', 'Подробности'];
HEAD[FAMILY] = ['Email', 'Добавил', 'Когда'];

function doGet() {
  return json_({ok: true, app: 'apteka'});
}

function doPost(e) {
  var out;
  try {
    var req = JSON.parse(e.postData.contents);
    var user = auth_(req.token);
    out = {ok: true, data: route_(user, req.action, req.payload || {})};
  } catch (err) {
    out = {ok: false, error: String(err && err.message || err)};
  }
  return json_(out);
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- вход ---------- */
function owner_() {
  return String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
}

function auth_(token) {
  if (!token) throw new Error('AUTH');
  var cache = CacheService.getScriptCache();
  var key = 't' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  var email = cache.get(key);
  if (!email) {
    var r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token), {muteHttpExceptions: true});
    if (r.getResponseCode() !== 200) throw new Error('AUTH');
    var info = JSON.parse(r.getContentText());
    if (info.aud !== CLIENT_ID) throw new Error('AUTH');
    if (!info.email || String(info.email_verified) !== 'true') throw new Error('AUTH');
    var left = Number(info.exp) - Math.floor(Date.now() / 1000);
    if (!(left > 0)) throw new Error('AUTH');
    email = String(info.email).toLowerCase();
    cache.put(key, email, Math.max(1, Math.min(3000, left)));
  }
  if (email !== owner_() && members_().indexOf(email) < 0) throw new Error('NOACCESS:' + email);
  return email;
}

function members_() {
  var v = sheet_(FAMILY).getDataRange().getValues();
  v.shift();
  return v.map(function (r) { return String(r[0]).trim().toLowerCase(); }).filter(String);
}

/* ---------- таблица ---------- */
function ss_() {
  return SpreadsheetApp.openById(SHEET_ID);
}

function sheet_(name) {
  var ss = ss_();
  var s = ss.getSheetByName(name);
  if (!s) {
    s = ss.insertSheet(name);
    s.appendRow(HEAD[name]);
    s.setFrozenRows(1);
    s.getRange(1, 1, 1, HEAD[name].length).setFontWeight('bold');
  }
  if (name === SHEET && s.getRange(1, 11).getValue() !== 'Детям') {
    s.getRange(1, 11).setValue('Детям').setFontWeight('bold');
    var n = s.getLastRow() - 1;
    if (n > 0) {
      var v = s.getRange(2, 1, n, 8).getValues();
      s.getRange(2, 11, n, 1).setValues(v.map(function (r) {
        return [/дет/i.test(r[3] + ' ' + r[7]) ? 'Да' : 'Нет'];
      }));
    }
  }
  return s;
}

function fmt_(v, withTime) {
  if (v instanceof Date) {
    var tz = ss_().getSpreadsheetTimeZone();
    return Utilities.formatDate(v, tz, withTime ? "yyyy-MM-dd'T'HH:mm:ss" : 'yyyy-MM-dd');
  }
  return v === null || v === undefined ? '' : String(v);
}

function toObj_(r) {
  return {
    id: fmt_(r[0]), name: fmt_(r[1]), cat: fmt_(r[2]), purpose: fmt_(r[3]),
    stock: fmt_(r[4]) || 'Много', rx: fmt_(r[5]) || 'Нет', exp: fmt_(r[6]),
    notes: fmt_(r[7]), by: fmt_(r[8]), at: fmt_(r[9], true), kids: fmt_(r[10]) || 'Нет'
  };
}

function row_(it, user) {
  var stock = ['Много', 'Мало', 'Закончилось'].indexOf(it.stock) >= 0 ? it.stock : 'Много';
  return [it.id, clip_(it.name), clip_(it.cat), clip_(it.purpose), stock, it.rx === 'Да' ? 'Да' : 'Нет',
    /^\d{4}-\d{2}-\d{2}$/.test(it.exp || '') ? "'" + it.exp : '', clip_(it.notes), user, new Date(), it.kids === 'Да' ? 'Да' : 'Нет'];
}

function clip_(s) {
  s = String(s || '').trim().slice(0, 500);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function findRow_(s, id) {
  var last = s.getLastRow();
  if (last < 2) return 0;
  var ids = s.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return 0;
}

function log_(user, act, name, info) {
  sheet_(LOG).appendRow([new Date(), user, act, name, info || '']);
}

function newId_() {
  return 'm' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
}

/* ---------- действия ---------- */
function route_(user, action, p) {
  if (action === 'getAll') return all_(user);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var s = sheet_(SHEET), row;
    if (action === 'save') {
      var it = p.item || {};
      if (!String(it.name || '').trim()) throw new Error('Нужно название');
      row = it.id ? findRow_(s, it.id) : 0;
      if (!row) it.id = it.id && /^m[\w]+$/.test(it.id) ? it.id : newId_();
      var vals = row_(it, user);
      if (row) { s.getRange(row, 1, 1, COLS.length).setValues([vals]); log_(user, 'Изменено', it.name, it.stock); }
      else { s.appendRow(vals); log_(user, p.restored ? 'Возвращено' : 'Добавлено', it.name, it.stock); }
    } else if (action === 'setStock') {
      row = findRow_(s, p.id);
      if (row) {
        s.getRange(row, 5).setValue(p.stock);
        s.getRange(row, 9, 1, 2).setValues([[user, new Date()]]);
        log_(user, 'Остаток', s.getRange(row, 2).getValue(), p.stock);
      }
    } else if (action === 'remove') {
      row = findRow_(s, p.id);
      if (row) { var nm = s.getRange(row, 2).getValue(); s.deleteRow(row); log_(user, 'Удалено', nm, ''); }
    } else if (action === 'import') {
      var items = (p.items || []).filter(function (x) { return x && String(x.name || '').trim(); }).slice(0, 2000);
      if (p.mode === 'replace' && s.getLastRow() > 1) s.deleteRows(2, s.getLastRow() - 1);
      var v = s.getLastRow() > 1 ? s.getRange(2, 1, s.getLastRow() - 1, 2).getValues() : [];
      var byName = {};
      v.forEach(function (r, i) { byName[String(r[1]).trim().toLowerCase()] = i + 2; });
      var add = [];
      items.forEach(function (x) {
        var r = byName[String(x.name).trim().toLowerCase()];
        if (r) { x.id = s.getRange(r, 1).getValue(); s.getRange(r, 1, 1, COLS.length).setValues([row_(x, user)]); }
        else { x.id = newId_(); add.push(row_(x, user)); }
      });
      if (add.length) s.getRange(s.getLastRow() + 1, 1, add.length, COLS.length).setValues(add);
      log_(user, 'Импорт', items.length + ' шт.', p.mode === 'replace' ? 'с заменой' : 'добавление');
    } else if (action === 'addMember' || action === 'removeMember') {
      if (user !== owner_()) throw new Error('Только владелец может менять семью');
      var em = String(p.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new Error('Неверный email');
      var f = sheet_(FAMILY), fv = f.getDataRange().getValues();
      for (var i = fv.length - 1; i >= 1; i--) if (String(fv[i][0]).trim().toLowerCase() === em) f.deleteRow(i + 1);
      if (action === 'addMember') f.appendRow([em, user, new Date()]);
      log_(user, action === 'addMember' ? 'Доступ выдан' : 'Доступ снят', em, '');
    } else {
      throw new Error('Неизвестное действие');
    }
  } finally {
    lock.releaseLock();
  }
  return all_(user);
}

function all_(user) {
  var v = sheet_(SHEET).getDataRange().getValues();
  v.shift();
  var lv = sheet_(LOG).getDataRange().getValues();
  lv.shift();
  var log = lv.slice(-80).reverse().map(function (r) {
    return {at: fmt_(r[0], true), by: fmt_(r[1]), act: fmt_(r[2]), name: fmt_(r[3]), info: fmt_(r[4])};
  });
  var isOwner = user === owner_();
  return {
    user: user, owner: owner_(), isOwner: isOwner,
    members: isOwner ? members_() : [],
    items: v.filter(function (r) { return r[0] !== ''; }).map(toObj_),
    log: log
  };
}
