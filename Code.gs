/*
 * Nice Timing 서버 기록기 (Google Apps Script)
 * - 프리장 시작(한국 17~18시)부터 한국 새벽 1시까지 1분마다, 이후 정규장 마감까지 5분마다
 *   앱과 같은 점수 공식으로 두 가지 1~5위를 기록합니다.
 *   P = 앱 '우선순위' 탭과 같은 조건(필터 통과) / A = VWAP 조건을 빼고 같은 점수로 본 상위 5위(필터 제외 종목 확인용)
 * - 애프터 종료 10분 뒤(한국 10:10, 서머타임 09:10), 그날 5위 안에 들었던 종목의 1분봉 전체를 받아
 *   상승 구간·총 상승 시간·고점 대비 −8% 이탈과 회복 여부를 정산합니다.
 * - 웹 앱(doGet)으로 배포하면 Nice Timing '복기' 탭이 결과를 불러옵니다.
 *
 * 설치: 프로젝트 설정 → 스크립트 속성에 ALPACA_KEY, ALPACA_SECRET 추가 → setup 실행 → 웹 앱 배포
 */

// ---------- 설정 (앱 기본값과 같게) ----------
const CFG = {
  pmin: 0.5, pmax: 15, chg: 20, cand: 8, minDv: 200000, m5: 5, vr: 2, vs: 3, strict: 0,
  vwapTrend: 1, vwapMax: 25, maxSpread: 2, feed: 'sip',
  focusEndKST: 1,          // 한국 새벽 1시까지 1분 간격
  fullEveryEarly: 2,       // 프리장 첫 2시간: 전 종목 스캔 2분마다
  fullEveryFocus: 3,       // 이후 새벽 1시까지: 3분마다
  fullEveryLate: 15,       // 새벽 1시 이후: 15분마다
  earlyHours: 2,
  budgetMin: 75,           // 하루 실행 시간이 이 분을 넘으면 자동으로 간격을 늘림 (무료 한도 90분)
  keepDays: 45,
  th: 8,                   // 고점 대비 이탈 기준 (%)
  maxTrack: 50,            // 하루 추적 종목 한도 (필터 통과 종목은 60까지 허용)
  etfUrl: 'https://logi5192.github.io/surge-scanner/etf.json'
};
const DATA = 'https://data.alpaca.markets';
const TZE = 'America/New_York', TZK = 'Asia/Seoul';
const H_RANK = ['거래일', '한국시각', 'ms', '구간', '순위', '종목', '점수', '전일대비%', '가격', 'VWAP이격%', '거래량배수', '목록', '제외사유'];
const H_RUN = ['한국시각', '거래일', '모드', '전종목', '실행ms', '호출', '후보', '상위5', '메모'];
const H_DAY = ['거래일', '순위시작행', '순위끝행', '기록횟수', '실행분', '호출', '상태', '메모'];
const H_SUM = ['거래일', '종목', '그룹', '처음진입', '마지막', '필터통과5위(분)', '최고순위', '진입횟수', '필터제외5위(분)', '제외사유', '진입가', '진입시%', '고점', '종가', '종가%', '−8%이탈', '회복', '총상승(분)', '출처'];
const H_ANA = ['거래일', '종목', '출처', '분석JSON'];

// ---------- 공통 ----------
const props = () => PropertiesService.getScriptProperties();
const cache = () => CacheService.getScriptCache();
let CALLS = 0;
function getJ(k, d) { const v = props().getProperty(k); if (v == null) return d; try { return JSON.parse(v) } catch (e) { return d } }
function setJ(k, v) { props().setProperty(k, JSON.stringify(v)) }
// 스크립트 속성은 값 하나에 9KB 한도 → 큰 값은 나눠 저장
function setBigJ(k, v) { const s = JSON.stringify(v), p = props(), n = Math.ceil(s.length / 8000) || 1, m = {}; for (let i = 0; i < n; i++) m[k + '_' + i] = s.slice(i * 8000, (i + 1) * 8000); m[k + '_n'] = String(n); const old = +(p.getProperty(k + '_n') || 0); p.setProperties(m); for (let i = n; i < old; i++) p.deleteProperty(k + '_' + i) }
function getBigJ(k, d) { const p = props(), n = +(p.getProperty(k + '_n') || 0); if (!n) return d; let s = ''; for (let i = 0; i < n; i++) { const v = p.getProperty(k + '_' + i); if (v == null) return d; s += v } try { return JSON.parse(s) } catch (e) { return d } }
function fmt(t, tz, p) { return Utilities.formatDate(new Date(t), tz, p) }
function etp(t) { const s = fmt(t, TZE, 'yyyy-MM-dd-HH-mm-ss').split('-'); return { y: +s[0], mo: +s[1], d: +s[2], h: +s[3], mi: +s[4], s: +s[5], date: s[0] + '-' + s[1] + '-' + s[2] } }
function etOff(t) { const p = etp(t); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000 }
function etAt(date, h, m) { const a = date.split('-').map(Number), g = Date.UTC(a[0], a[1] - 1, a[2], h, m || 0); return g - etOff(g + 5 * 36e5) }
const kst = t => fmt(t, TZK, 'HH:mm');
const kstFull = t => fmt(t, TZK, 'yyyy-MM-dd HH:mm');
const iso = ms => new Date(ms).toISOString();
const cl = x => Math.max(0, Math.min(1, x));
const tt = x => typeof x.t === 'number' ? x.t : Date.parse(x.t);
const T = v => "'" + v; // 시트가 날짜·시각으로 바꾸지 않도록 텍스트로 저장
function qs(o) { return Object.keys(o).filter(k => o[k] != null && o[k] !== '').map(k => k + '=' + (k === 'symbols' ? o[k] : encodeURIComponent(o[k]))).join('&') }
function keys_() { const p = props(); return { k: p.getProperty('ALPACA_KEY') || '', s: p.getProperty('ALPACA_SECRET') || '', live: (p.getProperty('ACCT') || 'paper') === 'live' } }
function hdrs() { const k = keys_(); return { 'APCA-API-KEY-ID': k.k, 'APCA-API-SECRET-KEY': k.s } }
function tradeBase() { return keys_().live ? 'https://api.alpaca.markets' : 'https://paper-api.alpaca.markets' }
function parseRes(r, url) {
  const c = r.getResponseCode(), t = r.getContentText();
  if (c !== 200) throw new Error('Alpaca ' + c + (c === 401 || c === 403 ? ' 키 확인 필요' : '') + ' · ' + t.slice(0, 160) + ' · ' + url.split('?')[0]);
  return JSON.parse(t)
}
function apiGet(url) { CALLS++; return parseRes(UrlFetchApp.fetch(url, { headers: hdrs(), muteHttpExceptions: true }), url) }
function apiAll(urls) {
  if (!urls.length) return []; CALLS += urls.length; const h = hdrs();
  const rs = UrlFetchApp.fetchAll(urls.map(u => ({ url: u, headers: h, muteHttpExceptions: true })));
  return rs.map((r, i) => parseRes(r, urls[i]))
}
// URL 길이 2KB 제한: 종목을 글자 수 기준으로 나눈다
function chunkSyms(syms, maxLen) { const out = []; let cur = [], len = 0; for (const s of syms) { if (len + s.length + 1 > (maxLen || 1600) && cur.length) { out.push(cur); cur = []; len = 0 } cur.push(s); len += s.length + 1 } if (cur.length) out.push(cur); return out }
function putBig(key, str, sec) { const c = cache(), n = Math.ceil(str.length / 90000) || 1, m = {}; for (let i = 0; i < n; i++) m[key + ':' + i] = str.slice(i * 90000, (i + 1) * 90000); m[key + ':n'] = String(n); c.putAll(m, sec || 21600) }
function getBig(key) { const c = cache(), n = +c.get(key + ':n'); if (!n) return null; const ks = []; for (let i = 0; i < n; i++)ks.push(key + ':' + i); const g = c.getAll(ks); let s = ''; for (const k of ks) { if (g[k] == null) return null; s += g[k] } return s }

