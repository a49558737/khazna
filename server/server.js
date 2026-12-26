// برنامج الخزنة — خادم Node بلا تبعيات خارجية (node:sqlite مدمجة)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(path.join(DATA_DIR, 'pages'), { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'khazna.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, phone TEXT UNIQUE, pass TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, created TEXT);
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, kind TEXT, opening REAL DEFAULT 0, opening_date TEXT);
CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, code INTEGER, notes TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS tx(id INTEGER PRIMARY KEY, user_id INTEGER, client_id INTEGER, account_id INTEGER, kind TEXT, amount REAL, date TEXT, notes TEXT DEFAULT '', created TEXT);
CREATE TABLE IF NOT EXISTS daily(user_id INTEGER, date TEXT, amount REAL, PRIMARY KEY(user_id,date));
CREATE TABLE IF NOT EXISTS pages(id INTEGER PRIMARY KEY, user_id INTEGER, file TEXT, status TEXT DEFAULT 'جديدة', created TEXT);
CREATE TABLE IF NOT EXISTS page_entries(id INTEGER PRIMARY KEY, page_id INTEGER, user_id INTEGER, client_name TEXT, kind TEXT, amount REAL, date TEXT, account_id INTEGER, notes TEXT DEFAULT '', unclear INTEGER DEFAULT 0, unclear_reason TEXT DEFAULT '', approved INTEGER DEFAULT 0, tx_id INTEGER);
CREATE TABLE IF NOT EXISTS handwriting(id INTEGER PRIMARY KEY, user_id INTEGER, wrong TEXT, right TEXT, created TEXT);
`);

const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
const verify = (pw, stored) => {
  const [salt, h] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), crypto.scryptSync(pw, salt, 64));
};
const today = () => new Date().toISOString().slice(0, 10);
const json = (res, code, obj) => { res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(obj)); };

function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  const s = db.prepare('SELECT user_id FROM sessions WHERE token=?').get(t);
  return s ? s.user_id : null;
}
function balances(uid) {
  const accs = db.prepare('SELECT * FROM accounts WHERE user_id=? ORDER BY id').all(uid);
  return accs.map(a => {
    const r = db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE -amount END),0) s FROM tx WHERE user_id=? AND account_id=?`).get(uid, a.id);
    return { ...a, balance: a.opening + r.s };
  });
}
function dailyBalance(uid, date) {
  const d = db.prepare('SELECT amount FROM daily WHERE user_id=? AND date=?').get(uid, date);
  if (!d) return null;
  const cash = db.prepare("SELECT id FROM accounts WHERE user_id=? AND kind='cash'").get(uid);
  const r = db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE -amount END),0) s,
    COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE 0 END),0) inn,
    COALESCE(SUM(CASE WHEN kind='out' THEN amount ELSE 0 END),0) outt
    FROM tx WHERE user_id=? AND account_id=? AND date=?`).get(uid, cash.id, date);
  return { amount: d.amount, cashIn: r.inn, cashOut: r.outt, balance: d.amount + r.s };
}
function txList(uid, q) {
  let sql = `SELECT t.*, c.name client_name, c.code client_code, a.name account_name
    FROM tx t JOIN clients c ON c.id=t.client_id JOIN accounts a ON a.id=t.account_id WHERE t.user_id=?`;
  const args = [uid];
  if (q.kind) { sql += ' AND t.kind=?'; args.push(q.kind); }
  if (q.account_id) { sql += ' AND t.account_id=?'; args.push(+q.account_id); }
  if (q.from) { sql += ' AND t.date>=?'; args.push(q.from); }
  if (q.to) { sql += ' AND t.date<=?'; args.push(q.to); }
  if (q.q) { sql += ' AND (c.name LIKE ? OR t.notes LIKE ? OR CAST(c.code AS TEXT)=?)'; args.push('%'+q.q+'%','%'+q.q+'%', q.q); }
  sql += ' ORDER BY t.date DESC, t.id DESC LIMIT 500';
  return db.prepare(sql).all(...args);
}
function statement(uid, from, to, accountId) {
  // بيان الإجمالي بند بند لفترة
  const accs = balances(uid).filter(a => !accountId || a.id === +accountId);
  const rows = accs.map(a => {
    const r = db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE 0 END),0) inn,
      COALESCE(SUM(CASE WHEN kind='out' THEN amount ELSE 0 END),0) outt
      FROM tx WHERE user_id=? AND account_id=? AND date BETWEEN ? AND ?`).get(uid, a.id, from, to);
    const before = db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE -amount END),0) s
      FROM tx WHERE user_id=? AND account_id=? AND date<?`).get(uid, a.id, from);
    const openingIn = a.opening_date && a.opening_date >= from && a.opening_date <= to ? a.opening : 0;
    const end = a.opening + before.s + r.inn - r.outt;
    return { name: a.name, kind: a.kind, in: r.inn, out: r.outt, net: r.inn - r.outt, end, openingNote: openingIn };
  });
  const total = rows.reduce((t, r) => ({ in: t.in+r.in, out: t.out+r.out, net: t.net+r.net, end: t.end+r.end }), {in:0,out:0,net:0,end:0});
  // خزنة اليوم: مجموع أيام الفترة اللي مبلغ اليوم متسجل فيها
  let dayBox = null;
  const cashAcc = db.prepare("SELECT id FROM accounts WHERE user_id=? AND kind='cash'").get(uid);
  if (!accountId || +accountId === cashAcc.id) {
    const days = db.prepare('SELECT date FROM daily WHERE user_id=? AND date BETWEEN ? AND ? ORDER BY date').all(uid, from, to);
    if (days.length) {
      dayBox = days.reduce((t, d) => { const b = dailyBalance(uid, d.date);
        return { in: t.in+b.cashIn, out: t.out+b.cashOut, net: t.net+b.cashIn-b.cashOut, end: t.end+b.balance, days: t.days+1 }; },
        {in:0,out:0,net:0,end:0,days:0});
    }
  }
  return { rows, total, dayBox };
}

const routes = {
  'POST /api/register': (req, res, b) => {
    if (!b.name || !b.phone || !b.password || b.password.length < 6) return json(res, 400, {error:'الاسم ورقم الموبايل وكلمة سر 6 حروف على الأقل'});
    if (db.prepare('SELECT id FROM users WHERE phone=?').get(b.phone)) return json(res, 400, {error:'الرقم ده مسجل قبل كده، سجل دخول'});
    const u = db.prepare('INSERT INTO users(name,phone,pass,created) VALUES(?,?,?,?)').run(b.name, b.phone, hash(b.password), today());
    const uid = u.lastInsertRowid;
    db.prepare("INSERT INTO accounts(user_id,name,kind,opening,opening_date) VALUES(?,'الكاش','cash',0,?)").run(uid, today());
    db.prepare("INSERT INTO accounts(user_id,name,kind,opening,opening_date) VALUES(?,'فودافون كاش','vodafone',0,?)").run(uid, today());
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, uid, today());
    json(res, 200, { token, name: b.name });
  },
  'POST /api/login': (req, res, b) => {
    const u = db.prepare('SELECT * FROM users WHERE phone=?').get(b.phone || '');
    if (!u || !verify(b.password || '', u.pass)) return json(res, 401, {error:'الرقم أو كلمة السر غلط'});
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, u.id, today());
    json(res, 200, { token, name: u.name });
  },
  'POST /api/reset': (req, res, b) => {
    const u = db.prepare('SELECT * FROM users WHERE phone=?').get(b.phone || '');
    if (!u) return json(res, 400, {error:'الرقم ده مش مسجل'});
    if (!b.password || b.password.length < 6) return json(res, 400, {error:'كلمة سر 6 حروف على الأقل'});
    db.prepare('UPDATE users SET pass=? WHERE id=?').run(hash(b.password), u.id);
    json(res, 200, { ok: true });
  },
};

function userRoutes(req, res, b, uid, url) {
  const p = url.pathname, m = req.method;
  const q = Object.fromEntries(url.searchParams);
  if (m==='GET' && p==='/api/home') {
    const accs = balances(uid);
    return json(res,200,{ accounts: accs, total: accs.reduce((s,a)=>s+a.balance,0),
      daily: dailyBalance(uid, today()), today: today() });
  }
  if (m==='POST' && p==='/api/accounts') {
    if (!b.name) return json(res,400,{error:'اكتب اسم الحساب'});
    const r = db.prepare('INSERT INTO accounts(user_id,name,kind,opening,opening_date) VALUES(?,?,?,?,?)')
      .run(uid, b.name, 'bank', +b.opening||0, b.opening_date||today());
    return json(res,200,{id:r.lastInsertRowid});
  }
  if (m==='POST' && p==='/api/accounts/opening') {
    db.prepare('UPDATE accounts SET opening=?, opening_date=? WHERE id=? AND user_id=?')
      .run(+b.opening||0, b.opening_date||today(), b.id, uid);
    return json(res,200,{ok:true});
  }
  if (m==='GET' && p==='/api/clients') {
    let sql='SELECT * FROM clients WHERE user_id=?'; const args=[uid];
    if (q.q) { sql+=' AND (name LIKE ? OR CAST(code AS TEXT)=?)'; args.push(q.q+'%', q.q); }
    sql+=' ORDER BY name';
    const list = db.prepare(sql).all(...args).map(c=>{
      const r=db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind='in' THEN amount ELSE 0 END),0) inn,
        COALESCE(SUM(CASE WHEN kind='out' THEN amount ELSE 0 END),0) outt FROM tx WHERE user_id=? AND client_id=?`).get(uid,c.id);
      return {...c, in:r.inn, out:r.outt};
    });
    return json(res,200,{clients:list});
  }
  if (m==='POST' && p==='/api/clients') {
    if (!b.name || !b.name.trim()) return json(res,400,{error:'اكتب اسم العميل'});
    if (b.name.trim()==='رصيد سابق') return json(res,400,{error:'رصيد سابق ده رصيد بداية عمل، سجله من الحسابات مش عميل'});
    const mx = db.prepare('SELECT COALESCE(MAX(code),0) m FROM clients WHERE user_id=?').get(uid);
    const r = db.prepare('INSERT INTO clients(user_id,name,code,notes) VALUES(?,?,?,?)').run(uid,b.name.trim(),mx.m+1,b.notes||'');
    return json(res,200,{id:r.lastInsertRowid, code:mx.m+1});
  }
  if (m==='POST' && p==='/api/clients/edit') {
    db.prepare('UPDATE clients SET name=?, notes=? WHERE id=? AND user_id=?').run(b.name,b.notes||'',b.id,uid);
    return json(res,200,{ok:true});
  }
  if (m==='POST' && p==='/api/clients/delete') {
    const n = db.prepare('SELECT COUNT(*) c FROM tx WHERE user_id=? AND client_id=?').get(uid,b.id);
    if (n.c) return json(res,400,{error:'العميل له حركات مسجلة، ما ينفعش يتمسح'});
    db.prepare('DELETE FROM clients WHERE id=? AND user_id=?').run(b.id,uid);
    return json(res,200,{ok:true});
  }
  if (m==='POST' && p==='/api/tx') {
    if (!b.client_id) return json(res,400,{error:'لازم تختار عميل من القايمة'});
    if (!(+b.amount>0)) return json(res,400,{error:'اكتب مبلغ صح'});
    const r = db.prepare('INSERT INTO tx(user_id,client_id,account_id,kind,amount,date,notes,created) VALUES(?,?,?,?,?,?,?,?)')
      .run(uid,b.client_id,b.account_id,b.kind,+b.amount,b.date||today(),b.notes||'',today());
    return json(res,200,{id:r.lastInsertRowid});
  }
  if (m==='POST' && p==='/api/tx/edit') {
    const old = db.prepare('SELECT * FROM tx WHERE id=? AND user_id=?').get(b.id,uid);
    if (!old) return json(res,404,{error:'الحركة مش موجودة'});
    if (!b.client_id || !(+b.amount>0)) return json(res,400,{error:'عميل ومبلغ صح لازمين'});
    db.prepare('UPDATE tx SET client_id=?,account_id=?,kind=?,amount=?,date=?,notes=? WHERE id=? AND user_id=?')
      .run(b.client_id,b.account_id,b.kind,+b.amount,b.date,b.notes||'',b.id,uid);
    return json(res,200,{ok:true, flipped: old.kind!==b.kind});
  }
  if (m==='POST' && p==='/api/tx/delete') {
    db.prepare('DELETE FROM tx WHERE id=? AND user_id=?').run(b.id,uid);
    return json(res,200,{ok:true});
  }
  if (m==='GET' && p==='/api/tx') return json(res,200,{tx:txList(uid,q)});
  if (m==='POST' && p==='/api/daily') {
    db.prepare('INSERT INTO daily VALUES(?,?,?) ON CONFLICT(user_id,date) DO UPDATE SET amount=excluded.amount')
      .run(uid, b.date||today(), +b.amount||0);
    return json(res,200,{daily:dailyBalance(uid,b.date||today())});
  }
  if (m==='GET' && p==='/api/movement') {
    const from=q.from||today(), to=q.to||from;
    return json(res,200,{ statement: statement(uid,from,to,q.account_id),
      tx: txList(uid,{...q,from,to}) });
  }
  // الدفتر
  if (m==='POST' && p==='/api/pages') {
    if (!b.image) return json(res,400,{error:'مفيش صورة'});
    const ext = (b.image.match(/^data:image\/(\w+);/)||[])[1] || 'jpg';
    const file = Date.now()+'-'+uid+'.'+ext;
    fs.writeFileSync(path.join(DATA_DIR,'pages',file), Buffer.from(b.image.split(',')[1],'base64'));
    const r = db.prepare('INSERT INTO pages(user_id,file,created) VALUES(?,?,?)').run(uid,file,today());
    return json(res,200,{id:r.lastInsertRowid, ai: !!process.env.GEMINI_API_KEY});
  }
  if (m==='GET' && p==='/api/pages') {
    const list = db.prepare('SELECT * FROM pages WHERE user_id=? ORDER BY id DESC').all(uid).map(pg=>({
      ...pg, entries: db.prepare('SELECT * FROM page_entries WHERE page_id=? AND user_id=? ORDER BY id').all(pg.id,uid)}));
    return json(res,200,{pages:list, ai: !!process.env.GEMINI_API_KEY});
  }
  if (m==='GET' && p.startsWith('/api/pages/img/')) {
    const pg = db.prepare('SELECT * FROM pages WHERE id=? AND user_id=?').get(+p.split('/').pop(),uid);
    if (!pg) { res.writeHead(404); return res.end(); }
    res.writeHead(200,{'Content-Type':'image/'+path.extname(pg.file).slice(1)});
    return res.end(fs.readFileSync(path.join(DATA_DIR,'pages',pg.file)));
  }
  if (m==='POST' && p==='/api/pages/read') {
    const pg = db.prepare('SELECT * FROM pages WHERE id=? AND user_id=?').get(b.page_id,uid);
    if (!pg) return json(res,404,{error:'الصفحة مش موجودة'});
    if (!process.env.GEMINI_API_KEY) return json(res,400,{error:'قراءة الذكاء الاصطناعي لسه مش مفعلة'});
    (async()=>{
      try{
        const img = fs.readFileSync(path.join(DATA_DIR,'pages',pg.file)).toString('base64');
        const mime = 'image/'+path.extname(pg.file).slice(1).replace('jpg','jpeg');
        const clients = db.prepare('SELECT name FROM clients WHERE user_id=?').all(uid).map(c=>c.name).join('، ');
        const hw = db.prepare('SELECT wrong,right FROM handwriting WHERE user_id=? ORDER BY id DESC LIMIT 50').all(uid)
          .map(h=>`«${h.wrong}» معناها «${h.right}»`).join('؛ ');
        const prompt = `اقرأ صفحة دفتر خزينة مكتوبة بخط اليد بالعربية. استخرج كل حركة: اسم العميل، النوع (in وارد / out منصرف)، المبلغ رقمًا، التاريخ بصيغة YYYY-MM-DD (لو مش مكتوب استخدم ${today()})، الخزنة (cash كاش / vodafone فودافون كاش، الافتراضي cash)، ملاحظات. لو أي جزء مش واضح متخمنش: حط unclear=true وسبب في unclear_reason. أسماء عملاء معروفين: ${clients||'لا يوجد'}. تصحيحات خط سابقة: ${hw||'لا يوجد'}. رد JSON فقط: {"entries":[{"client_name":"","kind":"in","amount":0,"date":"","account":"cash","notes":"","unclear":false,"unclear_reason":""}]}`;
        let text=null,lastErr='';
        for (const model of ['gemini-2.5-flash','gemini-2.5-flash-lite','gemini-2.0-flash']){
          const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent',{
            method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':process.env.GEMINI_API_KEY},
            body:JSON.stringify({contents:[{parts:[{text:prompt},{inline_data:{mime_type:mime,data:img}}]}],
              generationConfig:{response_mime_type:'application/json'}})});
          const d = await r.json().catch(()=>({}));
          text = d.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) break;
          lastErr = model+' '+r.status+' '+(d.error?.message||'');
        }
        if (!text) return json(res,502,{error:'القراءة فشلت: '+lastErr});
        const entries = JSON.parse(text).entries||[];
        const accs = db.prepare('SELECT * FROM accounts WHERE user_id=? ORDER BY id').all(uid);
        db.prepare('DELETE FROM page_entries WHERE page_id=? AND user_id=? AND approved=0').run(pg.id,uid);
        for (const e of entries){
          const acc = accs.find(a=>a.kind===(e.account||'cash'))||accs[0];
          db.prepare(`INSERT INTO page_entries(page_id,user_id,client_name,kind,amount,date,account_id,notes,unclear,unclear_reason)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(pg.id,uid,e.client_name||'',e.kind==='in'?'in':'out',+e.amount||0,
            e.date||today(),acc.id,e.notes||'',e.unclear?1:0,e.unclear_reason||'');
        }
        db.prepare('UPDATE pages SET status=? WHERE id=?').run('قيد المراجعة',pg.id);
        json(res,200,{read:entries.length});
      }catch(err){ json(res,502,{error:'القراءة فشلت: '+err.message}); }
    })();
    return;
  }
  if (m==='POST' && p==='/api/pages/entry') {
    if (b.id) db.prepare(`UPDATE page_entries SET client_name=?,kind=?,amount=?,date=?,account_id=?,notes=?,unclear=? WHERE id=? AND user_id=? AND approved=0`)
      .run(b.client_name,b.kind,+b.amount||0,b.date,b.account_id,b.notes||'',b.unclear?1:0,b.id,uid);
    else db.prepare(`INSERT INTO page_entries(page_id,user_id,client_name,kind,amount,date,account_id,notes,unclear,unclear_reason)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(b.page_id,uid,b.client_name,b.kind,+b.amount||0,b.date,b.account_id,b.notes||'',b.unclear?1:0,b.unclear_reason||'');
    return json(res,200,{ok:true});
  }
  if (m==='POST' && p==='/api/pages/entry/delete') {
    db.prepare('DELETE FROM page_entries WHERE id=? AND user_id=? AND approved=0').run(b.id,uid);
    return json(res,200,{ok:true});
  }
  if (m==='POST' && p==='/api/pages/approve') {
    // اعتماد مرن: الكل / وارد بس / منصرف بس / خزنة بعينها
    let sql='SELECT * FROM page_entries WHERE page_id=? AND user_id=? AND approved=0 AND unclear=0'; const args=[b.page_id,uid];
    if (b.kind) { sql+=' AND kind=?'; args.push(b.kind); }
    if (b.account_id) { sql+=' AND account_id=?'; args.push(+b.account_id); }
    const entries = db.prepare(sql).all(...args);
    let done=0;
    for (const e of entries) {
      let c = db.prepare('SELECT * FROM clients WHERE user_id=? AND name=?').get(uid,e.client_name);
      if (!c) { const mx=db.prepare('SELECT COALESCE(MAX(code),0) m FROM clients WHERE user_id=?').get(uid);
        const r=db.prepare('INSERT INTO clients(user_id,name,code) VALUES(?,?,?)').run(uid,e.client_name,mx.m+1);
        c={id:r.lastInsertRowid}; }
      const t = db.prepare('INSERT INTO tx(user_id,client_id,account_id,kind,amount,date,notes,created) VALUES(?,?,?,?,?,?,?,?)')
        .run(uid,c.id,e.account_id,e.kind,e.amount,e.date,e.notes,today());
      db.prepare('UPDATE page_entries SET approved=1, tx_id=? WHERE id=?').run(t.lastInsertRowid,e.id);
      done++;
    }
    const left = db.prepare('SELECT COUNT(*) c FROM page_entries WHERE page_id=? AND approved=0').get(b.page_id);
    db.prepare('UPDATE pages SET status=? WHERE id=?').run(left.c? 'قيد المراجعة':'معتمدة', b.page_id);
    return json(res,200,{approved:done, left:left.c});
  }
  if (m==='POST' && p==='/api/handwriting') {
    db.prepare('INSERT INTO handwriting(user_id,wrong,right,created) VALUES(?,?,?,?)').run(uid,b.wrong,b.right,today());
    return json(res,200,{ok:true});
  }
  json(res,404,{error:'مش موجود'});
}

const server = http.createServer((req,res)=>{
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    let body='';
    req.on('data',c=>{ body+=c; if (body.length>15e6) req.destroy(); });
    req.on('end',()=>{
      let b={}; try{ b=body?JSON.parse(body):{}; }catch(e){}
      const key = req.method+' '+url.pathname;
      if (routes[key]) return routes[key](req,res,b);
      const uid = auth(req);
      if (!uid) return json(res,401,{error:'سجل دخول الأول'});
      try { userRoutes(req,res,b,uid,url); } catch(e){ json(res,500,{error:String(e.message||e)}); }
    });
    return;
  }
  const file = path.join(__dirname,'..','public', url.pathname==='/'?'index.html':url.pathname);
  if (!file.startsWith(path.join(__dirname,'..','public')) || !fs.existsSync(file)) { res.writeHead(404); return res.end('404'); }
  const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.png':'image/png','.json':'application/json'};
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-cache'});
  res.end(fs.readFileSync(file));
});
server.listen(PORT, ()=>console.log('Khazna server on http://localhost:'+PORT));
