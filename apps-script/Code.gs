/**
 * Умная аптечка: сервер (отдельный проект Google Apps Script владельца).
 * Развёртывание: веб-приложение, «Запуск от имени: я», «Доступ: все».
 *
 * Где лежат данные:
 *  - основная база — в скрытом хранилище этого скрипта (Script Properties): её не видно на Google Диске;
 *  - резервные копии — JSON-файлы в папке «StarMed / Аптечка (копии)» на Диске владельца (раз в сутки при изменениях, хранятся 14 последних);
 *  - анализы и медицинские документы — файлы в подпапках StarMed / Евгений, Марина, Даниил.
 *    Папка StarMed открыта членам семьи на редактирование (сервер делает это сам). Источник правды для анализов — сами папки:
 *    чей документ — по папке, дата и название — по имени файла «ГГГГ-ММ-ДД Название.pdf»,
 *    направление (spec), клиника, врач и заметка — JSON в описании файла (необязательно). Файлы, положенные в эти папки
 *    вручную или другим способом, тоже появятся в приложении.
 *
 * Пускает только тех, кто вошёл через Google и чей email владелец добавил в семью (владелец пускается всегда).
 */
var CLIENT_ID = '40855097002-9cjvld1k8m0pr392tv7t2of63f6n4ehi.apps.googleusercontent.com';
var BACKUP_FOLDER = 'StarMed';
var OLD_FOLDERS = ['Умная аптечка'];  // прежние имена папки: найденная папка сама переименуется в StarMed
var BACKUP_PREFIX = 'apteka_backup_';
var BACKUP_SUB = 'Аптечка (копии)';  // подпапка StarMed для копий базы аптечки
var BACKUP_KEEP = 14;
var BACKUP_EVERY_MS = 24 * 3600 * 1000;
var LOG_KEEP = 150;
var CHUNK = 2500;
var TZ = 'Asia/Almaty';
var PEOPLE = ['Евгений', 'Марина', 'Даниил'];  // подпапки для анализов
var DRAFT_PREFIX = '_скан ';                     // загруженный, но ещё не сохранённый скан (лежит в корне StarMed)
var DOCS_CACHE_SEC = 600;

function doGet() {
  return json_({ok: true, app: 'apteka', v: 10});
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

/** Подпапка для копий базы. Старые копии из корня StarMed переносятся в неё. */
function backupFolder_() {
  var root = folder_(), it = root.getFoldersByName(BACKUP_SUB);
  var sub = it.hasNext() ? it.next() : root.createFolder(BACKUP_SUB);
  var fi = root.getFiles();
  while (fi.hasNext()) { var x = fi.next(); if (x.getName().indexOf(BACKUP_PREFIX) === 0) x.moveTo(sub); }
  return sub;
}

function maybeBackup_(db, force) {
  var p = PropertiesService.getScriptProperties();
  var last = Number(p.getProperty('lastBackup') || 0);
  if (!force && Date.now() - last < BACKUP_EVERY_MS) return '';
  var tz = TZ;
  var name = BACKUP_PREFIX + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd_HH-mm') + '.json';
  var f = backupFolder_();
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
  if (/^doc/.test(action)) return docsRoute_(user, action, p);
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
    items: db.items, log: db.log, docs: docs_(false),
    backupAt: isOwner && last ? Utilities.formatDate(new Date(last), TZ, "yyyy-MM-dd'T'HH:mm:ss") : ''
  };
}

/** Запустить один раз вручную из редактора: создаёт папку для копий и проверяет доступ. */
function setup() {
  var f = folder_();
  PEOPLE.forEach(personFolder_);
  backupFolder_();
  shareFolder_(true);
  Logger.log('Папка StarMed: ' + f.getUrl());
  Logger.log('Доступ на редактирование: ' + f.getEditors().map(function (u) { return u.getEmail(); }).join(', '));
  Logger.log('Документов в папках: ' + docs_(true).length);
  Logger.log('Распознавание текста: ' + (ocrSelfTest_() ? 'работает' : 'НЕ работает'));
  Logger.log('Лекарств в базе: ' + load_().items.length);
}