function getBars(syms, tf, start, end, adj) {
  const out = {}; if (!syms.length) return out;
  for (const ch of chunkSyms(syms, 1200)) {
    let tok = null, pg = 0;
    do {
      const q = { symbols: ch.join(','), timeframe: tf, start: start, end: end || '', limit: 10000, feed: CFG.feed, adjustment: adj || 'raw', sort: 'asc', page_token: tok || '' };
      const j = apiGet(DATA + '/v2/stocks/bars?' + qs(q));
      for (const s in (j.bars || {})) (out[s] = out[s] || []).push(...j.bars[s].map(b => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, vw: b.vw })));
      tok = j.next_page_token; pg++
    } while (tok && pg < 20)
  }
  return out
}
function snaps(syms) {
  const out = {}; const urls = chunkSyms(syms, 1600).map(ch => DATA + '/v2/stocks/snapshots?' + qs({ symbols: ch.join(','), feed: CFG.feed }));
  for (let i = 0; i < urls.length; i += 30) for (const j of apiAll(urls.slice(i, i + 30))) Object.assign(out, j.snapshots || j);
  return out
}

// ---------- 시트 ----------
function book() { const id = props().getProperty('SHEET_ID'); return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet() }
function sheet(name, hdr) { const b = book(); let x = b.getSheetByName(name); if (!x) { x = b.insertSheet(name); x.getRange(1, 1, 1, hdr.length).setValues([hdr]); x.setFrozenRows(1) } return x }
function append(name, hdr, rows) { if (!rows.length) return 0; const x = sheet(name, hdr), r0 = x.getLastRow() + 1; x.getRange(r0, 1, rows.length, rows[0].length).setValues(rows); return r0 }

