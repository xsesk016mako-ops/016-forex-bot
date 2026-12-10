// AUREUS Deriv MT5 bot: server + UI in one file.
// Env: METAAPI_TOKEN (optional, can be typed in the app), APP_KEY (optional access key), PORT
const express = require('express');
const MetaApi = require('metaapi.cloud-sdk').default;
const MAGIC = 777001;
const app = express();
app.use(express.json());

const S = {
  phase: 'disconnected', // disconnected | connecting | ready | error
  mode: 'stopped',       // stopped | paused | playing
  error: '', log: [], symbols: [],
  cfg: { strategy: 'ema', symbol: 'Volatility 75 Index', lot: 0.01, target: 4 },
  stats: { closed: 0, profit: 0 }, info: null, positions: [],
};
let api, account, conn, busy = false, lastCandle = 0, lastBar = 0;
const log = m => { S.log.unshift(new Date().toLocaleTimeString() + '  ' + m); S.log.length = Math.min(S.log.length, 40); console.log(m); };

const HINTS = {
  E_AUTH: 'Login or password rejected. Use the MT5 trading password (not the investor password) and the MT5 login number from your Deriv MT5 account.',
  E_SRV_NOT_FOUND: 'Server name not found. Copy the exact MT5 server name shown on your Deriv MT5 account (e.g. DerivSVG-Server-02).',
  E_RESOURCE_SLOTS: 'MetaApi plan has no free account slot. Remove an old account in your MetaApi dashboard.',
  E_SERVER_TIMEZONE: 'MetaApi is still detecting the server timezone. Wait one minute and press Connect again.',
};
const explain = e => {
  const code = e.details || e.code || '';
  return (HINTS[code] ? HINTS[code] + ' ' : '') + (e.message || String(e));
};

app.use('/api', (req, res, next) => {
  if (process.env.APP_KEY && req.get('x-app-key') !== process.env.APP_KEY) return res.status(401).json({ error: 'Wrong access key' });
  next();
});

app.post('/api/connect', async (req, res) => {
  const { token, login, password, server } = req.body || {};
  const tk = (token || process.env.METAAPI_TOKEN || '').trim();
  if (!tk || !login || !password || !server) return res.status(400).json({ error: 'Fill MetaApi token, MT5 login, password and server.' });
  if (S.phase === 'connecting') return res.json({ ok: true });
  S.phase = 'connecting'; S.error = ''; S.mode = 'stopped'; res.json({ ok: true });
  try {
    if (conn) { try { await conn.close(); } catch (_) {} conn = null; }
    api = new MetaApi(tk);
    const r = await api.metatraderAccountApi.getAccountsWithInfiniteScrollPagination();
    const list = Array.isArray(r) ? r : (r.items || []);
    account = list.find(a => String(a.login) === String(login).trim() && a.server === server.trim());
    if (account) {
      log('Found existing account, reusing it');
    } else {
      log('Registering account with MetaApi');
      account = await api.metatraderAccountApi.createAccount({
        name: 'Deriv ' + login, type: 'cloud-g2', login: String(login).trim(), password,
        server: server.trim(), platform: 'mt5', magic: MAGIC, application: 'MetaApi',
      });
    }
    log('Deploying, this can take up to a minute');
    await account.deploy();
    await account.waitConnected(180);
    conn = account.getStreamingConnection();
    await conn.connect();
    await conn.waitSynchronized({ timeoutInSeconds: 180 });
    S.symbols = (conn.terminalState.specifications || []).map(s => s.symbol).sort();
    S.info = conn.terminalState.accountInformation || null;
    S.phase = 'ready'; log('Connected to ' + server + ' (' + login + ')');
  } catch (e) { S.phase = 'error'; S.error = explain(e); log('Connect failed: ' + S.error); }
});

app.post('/api/config', (req, res) => {
  const c = req.body || {};
  if (['ema', 'rsi', 'boll', 'mom'].includes(c.strategy)) S.cfg.strategy = c.strategy;
  if (c.symbol) S.cfg.symbol = String(c.symbol);
  if (+c.lot > 0) S.cfg.lot = +c.lot;
  if ([3, 4, 5].includes(+c.target)) S.cfg.target = +c.target;
  lastBar = 0; res.json({ ok: true, cfg: S.cfg });
});
const need = (res) => { if (S.phase !== 'ready') { res.status(400).json({ error: 'Connect your MT5 account first.' }); return false; } return true; };
app.post('/api/play', (req, res) => { if (!need(res)) return; if (!S.symbols.includes(S.cfg.symbol)) return res.status(400).json({ error: 'Symbol "' + S.cfg.symbol + '" is not on this server. Pick one from the list.' }); S.mode = 'playing'; log('Playing: ' + S.cfg.strategy + ' on ' + S.cfg.symbol); res.json({ ok: true }); });
app.post('/api/pause', (req, res) => { if (!need(res)) return; S.mode = 'paused'; log('Paused (open trades still close at target)'); res.json({ ok: true }); });
app.post('/api/stop', (req, res) => { S.mode = 'stopped'; log('Stopped'); res.json({ ok: true }); });
app.get('/api/status', (req, res) => res.json(S));

