/**
 * Умная аптечка: сервер (отдельный проект Google Apps Script владельца).
 * Развёртывание: веб-приложение, «Запуск от имени: я», «Доступ: все».
 *
 * Где лежат данные:
 *  - основная база — в скрытом хранилище этого скрипта (Script Properties): её не видно на Google Диске;
 *  - резервные копии — JSON-файлы в папке «StarMed» на Диске владельца (раз в сутки при изменениях, хранятся 14 последних).
 *
 * Пускает только тех, кто вошёл через Google и чей email владелец добавил в семью (владелец пускается всегда).
 */
var CLIENT_ID = '40855097002-9cjvld1k8m0pr392tv7t2of63f6n4ehi.apps.googleusercontent.com';
var BACKUP_FOLDER = 'StarMed';
var OLD_FOLDERS = ['Умная аптечка'];  // прежние имена папки: найденная папка сама переименуется в StarMed
var BACKUP_PREFIX = 'apteka_backup_';
var BACKUP_KEEP = 14;
var BACKUP_EVERY_MS = 24 * 3600 * 1000;
var LOG_KEEP = 150;
var CHUNK = 2500;
var TZ = 'Asia/Almaty';

function doGet() {
  return json_({ok: true, app: 'apteka', v: 3});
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
  if (email !== owner_() && load_().members.indexOf(email) < 0) throw new Error('NOACCESS:' + email);
  return email;
}

/* ---------- скрытое хранилище ---------- */
function load_() {
  var p = PropertiesService.getScriptProperties();
  var n = Number(p.getProperty('n') || 0), s = '';
  for (var i = 0; i < n; i++) s += p.getProperty('d' + i) || '';
  var db = s ? JSON.parse(s) : {};
  db.items = db.items || [];
  db.log = db.log || [];
  db.members = db.members || [];
  return db;
}

function store_(db) {
  db.updatedAt = new Date().toISOString();
  var s = JSON.stringify(db), props = {}, n = Math.ceil(s.length / CHUNK);
  for (var i = 0; i < n; i++) props['d' + i] = s.slice(i * CHUNK, (i + 1) * CHUNK);
  var p = PropertiesService.getScriptProperties();
  var old = Number(p.getProperty('n') || 0);
  props.n = String(n);
  p.setProperties(props, false);
  for (var j = n; j < old; j++) p.deleteProperty('d' + j);
  maybeBackup_(db, false);
}

/* ---------- резервные копии на Диске ---------- */
function folder_() {
  var p = PropertiesService.getScriptProperties(), id = p.getProperty('folderId'), f = null;
  if (id) {
    try { f = DriveApp.getFolderById(id); if (f.isTrashed()) f = null; } catch (e) { f = null; }
  }
  if (!f) {
    var it = DriveApp.getFoldersByName(BACKUP_FOLDER);
    if (it.hasNext()) f = it.next();
  }
  for (var i = 0; !f && i < OLD_FOLDERS.length; i++) {
    var old = DriveApp.getFoldersByName(OLD_FOLDERS[i]);
    if (old.hasNext()) f = old.next();
  }
  if (!f) f = DriveApp.createFolder(BACKUP_FOLDER);
  if (f.getName() !== BACKUP_FOLDER) f.setName(BACKUP_FOLDER);
  p.setProperty('folderId', f.getId());
  return f;
}

function maybeBackup_(db, force) {
  var p = PropertiesService.getScriptProperties();
  var last = Number(p.getProperty('lastBackup') || 0);
  if (!force && Date.now() - last < BACKUP_EVERY_MS) return '';
  var tz = TZ;
  var name = BACKUP_PREFIX + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd_HH-mm') + '.json';
  var f = folder_();
  f.createFile(name, JSON.stringify({app: 'apteka', savedAt: new Date().toISOString(), items: db.items, members: db.members, log: db.log}, null, 1), 'application/json');
  p.setProperty('lastBackup', String(Date.now()));
  var files = [], fi = f.getFiles();
  while (fi.hasNext()) { var x = fi.next(); if (x.getName().indexOf(BACKUP_PREFIX) === 0) files.push(x); }
  files.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  files.slice(BACKUP_KEEP).forEach(function (x) { x.setTrashed(true); });
  return name;
}

/* ---------- данные ---------- */
function stamp_() {
  return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ss");
}