// ---------- 종목 목록 / ETF 제외 (앱과 같은 규칙) ----------
const ETF_TK = new Set('SOXL SOXS TQQQ SQQQ SPXL SPXS SPXU UPRO TNA TZA LABU LABD FNGU FNGD NVDL NVDU NVDD TSLL TSLQ TSLZ TSLS UVXY UVIX SVIX SVXY VXX SPY QQQ IWM DIA ARKK BITX MSTU MSTX MSTZ CONL AMDL NUGT DUST JNUG JDST GUSH DRIP BOIL KOLD UCO SCO YINN YANG TMF TMV SOXX SMH XLF XLE XBI KRE ETHU BITO IBIT FBTC GBTC ETHA QID QLD SSO SDS SH PSQ DPST NAIL CURE FAS FAZ ERX ERY TECL TECS WEBL WEBS HIBL HIBS BULZ'.split(' '));
const ETF_RX = /\b(ETF|ETN|ETP|Fund|ProShares|Direxion|iShares|SPDR|Vanguard|WisdomTree|GraniteShares|Leveraged|Inverse|UltraPro|UltraShort|T-?Rex|Defiance|YieldMax|Tradr|Roundhill|MicroSectors|Daily Target|[2-5]X Long|[2-5]X Short|Bull [1-5]X|Bear [1-5]X)\b/i;
const WR_RX = /\b(Warrants?|Units?|Rights?|Notes? due|Preferred|Depositary Shares? Representing)\b/i;
function universe(td) {
  const ck = 'univ:' + td, hit = getBig(ck); if (hit) return hit.split(',');
  let ex = new Set(ETF_TK);
  try { const r = UrlFetchApp.fetch(CFG.etfUrl, { muteHttpExceptions: true }); if (r.getResponseCode() === 200) { const j = JSON.parse(r.getContentText()); for (const s of (j.etf || []).concat(j.test || [])) ex.add(s) } } catch (e) { }
  const a = apiGet(tradeBase() + '/v2/assets?status=active&asset_class=us_equity');
  const list = a.filter(x => x.tradable && ['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'BATS'].includes(x.exchange) && /^[A-Z]{1,5}$/.test(x.symbol) && !ex.has(x.symbol) && !ETF_RX.test(x.name || '') && !WR_RX.test(x.name || '')).map(x => x.symbol);
  putBig(ck, list.join(','));
  return list
}

// ---------- 지표·점수 (앱 index.html과 같은 공식) ----------
function buckets(b) {
  const out = []; let pv = 0, vv = 0;
  for (const x of b) { const t = tt(x), k = t - t % 3e5, tp = x.vw || (x.h + x.l + x.c) / 3; pv += tp * x.v; vv += x.v; let o = out[out.length - 1]; if (!o || o.t !== k) { o = { t: k, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v }; out.push(o) } else { o.h = Math.max(o.h, x.h); o.l = Math.min(o.l, x.l); o.c = x.c; o.v += x.v } o.vw = vv ? pv / vv : x.c }
  return out
}
function metrics(price, b, now, td) {
  const r = { m5: 0, prev: 0, best: 0, spike: 0, start: null, runStart: 0, low35: 0, vwap: 0, above: false, vwapDist: 0, vwapSlope: 0, vwapUp: false, vwapOver: false, priceFade: false, vwapBad: true, pmHigh: 0, dayHigh: 0, volToday: 0, bk: [] };
  if (!b || !b.length) return r; const o930 = etAt(td, 9, 30); let pv = 0, vv = 0, ph = 0, dh = 0;
  for (const x of b) { const tp = x.vw || (x.h + x.l + x.c) / 3; pv += tp * x.v; vv += x.v; if (x.h > dh) dh = x.h; if (tt(x) < o930) ph = Math.max(ph, x.h) }
  r.volToday = vv; r.vwap = vv ? pv / vv : 0; r.above = r.vwap > 0 && price >= r.vwap; r.vwapDist = r.vwap > 0 ? (price / r.vwap - 1) * 100 : 0; r.pmHigh = ph; r.dayHigh = dh;
  const k = buckets(b); r.bk = k; const cur = k[k.length - 1];
  if (k.length >= 2) { const curVw = r.vwap || cur.vw, p1 = k[k.length - 2].vw, p3 = k[Math.max(0, k.length - 4)].vw; r.vwapSlope = p3 > 0 ? (curVw / p3 - 1) * 100 : 0; r.vwapUp = curVw > 0 && (curVw >= p1 * 0.9995) && (k.length < 4 || curVw > p3 * 1.0005) }
  else if (k.length === 1) { r.vwapSlope = cur.o > 0 ? (r.vwap / cur.o - 1) * 100 : 0; r.vwapUp = r.vwap > 0 && price >= r.vwap && price >= cur.o }
  if (now - cur.t <= 10 * 6e4) { r.m5 = (price / cur.o - 1) * 100; const pr = k[k.length - 2]; if (pr && cur.t - pr.t <= 3e5) r.prev = (pr.c / pr.o - 1) * 100; const pri = k.slice(-7, -1).map(x => x.v), avg = pri.length ? pri.reduce((a, c) => a + c, 0) / pri.length : 0, frac = Math.max(Math.min((now - cur.t) / 3e5, 1), 0.4); r.spike = avg > 0 ? cur.v / (avg * frac) : 0 }
  r.best = Math.max(r.m5, r.prev);
  r.reclaim = false; if (r.above && k.length >= 3) { for (const j of [k.length - 2, k.length - 3]) { const x = k[j]; if (x && x.vw && x.c < x.vw) { r.reclaim = true; break } } }
  r.priceFade = (r.m5 <= -3 && r.prev < 0); r.vwapOver = r.vwap > 0 && r.vwapDist > CFG.vwapMax; r.vwapBad = !r.above || !r.vwapUp || r.vwapOver || r.priceFade;
  const st = k.filter(x => now - x.t <= 60 * 6e4).find(x => (x.h / x.o - 1) * 100 >= CFG.m5); if (st) { r.start = st.t; r.runStart = (price / st.o - 1) * 100 }
  const r35 = k.filter(x => now - x.t <= 35 * 6e4); if (r35.length) { const lo = Math.min(...r35.map(x => x.l)); r.low35 = lo > 0 ? (price / lo - 1) * 100 : 0 }
  return r
}
function bandOf(p) { if ((p >= 0.5 && p < 1) || (p >= 2 && p < 5)) return 'good'; if (p >= 1 && p < 2) return 'warn'; return '' }
function score(r, now, open, neg) {
  r.stale = r.lt ? (now - r.lt) / 6e4 : 0; r.illiq = (r.dv || 0) < CFG.minDv; r.halt = CFG.feed !== 'iex' && open && r.stale >= 3 && !r.illiq; r.wide = r.spr != null && r.spr > CFG.maxSpread; r.fade = r.dayHigh > 0 ? (r.price / r.dayHigh - 1) * 100 : 0; r.faded = r.fade <= -15;
  const fresh = r.start ? (now - r.start) / 6e4 : 999; r.late = !!r.start && (fresh > 30 || r.runStart >= 30); const b = bandOf(r.price);
  const vwPts = r.reclaim ? 5 : (r.above && r.vwapUp && !r.vwapOver && !r.priceFade) ? 10 : (!r.above ? -10 : (!r.vwapUp || r.priceFade ? -8 : 0));
  const p = { m5: 30 * cl(r.best / 10), vol: 20 * cl(Math.log2(Math.max(r.vr, 1)) / Math.log2(10)), chg: 15 * cl(r.chg / 100), spike: 10 * cl(Math.log2(Math.max(r.spike, 1)) / Math.log2(10)), fresh: fresh <= 15 ? 10 : fresh <= 30 ? 5 : 0, vwap: vwPts, band: b === 'good' ? 10 : b === 'warn' ? -10 : 0, late: r.late ? -10 : 0, halt: r.halt ? -15 : 0, spread: r.wide ? -10 : 0, fade: r.faded ? -8 : 0, news: neg ? -15 : 0 };
  return Math.round(Math.max(0, Math.min(100, Object.keys(p).reduce((a, k) => a + p[k], 0))))
}
// 필터에서 빠진 이유
function whyOut(r) { return r.illiq ? '거래대금 부족' : !r.above ? 'VWAP 아래' : r.vwapOver ? 'VWAP 과이격' : r.priceFade ? '가격 반락' : !r.vwapUp ? 'VWAP 횡보·하락' : '' }
// 우선순위 탭 조건 (앱의 inTab('pri'))
function inPri(r) { if (r.illiq) return false; if (CFG.vwapTrend && r.vwapBad && !r.reclaim) return false; const c = r.chg >= CFG.chg, m = r.best >= CFG.m5, v = r.vr >= CFG.vr || r.spike >= CFG.vs; return CFG.strict ? (c && m && v) : c }
function refClose(sn, td) { const c = [sn.dailyBar, sn.prevDailyBar].filter(x => x && etp(Date.parse(x.t)).date < td).sort((a, b) => Date.parse(b.t) - Date.parse(a.t)); return c.length ? c[0].c : 0 }
function lastPx(sn) { let p = 0, t = 0; const lt = sn.latestTrade, mb = sn.minuteBar; if (lt) { p = lt.p; t = Date.parse(lt.t) } if (mb && Date.parse(mb.t) > t) { p = mb.c; t = Date.parse(mb.t) } return [p, t] }

// ---------- 뉴스 악재 태그 (앱과 같은 규칙) ----------
const NEG = [[/\b(public offering|registered direct|private placement|pricing of|priced (an |its |a )?(\$[\d.]+ ?million )?(public |private )?(offering|placement)|offering of|unit offering|warrant inducement|securities purchase agreement)\b/i, '증자'],
[/\b(at[- ]the[- ]market|ATM (program|offering|facility)|equity distribution agreement|shelf registration)\b/i, 'ATM'],
[/\b(reverse (stock )?split|share consolidation)\b/i, '병합'], [/\b(delist\w*|deficiency|non-?compliance|minimum bid|hearing panel)\b/i, '상폐 경고'], [/\b(bankrupt\w*|chapter 11|going concern)\b/i, '파산 위험']];
const POS = [[/\b(FDA|clinical|trial|phase (1|2|3|I{1,3})|topline|approval|clearance|orphan drug|breakthrough therapy)\b/i, 'FDA·임상'], [/\b(acquire[sd]?|acquisition|merger|buyout|takeover)\b/i, '인수합병'],
[/\b(contract|purchase order|awarded?|secures?|wins|order for|supply agreement)\b/i, '계약'], [/\b(earnings|revenue|results|quarter|guidance)\b/i, '실적'],
[/\b(partnership|partners with|collaborat\w*|joint venture|MOU|alliance)\b/i, '제휴'], [/\b(launch\w*|unveil\w*|patent|introduces)\b/i, '출시·특허'],
[/\b(AI|artificial intelligence|bitcoin|crypto\w*|blockchain|quantum|nuclear|drone|robot\w*|stablecoin)\b/i, '테마'],
[/\b(dividend)\b/i, '배당'],
[/\b(why is|shares are (trading|moving)|stock is (soaring|surging|jumping|spiking|trading higher)|(premarket|mid-day|after-hours) movers|top gainers)\b/i, '급등 설명']];
function tagOf(t) { for (const [rx, g] of NEG) if (rx.test(t)) return { tag: g, neg: true }; for (const [rx, g] of POS) if (rx.test(t)) return { tag: g, neg: false }; return { tag: '뉴스', neg: false } }
function fetchNews(syms, start, end, maxPages) {
  const out = {}; for (const s of syms) out[s] = [];
  for (const ch of chunkSyms(syms, 1200)) {
    let tok = null, pg = 0;
    do {
      const j = apiGet(DATA + '/v1beta1/news?' + qs({ symbols: ch.join(','), start: start, end: end || '', limit: 50, sort: 'desc', page_token: tok || '' }));
      for (const a of (j.news || [])) for (const s of (a.symbols || [])) if (out[s] && !out[s].some(x => x.id === a.id)) out[s].push(Object.assign({ id: a.id, h: a.headline || '', t: Date.parse(a.created_at), u: /^https?:/.test(a.url || '') ? a.url : '', src: a.source || '' }, tagOf((a.headline || '') + ' ' + (a.summary || ''))));
      tok = j.next_page_token; pg++
    } while (tok && pg < (maxPages || 3))
  }
  return out
}

// ---------- 복기 분석: 상승 구간 · 총 상승 시간 · 고점 대비 −th% 이탈 (앱과 같은 함수) ----------
// bars: 1분봉 [{t,o,h,l,c,v}] (거래일 04:00~20:00 ET), 종가 기준. sess: {pre:04:00, open:09:30, close:16:00, end:20:00} ms
function analyzeBars(bars, pc, sess, th, news) {
  th = (th || 8) / 100; const R = { pc: pc, th: th * 100, n: bars.length, legs: [], breaks: [], rise: { ah0: 0, pre: 0, reg: 0, post: 0, all: 0 }, ser: [] };
  const t0 = sess.ah0 || sess.pre, B = bars.filter(b => b.t >= t0 && b.t < sess.end && b.c > 0 && (b.t >= sess.pre || b.t < (sess.ah0e || sess.pre))); if (!B.length) return R;
  const sesOf = t => t < sess.pre ? 'ah0' : t < sess.open ? 'pre' : t < sess.close ? 'reg' : 'post';

  let vol = 0, dv = 0, hi = null, lo = null, preHi = null, regOpen = null, close = null;
  for (const b of B) {
    if (b.t < sess.pre) continue;
    vol += b.v; dv += b.v * (b.vw || b.c);
    if (!hi || b.h > hi.p) hi = { t: b.t, p: b.h }; if (!lo || b.l < lo.p) lo = { t: b.t, p: b.l };
    if (b.t < sess.open && (!preHi || b.h > preHi.p)) preHi = { t: b.t, p: b.h };
    if (regOpen == null && b.t >= sess.open && b.t < sess.close) regOpen = { t: b.t, p: b.o };
    if (b.t < sess.close) close = { t: b.t, p: b.c }
  }
  const T0 = B.find(b => b.t >= sess.pre), ah = B.filter(b => b.t < sess.pre);
  R.ahPrev = ah.length ? { p: ah[ah.length - 1].c, hi: Math.max(...ah.map(b => b.h)), pct: pc ? (ah[ah.length - 1].c / pc - 1) * 100 : null } : null;
  if (!T0) return R;
  Object.assign(R, { gap: pc ? (T0.o / pc - 1) * 100 : null, first: { t: T0.t, p: T0.o }, last: { t: B[B.length - 1].t, p: B[B.length - 1].c }, hi: hi, lo: lo, preHi: preHi, regOpen: regOpen, close: close, vol: vol, dv: dv });
  // 지그재그: 반대 방향으로 th% 움직이면 구간 종료 → 상승 구간 = 고점 대비 −th% 이탈 전까지의 상승 흐름
  const ok = b => b.c * b.v >= 1000; // 1분 거래대금 $1천 미만 체결은 고점·저점 판정에서 제외(잡음)
  let dir = 0, piv = { t: B[0].t, p: B[0].c }, ext = null, hiT = { t: B[0].t, p: B[0].c }, loT = { t: B[0].t, p: B[0].c };
  // 구간 시작 = 저점(고점) 근처(3% 이내)를 마지막으로 떠난 시점 → 횡보 시간은 상승 시간에 넣지 않는다
  const depart = (a, b) => { const up = b.p > a.p; let s = a.t, p = a.p; for (const x of B) { if (x.t < a.t || x.t > b.t) continue; if (up ? x.c <= a.p * 1.03 : x.c >= a.p * 0.97) { s = x.t; p = x.c } } return { t: s, p: p } };
  const ov = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c)) / 6e4, ahE = sess.ah0e || sess.pre;
  const trade = (a, b) => ov(a, b, t0, ahE) + ov(a, b, sess.pre, sess.end); // 장이 닫힌 밤 시간(20:00~04:00)은 빼고 센다
  const push = (a, b, done) => { const d = depart(a, b), pct = (b.p / a.p - 1) * 100; R.legs.push({ s: d.t, e: b.t, p0: a.p, p1: b.p, low: a.t, pct: pct, min: Math.round(trade(d.t, b.t)), up: pct > 0, done: done }) };
  for (const b of B) {
    if (!ok(b)) continue; const cur = { t: b.t, p: b.c };
    if (dir === 0) {
      if (cur.p > hiT.p) hiT = cur; if (cur.p < loT.p) loT = cur;
      if (cur.p >= loT.p * (1 + th)) { dir = 1; piv = loT; ext = cur }
      else if (cur.p <= hiT.p * (1 - th)) { dir = -1; piv = hiT; ext = cur }
      continue
    }
    if (dir === 1) { if (cur.p > ext.p) ext = cur; else if (cur.p <= ext.p * (1 - th)) { push(piv, ext, true); piv = ext; ext = cur; dir = -1 } }
    else { if (cur.p < ext.p) ext = cur; else if (cur.p >= ext.p * (1 + th)) { push(piv, ext, true); piv = ext; ext = cur; dir = 1 } }
  }
  if (dir !== 0 && ext) push(piv, ext, false);
  // 상승 구간 시간을 세션별로 나눠 합산
  for (const g of R.legs) if (g.up) { R.rise.ah0 += ov(g.s, g.e, t0, ahE); R.rise.pre += ov(g.s, g.e, sess.pre, sess.open); R.rise.reg += ov(g.s, g.e, sess.open, sess.close); R.rise.post += ov(g.s, g.e, sess.close, sess.end) }
  for (const k of ['ah0', 'pre', 'reg', 'post']) R.rise[k] = Math.round(R.rise[k]); R.rise.all = R.rise.ah0 + R.rise.pre + R.rise.reg + R.rise.post;
  // 고점 대비 −th% 이탈 → 그 고점을 다시 넘었는가
  let P = null, brk = null;
  for (const b of B) {
    if (!ok(b)) continue; const c = b.c;
    if (P == null || c > P.p) { if (brk && brk.rt == null) { brk.rt = b.t; brk.rmin = Math.round(trade(brk.bt, b.t)) } P = { t: b.t, p: c }; brk = null; continue }
    if (!brk && c <= P.p * (1 - th)) { brk = { pt: P.t, pp: P.p, bt: b.t, bp: c, ses: sesOf(b.t), low: c, lowT: b.t, rt: null, rmin: null }; R.breaks.push(brk) }
    if (brk && brk.rt == null && c < brk.low) { brk.low = c; brk.lowT = b.t }
  }
  const lastC = R.last.p;
  for (const x of R.breaks) { x.lowPct = (x.low / x.pp - 1) * 100; x.endPct = (lastC / x.pp - 1) * 100; x.fromBrk = (lastC / x.bp - 1) * 100 }
  // 차트용 1분 종가 (거래일 04:00 기준 분 오프셋)
  R.ser = B.map(b => [Math.round((b.t - sess.pre) / 6e4), +b.c.toPrecision(5)]);
  R.sess = sess; R.news = (news || []).filter(a => a.t >= sess.pre - 12 * 36e5 && a.t < sess.end).slice(0, 12).map(a => ({ t: a.t, h: a.h, tag: a.tag, neg: a.neg, u: a.u, src: a.src }));
  return R
}