// ---- indicators
const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; const out = [e]; for (let i = 1; i < a.length; i++) { e = a[i] * k + e * (1 - k); out.push(e); } return out; };
const rsi = (a, n = 14) => { let g = 0, l = 0; for (let i = a.length - n; i < a.length; i++) { const d = a[i] - a[i - 1]; d > 0 ? g += d : l -= d; } return l === 0 ? 100 : 100 - 100 / (1 + g / l); };
const signal = (st, c) => {
  const n = c.length; if (n < 40) return null;
  if (st === 'ema') { const f = ema(c, 9), s = ema(c, 21); if (f[n - 2] <= s[n - 2] && f[n - 1] > s[n - 1]) return 'buy'; if (f[n - 2] >= s[n - 2] && f[n - 1] < s[n - 1]) return 'sell'; }
  if (st === 'rsi') { const r = rsi(c); if (r < 30) return 'buy'; if (r > 70) return 'sell'; }
  if (st === 'boll') { const w = c.slice(-20), m = w.reduce((x, y) => x + y) / 20, sd = Math.sqrt(w.reduce((x, y) => x + (y - m) ** 2, 0) / 20); if (c[n - 1] < m - 2 * sd) return 'buy'; if (c[n - 1] > m + 2 * sd) return 'sell'; }
  if (st === 'mom') { if (c[n - 1] > c[n - 2] && c[n - 2] > c[n - 3] && c[n - 3] > c[n - 4]) return 'buy'; if (c[n - 1] < c[n - 2] && c[n - 2] < c[n - 3] && c[n - 3] < c[n - 4]) return 'sell'; }
  return null;
};

async function tick() {
  if (busy || S.phase !== 'ready' || !conn) return; busy = true;
  try {
    const ts = conn.terminalState;
    S.info = ts.accountInformation || null;
    const mine = (ts.positions || []).filter(p => p.magic === MAGIC);
    S.positions = mine.map(p => ({ id: p.id, symbol: p.symbol, type: p.type.replace('POSITION_TYPE_', ''), volume: p.volume, profit: p.profit }));
    if (S.mode === 'stopped') return;
    for (const p of mine) {
      if (p.profit >= S.cfg.target) {
        await conn.closePosition(p.id);
        S.stats.closed++; S.stats.profit += p.profit; log('Closed ' + p.symbol + ' at +$' + p.profit.toFixed(2));
      }
    }
    if (S.mode !== 'playing' || mine.length > 0) return;
    if (Date.now() - lastCandle < 10000) return; lastCandle = Date.now();
    const raw = await account.getHistoricalCandles(S.cfg.symbol, '1m', undefined, 120);
    const bars = raw.sort((a, b) => a.time - b.time);
    const last = +new Date(bars[bars.length - 1].time);
    if (last === lastBar) return;
    const sig = signal(S.cfg.strategy, bars.map(b => b.close));
    if (!sig) return;
    lastBar = last;
    const sp = ts.specification(S.cfg.symbol) || {};
    const step = sp.volumeStep || 0.01, min = sp.minVolume || 0.01, max = sp.maxVolume || 100;
    let vol = Math.min(max, Math.max(min, Math.round(S.cfg.lot / step) * step));
    vol = +vol.toFixed(8);
    const opts = { comment: 'AUREUS', magic: MAGIC };
    const r = sig === 'buy' ? await conn.createMarketBuyOrder(S.cfg.symbol, vol, undefined, undefined, opts)
                            : await conn.createMarketSellOrder(S.cfg.symbol, vol, undefined, undefined, opts);
    log(sig.toUpperCase() + ' ' + vol + ' ' + S.cfg.symbol + ' (' + S.cfg.strategy + ') order ' + (r.orderId || ''));
  } catch (e) { log('Error: ' + (e.message || e)); } finally { busy = false; }
}
setInterval(tick, 3000);