function clean_(it, user) {
  var t = function (s) { return String(s || '').trim().slice(0, 500); };
  return {
    id: it.id, name: t(it.name), cat: t(it.cat), purpose: t(it.purpose), notes: t(it.notes),
    stock: ['Много', 'Мало', 'Закончилось'].indexOf(it.stock) >= 0 ? it.stock : 'Много',
    rx: it.rx === 'Да' ? 'Да' : 'Нет', kids: it.kids === 'Да' ? 'Да' : 'Нет',
    exp: /^\d{4}-\d{2}-\d{2}$/.test(it.exp || '') ? it.exp : '',
    by: user, at: stamp_()
  };
}

function newId_() {
  return 'm' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
}

function log_(db, user, act, name, info) {
  db.log.unshift({at: stamp_(), by: user, act: act, name: String(name || ''), info: info || ''});
  db.log = db.log.slice(0, LOG_KEEP);
}

function route_(user, action, p) {
  if (action === 'getAll') return view_(user, load_());
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var db, isOwner = user === owner_();
  try {
    db = load_();
    var i, x;
    if (action === 'save') {
      var it = p.item || {};
      if (!String(it.name || '').trim()) throw new Error('Нужно название');
      i = -1;
      for (var k = 0; k < db.items.length; k++) if (db.items[k].id === it.id) i = k;
      if (i < 0) it.id = newId_();
      x = clean_(it, user);
      if (i >= 0) { db.items[i] = x; log_(db, user, 'Изменено', x.name, x.stock); }
      else { db.items.push(x); log_(db, user, p.restored ? 'Возвращено' : 'Добавлено', x.name, x.stock); }
    } else if (action === 'setStock') {
      db.items.forEach(function (y) {
        if (y.id === p.id) { y.stock = clean_({stock: p.stock}).stock; y.by = user; y.at = stamp_(); log_(db, user, 'Остаток', y.name, y.stock); }
      });
    } else if (action === 'remove') {
      db.items = db.items.filter(function (y) {
        if (y.id === p.id) { log_(db, user, 'Удалено', y.name, ''); return false; }
        return true;
      });
    } else if (action === 'import') {
      var items = (p.items || []).filter(function (y) { return y && String(y.name || '').trim(); }).slice(0, 2000);
      if (p.mode === 'replace') db.items = [];
      var byName = {};
      db.items.forEach(function (y, n) { byName[y.name.trim().toLowerCase()] = n; });
      items.forEach(function (y) {
        var n = byName[String(y.name).trim().toLowerCase()];
        if (n !== undefined) { y.id = db.items[n].id; db.items[n] = clean_(y, user); }
        else { y.id = newId_(); db.items.push(clean_(y, user)); byName[String(y.name).trim().toLowerCase()] = db.items.length - 1; }
      });
      log_(db, user, 'Импорт', items.length + ' шт.', p.mode === 'replace' ? 'с заменой' : 'добавление');
    } else if (action === 'addMember' || action === 'removeMember') {
      if (!isOwner) throw new Error('Только владелец может менять семью');
      var em = String(p.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new Error('Неверный email');
      db.members = db.members.filter(function (m) { return m !== em; });
      if (action === 'addMember') db.members.push(em);
      log_(db, user, action === 'addMember' ? 'Доступ выдан' : 'Доступ снят', em, '');
    } else if (action === 'backupNow') {
      if (!isOwner) throw new Error('Только владелец');
      var name = maybeBackup_(db, true);
      log_(db, user, 'Резервная копия', name, '');
    } else {
      throw new Error('Неизвестное действие');
    }
    store_(db);
  } finally {
    lock.releaseLock();
  }
  return view_(user, db);
}

function view_(user, db) {
  var isOwner = user === owner_();
  var last = Number(PropertiesService.getScriptProperties().getProperty('lastBackup') || 0);
  return {
    user: user, owner: owner_(), isOwner: isOwner,
    members: isOwner ? db.members : [],
    items: db.items, log: db.log,
    backupAt: isOwner && last ? Utilities.formatDate(new Date(last), TZ, "yyyy-MM-dd'T'HH:mm:ss") : ''
  };
}

/** Запустить один раз вручную из редактора: создаёт папку для копий и проверяет доступ. */
function setup() {
  var f = folder_();
  Logger.log('Папка для резервных копий: ' + f.getUrl());
  Logger.log('Лекарств в базе: ' + load_().items.length);
}