// ---------- 거래일 준비 ----------
function calendar(from, to) {
  const a = apiGet(tradeBase() + '/v2/calendar?' + qs({ start: from, end: to })), hm = v => { v = String(v || '').replace(':', ''); return [+v.slice(0, 2), +v.slice(2, 4)] };
  return a.map(x => ({ date: x.date, o: hm(x.open), c: hm(x.close), so: x.session_open ? hm(x.session_open) : [4, 0], sc: x.session_close ? hm(x.session_close) : [20, 0] }))
}
function dayPlan(td) {
  const d0 = new Date(Date.parse(td + 'T12:00:00Z') - 12 * 864e5).toISOString().slice(0, 10);
  const cal = calendar(d0, td), me = cal.find(x => x.date === td); if (!me) return null;
  const prev = cal.filter(x => x.date < td).map(x => x.date).pop();
  const pmStart = etAt(td, me.so[0], me.so[1]), open = etAt(td, me.o[0], me.o[1]), close = etAt(td, me.c[0], me.c[1]), end = etAt(td, me.sc[0], me.sc[1]);
  const k = fmt(pmStart, TZK, 'yyyy-MM-dd').split('-').map(Number), focusEnd = Date.UTC(k[0], k[1] - 1, k[2] + 1, CFG.focusEndKST, 0) - 9 * 36e5;
  return { td: td, prev: prev || '', pmStart: pmStart, open: open, close: close, end: end, focusEnd: Math.min(focusEnd, close), eodAt: end + 10 * 6e4, mode: 'm1', done: false, rt: 0, calls: 0, ticks: 0, lastFull: 0, lastNews: 0, rankStart: 0, err: '' }
}
function delTriggers(fn) { for (const t of ScriptApp.getProjectTriggers()) if (!fn || t.getHandlerFunction() === fn) ScriptApp.deleteTrigger(t) }

