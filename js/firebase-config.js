/* ============================================================================
 * Firebase data layer.
 *
 * The app never talks to Firestore directly — js/app/core/store.js reads and
 * writes through a few globals, and this file fills them in:
 *
 *   window.__ssBackend  'firestore' once we are live
 *   window.__ssCache    { storageKey: rawJsonString }  — read synchronously
 *   window.__ssPersist  (key, rawStringOrNull) => void — write, fire and forget
 *   window.__storeReady  promise awaited by main.js before the first render
 *   window.__hydrateStore()  re-read everything (auth.js calls it after sign-in)
 *   window.firebaseAuth  the Auth instance auth.js signs in against
 *
 * Storage shape: collection `appdata`, one document per storage key, field `v`
 * holding the JSON string.
 *
 * EVERYTHING GOES TO FIREBASE. The only things that stay on the device are the
 * three personal preferences store.js keeps in LOCAL_ONLY_KEYS (language,
 * light/dark, ink colour) — those are per-employee, not shop data.
 *
 * A write is therefore never allowed to fail quietly:
 *   • Firestore keeps its own durable queue (persistent local cache), so a write
 *     made offline is sent as soon as the connection returns — even after a
 *     reload.
 *   • On top of that this file retries with backoff, keeps whatever still fails
 *     in a retry list, shows a visible status pill, and warns before the tab is
 *     closed while anything is unsaved.
 *   • If Firebase cannot start at all it does NOT pretend to work: the app is
 *     put in read-only mode with a red banner, because writing to localStorage
 *     instead would silently split the data across devices.
 *
 * Documents are capped at 1 MiB by Firestore. Images are picked in the UI as
 * base64 data URLs; right before a write, every data URL inside the value is
 * uploaded to Firebase Storage (content-addressed: media/<sha256>.<ext>) and
 * replaced by its download URL — see offloadMedia(). So a record carries short
 * links, not image bytes, and there is no cap on how many or how big. A value
 * that is still large is SPLIT across `v0..vN` with `parts` saying how many.
 * ==========================================================================*/

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const CHUNK = 700000;              // ~700KB of JSON per field, under the 1MiB doc cap
const MAX_TRIES = 5;

window.__ssBackend = 'local';
window.__ssCache = window.__ssCache || {};

/* ---------------- status pill + banner (only in firebase mode) ------------- */
function ui(){
  let el = document.getElementById('fbStatus');
  if(!el){
    el = document.createElement('div');
    el.id = 'fbStatus';
    el.className = 'fb-status';
    el.style.display = 'none';
    (document.body || document.documentElement).appendChild(el);
  }
  return el;
}
function setStatus(state, text, onRetry, retryLabel){
  const el = ui();
  el.className = 'fb-status fb-' + state;
  el.style.display = '';
  el.innerHTML = '<span class="fb-dot"></span><span class="fb-text"></span>' +
    (onRetry ? '<button type="button" class="fb-retry"></button>' : '');
  el.querySelector('.fb-text').textContent = text;
  if(onRetry) el.querySelector('.fb-retry').textContent = retryLabel || 'Retry';
  const btn = el.querySelector('.fb-retry');
  if(btn) btn.addEventListener('click', onRetry);
}
function clearStatus(){ const el = document.getElementById('fbStatus'); if(el) el.style.display = 'none'; }