/* ---------- анализы и документы ---------- */
function personFolder_(name) {
  if (PEOPLE.indexOf(name) < 0) throw new Error('Неизвестный человек');
  var root = folder_(), it = root.getFoldersByName(name);
  return it.hasNext() ? it.next() : root.createFolder(name);
}

/** Открывает членам семьи папку StarMed на редактирование (один раз на каждый email). */
function shareFolder_(force) {
  var p = PropertiesService.getScriptProperties(), done = (p.getProperty('sharedTo') || '').split(',');
  var todo = load_().members.filter(function (m) { return force || done.indexOf(m) < 0; });
  if (!todo.length) return;
  var f = folder_(), have = f.getEditors().map(function (u) { return String(u.getEmail()).toLowerCase(); });
  todo.forEach(function (m) { if (have.indexOf(m) < 0) f.addEditor(m); if (done.indexOf(m) < 0) done.push(m); });
  p.setProperty('sharedTo', done.filter(String).join(','));
}

function ext_(name) { var m = /\.[A-Za-z0-9]{1,5}$/.exec(name); return m ? m[0] : ''; }

function docInfo_(file, person) {
  var name = file.getName(), base = name.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  var m = /^(\d{4}-\d{2}-\d{2})\s*(.*)$/.exec(base), meta = {};
  try { meta = JSON.parse(file.getDescription() || '{}') || {}; } catch (e) { meta = {notes: file.getDescription() || ''}; }
  return {
    id: file.getId(), person: person, name: name, mime: file.getMimeType(), size: file.getSize(),
    date: m ? m[1] : Utilities.formatDate(file.getDateCreated(), TZ, 'yyyy-MM-dd'),
    title: (m ? m[2] : base).trim() || 'Документ',
    spec: meta.spec || '', clinic: meta.clinic || '', doctor: meta.doctor || '', notes: meta.notes || '',
    by: meta.by || '', at: meta.at || '', check: meta.check ? 1 : 0, icon: meta.icon || '', hash: meta.hash || ''
  };
}

/* ---------- материалы к документу (видео, снимки МРТ и т.п.) ----------
   StarMed/<человек>/Материалы/<имя документа без расширения>/… — папка создаётся по первому запросу. */
var MAT = 'Материалы';
function baseName_(name) { return String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, ''); }
function matRoot_(person, create) {
  var pf = personFolder_(person), it = pf.getFoldersByName(MAT);
  return it.hasNext() ? it.next() : create ? pf.createFolder(MAT) : null;
}
function matFolder_(person, base, create) {
  var r = matRoot_(person, create); if (!r) return null;
  var it = r.getFoldersByName(base);
  return it.hasNext() ? it.next() : create ? r.createFolder(base) : null;
}
function matList_(fo) {
  var out = [], fi = fo.getFiles();
  while (fi.hasNext()) { var f = fi.next(); out.push({id: f.getId(), name: f.getName(), mime: f.getMimeType(), size: f.getSize()}); }
  out.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  return {folderId: fo.getId(), url: fo.getUrl(), files: out};
}
/** Файл материала: проверяем, что он лежит в StarMed/<человек>/Материалы/<папка>. */
function matFile_(fid) {
  var f = DriveApp.getFileById(String(fid || '')), root = folder_().getId(), ps = f.getParents();
  while (ps.hasNext()) {
    var sub = ps.next(), m = sub.getParents(); if (!m.hasNext()) continue;
    var mr = m.next(); if (mr.getName() !== MAT) continue;
    var pp = mr.getParents(); if (!pp.hasNext()) continue;
    var per = pp.next(), rr = per.getParents();
    if (PEOPLE.indexOf(per.getName()) >= 0 && rr.hasNext() && rr.next().getId() === root) return {file: f, folder: sub};
  }
  throw new Error('Файл не найден в материалах StarMed');
}