// 매일 한국 16:45 무렵 실행: 오늘이 거래일이면 프리장 시작 1분 전에 기록을 시작하도록 예약
function arm() {
  const now = Date.now(), td = etp(now).date;
  const old = getJ('DAY', null); if (old && old.td === td && !old.done && now < old.eodAt) return;
  const P = dayPlan(td);
  if (!P) { setJ('DAY', { td: td, holiday: true, done: true }); return }
  if (now >= P.eodAt) { P.done = true; P.late = true; setJ('DAY', P); return } // 이미 끝난 거래일
  setJ('DAY', P); setBigJ('TRACK', {}); setJ('NEWSNEG', {});
  delTriggers('tick'); delTriggers('startTicks');
  if (now >= P.pmStart - 60e3) startTicks();
  else ScriptApp.newTrigger('startTicks').timeBased().at(new Date(P.pmStart - 60e3)).create()
}
function startTicks() { delTriggers('startTicks'); delTriggers('tick'); ScriptApp.newTrigger('tick').timeBased().everyMinutes(1).create(); tick() }

// ---------- 주기 실행 ----------
function tick() {
  const lock = LockService.getScriptLock(); if (!lock.tryLock(2000)) return;
  const t0 = Date.now(); CALLS = 0; let D = getJ('DAY', null), note = '', full = false, top = [], cands = 0, worked = false;
  try {
    if (!D || D.done) { delTriggers('tick'); return }
    const now = Date.now();
    if (now < D.pmStart - 60e3) return;
    if (now >= D.eodAt) { eod(D); D.done = true; delTriggers('tick'); return }
    if (now >= D.close) return;
    if (D.mode === 'm1' && now >= D.focusEnd) { delTriggers('tick'); ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create(); D.mode = 'm5' }
    const over = D.rt > CFG.budgetMin * 6e4;
    if (over && D.mode === 'm1' && etp(now).mi % 2 === 1) return; // 한도 근접: 2분 간격으로
    worked = true;
    const early = now < D.pmStart + CFG.earlyHours * 36e5;
    let every = D.mode === 'm5' ? CFG.fullEveryLate : early ? CFG.fullEveryEarly : CFG.fullEveryFocus; if (over) every *= 3;
    full = !getBig('hot:' + D.td) || now - D.lastFull >= every * 6e4 - 20e3;
    const res = scan(D, now, full); if (full) D.lastFull = now; cands = res.rows.length;
    top = res.rows.filter(inPri).sort((a, b) => b.score - a.score).slice(0, 5);
    const topA = res.rows.filter(r => !r.illiq && r.chg >= CFG.chg).sort((a, b) => b.score - a.score).slice(0, 5);
    const step = D.mode === 'm5' ? 5 : over ? 2 : 1;
    record(D, now, top, topA, res.rows, step);
  } catch (e) { note = String(e && e.message || e).slice(0, 300); if (D) D.err = note }
  finally {
    if (D && !D.done && worked) { D.ticks = (D.ticks || 0) + 1; D.calls = (D.calls || 0) + CALLS; D.rt = (D.rt || 0) + (Date.now() - t0); setJ('DAY', D); try { append('runs', H_RUN, [[T(kstFull(t0)), T(D.td), D.mode, full ? 'Y' : '', Date.now() - t0, CALLS, cands, top.map(r => r.sym).join(' '), note]]) } catch (e) { } }
    else if (D && D.done) setJ('DAY', D);
    else if (D && !D.done && D.mode && getJ('DAY', {}).mode !== D.mode) setJ('DAY', D);
    lock.releaseLock()
  }
}