if(window.APP_MODE !== 'firebase' || !window.FIREBASE_CONFIG){
  // Local development: localStorage is synchronous and always ready, so the
  // hydrate gate is open from the start and item collections just fall through
  // to the normal whole-blob path (they only split per-record under Firestore).
  window.__ssHydrated = true;
  window.__storeReady = Promise.resolve();
  window.__hydrateStore = async ()=>{};
}else{
  let db = null, fsMod = null, ready = null, fbApp = null;
  const pending = new Map();   // key -> latest value waiting for its debounce
  const timers  = new Map();
  const failed  = new Map();   // key -> value that exhausted its retries
  const queued  = new Map();   // key -> waiting for the server, already safe on disk
  let inFlight = 0;
  const inFlightKeys = new Set();   // keys being written right now (incl. image upload)
  let signedIn = false;        // rules reject every write until someone signs in
  const SLOW_MS = 8000;        // after this a write is "queued", not "in progress"
  // Load timeouts — instead of a loading screen that spins forever.
  const BOOT_TIMEOUT_MS = 20000;   // downloading the Firebase SDK
  const LOAD_TIMEOUT_MS = 20000;   // first snapshot of a collection / no server progress on a cold start
  const SYNC_NOTE_MS    = 3000;    // opened from cache, server still silent → show the offline pill
  let syncWait = null;             // null | 'offline'
  let syncTimers = [];
  const clearSyncTimers = ()=>{ syncTimers.forEach(clearTimeout); syncTimers = []; };
  // "This device has loaded everything from the server at least once" — per
  // company account, so another account on the same browser starts cold.
  const SYNC_FLAG = 'ss_server_synced_v1:';
  const syncFlagKey = ()=>{
    const u = window.firebaseAuth && window.firebaseAuth.currentUser;
    return u ? SYNC_FLAG + u.uid : '';
  };
  let persistentCache = false;     // memory-only cache → every start is a cold start
  const LAZY = window.__LAZY_COLLECTIONS || new Set();
  const withTimeout = (p, ms, what)=> Promise.race([p, new Promise((_, rej)=> setTimeout(()=> rej(new Error((what || 'operation') + ' timeout')), ms))]);

  const sleep = (ms)=> new Promise(r=> setTimeout(r, ms));
  const joinParts = (data)=>{
    if(!data) return null;
    if(typeof data.parts === 'number' && data.parts > 0){
      let out = '';
      for(let i = 0; i < data.parts; i++) out += (data['v' + i] || '');
      return out;
    }
    return (typeof data.v === 'undefined') ? null : data.v;
  };

  function paint(){
    if(failed.size){
      setStatus('bad', 'ยังบันทึกขึ้น Firebase ไม่สำเร็จ ' + failed.size + ' รายการ', retryFailed);
      return;
    }
    if(syncWait === 'offline'){
      const n = pending.size + queued.size + inFlight + heldBlobs.size;
      setStatus('wait', 'ออฟไลน์อยู่ — บันทึกได้ตามปกติ ข้อมูลจะถูกส่งขึ้นคลาวด์เมื่อกลับมาออนไลน์' + (n ? ' (รอส่ง ' + n + ' รายการ)' : ''));
      return;
    }
    // Firestore only resolves a write once the SERVER confirms it. Offline or on a
    // slow link that promise just sits there — the data is already safe in the
    // on-disk queue, so say "waiting to sync" instead of a spinner that never ends.
    if(!signedIn && pending.size){ setStatus('wait', 'รอเข้าสู่ระบบก่อนบันทึก ' + pending.size + ' รายการ'); return; }
    if(queued.size){ setStatus('wait', 'รอซิงก์ ' + queued.size + ' รายการ (ข้อมูลถูกเก็บไว้แล้ว)'); return; }
    if(inFlight || pending.size){ setStatus('busy', 'กำลังบันทึก…'); return; }
    clearStatus();
  }

  async function boot(){
    const [{ initializeApp }, fs, authMod] = await withTimeout(Promise.all([
      import(SDK + 'firebase-app.js'),
      import(SDK + 'firebase-firestore.js'),
      import(SDK + 'firebase-auth.js')
    ]), BOOT_TIMEOUT_MS, 'Firebase SDK download');
    const app = initializeApp(window.FIREBASE_CONFIG);
    fbApp = app;
    // Persistent cache = Firestore keeps unsent writes on disk and replays them
    // after a reload, which is what makes "offline for a while" survivable.
    try{
      db = fs.initializeFirestore(app, {
        localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() })
      });
      persistentCache = true;
    }catch(e){
      console.warn('[firebase] persistent cache unavailable, using memory cache', e);
      db = fs.getFirestore(app);
    }
    fsMod = fs;
    window.__fs = fs;
    window.firebaseAuth = authMod.getAuth(app);
    window.__fbAuthMod = authMod;   // auth.js reuses this — same SDK build, no second download
    window.__ssBackend = 'firestore';
    // Writes made before sign-in would all bounce off the rules, so hold them
    // in the pending map and release them the moment a session exists.
    authMod.onAuthStateChanged(window.firebaseAuth, (user)=>{
      signedIn = !!user;
      window.__fbSignedIn = signedIn;
      if(signedIn) releaseHeld();
    });
  }

  const ITEM_COLLS = window.__ITEM_COLLECTIONS || new Set();

  /* ---- images → Firebase Storage ----
     Any `data:<mime>;base64,...` string in a value about to be written is
     uploaded once and swapped for its download URL. The path is the SHA-256 of
     the bytes, so the same picture is only ever stored once (retries, copies on
     several rows, other devices), and a re-save of an unchanged record reuses
     the URL from memory without touching the network. */
  const DATA_URL_RE = /data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,[A-Za-z0-9+/=]+/g;
  const mediaUrlOf = new Map();          // data URL string -> download URL (this session)
  let storageApi = null, storage = null;
  // Set when Storage refuses us (rules not published, bucket not created…):
  // from then on images stay inline for this session instead of every save
  // waiting on an upload that can't succeed.
  let storageOff = false;
  const UPLOAD_TIMEOUT_MS = 20000;
  async function getStorageApi(){
    if(!storageApi){
      storageApi = await import(SDK + 'firebase-storage.js');
      storage = storageApi.getStorage(fbApp);
      try{ storage.maxUploadRetryTime = UPLOAD_TIMEOUT_MS; storage.maxOperationRetryTime = UPLOAD_TIMEOUT_MS; }catch(e){}
    }
    return storageApi;
  }
  async function uploadDataUrl(dataUrl){
    if(mediaUrlOf.has(dataUrl)) return mediaUrlOf.get(dataUrl);
    const comma = dataUrl.indexOf(',');
    const mime = dataUrl.slice(5, dataUrl.indexOf(';'));
    const bin = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest, b=> b.toString(16).padStart(2, '0')).join('');
    const ext = ((mime.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'bin').slice(0, 5).toLowerCase();
    const S = await getStorageApi();
    const ref = S.ref(storage, 'media/' + hash.slice(0, 2) + '/' + hash + '.' + ext);
    await S.uploadBytes(ref, bytes, { contentType: mime, cacheControl: 'public, max-age=31536000, immutable' });
    const url = await S.getDownloadURL(ref);
    mediaUrlOf.set(dataUrl, url);
    return url;
  }
  // Never blocks a save: an image that can't be uploaded simply stays inline
  // (exactly how records were stored before Storage), so bills still save
  // even while Storage isn't set up.
  async function offloadMedia(value){
    if(storageOff || typeof value !== 'string' || value.indexOf('data:') < 0) return value;
    const found = [...new Set(value.match(DATA_URL_RE) || [])].filter(u=> u.length > 512);
    if(!found.length) return value;
    const withTimeout = (p)=> Promise.race([p, new Promise((_, rej)=> setTimeout(()=> rej(new Error('upload timeout')), UPLOAD_TIMEOUT_MS))]);
    const urls = await Promise.all(found.map(u=> withTimeout(uploadDataUrl(u)).catch(err=>{
      const code = (err && err.code) || '';
      if(!storageOff && /unauthorized|unauthenticated|bucket-not-found|project-not-found|unknown|Failed to fetch|import/i.test(code + ' ' + (err && err.message))){
        storageOff = true;
        console.warn('[firebase] Storage unavailable — images stay inline for this session (' + (code || err.message) + '). Publish storage.rules to enable.');
      }else{
        console.warn('[firebase] image upload failed, kept inline', err);
      }
      return null;
    })));
    let out = value;
    found.forEach((u, i)=>{ if(urls[i]) out = out.split(u).join(urls[i]); });
    return out;
  }

  // One-time move: an item collection still living as a legacy whole-blob
  // document under appdata/<key> is exploded into one document per record.
  // The legacy blob is copied aside to appdata_legacy/<key> (NOT deleted) so
  // there's always a way back if anything looks wrong after the switch.
  async function migrateLegacyBlob(key, legacyRaw){
    let arr;
    try{ arr = JSON.parse(legacyRaw); }catch(e){ return null; }
    if(!Array.isArray(arr) || !arr.length) return null;
    console.info('[firebase] migrating ' + arr.length + ' records of ' + key + ' to per-record docs');
    // Back the blob up first, then write the per-record docs.
    try{ await fsMod.setDoc(fsMod.doc(db, 'appdata_legacy', key), { v: legacyRaw, at: Date.now() }); }catch(e){}
    for(const rec of arr){
      if(!rec || rec.id == null) continue;
      await writeItemDoc(key, rec.id, JSON.stringify(rec));
    }
    // Neutralise the old blob so a later boot doesn't migrate it again, but
    // keep the backup copy above.
    try{ await fsMod.deleteDoc(fsMod.doc(db, 'appdata', key)); }catch(e){}
    return JSON.stringify(arr);
  }

  /* ---- LIVE SYNC ----
     Every collection is read through onSnapshot, not getDocs: the first
     snapshot (on-disk cache or server, whichever is first) is the initial load
     (hydrate), and every snapshot after that is the server catching up or
     another device's change arriving within a second or two. Changes this
     device still has queued are skipped so a remote copy can't overwrite an
     edit that hasn't been sent yet. Each change is applied to the cache and
     announced with a 'store-remote-change' event; module-registry.js reloads
     the modules and redraws the page. */
  const unsubs = [];
  const localBusy = (key)=> pending.has(key) || queued.has(key) || failed.has(key) || inFlightKeys.has(key);
  let remoteKeys = new Set(), remoteTimer = null;
  function announceRemote(key){
    remoteKeys.add(key);
    if(remoteTimer) return;
    remoteTimer = setTimeout(()=>{
      const keys = [...remoteKeys]; remoteKeys = new Set(); remoteTimer = null;
      window.dispatchEvent(new CustomEvent('store-remote-change', { detail: { keys } }));
    }, 250);
  }
  function onRemoteItems(key, changes){
    let any = false;
    changes.forEach(c=>{
      const id = c.doc.id;
      if(localBusy(ITEM_PREFIX + key + ITEM_SEP + id)) return;
      const raw = c.type === 'removed' ? null : joinParts(c.doc.data());
      if(typeof window.__applyRemoteItem === 'function' && window.__applyRemoteItem(key, id, raw)) any = true;
    });
    if(any) announceRemote(key);
  }
  function onRemoteBlobs(changes){
    changes.forEach(c=>{
      const k = c.doc.id;
      if(ITEM_COLLS.has(k) || localBusy(k)) return;
      if(c.type === 'removed'){ if(k in window.__ssCache){ delete window.__ssCache[k]; announceRemote(k); } return; }
      const raw = joinParts(c.doc.data());
      if(raw == null || window.__ssCache[k] === raw) return;
      window.__ssCache[k] = raw;
      announceRemote(k);
    });
  }
  // Open a live listener on one collection. Resolves with a holder as soon as
  // the FIRST snapshot arrives — from the on-disk cache or from the server,
  // whichever is first (no waiting for metadata.fromCache to go false).
  //   holder.snap    newest snapshot seen (hydrate builds the cache from it)
  //   holder.server  true once a snapshot from the SERVER has arrived
  //   holder.live    set by hydrate once the cache is built; from then on each
  //                  snapshot's changes go to onLater (live sync)
  // Rejects if nothing at all arrives within LOAD_TIMEOUT_MS.
  function watch(colRef, gen, onLater, onServer){
    const holder = { snap: null, server: false, live: false };
    let serverResolve;
    holder.serverReady = new Promise(r=> serverResolve = r);
    holder.ready = new Promise((resolve, reject)=>{
      let first = true;
      const timer = setTimeout(()=>{ if(first){ first = false; reject(new Error('load timeout: ' + colRef.path)); } }, LOAD_TIMEOUT_MS);
      const unsub = fsMod.onSnapshot(colRef, { includeMetadataChanges: true }, (snap)=>{
        if(gen !== hydrateGen) return;
        if(holder.live){
          // Skip our own not-yet-confirmed writes; metadata-only changes are excluded by default.
          const changes = snap.docChanges().filter(c=> !c.doc.metadata.hasPendingWrites);
          if(changes.length) onLater(changes);
        }
        holder.snap = snap;
        if(!snap.metadata.fromCache && !holder.server){ holder.server = true; serverResolve(); onServer(snap); }
        if(first){ first = false; clearTimeout(timer); resolve(holder); }
      }, (err)=>{
        if(first){ first = false; clearTimeout(timer); reject(err); }
        else console.warn('[firebase] live sync stopped', err);
      });
      unsubs.push(unsub);
    });
    return holder;
  }
  let hydrateGen = 0;
  let serverInGen = 0;
  let appHolder = null;              // the appdata listener of the current hydrate

  // Cold start: resolve once EVERY collection has heard from the server. Fails
  // when no collection makes progress for LOAD_TIMEOUT_MS (a big first download
  // keeps the clock reset as long as collections keep arriving).
  function waitAllServer(holders, onProgress){
    return new Promise((resolve, reject)=>{
      let timer = null, over = false;
      const count = ()=> holders.filter(h=> h.server).length;
      const arm = ()=>{ clearTimeout(timer); timer = setTimeout(()=>{ over = true; reject(new Error('server timeout')); }, LOAD_TIMEOUT_MS); };
      const check = ()=>{
        if(over) return;
        if(typeof onProgress === 'function'){ try{ onProgress(count(), holders.length); }catch(e){} }
        if(count() === holders.length){ clearTimeout(timer); resolve(); } else arm();
      };
      holders.forEach(h=> h.serverReady.then(check));
      check();
    });
  }

  /* ---- appdata writes that can't be confirmed yet ----
     A module that finds no document (mod_store_config, roles, payroll…) seeds
     defaults and saves them. If the document is merely missing from THIS
     device's cache, that save would replace the real one in the cloud. So a
     write to an appdata key that isn't in the snapshot we have, before the
     server has answered for appdata, is held here. When the server answers:
       document exists     → the held value is dropped, the server copy is used
       document is missing → the held value is sent (creating it is correct). */
  const heldBlobs = new Map();       // key -> value
  const snapHas = (snap, id)=>{ let found = false; if(snap) snap.forEach(d=>{ if(d.id === id) found = true; }); return found; };
  function blobConfirmed(key){
    return !!appHolder && (appHolder.server || snapHas(appHolder.snap, key));
  }
  function releaseHeldBlobs(snap){
    if(!heldBlobs.size) return;
    const docs = new Map(); snap.forEach(d=> docs.set(d.id, d));
    [...heldBlobs.entries()].forEach(([k, v])=>{
      heldBlobs.delete(k);
      if(docs.has(k)){
        console.warn('[firebase] dropped a save to appdata/' + k + ' — the server already has this document and the saved value was built without it');
        const raw = joinParts(docs.get(k).data());
        if(raw != null) window.__ssCache[k] = raw;
        announceRemote(k);   // modules re-read the real value
      }else{
        window.__ssPersist(k, v);
      }
    });
    paint();
  }

  // Every collection has now heard from the server: remember that this device
  // holds a full copy (next start may open from cache), and run the one-time
  // legacy migration — only now, so it sees what the SERVER has.
  async function serverIn(gen, appH){
    if(serverInGen === gen) return;
    serverInGen = gen;
    clearSyncTimers();
    syncWait = null;
    paint();
    if(persistentCache && syncFlagKey()){ try{ localStorage.setItem(syncFlagKey(), '1'); }catch(e){} }
    console.info('[firebase] all collections in from the server');
    // Modules that must only act on the server's copy (one-time data fixes) wait for this.
    if(!window.__ssServerSynced){ window.__ssServerSynced = true; window.dispatchEvent(new Event('store-server-synced')); }
    for(const key of ITEM_COLLS){
      let legacy = null;
      appH.snap.forEach(d=>{ if(d.id === key) legacy = joinParts(d.data()); });
      if(legacy == null) continue;
      try{
        if(LAZY.has(key)){
          // Not loaded at start — ask the server whether it already has records.
          const probe = await fsMod.getDocs(fsMod.query(fsMod.collection(db, key), fsMod.limit(1)));
          if(!probe.empty) continue;
        }else{
          let arr; try{ arr = JSON.parse(window.__ssCache[key] || '[]'); }catch(e){ arr = []; }
          if(Array.isArray(arr) && arr.length) continue;
        }
        const migrated = await migrateLegacyBlob(key, legacy);
        if(gen !== hydrateGen) return;
        if(migrated != null && !LAZY.has(key)){
          window.__ssCache[key] = migrated;
          if(typeof window.__rebuildItemSnaps === 'function') window.__rebuildItemSnaps();
          announceRemote(key);
        }
      }catch(e){ console.warn('[firebase] legacy migration failed for ' + key, e); }
    }
  }
  /* ---- server counter (bill numbers) ----
     counters/<name> = { n, at }. A Firestore TRANSACTION runs against the
     server, so when two devices ask at the same moment one of them retries and
     gets the next number — no two bills can share a number. `floor` is the
     highest number already in use (from the bill list) so a brand-new counter
     continues the existing sequence instead of restarting at 1. Rejects when it
     can't reach the server or the rules refuse — callers fall back. */
  window.__reserveSeq = async function(name, floor){
    if(!db) await ready;
    if(!db || !signedIn) throw new Error('not signed in');
    const ref = fsMod.doc(db, 'counters', String(name).replace(/\//g, '_'));
    const run = fsMod.runTransaction(db, async (tx)=>{
      const snap = await tx.get(ref);
      const cur = snap.exists() ? (Number(snap.data().n) || 0) : 0;
      const n = Math.max(cur, Number(floor) || 0) + 1;
      tx.set(ref, { n, at: Date.now() });
      return n;
    }, { maxAttempts: 8 });
    return Promise.race([run, new Promise((_, rej)=> setTimeout(()=> rej(new Error('counter timeout')), 10000))]);
  };

  /* ---- collections loaded on demand (window.__LAZY_COLLECTIONS) ----
     The edit-history logs are not read at start. A page that shows one calls
     __loadLazy(key, fromMs): every record whose document `at` (write time, in
     ms) is ≥ fromMs is read and kept live; 0 = everything. A record's document
     is written at or after the moment it describes, so "at ≥ from" never misses
     a record dated on/after `from`. Asking for an earlier `from` replaces the
     listener with a wider one. Records are merged into the cache with
     __mergeRemoteItems (store.js), which also protects a module still holding
     its older array from deleting them on its next save. */
  const lazy = new Map();            // key -> { from, unsub, promise, done }
  const LAZY_SERVER_WAIT_MS = 8000;  // offline: settle for what the cache has
  window.__lazyLoadedFrom = (key)=>{ const s = lazy.get(key); return (s && s.done) ? s.from : null; };
  window.__loadLazy = async function(key, fromMs){
    fromMs = Math.max(0, Number(fromMs) || 0);
    if(!db) await ready;
    if(!db || !LAZY.has(key)) return;
    const cur = lazy.get(key);
    if(cur && cur.from <= fromMs) return cur.promise;
    if(cur && cur.unsub){ try{ cur.unsub(); }catch(e){} }
    const gen = hydrateGen;
    const st = { from: fromMs, unsub: null, done: false, promise: null };
    lazy.set(key, st);
    st.promise = new Promise((resolve)=>{
      let settled = false;
      const finish = ()=>{ if(settled) return; settled = true; st.done = true; resolve(); };
      const timer = setTimeout(finish, LAZY_SERVER_WAIT_MS);
      const col = fsMod.collection(db, key);
      const q = fromMs > 0 ? fsMod.query(col, fsMod.where('at', '>=', fromMs)) : col;
      st.unsub = fsMod.onSnapshot(q, { includeMetadataChanges: true }, (snap)=>{
        if(gen !== hydrateGen || lazy.get(key) !== st) return;
        const ups = [], rm = [];
        snap.docChanges().forEach(c=>{
          if(localBusy(ITEM_PREFIX + key + ITEM_SEP + c.doc.id)) return;   // this device's edit wins until sent
          if(c.type === 'removed'){ rm.push(c.doc.id); return; }
          const raw = joinParts(c.doc.data());
          if(raw != null) ups.push(raw);
        });
        if((ups.length || rm.length) && typeof window.__mergeRemoteItems === 'function' && window.__mergeRemoteItems(key, ups, rm)) announceRemote(key);
        if(!snap.metadata.fromCache){ clearTimeout(timer); finish(); }
      }, (err)=>{
        console.warn('[firebase] loading ' + key + ' failed', err);
        clearTimeout(timer); finish();
      });
    });
    return st.promise;
  };

  window.__stopLiveSync = ()=>{
    unsubs.splice(0).forEach(u=>{ try{ u(); }catch(e){} });
    lazy.forEach(s=>{ try{ if(s.unsub) s.unsub(); }catch(e){} });
    lazy.clear();
  };

  // onProgress(done, total) is optional — auth.js uses it for the loading screen.
  // Resolves true once the cache is filled and the app may render and save:
  //   • a device that has loaded everything from the server before opens from
  //     its on-disk cache right away (works offline; Firestore queues writes);
  //   • any other device waits for the server — no fallback to empty data.
  // Resolves false on failure / timeout (auth.js shows the error + "ลองใหม่").
  window.__hydrateStore = async function(onProgress){
    const gen = ++hydrateGen;
    try{
      if(!db) await ready;
      if(!db) throw new Error('Firestore not ready');
      if(!signedIn) throw new Error('not signed in yet');
      if(gen !== hydrateGen) return false;
      window.__stopLiveSync();   // a re-hydrate (new sign-in / retry) starts fresh listeners
      window.__ssHydrated = false;
      clearSyncTimers(); syncWait = null;
      const t0 = performance.now();
      const keys = [...ITEM_COLLS].filter(k=> !LAZY.has(k));
      const total = keys.length + 1;
      let done = 0;
      const tick = ()=>{ done++; if(typeof onProgress === 'function'){ try{ onProgress(done, total); }catch(e){} } };
      const toArrStr = (snap)=>{
        const arr = [];
        snap.forEach(d=>{
          const raw = joinParts(d.data());
          if(raw == null) return;
          try{ arr.push(JSON.parse(raw)); }catch(e){ /* skip a corrupt record, keep the rest */ }
        });
        return JSON.stringify(arr);
      };

      // All collections in parallel; each listener stays open afterwards.
      let applied = false;
      const holders = [];
      const checkServer = ()=>{
        if(gen === hydrateGen && applied && holders.length === total && holders.every(h=> h.server)) serverIn(gen, appH);
      };
      const appH = watch(fsMod.collection(db, 'appdata'), gen, onRemoteBlobs, (snap)=>{ releaseHeldBlobs(snap); checkServer(); });
      appHolder = appH;
      holders.push(appH);
      keys.forEach(key=> holders.push(watch(fsMod.collection(db, key), gen, (ch)=> onRemoteItems(key, ch), checkServer)));
      await Promise.all(holders.map(h=> h.ready.then(()=> tick())));
      if(gen !== hydrateGen) return false;

      // Open from the cache only on a device that has had a full server load
      // before (and whose cache isn't empty). Otherwise wait for the server.
      const flag = syncFlagKey();
      let warm = false;
      try{ warm = persistentCache && !!flag && localStorage.getItem(flag) === '1' && !appH.snap.empty; }catch(e){}
      if(!warm && !holders.every(h=> h.server)){
        await waitAllServer(holders, onProgress);
        if(gen !== hydrateGen) return false;
      }

      // 1) whole-blob keys (config, base-app data) from appdata/*  — an item
      //    collection still sitting there as a legacy blob is skipped here and
      //    migrated in serverIn once the server copy is known.
      const next = {};
      appH.snap.forEach(d=>{
        if(ITEM_COLLS.has(d.id)) return;
        const raw = joinParts(d.data());
        if(raw != null) next[d.id] = raw;
      });
      // 2) item collections: per-record docs; on-demand ones start empty
      keys.forEach((key, i)=>{ next[key] = toArrStr(holders[i + 1].snap); });
      LAZY.forEach(key=>{ next[key] = '[]'; });

      // Replace in place — store.js holds a reference to this object.
      Object.keys(window.__ssCache).forEach(k=> delete window.__ssCache[k]);
      Object.assign(window.__ssCache, next);
      // Re-base each device snapshot to what we just loaded, then open writes.
      if(typeof window.__rebuildItemSnaps === 'function') window.__rebuildItemSnaps();
      holders.forEach(h=> h.live = true);   // later snapshots now flow through live sync
      applied = true;
      window.__ssHydrated = true;
      const fromCache = holders.filter(h=> !h.server).length;
      console.info('[firebase] hydrate took ' + Math.round(performance.now() - t0) + ' ms, ' + Object.keys(next).length + ' keys' +
        (fromCache ? ' (' + fromCache + ' collections from the on-disk cache — server not reached yet)' : ''));
      if(fromCache){
        syncTimers.push(setTimeout(()=>{ if(gen === hydrateGen && serverInGen !== gen){ syncWait = 'offline'; paint(); } }, SYNC_NOTE_MS));
      }
      checkServer();
      return true;
    }catch(e){
      console.error('[firebase] hydrate failed', e);
      if(gen === hydrateGen) window.__stopLiveSync();
      return false;
    }
  };

  // Write (or delete, when value===null) a SINGLE record document at
  // <collectionKey>/<id>. Same chunking contract as writeOnce.
  async function writeItemDoc(collKey, id, value){
    const ref = fsMod.doc(db, collKey, String(id));
    if(value === null){ await fsMod.deleteDoc(ref); return; }
    value = await offloadMedia(value);
    if(value.length <= CHUNK){
      await fsMod.setDoc(ref, { v: value, parts: 0, at: Date.now() });
      return;
    }
    const payload = { parts: Math.ceil(value.length / CHUNK), v: '', at: Date.now() };
    for(let i = 0; i < payload.parts; i++) payload['v' + i] = value.slice(i * CHUNK, (i + 1) * CHUNK);
    await fsMod.setDoc(ref, payload);
  }

  // A per-record write is queued under a composite key so it rides the exact
  // same debounce / retry / offline machinery as the whole-blob writes.
  const ITEM_PREFIX = 'ITEMDOC\u0001';
  const ITEM_SEP = '\u0001';

  async function writeOnce(key, value){
    if(key.indexOf(ITEM_PREFIX) === 0){
      const rest = key.slice(ITEM_PREFIX.length);
      const sep = rest.indexOf(ITEM_SEP);
      const collKey = rest.slice(0, sep);
      const id = rest.slice(sep + 1);
      await writeItemDoc(collKey, id, value);
      return;
    }
    const ref = fsMod.doc(db, 'appdata', key);
    if(value === null){ await fsMod.deleteDoc(ref); return; }
    value = await offloadMedia(value);
    if(value.length <= CHUNK){
      await fsMod.setDoc(ref, { v: value, parts: 0, at: Date.now() });
      return;
    }
    const payload = { parts: Math.ceil(value.length / CHUNK), v: '', at: Date.now() };
    for(let i = 0; i < payload.parts; i++) payload['v' + i] = value.slice(i * CHUNK, (i + 1) * CHUNK);
    await fsMod.setDoc(ref, payload);
  }

  async function writeWithRetries(key, value){
    for(let attempt = 1; attempt <= MAX_TRIES; attempt++){
      try{
        if(!db) await ready;
        await writeOnce(key, value);
        return true;
      }catch(e){
        if(attempt === MAX_TRIES){
          console.error('[firebase] save failed for ' + key, e);
          if(typeof window.logAppError === 'function') window.logAppError('บันทึกขึ้น Firebase ไม่สำเร็จ: ' + key, e);
          throw e;
        }
        await sleep(400 * Math.pow(2, attempt));   // 0.8s, 1.6s, 3.2s, 6.4s
      }
    }
  }

  async function push(key, value){
    let settled = false;
    inFlight++; inFlightKeys.add(key); paint();
    // Stop calling it "in progress" once it is clearly just waiting for the network.
    const slow = setTimeout(()=>{
      if(settled) return;
      inFlight--;
      queued.set(key, true);
      paint();
    }, SLOW_MS);

    try{
      await writeWithRetries(key, value);
      failed.delete(key);
      return true;
    }catch(e){
      failed.set(key, value);
      return false;
    }finally{
      settled = true;
      inFlightKeys.delete(key);
      clearTimeout(slow);
      if(queued.has(key)) queued.delete(key); else inFlight--;
      paint();
    }
  }

  async function retryFailed(){
    const items = [...failed.entries()];
    failed.clear(); paint();
    for(const [k, v] of items) await push(k, v);
  }

  function flush(key){
    timers.delete(key);
    if(!pending.has(key)) return;
    if(!signedIn){ paint(); return; }        // keep it queued; released after sign-in
    const value = pending.get(key);
    pending.delete(key);
    push(key, value);
  }
  function releaseHeld(){
    [...pending.keys()].forEach(k=>{
      if(timers.has(k)){ clearTimeout(timers.get(k)); timers.delete(k); }
      const v = pending.get(k);
      pending.delete(k);
      push(k, v);
    });
    paint();
  }

  window.__ssPersist = function(key, value){
    if(window.__fbReadOnly){                      // never accept a write we can't send
      setStatus('bad', 'ยังไม่ได้เชื่อม Firebase — ข้อมูลจะไม่ถูกบันทึก', ()=> location.reload());
      return;
    }
    // Nothing is loaded yet (between sign-in and the end of hydrate): there is
    // no data a save could be based on. Item collections are stopped in store.js.
    if(!window.__ssHydrated){
      const label = key.indexOf(ITEM_PREFIX) === 0 ? key.slice(ITEM_PREFIX.length).split(ITEM_SEP)[0] : key;
      if(typeof window.logAppError === 'function')
        window.logAppError('ยังโหลดข้อมูลไม่เสร็จ — รายการนี้ยังไม่ถูกบันทึก กรุณารอสักครู่แล้วลองใหม่ (' + label + ')', new Error('write before hydrate'));
      return;
    }
    // An appdata document this device has never seen, and the server hasn't
    // answered yet: hold the save until we know whether the document exists.
    if(key.indexOf(ITEM_PREFIX) !== 0 && !blobConfirmed(key)){
      if(timers.has(key)){ clearTimeout(timers.get(key)); timers.delete(key); }
      pending.delete(key);
      heldBlobs.set(key, value);
      paint();
      return;
    }
    pending.set(key, value);
    paint();
    if(timers.has(key)) clearTimeout(timers.get(key));
    timers.set(key, setTimeout(()=> flush(key), 400));
  };

  // Persist / delete ONE record of an item collection. value===null deletes.
  // Routed through __ssPersist so it shares debounce, retry, offline queue and
  // the "waiting to sync" status — each record id debounces independently.
  window.__ssPersistItem = function(collKey, id, value){
    window.__ssPersist(ITEM_PREFIX + collKey + ITEM_SEP + id, value);
  };

  // Anything still in the debounce window goes out immediately; if something is
  // genuinely unsaved, say so instead of losing it silently.
  window.addEventListener('beforeunload', (e)=>{
    timers.forEach((t, k)=>{ clearTimeout(t); flush(k); });
    if(failed.size || inFlight || pending.size || heldBlobs.size){
      e.preventDefault();
      e.returnValue = '';
      return '';
    }
  });
  // Type __fbStatus() in the console to see exactly what the pill is counting.
  window.__fbStatus = ()=> ({
    signedIn,
    debouncing: [...pending.keys()],
    inFlight,
    waitingForServer: [...queued.keys()],
    failed: [...failed.keys()]
  });
  window.addEventListener('online', ()=>{ if(failed.size) retryFailed(); });
  setInterval(()=>{ if(failed.size) retryFailed(); }, 30000);

  ready = boot().catch(e=>{
    // No silent fallback to localStorage: that would hide the shop's data on one
    // machine and look like it worked.
    console.error('[firebase] init failed', e);
    window.__fbReadOnly = true;
    window.__ssBackend = 'local';
    const show = ()=> setStatus('bad', 'เชื่อม Firebase ไม่ได้ — ห้ามบันทึกข้อมูลจนกว่าจะเชื่อมได้', ()=> location.reload());
    if(document.body) show(); else document.addEventListener('DOMContentLoaded', show);
  });
  window.__storeReady = ready;
}