/** Список документов из папок людей. Кешируется на 10 минут; fresh = перечитать папки. */
function docs_(fresh) {
  var c = CacheService.getScriptCache();
  if (!fresh) { var s = c.get('docs'); if (s) return JSON.parse(s); }
  var out = [];
  PEOPLE.forEach(function (person) {
    var mats = {}, mr = matRoot_(person, false);
    if (mr) { var mi = mr.getFolders(); while (mi.hasNext()) { var mf = mi.next(), n = 0, ff = mf.getFiles(); while (ff.hasNext()) { ff.next(); n++; } mats[mf.getName()] = n; } }
    var fi = personFolder_(person).getFiles();
    while (fi.hasNext()) {
      var f = fi.next();
      if (f.getMimeType() === 'application/vnd.google-apps.folder' || f.getMimeType() === 'application/vnd.google-apps.shortcut') continue;
      var info = docInfo_(f, person), b = baseName_(info.name);
      if (mats[b]) info.mat = mats[b];
      out.push(info);
    }
  });
  out.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
  try { c.put('docs', JSON.stringify(out), DOCS_CACHE_SEC); } catch (e) {}
  return out;
}

/** Находит файл и проверяет, что он лежит в StarMed (в корне, если черновик) или в папке человека. */
function docFile_(id, draftOk) {
  var f = DriveApp.getFileById(String(id || '')), root = folder_().getId(), ps = f.getParents();
  while (ps.hasNext()) {
    var par = ps.next();
    if (draftOk && par.getId() === root && f.getName().indexOf(DRAFT_PREFIX) === 0) return {file: f, person: ''};
    var pp = par.getParents();
    if (PEOPLE.indexOf(par.getName()) >= 0 && pp.hasNext() && pp.next().getId() === root) return {file: f, person: par.getName()};
  }
  throw new Error('Файл не найден в папке StarMed');
}

/** Распознаёт текст на картинке или PDF средствами Google Диска (бесплатно, понимает русский). */
function ocr_(bytes, mime) {
  var auth = {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()};
  var b = 'starmed' + Date.now();
  var head = Utilities.newBlob('--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify({name: 'starmed-ocr', mimeType: 'application/vnd.google-apps.document'}) +
    '\r\n--' + b + '\r\nContent-Type: ' + mime + '\r\n\r\n').getBytes();
  var tail = Utilities.newBlob('\r\n--' + b + '--').getBytes();
  var r = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ocrLanguage=ru&fields=id', {
    method: 'post', contentType: 'multipart/related; boundary=' + b, payload: head.concat(bytes, tail), headers: auth, muteHttpExceptions: true});
  if (r.getResponseCode() !== 200) throw new Error('OCR ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  var id = JSON.parse(r.getContentText()).id;
  try {
    var t = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=text/plain', {headers: auth, muteHttpExceptions: true});
    return t.getResponseCode() === 200 ? t.getContentText('UTF-8') : '';
  } finally {
    UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id, {method: 'delete', headers: auth, muteHttpExceptions: true});
  }
}

function ocrSelfTest_() {
  try { ocr_(Utilities.newBlob('Анализ').getBytes(), 'text/plain'); return true; } catch (e) { Logger.log(e); return false; }
}

function cleanDoc_(d) {
  var t = function (s, n) { return String(s || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n || 200); };
  return {
    person: PEOPLE.indexOf(d.person) >= 0 ? d.person : PEOPLE[0],
    title: t(d.title, 120).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Документ',
    date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'),
    spec: t(d.spec, 200), clinic: t(d.clinic), doctor: t(d.doctor), notes: t(d.notes, 1000),
    icon: t(d.icon, 8), hash: String(d.hash || '').replace(/[^0-9a-f]/g, '').slice(0, 64),
    check: d.check ? 1 : 0  // загружен пачкой, ждёт проверки; при сохранении из формы метка снимается
  };
}

function uniqueName_(folder, name, selfId) {
  var base = name.replace(/\.[A-Za-z0-9]{1,5}$/, ''), ext = ext_(name), n = 1, cand = name;
  while (true) {
    var it = folder.getFilesByName(cand), clash = false;
    while (it.hasNext()) { var f = it.next(); if (f.getId() !== selfId && !f.isTrashed()) clash = true; }
    if (!clash) return cand;
    n++; cand = base + ' (' + n + ')' + ext;
  }
}