function scan(D, now, full) {
  const td = D.td, TR = getBigJ('TRACK', {}), tracked = Object.keys(TR);
  let syms;
  if (full) syms = universe(td); else syms = (getBig('hot:' + td) || '').split(',').filter(Boolean);
  syms = Array.from(new Set(syms.concat(tracked)));
  const sn = snaps(syms), cand = [], hot = [];
  for (const s of syms) {
    const x = sn[s]; if (!x) continue; const pt = lastPx(x), p = pt[0], t = pt[1]; if (!p) continue;
    if (etp(t).date !== td) continue; const pc = refClose(x, td); if (!pc) continue; const chg = (p / pc - 1) * 100, tk = !!TR[s];
    if (p >= CFG.pmin * 0.8 && p <= CFG.pmax * 1.2 && chg >= 3) hot.push(s);
    const q = x.latestQuote, spr = q && q.ap > 0 && q.bp > 0 && q.ap >= q.bp ? (q.ap - q.bp) / ((q.ap + q.bp) / 2) * 100 : null;
    if (tk || (p >= CFG.pmin && p <= CFG.pmax && chg >= CFG.cand)) cand.push({ sym: s, price: p, prevC: pc, chg: chg, lt: t, spr: spr, tk: tk })
  }
  if (full) putBig('hot:' + td, hot.join(','), 21600);
  cand.sort((a, b) => b.chg - a.chg); const topc = cand.filter(c => c.tk).concat(cand.filter(c => !c.tk).slice(0, 60));
  if (!topc.length) return { rows: [] };
  const ts = topc.map(c => c.sym), bars = barsInc(td, ts, D.pmStart, now), adv = advOf(td, ts, D.pmStart);
  // 뉴스 악재: 5분마다 상위 후보만 확인
  let NN = getJ('NEWSNEG', {});
  if (now - (D.lastNews || 0) >= 5 * 6e4) {
    try { const ns = topc.slice(0, 25).map(c => c.sym), got = fetchNews(ns, iso(etAt(D.prev || td, 16, 0)), '', 1); for (const s of ns) { const n = (got[s] || []).find(a => a.neg); if (n) NN[s] = { tag: n.tag, h: n.h.slice(0, 120), t: n.t } } setJ('NEWSNEG', NN); D.lastNews = now } catch (e) { }
  }
  const open = now >= D.pmStart && now < D.end;
  const rows = topc.map(c => {
    const d = adv[c.sym] || {}; if (d.pc > 0) { c.prevC = d.pc; c.chg = (c.price / d.pc - 1) * 100 }
    const m = metrics(c.price, bars[c.sym], now, td); const r = Object.assign(c, m, { adv: d.v || 0 }); r.vr = r.adv ? m.volToday / r.adv : 0; r.dv = m.volToday * m.vwap;
    r.score = score(r, now, open, !!NN[c.sym]); delete r.bk; return r
  }).filter(c => c.tk || c.chg >= CFG.cand);
  return { rows: rows }
}
// 1분봉: 처음엔 04:00부터 전부, 이후엔 마지막 봉부터만 (캐시 6시간)
function barsInc(td, syms, from, now) {
  const c = cache(), ks = syms.map(s => 'b:' + td + ':' + s), got = c.getAll(ks), out = {}, fresh = [], inc = [];
  syms.forEach((s, i) => { const v = got[ks[i]]; if (v) { out[s] = JSON.parse(v).map(a => ({ t: a[0] * 1000, o: a[1], h: a[2], l: a[3], c: a[4], v: a[5], vw: a[6] })); inc.push(s) } else fresh.push(s) });
  if (fresh.length) { const r = getBars(fresh, '1Min', iso(Math.min(from, now - 60 * 6e4)), '', 'raw'); for (const s of fresh) out[s] = r[s] || [] }
  const incH = inc.filter(s => out[s].length);
  if (incH.length) {
    const st = Math.min(...incH.map(s => out[s][out[s].length - 1].t)), r = getBars(incH, '1Min', iso(st), '', 'raw');
    for (const s of incH) { const nb = r[s] || []; if (!nb.length) continue; const cut = nb[0].t; out[s] = out[s].filter(b => b.t < cut).concat(nb) }
  }
  const put = {}; for (const s of syms) { const v = JSON.stringify(out[s].map(b => [Math.round(b.t / 1000), b.o, b.h, b.l, b.c, b.v, b.vw])); if (v.length < 95000) put['b:' + td + ':' + s] = v }
  // 10종목씩 나눠 저장 → 일부가 실패해도 나머지 캐시는 살아 있다
  const pk = Object.keys(put); for (let i = 0; i < pk.length; i += 10) { const m = {}; for (const k of pk.slice(i, i + 10)) m[k] = put[k]; try { c.putAll(m, 21600) } catch (e) { } }
  return out
}
// 전일 종가·10일 평균 거래량 (분할 보정 일봉, 하루 1회 캐시)
function advOf(td, syms, pmStart) {
  const c = cache(), ks = syms.map(s => 'a:' + td + ':' + s), got = c.getAll(ks), out = {}, need = [];
  syms.forEach((s, i) => { const v = got[ks[i]]; if (v) out[s] = JSON.parse(v); else need.push(s) });
  if (need.length) {
    const r = getBars(need, '1Day', iso(pmStart - 35 * 864e5), iso(etAt(td, 0, 0) - 6e4), 'split'), put = {};
    for (const s of need) { const a = (r[s] || []).filter(b => etp(b.t).date < td).slice(-10); out[s] = { v: a.length ? a.reduce((x, b) => x + b.v, 0) / a.length : 0, pc: a.length ? a[a.length - 1].c : 0 }; put['a:' + td + ':' + s] = JSON.stringify(out[s]) }
    c.putAll(put, 21600)
  }
  return out
}

