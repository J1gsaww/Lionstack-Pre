/* READ-ONLY base64 image report. Paste into the browser console (F12) while
   signed in to the app. It only calls getDocs — it never writes, moves or
   deletes anything. Prints one table per collection and one per field path. */
(async ()=>{
  const fs = window.__fs;
  if(!fs){ console.error('Firebase not loaded — sign in first'); return; }
  const db = fs.getFirestore();
  const colls = ['appdata', ...(window.__ITEM_COLLECTIONS || [])];
  const RE = /data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g;
  const byColl = [], byField = {}, chunked = [];
  const kb = (n)=> Math.round(n / 1024);
  const walk = (node, path, out)=>{
    if(typeof node === 'string'){
      if(node.startsWith('data:') && node.includes(';base64,')) out.push([path, node.length]);
      return;
    }
    if(Array.isArray(node)){ node.forEach(v=> walk(v, path + '[]', out)); return; }
    if(node && typeof node === 'object') Object.keys(node).forEach(k=> walk(node[k], path ? path + '.' + k : k, out));
  };
  for(const c of colls){
    const snap = await fs.getDocs(fs.collection(db, c));
    let docs = 0, withImg = 0, imgs = 0, imgBytes = 0, docBytes = 0;
    snap.forEach(d=>{
      docs++;
      const data = d.data();
      const parts = typeof data.parts === 'number' ? data.parts : 0;
      let raw = '';
      if(parts > 0){ for(let i = 0; i < parts; i++) raw += (data['v' + i] || ''); }
      else raw = typeof data.v === 'string' ? data.v : '';
      docBytes += raw.length;
      const found = raw.match(RE) || [];
      if(found.length){ withImg++; imgs += found.length; imgBytes += found.reduce((s, u)=> s + u.length, 0); }
      if(parts > 0) chunked.push({ collection: c, doc: d.id, parts, sizeKB: kb(raw.length), base64KB: kb(found.reduce((s, u)=> s + u.length, 0)) });
      let val; try{ val = JSON.parse(raw); }catch(e){ return; }
      const hits = []; walk(val, c === 'appdata' ? d.id : '', hits);
      hits.forEach(([p, n])=>{
        const k = c + ' → ' + (p || '(value)');
        const f = byField[k] || (byField[k] = { records: new Set(), images: 0, KB: 0 });
        f.records.add(d.id); f.images++; f.KB += n / 1024;
      });
    });
    byColl.push({ collection: c, docs, docsWithBase64: withImg, base64Images: imgs, base64KB: kb(imgBytes), totalKB: kb(docBytes) });
  }
  console.log('=== per collection ==='); console.table(byColl);
  console.log('=== per field ===');
  console.table(Object.entries(byField).map(([k, f])=> ({ field: k, records: f.records.size, images: f.images, KB: Math.round(f.KB) })));
  console.log('=== documents split into v0..vN ==='); console.table(chunked);
  const tot = byColl.reduce((s, r)=> s + r.base64KB, 0);
  console.log('Total inline base64 ≈ ' + (tot / 1024).toFixed(1) + ' MB');
})();