function docsRoute_(user, action, p) {
  if (action === 'docs') return {docs: docs_(!!p.fresh)};
  if (action === 'docFile') {
    var ff = docFile_(p.id, false).file;
    return {name: ff.getName(), mime: ff.getMimeType(), data: Utilities.base64Encode(ff.getBlob().getBytes())};
  }
  if (action === 'docThumb') {
    // Картинка первой страницы, которую Google Диск сам делает для PDF и фото: быстро, без скачивания файла.
    var tf = docFile_(p.id, false).file, auth = {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()};
    var meta = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + tf.getId() + '?fields=thumbnailLink', {headers: auth, muteHttpExceptions: true});
    var link = meta.getResponseCode() === 200 ? JSON.parse(meta.getContentText()).thumbnailLink : '';
    if (!link) return {none: true};
    var im = UrlFetchApp.fetch(link.replace(/=s\d+$/, '') + '=s' + Math.min(1600, Number(p.size) || 1000), {headers: auth, muteHttpExceptions: true});
    if (im.getResponseCode() !== 200) return {none: true};
    var ib = im.getBlob();
    return {data: Utilities.base64Encode(ib.getBytes()), mime: ib.getContentType() || 'image/jpeg'};
  }
  if (action === 'docMat' || action === 'docMatAdd' || action === 'docMatDel') {
    var md = docFile_(p.id, false), mb = baseName_(md.file.getName());
    var mfo = matFolder_(md.person, mb, action !== 'docMat' || !!p.create);
    if (action === 'docMatAdd') {
      var nm = String(p.name || 'файл').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120) || 'файл';
      mfo.createFile(Utilities.newBlob(Utilities.base64Decode(p.data), p.mime || 'application/octet-stream', nm));
      shareFolder_(false);
    } else if (action === 'docMatDel') {
      var dm = matFile_(p.fid); if (dm.folder.getId() !== mfo.getId()) throw new Error('Файл не из этих материалов');
      dm.file.setTrashed(true);
    }
    if (action !== 'docMat') CacheService.getScriptCache().remove('docs');
    return mfo ? matList_(mfo) : {folderId: '', url: '', files: []};
  }
  if (action === 'docMatFile') {
    var mf2 = matFile_(p.fid).file;
    if (mf2.getSize() > 30e6) throw new Error('Файл больше 30 МБ — откройте его на Google Диске');
    return {name: mf2.getName(), mime: mf2.getMimeType(), data: Utilities.base64Encode(mf2.getBlob().getBytes())};
  }
  if (action === 'docSearch') {
    // Поиск по тексту внутри файлов: Диск сам распознаёт и индексирует PDF и сканы, отдельно текст не храним.
    var sq = String(p.q || '').replace(/["'\\]/g, ' ').trim().slice(0, 80), found = [];
    if (sq.length >= 3) PEOPLE.forEach(function (person) {
      var si = personFolder_(person).searchFiles('fullText contains "' + sq + '" and trashed = false');
      while (si.hasNext() && found.length < 200) found.push(si.next().getId());
    });
    return {ids: found};
  }
  if (action === 'docOcr') {
    var tx = '', er = '';
    (p.ocr || []).slice(0, 4).forEach(function (o) {
      try { tx += ocr_(Utilities.base64Decode(o.data), o.mime || 'image/jpeg') + '\n'; } catch (e) { er = String(e.message || e); }
    });
    return {text: tx.slice(0, 20000), ocrError: er};
  }
  if (action === 'docPut') {
    // Замена содержимого PDF (имя и описание остаются). Только владелец; нужно для разовой чистки старых файлов.
    if (user !== owner_()) throw new Error('Только владелец');
    var pf = docFile_(p.id, false).file;
    var up = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files/' + pf.getId() + '?uploadType=media', {method: 'patch', contentType: 'application/pdf',
      payload: Utilities.base64Decode(p.data), headers: {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()}, muteHttpExceptions: true});
    if (up.getResponseCode() !== 200) throw new Error('Не заменился файл: ' + up.getResponseCode());
    CacheService.getScriptCache().remove('docs');
    return {ok: true};
  }
  if (action === 'docUpload') {
    var mime = /^(application\/pdf|image\/(jpeg|png|webp|heic))$/.test(p.mime || '') ? p.mime : 'application/pdf';
    var ext = {'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic'}[mime];
    var stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH-mm-ss');
    var file = folder_().createFile(Utilities.newBlob(Utilities.base64Decode(p.data), mime, DRAFT_PREFIX + stamp + ext));
    var text = '', err = '';
    (p.ocr || []).slice(0, 4).forEach(function (o) {
      try { text += ocr_(Utilities.base64Decode(o.data), o.mime || 'image/jpeg') + '\n'; } catch (e) { err = String(e.message || e); }
    });
    shareFolder_(false);
    return {fileId: file.getId(), text: text.slice(0, 20000), ocrError: err};
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var db = load_();
    if (action === 'docDiscard') {
      var dd = docFile_(p.id, true);
      if (dd.person) throw new Error('Это уже сохранённый документ');
      dd.file.setTrashed(true);
      return {ok: true};
    } else if (action === 'docSave') {
      var d = cleanDoc_(p.doc || {}), dest = personFolder_(d.person), found, f;
      if (p.data) {  // новый документ: файл приходит целиком (распечатка + скан)
        var mt = /^(application\/pdf|image\/(jpeg|png|webp|heic))$/.test(p.mime || '') ? p.mime : 'application/pdf';
        var ex = {'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic'}[mt];
        f = dest.createFile(Utilities.newBlob(Utilities.base64Decode(p.data), mt, d.date + ' ' + d.title + ex));
        found = {file: f, person: ''};
        shareFolder_(false);
      } else {
        found = docFile_(p.doc && p.doc.id, true); f = found.file;
        if (found.person !== d.person) f.moveTo(dest);
      }
      var oldBase = baseName_(f.getName());
      f.setName(uniqueName_(dest, d.date + ' ' + d.title + (ext_(f.getName()) || '.pdf'), f.getId()));
      if (found.person) {  // материалы переезжают и переименовываются вместе с документом
        var om = matFolder_(found.person, oldBase, false), nb = baseName_(f.getName());
        if (om && (found.person !== d.person || oldBase !== nb)) { if (found.person !== d.person) om.moveTo(matRoot_(d.person, true)); om.setName(nb); }
      }
      var hash = d.hash;
      if (!p.data) { try { hash = hash || (JSON.parse(f.getDescription() || '{}') || {}).hash || ''; } catch (e) {} }  // отпечаток исходника не теряем при правке
      var meta = {spec: d.spec, clinic: d.clinic, doctor: d.doctor, notes: d.notes, icon: d.icon, check: d.check, hash: hash, by: user, at: stamp_()};
      Object.keys(meta).forEach(function (k) { if (!meta[k]) delete meta[k]; });
      f.setDescription(JSON.stringify(meta));
      log_(db, user, found.person ? 'Документ изменён' : 'Документ добавлен', d.date + ' ' + d.title, d.person);
    } else if (action === 'docRemove') {
      (p.ids || [p.id]).forEach(function (id) {
        var rm = docFile_(id, false);
        var rmm = matFolder_(rm.person, baseName_(rm.file.getName()), false);
        if (rmm) rmm.setTrashed(true);  // материалы документа — тоже в корзину
        rm.file.setTrashed(true);  // лежит в корзине Диска ещё 30 дней
        log_(db, user, 'Документ удалён', rm.file.getName(), rm.person);
      });
    } else {
      throw new Error('Неизвестное действие');
    }
    store_(db);
    CacheService.getScriptCache().remove('docs');
    return view_(user, db);
  } finally {
    lock.releaseLock();
  }
}