// 순위 기록 + 종목별 5위 체류 시간·고점 대비 −8% 추적
// P = 필터 통과(앱 우선순위) · A = VWAP 조건 없이 같은 점수 상위 5위
function record(D, now, top, topA, rows, step) {
  const TR = getBigJ('TRACK', {}), by = {}; for (const r of rows) by[r.sym] = r;
  const ses = now < D.open ? '프리장' : now < D.close ? '정규장' : '애프터', inP = new Set(top.map(r => r.sym));
  const line = (r, i, g) => [T(D.td), T(kstFull(now)), now, ses, i + 1, r.sym, r.score, +r.chg.toFixed(1), r.price, +r.vwapDist.toFixed(1), +(r.vr || 0).toFixed(1), g, g === 'A' && !inP.has(r.sym) ? whyOut(r) : ''];
  const recs = top.map((r, i) => line(r, i, 'P')).concat(topA.map((r, i) => line(r, i, 'A')));
  const r0 = append('ranks', H_RANK, recs); if (r0 && !D.rankStart) D.rankStart = r0;
  const inA = new Set(topA.filter(r => !inP.has(r.sym)).map(r => r.sym)), n = () => Object.keys(TR).length;
  const touch = (r, i, g) => {
    let x = TR[r.sym];
    if (!x) { if (n() >= (g === 'P' ? CFG.maxTrack + 10 : CFG.maxTrack)) return; x = TR[r.sym] = { fi: now, fp: r.price, fc: +r.chg.toFixed(1), n: 0, min: 0, best: 9, an: 0, amin: 0, abest: 9, inNow: false, aNow: false, hi: 0, brk: 0, rec: 0, bt: 0, bpk: 0 } }
    if (g === 'P') { if (!x.inNow) x.n++; x.inNow = true; x.last = now; x.min += step; x.best = Math.min(x.best, i + 1) }
    else { if (!x.aNow) x.an++; x.aNow = true; x.alast = now; x.amin += step; x.abest = Math.min(x.abest, i + 1); x.why = whyOut(r) }
  };
  top.forEach((r, i) => touch(r, i, 'P'));
  topA.forEach((r, i) => { if (inA.has(r.sym)) touch(r, i, 'A') });
  for (const s in TR) {
    const x = TR[s], r = by[s]; if (!inP.has(s)) x.inNow = false; if (!inA.has(s)) x.aNow = false; x.grp = x.min > 0 ? 'P' : 'X'; if (!r) continue;
    x.px = r.price; x.chg = +r.chg.toFixed(1); const hi = Math.max(x.hi || 0, r.dayHigh || 0, r.price);
    if (x.bt && !x.rt && hi > x.bpk) { x.rec++; x.rt = now }
    if (hi > (x.hi || 0) && x.rt) { x.bt = 0; x.rt = 0 }
    x.hi = hi; x.dd = +((r.price / hi - 1) * 100).toFixed(1);
    if (!x.bt && x.dd <= -CFG.th) { x.brk++; x.bt = now; x.bpk = hi; x.rt = 0 }
  }
  setBigJ('TRACK', TR)
}

// ---------- 장 마감 정산 ----------
function eod(D) {
  const TR = getBigJ('TRACK', {}), syms = Object.keys(TR);
  const res = syms.length ? analyzeDay(D.td, syms, D) : {};
  const sum = [], ana = [];
  for (const s of syms) {
    const x = TR[s], a = res[s] || {};
    const br = (a.breaks || []), rec = br.filter(b => b.rt != null).length, g = x.min > 0 ? 'P' : 'X';
    sum.push([T(D.td), s, g === 'P' ? '필터 통과' : '필터 제외', T(kst(x.fi)), T(kst(x.last || x.alast || x.fi)), x.min, x.min ? x.best : '', x.n, x.amin || 0, x.why || '', x.fp, x.fc, +(+(a.hi ? a.hi.p : x.hi || 0)).toPrecision(5), +(+(a.close ? a.close.p : x.px || 0)).toPrecision(5), a.close && a.pc ? +((a.close.p / a.pc - 1) * 100).toFixed(1) : x.chg, br.length, br.length ? T(rec + '/' + br.length) : '', a.rise ? a.rise.all : '', 'auto']);
    x.grp = g; a.top5 = x; ana.push([T(D.td), s, 'auto', fitJSON(a)])
  }
  // 다시 실행돼도 같은 날 행이 두 번 쌓이지 않게: 그날 행을 먼저 지운다
  for (const [n, h] of [['summary', H_SUM], ['analysis', H_ANA], ['days', H_DAY]]) delRowsFor(n, h, D.td);
  append('summary', H_SUM, sum); append('analysis', H_ANA, ana);
  const ranks = sheet('ranks', H_RANK);
  append('days', H_DAY, [[T(D.td), D.rankStart || '', D.rankStart ? ranks.getLastRow() : '', D.ticks || 0, Math.round((D.rt || 0) / 6e4), D.calls || 0, 'done', D.err || '']]);
  prune()
}
function delRowsFor(name, hdr, td) { const x = sheet(name, hdr), last = x.getLastRow(); if (last < 2) return; const v = x.getRange(2, 1, last - 1, 1).getValues(); for (let i = v.length - 1; i >= 0; i--) if (fmtD(v[i][0]) === td) x.deleteRows(i + 2, 1) }
// 셀 한도(5만 자) 안에 들어가도록 차트 점을 줄인다
function fitJSON(a) { let s = JSON.stringify(a), k = 2; while (s.length > 48000 && a.ser && a.ser.length > 50) { a.ser = a.ser.filter((_, i) => i % k === 0); s = JSON.stringify(a) } if (s.length > 48000) { a.news = []; s = JSON.stringify(a) } return s }
function analyzeDay(td, syms, D) {
  D = D || dayPlan(td); if (!D) throw new Error(td + ' 은 거래일이 아닙니다');
  const sess = { ah0: D.prev ? etAt(D.prev, 16, 0) : 0, ah0e: D.prev ? etAt(D.prev, 20, 0) : 0, pre: D.pmStart, open: D.open, close: D.close, end: D.end };
  const bars = getBars(syms, '1Min', iso(sess.ah0 || sess.pre), iso(sess.end), 'split'), adv = advOf(td, syms, D.pmStart);
  let news = {}; try { news = fetchNews(syms, iso(etAt(D.prev || td, 16, 0)), iso(sess.end), 3) } catch (e) { }
  const out = {}; for (const s of syms) out[s] = analyzeBars(bars[s] || [], (adv[s] || {}).pc || 0, sess, CFG.th, news[s] || []);
  return out
}
function prune() {
  const cut = new Date(Date.now() - CFG.keepDays * 864e5).toISOString().slice(0, 10);
  const old = (n, h, col) => { const x = sheet(n, h), last = x.getLastRow(); if (last < 2) return [x, 0]; const v = x.getRange(2, col || 1, last - 1, 1).getValues(); let k = 0; while (k < v.length && fmtD(v[k][0]) < cut) k++; return [x, k] };
  for (const [n, h, c] of [['summary', H_SUM], ['analysis', H_ANA], ['runs', H_RUN, 2]]) { const [x, k] = old(n, h, c); if (k > 0) x.deleteRows(2, k) }
  const [rk, k] = old('ranks', H_RANK); if (k > 0) rk.deleteRows(2, k);
  // days: 오래된 날짜 행은 지우고, 남은 날짜의 순위 행 번호는 지운 만큼 당긴다
  const [dx, dk] = old('days', H_DAY); if (dk > 0) dx.deleteRows(2, dk);
  if (k > 0) { const last = dx.getLastRow(); if (last >= 2) { const r = dx.getRange(2, 2, last - 1, 2); r.setValues(r.getValues().map(a => [a[0] ? a[0] - k : '', a[1] ? a[1] - k : ''])) } }
}