app.get('/', (req, res) => res.type('html').send(PAGE));
app.listen(process.env.PORT || 3000, () => console.log('AUREUS bot up'));

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>AUREUS BOT EA</title>
<style>
:root{--bg:#0a0a0b;--card:#131315;--line:#2a2418;--gold:#e6b947;--tx:#f4efe2;--mut:#8b8576;--red:#e5484d;--grn:#3ddc84}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:16px/1.4 -apple-system,system-ui,sans-serif;padding:env(safe-area-inset-top) 16px calc(90px + env(safe-area-inset-bottom))}
h1{font-size:19px;margin:16px 0}h1 b{color:var(--gold)}
.hero{border:1px solid var(--line);border-radius:18px;padding:34px 12px;text-align:center;background:radial-gradient(circle at 50% 30%,#2b2210,#0a0a0b 70%)}
.hero h2{margin:0;font-size:30px}.hero h2 b{color:var(--gold)}.hero p{margin:4px 0 0;color:var(--mut)}
.state{text-align:center;font-size:26px;margin:22px 0}.dot{display:inline-block;width:12px;height:12px;border-radius:50%;margin-right:10px;background:var(--mut)}
.ctl{display:flex;justify-content:space-around;border-block:1px solid var(--line);padding:22px 0;margin-bottom:16px}
.ctl button{background:none;border:0;color:var(--mut);font-size:15px;display:flex;flex-direction:column;align-items:center;gap:8px}
.ctl i{width:60px;height:60px;border-radius:50%;border:1px solid var(--line);display:grid;place-items:center;font-style:normal;font-size:24px}
.ctl .on i{border-color:var(--gold);border-width:2px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.box{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}.box small{color:var(--mut);display:block}.box span{font-size:19px}
label{display:block;color:var(--mut);margin:14px 0 6px;font-size:14px}
input,select{width:100%;padding:13px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--tx);font-size:16px}
.btn{width:100%;margin-top:16px;padding:14px;border:0;border-radius:12px;background:var(--gold);color:#1a1405;font-weight:700;font-size:16px}
#msg{margin-top:12px;color:var(--red);white-space:pre-wrap}#log{margin-top:16px;color:var(--mut);font-size:13px;white-space:pre-wrap;max-height:200px;overflow:auto}
nav{position:fixed;left:0;right:0;bottom:0;display:flex;background:#0d0d0f;border-top:1px solid var(--line);padding:10px 0 calc(10px + env(safe-area-inset-bottom))}
nav button{flex:1;background:none;border:0;color:var(--mut);font-size:15px}nav .on{color:var(--gold)}
.pg{display:none}.pg.on{display:block}
</style></head><body>
<h1>&#9854; AUREUS <b>BOT EA</b></h1>
<div id="home" class="pg on">
 <div class="hero"><h2>AUREUS <b>EA</b></h2><p>Deriv MT5 auto trader</p></div>
 <div class="state"><span class="dot" id="dot"></span><span id="st">Stopped</span></div>
 <div class="ctl">
  <button id="bStop" onclick="act('stop')"><i style="color:var(--red)">&#9632;</i>Stop</button>
  <button id="bPause" onclick="act('pause')"><i>&#10074;&#10074;</i>Pause</button>
  <button id="bPlay" onclick="act('play')"><i style="color:var(--gold)">&#9654;</i>Play</button>
 </div>
 <div class="box" id="acct" style="margin-bottom:10px;display:none"><small id="acn"></small><span id="acm" style="font-size:14px"></span></div>
 <div class="grid">
  <div class="box"><small>Balance</small><span id="bal">-</span></div><div class="box"><small>Equity</small><span id="eq">-</span></div>
  <div class="box"><small>Open P/L</small><span id="pl">-</span></div><div class="box"><small>Closed by bot</small><span id="cl">0 (+$0.00)</span></div><div class="box"><small>Free margin</small><span id="fm">-</span></div>
 </div>
 <div id="msg"></div><div id="log"></div>
</div>
<div id="settings" class="pg">
 <label>Access key (only if you set APP_KEY)</label><input id="key" type="password">
 <label>MetaApi token</label><input id="token" type="password" placeholder="From app.metaapi.cloud">
 <label>MT5 login (Deriv)</label><input id="login" inputmode="numeric">
 <label>MT5 trading password</label><input id="pass" type="password">
 <label>MT5 server (exact name from Deriv)</label><input id="server" list="srv" placeholder="DerivSVG-Server-02">
 <datalist id="srv"><option>DerivSVG-Server</option><option>DerivSVG-Server-02</option><option>DerivSVG-Server-03</option><option>DerivBVI-Server</option><option>DerivBVI-Server-02</option><option>Deriv-Server</option><option>Deriv-Server-02</option><option>Deriv-Demo</option></datalist>
 <button class="btn" onclick="connect()">Connect account</button>
 <label>Strategy</label>
 <select id="strategy"><option value="ema">EMA 9/21 crossover (M1)</option><option value="rsi">RSI 14 reversal (M1)</option><option value="boll">Bollinger band bounce (M1)</option><option value="mom">3-candle momentum (M1)</option></select>
 <label>Symbol</label><input id="symbol" list="syms" value="Volatility 75 Index"><datalist id="syms"></datalist>
 <label>Lot size</label><input id="lot" type="number" step="0.01" value="0.01">
 <label>Close each trade at profit</label>
 <select id="target"><option value="3">$3</option><option value="4" selected>$4</option><option value="5">$5</option></select>
 <button class="btn" onclick="save()">Save settings</button>
 <div id="smsg" style="margin-top:12px;white-space:pre-wrap"></div>
</div>
<nav><button id="n1" class="on" onclick="tab('home')">Home</button><button id="n2" onclick="tab('settings')">Settings</button></nav>
<script>
const $=i=>document.getElementById(i);let inited=false;
const H=()=>({'Content-Type':'application/json','x-app-key':$('key').value||sessionStorage.k||''});
function tab(t){['home','settings'].forEach(x=>$(x).classList.toggle('on',x==t));$('n1').classList.toggle('on',t=='home');$('n2').classList.toggle('on',t=='settings')}
async function post(u,b){const r=await fetch('/api/'+u,{method:'POST',headers:H(),body:JSON.stringify(b||{})});return r.json()}
async function act(a){const r=await post(a);$('msg').textContent=r.error||''}
async function connect(){sessionStorage.k=$('key').value;$('smsg').style.color='var(--gold)';$('smsg').textContent='Connecting... this can take up to a minute.';
 const r=await post('connect',{token:$('token').value,login:$('login').value,password:$('pass').value,server:$('server').value});
 if(r.error){$('smsg').style.color='var(--red)';$('smsg').textContent=r.error}}
async function save(){await post('config',{strategy:$('strategy').value,symbol:$('symbol').value.trim(),lot:$('lot').value,target:$('target').value});$('smsg').style.color='var(--grn)';$('smsg').textContent='Saved'}
async function poll(){try{const r=await fetch('/api/status',{headers:H()});const s=await r.json();if(s.error&&!s.phase){$('msg').textContent=s.error;return}
 if(!inited){$('strategy').value=s.cfg.strategy;$('symbol').value=s.cfg.symbol;$('lot').value=s.cfg.lot;$('target').value=s.cfg.target;inited=true}
 $('syms').innerHTML=s.symbols.map(x=>'<option>'+x+'</option>').join('');
 const m={playing:['Playing','var(--grn)'],paused:['Paused','var(--gold)'],stopped:['Stopped','var(--red)']}[s.mode];
 $('st').textContent=s.phase=='ready'?m[0]:(s.phase=='connecting'?'Connecting...':s.phase=='error'?'Connection error':'Not connected');
 $('dot').style.background=s.phase=='ready'?m[1]:'var(--mut)';
 ['Stop','Pause','Play'].forEach(x=>$('b'+x).classList.toggle('on',s.mode==x.toLowerCase().replace('play','playing').replace('stop','stopped').replace('pause','paused')));
 if(s.info){const i=s.info,c=(i.currency||'USD')+' ',f=v=>c+Number(v).toFixed(2);$('bal').textContent=f(i.balance);$('eq').textContent=f(i.equity);$('fm').textContent=f(i.freeMargin);$('acct').style.display='block';const real=String(i.tradeMode||'').indexOf('REAL')>-1;$('acn').textContent=(real?'Live real account':'Demo account')+' - login '+i.login;$('acm').textContent=(i.name||'')+' | '+(i.server||'')+' | 1:'+i.leverage}
 const pl=s.positions.reduce((a,p)=>a+p.profit,0);$('pl').textContent=(pl>=0?'+':'-')+(s.info?s.info.currency+' ':'$')+Math.abs(pl).toFixed(2);
 $('cl').textContent=s.stats.closed+' (+$'+s.stats.profit.toFixed(2)+')';
 $('log').textContent=s.log.join('\\n');
 if(s.phase=='error'){$('msg').textContent=s.error;$('smsg').style.color='var(--red)';$('smsg').textContent=s.error}
 else if(s.phase=='ready'&&$('smsg').textContent.startsWith('Connecting')){$('smsg').style.color='var(--grn)';$('smsg').textContent='Connected';tab('home')}
 }catch(e){}}
setInterval(poll,2500);poll();
</script></body></html>`;