// ---------- 웹 앱 (Nice Timing 복기 탭이 호출) ----------
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON) }
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (!p.t || p.t !== props().getProperty('TOKEN')) return out_({ ok: false, err: '토큰이 맞지 않습니다' });
  try {
    const a = p.a || 'live';
    if (a === 'ping') { const D = getJ('DAY', {}); return out_({ ok: true, day: D, triggers: ScriptApp.getProjectTriggers().map(t => t.getHandlerFunction()) }) }
    if (a === 'days') return out_({ ok: true, days: readDays(), today: getJ('DAY', {}).td || '' });
    if (a === 'live') { const D = getJ('DAY', {}), d = D.done ? readDays().find(x => x.td === D.td) : null; return out_({ ok: true, day: dayInfo(D), track: getBigJ('TRACK', {}), timeline: d ? (d.from ? timeline(+d.from, +d.to) : []) : D.rankStart ? timeline(D.rankStart, 0) : [] }) }
    if (a === 'day') return out_(Object.assign({ ok: true }, readDay(p.d)));
    if (a === 'analyze') { const syms = String(p.s || '').toUpperCase().split(/[\s,]+/).filter(x => /^[A-Z.]{1,6}$/.test(x)).slice(0, 12); return out_({ ok: true, d: p.d, res: analyzeDay(p.d, syms) }) }
    return out_({ ok: false, err: '알 수 없는 요청' })
  } catch (err) { return out_({ ok: false, err: String(err && err.message || err) }) }
}
function dayInfo(D) { return D ? { td: D.td, holiday: !!D.holiday, mode: D.mode, done: !!D.done, ticks: D.ticks || 0, rtMin: +((D.rt || 0) / 6e4).toFixed(1), calls: D.calls || 0, err: D.err || '', pmStart: D.pmStart, focusEnd: D.focusEnd, close: D.close, open: D.open } : {} }
function readDays() { const x = sheet('days', H_DAY), n = x.getLastRow() - 1; if (n < 1) return []; return x.getRange(2, 1, n, 8).getValues().map(r => ({ td: fmtD(r[0]), from: r[1], to: r[2], ticks: r[3], rtMin: r[4], calls: r[5], st: r[6] })) }
const fmtD = v => v instanceof Date ? fmt(v.getTime(), TZK, 'yyyy-MM-dd') : String(v);
function timeline(from, to) {
  const x = sheet('ranks', H_RANK), last = to || x.getLastRow(); if (!from || last < from) return [];
  const v = x.getRange(from, 1, last - from + 1, H_RANK.length).getValues(), m = new Map();
  for (const r of v) { const t = +r[2]; if (!m.has(t)) m.set(t, []); m.get(t).push([r[5], r[6], r[7], r[8], r[11] || 'P', r[12] || '']) }
  return Array.from(m.entries()).map(([t, a]) => [t, a])
}
function readDay(td) {
  const days = readDays(), d = days.find(x => x.td === td);
  const rows = (name, h) => { const x = sheet(name, h), n = x.getLastRow() - 1; if (n < 1) return []; return x.getRange(2, 1, n, h.length).getValues().filter(r => fmtD(r[0]) === td) };
  const ana = {}; for (const r of rows('analysis', H_ANA)) { try { ana[r[1]] = JSON.parse(r[3]) } catch (e) { } }
  return { d: td, info: d || null, timeline: d && d.from ? timeline(+d.from, +d.to) : [], analysis: ana }
}

// ---------- 설치 ----------
function setup() {
  const p = props(), k = keys_();
  if (!k.k || !k.s) throw new Error('프로젝트 설정 → 스크립트 속성에 ALPACA_KEY 와 ALPACA_SECRET 을 먼저 넣어 주세요');
  try { book(); p.setProperty('SHEET_ID', book().getId()) } catch (e) { }
  calendar(etp(Date.now()).date, etp(Date.now() + 7 * 864e5).date); // 키 확인
  if (!p.getProperty('TOKEN')) p.setProperty('TOKEN', Utilities.getUuid().replace(/-/g, '').slice(0, 20));
  for (const [n, h] of [['ranks', H_RANK], ['summary', H_SUM], ['analysis', H_ANA], ['runs', H_RUN], ['days', H_DAY]]) sheet(n, h);
  delTriggers();
  ScriptApp.newTrigger('arm').timeBased().atHour(16).nearMinute(45).everyDays(1).inTimezone(TZK).create();
  p.deleteProperty('DAY'); arm();
  const D = getJ('DAY', {});
  Logger.log('설치 완료. 앱에 넣을 토큰: ' + p.getProperty('TOKEN'));
  Logger.log(D.holiday ? '오늘(미국 ' + D.td + ')은 휴장일입니다. 다음 거래일 한국 16:45에 자동 준비합니다.' : '기록 시작(한국): ' + kstFull(D.pmStart) + ' · 1분 간격 끝: ' + kstFull(D.focusEnd) + ' · 정산: ' + kstFull(D.eodAt));
  return p.getProperty('TOKEN')
}
// 기록 중지 (필요할 때만)
function stopAll() { delTriggers(); Logger.log('모든 예약을 지웠습니다. 다시 시작하려면 setup 실행') }
