/**
 * 출퇴근 길찾기 – 실시간 도착정보 중간 다리 (Cloudflare Worker)
 *
 * Cloudflare에 넣어야 하는 비밀값 (Settings → Variables and Secrets → Secret):
 *   DATA_GO_KR_KEY   : 공공데이터포털 일반 인증키 (Decoding)
 *   SEOUL_SUBWAY_KEY : 서울 열린데이터광장 실시간 지하철 인증키
 *
 * 주소:
 *   /bus?ars=01-234&local=123456789&x=126.97&y=37.56
 *   /subway?name=강남&line=2
 *   (뒤에 &raw=1 을 붙이면 원본 응답도 같이 보여줘요 – 문제 확인용)
 */

const ALLOWED_ORIGINS = ["https://hipman78.github.io"];

export default {
  async fetch(request, env, ctx) {
    // 인천시 요청을 서울 서버(Vercel)로 중계할지 (설정했을 때만)
    RELAY = env.INCHEON_RELAY_URL && env.RELAY_TOKEN ? { url: env.INCHEON_RELAY_URL.replace(/\/$/, ""), token: env.RELAY_TOKEN } : null;
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const q = url.searchParams;
    const raw = q.get("raw") === "1";
    try {
      let body;
      if (url.pathname === "/bus") body = await bus(q, env, raw, ctx);
      else if (url.pathname === "/subway") body = await subway(q, env, raw);
      else if (url.pathname === "/buspos") body = await busPos(q, env, raw);
      else if (url.pathname === "/") body = { ok: true, msg: "commute proxy 동작 중", keys: { DATA_GO_KR_KEY: !!env.DATA_GO_KR_KEY, SEOUL_SUBWAY_KEY: !!env.SEOUL_SUBWAY_KEY } };
      else return json({ error: "not found" }, 404, cors);
      if (raw) body = { query: Object.fromEntries(q), ...body };
      return json(body, 200, cors);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500, cors);
    }
  },
};

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

async function getText(u, accept = "application/json, application/xml, text/xml") {
  const r = await fetch(u, { headers: { Accept: accept } });
  return await r.text();
}
function tryJSON(t) { try { return JSON.parse(t); } catch { return null; } }
const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const num = (v) => (v === "" || v == null || isNaN(+v) ? null : +v);

// 아주 단순한 XML → [{tag: value}] 변환 (item 단위)
function xmlItems(xml, itemTag) {
  const out = [];
  const re = new RegExp(`<${itemTag}>([\\s\\S]*?)</${itemTag}>`, "g");
  let m;
  while ((m = re.exec(xml))) {
    const obj = {};
    const fr = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;
    let f;
    while ((f = fr.exec(m[1]))) obj[f[1]] = f[2].replace(/<!\[CDATA\[|\]\]>/g, "").trim();
    out.push(obj);
  }
  return out;
}

/* ===================== 버스 ===================== */

// 대략적인 지역 구분 (좌표 기준). 틀리면 나머지 지역도 차례로 시도.
function guessRegion(x, y) {
  if (x && y) {
    if (y > 37.413 && y < 37.716 && x > 126.764 && x < 127.184) return "seoul";
    if (x < 126.79 && y > 37.2 && y < 37.82) return "incheon";
  }
  return "gyeonggi";
}

async function bus(q, env, raw, ctx) {
  if (!env.DATA_GO_KR_KEY) throw new Error("Cloudflare에 DATA_GO_KR_KEY가 없어요");
  const key = encodeURIComponent(env.DATA_GO_KR_KEY);
  const ars = (q.get("ars") || "").replace(/\D/g, "");
  const local = (q.get("local") || "").trim();
  const x = num(q.get("x")), y = num(q.get("y"));

  const first = guessRegion(x, y);
  const order = [first, ...["seoul", "gyeonggi", "incheon"].filter((r) => r !== first)];
  const tried = [];
  for (const region of order) {
    let res = null;
    if (region === "seoul" && ars) res = await seoulBus(key, ars);
    if (region === "gyeonggi" && local) res = await gyeonggiBus(key, local);
    if (region === "incheon" && local) {
      // 인천시 BIS(원본, 더 빠름)를 우선, TAGO는 노선번호·두 번째 버스 보충용
      const id = local.replace(/^ICB/, "");
      const [ic, tg] = await Promise.all([incheonFast(key, toIncheonId(id), ctx, raw), tagoBus(key, "23", "ICB" + id)]);
      const digits = (s) => String(s || "").replace(/\D/g, "");
      if (ic.list.length) {
        for (const a of ic.list) {
          const same = tg.list.filter((t) => digits(t.routeId) === digits(a.routeId)).sort((x, y) => x.min1 - y.min1);
          if (!a.routeName && same[0]) a.routeName = same[0].routeName;
          // TAGO의 첫 번째는 (조금 늦게 반영된) 같은 버스이므로, 두 번째 이후만 '다음 버스'로 사용
          const later = same.slice(1).find((t) => a.min1 != null && t.min1 != null && t.min1 > a.min1);
          if (a.min2 == null && later) { a.min2 = later.min1; a.msg2 = later.msg1; a.stops2 = later.stops1; }
        }
        res = { ...ic, source: "인천시" };
      } else {
        res = { ...tg, source: "국토부(TAGO)" };
      }
      if (raw) tried.push({ region: "incheon-detail", incheon: { count: ic.list.length, note: ic.note, raw: ic.raw }, tago: { count: tg.list.length, note: tg.note } });
    }
    if (res && !res.source) res.source = { seoul: "서울시", gyeonggi: "경기도" }[region];
    if (!res) continue;
    tried.push({ region, count: res.list.length, note: res.note });
    if (res.list.length) return { region, source: res.source, at: Date.now(), list: res.list, ...(raw && { raw: res.raw, tried }) };
  }
  return { region: null, list: [], ...(raw && { tried }) };
}

// 서울: 정류소 고유번호(ARS)로 그 정류장의 모든 버스 도착정보
async function seoulBus(key, ars) {
  const u = `http://ws.bus.go.kr/api/rest/stationinfo/getStationByUid?serviceKey=${key}&arsId=${ars}&resultType=json`;
  const t = await getText(u);
  const j = tryJSON(t);
  if (!j) return { list: [], note: "seoul non-json", raw: t.slice(0, 800) };
  const items = asArray(j.msgBody && j.msgBody.itemList);
  const list = items.map((it) => ({
    routeId: String(it.busRouteId || ""),
    routeName: it.rtNm,
    min1: secToMin(it.traTime1, it.arrmsg1),
    min2: secToMin(it.traTime2, it.arrmsg2),
    msg1: it.arrmsg1,
    msg2: it.arrmsg2,
    stops1: seoulStops(it.arrmsg1),
    stops2: seoulStops(it.arrmsg2),
    // 혼잡도: 재차구분(rerdie_Div)=4 일 때 재차인원값이 혼잡도 (3여유 4보통 5혼잡 6매우혼잡)
    crowd1: seoulCrowd(it.rerdie_Div1, it.reride_Num1),
    crowd2: seoulCrowd(it.rerdie_Div2, it.reride_Num2),
  }));
  return { list, note: j.msgHeader && j.msgHeader.headerMsg, raw: items.slice(0, 3) };
}
function seoulStops(msg) {
  if (!msg) return null;
  if (/곧 도착/.test(msg)) return 0;
  const m = msg.match(/\[(\d+)번째 전\]/);
  return m ? +m[1] : null;
}
// 혼잡도는 1여유 2보통 3혼잡 4매우혼잡 으로 통일
function seoulCrowd(div, n) {
  if (String(div) !== "4") return null;
  return { 3: 1, 4: 2, 5: 3, 6: 4 }[num(n)] ?? null;
}
const inRange = (v, lo, hi) => { const n = num(v); return n != null && n >= lo && n <= hi ? n : null; };

function secToMin(sec, msg) {
  if (msg && /운행종료|출발대기|정보없음/.test(msg)) return null;
  if (msg && /곧 도착/.test(msg)) return 0;
  const s = num(sec);
  if (s != null && s > 0) return Math.round(s / 60);
  const m = msg && msg.match(/(\d+)분/);
  return m ? +m[1] : null;
}

// 경기: 정류소 ID로 도착정보 (v2)
async function gyeonggiBus(key, stationId) {
  const u = `https://apis.data.go.kr/6410000/busarrivalservice/v2/getBusArrivalListv2?serviceKey=${key}&stationId=${encodeURIComponent(stationId)}&format=json`;
  const t = await getText(u);
  const j = tryJSON(t);
  if (!j) return { list: [], note: "gyeonggi non-json", raw: t.slice(0, 800) };
  const body = (j.response && j.response.msgBody) || {};
  const items = asArray(body.busArrivalList);
  const list = items.map((it) => ({
    routeId: String(it.routeId || ""),
    routeName: it.routeName != null ? String(it.routeName) : "",
    // v2는 초 단위(predictTimeSec)도 주므로 있으면 그걸로 더 정확하게
    min1: num(it.predictTimeSec1) != null ? Math.round(num(it.predictTimeSec1) / 60) : num(it.predictTime1),
    min2: num(it.predictTimeSec2) != null ? Math.round(num(it.predictTimeSec2) / 60) : num(it.predictTime2),
    msg1: it.predictTime1 !== "" && it.predictTime1 != null ? `${it.predictTime1}분 후 (${it.locationNo1}번째 전)` : "",
    msg2: it.predictTime2 !== "" && it.predictTime2 != null ? `${it.predictTime2}분 후 (${it.locationNo2}번째 전)` : "",
    crowd1: inRange(it.crowded1, 1, 4),
    crowd2: inRange(it.crowded2, 1, 4),
    stops1: num(it.locationNo1),
    stops2: num(it.locationNo2),
    seat1: inRange(it.remainSeatCnt1, 0, 200),
    seat2: inRange(it.remainSeatCnt2, 0, 200),
  }));
  return { list, note: j.response && j.response.msgHeader && j.response.msgHeader.resultMessage, raw: items.slice(0, 3) };
}

// 인천: 정류소 ID로 모든 노선 도착정보 (XML)
// 인천 서버는 요청 헤더에 까다로움 (공공데이터활용지원센터: Accept는 application/xml).
// 여러 조합을 시도하고, 성공한 조합은 기억해서 다음부터 바로 사용.
const IC_UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
const IC_VARIANTS = [
  // 하루 사용량을 아끼기 위해 2가지만 시도 (브라우저 테스트에서 http 정상 확인)
  { name: "https+xml", scheme: "https", rows: 30, headers: { Accept: "application/xml" } },
  { name: "http+xml", scheme: "http", rows: 30, headers: { Accept: "application/xml" } },
];
let icGood = null; // 성공한 조합 이름
let RELAY = null;  // { url, token } – 인천시가 해외(Cloudflare) 요청을 막아서 서울 서버를 거침

// 인천 API는 초당 호출 제한이 낮음 → 요청을 한 줄로 세워 간격을 두고, 같은 요청은 잠시 재사용
const IC_GAP_MS = 1100;
const IC_TTL_MS = 60000;
let icChain = Promise.resolve();
let icLast = 0;
const icCache = new Map(); // query → { at, promise }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function icThrottled(fn) {
  const run = icChain.then(async () => {
    const wait = icLast + IC_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    icLast = Date.now();
    return fn();
  });
  icChain = run.catch(() => {});
  return run;
}

async function incheonFetch(op, query) {
  const key = op + "?" + query;
  const c = icCache.get(key);
  if (c && Date.now() - c.at < IC_TTL_MS) return c.promise;
  const promise = incheonFetchNow(op, query);
  icCache.set(key, { at: Date.now(), promise });
  if (icCache.size > 200) icCache.delete(icCache.keys().next().value);
  return promise;
}

async function incheonFetchNow(op, query) {
  if (RELAY) {
    const qs = query.replace(/(^|&)serviceKey=[^&]*/, "").replace(/^&/, "");
    const u = `${RELAY.url}?op=${encodeURIComponent(op)}&${qs}&pageNo=1&numOfRows=30`;
    const log = [];
    try {
      const r = await icThrottled(() => fetch(u, { headers: { "x-relay-token": RELAY.token } }));
      const t = await r.text();
      log.push(`relay(${r.headers.get("x-relay-region") || "?"}): HTTP ${r.status} ${t.replace(/\s+/g, " ").slice(0, 160)}`);
      const items = xmlItems(t, "itemList");
      if (items.length || /<resultCode>\s*[04]\s*<\/resultCode>/.test(t)) return { items, text: t, log, used: "relay" };
      if (r.status === 429 || /LIMITED_NUMBER/.test(t)) {
        if (/LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS/.test(t) && !/PER_SECOND/.test(t)) { icDownUntil = nextKstMidnight(); icLastLog = log; }
        return { items: [], text: "", log, used: null, limited: true };
      }
    } catch (e) {
      log.push(`relay: fetch 실패 ${e.message}`);
    }
    return { items: [], text: "", log, used: null };
  }
  const order = icGood ? [IC_VARIANTS.find((v) => v.name === icGood), ...IC_VARIANTS.filter((v) => v.name !== icGood)] : IC_VARIANTS;
  const log = [];
  for (const v of order) {
    const u = `${v.scheme}://apis.data.go.kr/6280000/${op}?${query}&pageNo=1&numOfRows=${v.rows}`;
    let t, status;
    try {
      const r = await icThrottled(() => fetch(u, { headers: v.headers }));
      status = r.status;
      t = await r.text();
      log.push(`${v.name}: HTTP ${status} ${t.replace(/\s+/g, " ").slice(0, 160)}`);
    } catch (e) {
      log.push(`${v.name}: fetch 실패 ${e.message}`);
      continue;
    }
    const items = xmlItems(t, "itemList");
    // 정상 응답: 데이터가 있거나, ServiceResult 형식으로 resultCode 0(정상) 또는 4(결과 없음)
    const ok = items.length || /<resultCode>\s*[04]\s*<\/resultCode>/.test(t);
    if (ok) { icGood = v.name; return { items, text: t, log, used: v.name }; }
    // 호출 제한(429)이면 다른 방식으로 더 시도하지 않음 (제한만 더 커짐)
    if (status === 429 || /LIMITED_NUMBER/.test(t)) {
      // 하루 사용량 초과(…REQUESTS_EXCEEDS…, PER_SECOND 아님) → 한국 시간 자정까지 인천시 쉬기
      if (/LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS/.test(t) && !/PER_SECOND/.test(t)) {
        icDownUntil = nextKstMidnight(); icLastLog = log;
      }
      return { items: [], text: "", log, used: null, limited: true };
    }
    // 04(HTTP_ERROR)일 때만 다음 방식 시도
    if (!/HTTP_ERROR|"04"|>04</.test(t)) break;
  }
  return { items: [], text: "", log, used: null };
}

// 인천시는 느리고 호출 제한이 있어서 기다리지 않음:
//  - 최근(90초 이내) 받아둔 결과가 있으면 지난 시간만큼 빼서 바로 사용
//  - 15초 넘었으면 뒤에서 새로 받아오기 (응답은 기다리지 않음)
//  - 받아둔 게 없으면 최대 2.5초만 기다리고, 늦으면 빈 결과 → 국토부로 표시
const icStore = new Map(); // bstopId → { at, data, pending }
// 인천시가 전부 실패(04)하면 5분 동안은 시도하지 않음 → 기다림 없이 바로 국토부 표시
const IC_DOWN_MS = 5 * 60 * 1000;
const IC_REFRESH_MS = 60000; // 같은 정류장은 60초마다만 새로 요청 (하루 사용량 절약)
function nextKstMidnight() {
  const kst = new Date(Date.now() + 9 * 3600000);
  kst.setUTCHours(24, 1, 0, 0); // 다음 날 00:01 (KST)
  return kst.getTime() - 9 * 3600000;
}
let icDownUntil = 0;
let icLastLog = null;
// 번호 체계: 경로검색(ODsay)·국토부는 3xxxxxxxx, 인천시 BIS는 1xxxxxxxx (맨 앞자리만 다름)
//   예) 서해그랑블 368000790 ↔ 168000790 (ARS 42790)
const toIncheonId = (id) => (/^3\d{8}$/.test(id) ? "1" + id.slice(1) : id);
const fromIncheonId = (id) => (/^1\d{8}$/.test(id) ? "3" + id.slice(1) : id);

async function incheonFast(key, id, ctx, waitAll = false) {
  if (Date.now() < icDownUntil) {
    const mins = Math.ceil((icDownUntil - Date.now()) / 60000);
    return { list: [], note: `인천시 일시 중지 (${mins >= 60 ? Math.round(mins / 60) + "시간" : mins + "분"} 후 재시도)`, raw: icLastLog };
  }
  let e = icStore.get(id);
  if (!e) { e = { at: 0, data: null, pending: null }; icStore.set(id, e); }
  if (waitAll && !e.pending && Date.now() - e.at > 20000) e.at = 0; // 원인 확인용: 항상 새로 요청해서 실제 응답을 보여줌
  if (!e.pending && Date.now() - e.at > IC_REFRESH_MS) {
    e.pending = incheonBus(key, id)
      .then((r) => {
        // 04(HTTP_ERROR)로 전부 실패했을 때만 5분 쉬기 ("결과 없음"은 정상)
        if (!r.list.length && !r.limited && r.note === "failed" && /HTTP_ERROR/.test(JSON.stringify(r.raw || ""))) {
          icDownUntil = Date.now() + IC_DOWN_MS; icLastLog = r.raw;
        }
        if (r.list.length || !e.data) { e.data = r; e.at = Date.now(); }
        return r;
      })
      .catch(() => null)
      .finally(() => { e.pending = null; });
    if (ctx && ctx.waitUntil) ctx.waitUntil(e.pending);
  }
  if (waitAll) {
    // 원인 확인용: 방금 요청한 인천시 응답을 그대로 보여줌
    const r = e.pending ? await e.pending : null;
    return r || { list: [], note: "인천시 요청 실패(네트워크)", raw: null };
  }
  if (!(e.data && e.data.list.length && Date.now() - e.at < 90000) && e.pending) {
    await Promise.race([e.pending, sleep(2500)]);
  }
  if (e.data && e.data.list.length && Date.now() - e.at < 90000) {
    const gone = Math.floor((Date.now() - e.at) / 60000);
    const dec = (m) => (m == null ? m : Math.max(0, m - gone));
    return { ...e.data, list: e.data.list.map((a) => ({ ...a, min1: dec(a.min1), min2: dec(a.min2) })), age: Math.round((Date.now() - e.at) / 1000) };
  }
  return e.data || { list: [], note: "인천시 응답 대기 중", raw: null };
}

async function incheonBus(key, bstopId) {
  const r = await incheonFetch("busArrivalService/getAllRouteBusArrivalList", `serviceKey=${key}&bstopId=${encodeURIComponent(bstopId)}`);
  const items = r.items;
  const t = r.text || r.log.join("\n");
  const list = items.map((it) => {
    const s = num(it.ARRIVALESTIMATETIME);
    return {
      routeId: fromIncheonId(String(it.ROUTEID || "")),
      routeName: it.ROUTENO || "",
      min1: s != null ? Math.round(s / 60) : null,
      min2: null,
      msg1: s != null ? `${Math.round(s / 60)}분 후 (${it.REST_STOP_COUNT}번째 전)` : "",
      msg2: "",
      crowd1: inRange(it.CONGESTION, 1, 3),   // 1여유 2보통 3혼잡 (255=미사용)
      stops1: num(it.REST_STOP_COUNT),
      at1: it.LATEST_STOP_NAME || "",
      seat1: inRange(it.REMAIND_SEAT, 0, 200), // 255=미사용
    };
  });
  return { list, limited: !!r.limited, note: r.used ? `ok(${r.used})` : r.limited ? "rate-limited (429)" : "failed", raw: items.length ? items.slice(0, 3) : r.log };
}

// 국토교통부(TAGO): 도시코드 + 정류소ID로 도착 예정 버스 (인천 cityCode=23, nodeId=ICB + 정류소ID)
async function tagoBus(key, cityCode, nodeId) {
  const u = `https://apis.data.go.kr/1613000/ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList?serviceKey=${key}&cityCode=${cityCode}&nodeId=${encodeURIComponent(nodeId)}&numOfRows=100&pageNo=1&_type=json`;
  const t = await getText(u);
  const j = tryJSON(t);
  if (!j) return { list: [], note: "tago non-json", raw: t.slice(0, 800) };
  const body = (j.response && j.response.body) || {};
  const items = asArray(body.items && body.items.item);
  const list = items.map((it) => {
    const s = num(it.arrtime);
    return {
      routeId: String(it.routeid || ""),
      routeName: it.routeno != null ? String(it.routeno) : "",
      min1: s != null ? Math.round(s / 60) : null,
      min2: null,
      msg1: s != null ? `${Math.round(s / 60)}분 후 (${it.arrprevstationcnt}번째 전)` : "",
      stops1: num(it.arrprevstationcnt),
      msg2: "",
    };
  });
  return { list, note: j.response && j.response.header && j.response.header.resultMsg, raw: items.length ? items.slice(0, 3) : t.slice(0, 800) };
}

/* ===================== 지하철 ===================== */

async function subway(q, env, raw) {
  if (!env.SEOUL_SUBWAY_KEY) throw new Error("Cloudflare에 SEOUL_SUBWAY_KEY가 없어요");
  const name0 = (q.get("name") || "").trim();
  const candidates = [...new Set([
    name0,
    name0.replace(/\(.*\)/, ""),
    name0.replace(/역$/, ""),
    name0.replace(/\(.*\)/, "").replace(/역$/, ""),
  ].filter(Boolean))];

  for (const name of candidates) {
    const u = `http://swopenapi.seoul.go.kr/api/subway/${encodeURIComponent(env.SEOUL_SUBWAY_KEY)}/json/realtimeStationArrival/0/40/${encodeURIComponent(name)}`;
    const t = await getText(u);
    const j = tryJSON(t);
    const items = asArray(j && j.realtimeArrivalList);
    if (!items.length) continue;
    const list = items.map((it) => ({
      subwayId: String(it.subwayId || ""),
      updn: it.updnLine,             // 상행/하행/내선/외선
      lineName: it.trainLineNm,      // "성수행 - 시청방면"
      dest: it.bstatnNm,
      min: subwayMin(it),
      msg: it.arvlMsg2,
      stops: subwayStops(it.arvlMsg2),
      at: it.arvlMsg3 || "",
    }));
    return { name, source: "서울 지하철", at: Date.now(), list, ...(raw && { raw: items.slice(0, 3) }) };
  }
  return { name: name0, list: [] };
}
function subwayMin(it) {
  const s = num(it.barvlDt);
  if (s != null && s > 0) return Math.round(s / 60);
  const msg = it.arvlMsg2 || "";
  if (/도착|진입/.test(msg) && !/전역/.test(msg)) return 0;
  if (/전역/.test(msg)) return 2;
  const m = msg.match(/(\d+)분/);
  if (m) return +m[1];
  const n = msg.match(/\[(\d+)\]번째/);
  return n ? +n[1] * 2 : null; // 역 하나에 약 2분으로 추정
}

function subwayStops(msg) {
  msg = msg || "";
  const n = msg.match(/\[(\d+)\]번째 전역/);
  if (n) return +n[1];
  if (/전역/.test(msg)) return 1;
  if (/도착|진입|출발/.test(msg)) return 0;
  return null;
}

/* ===================== 버스 실시간 위치 (지도용) ===================== */
// /buspos?region=seoul|incheon|gyeonggi&route=노선ID(경로검색의 busLocalBlID)
//  - 서울: 서울시 버스위치정보 getBusPosByRtid (GPS)
//  - 인천: 국토부 TAGO 버스위치정보 (cityCode 23, routeId = ICB + 노선ID) (GPS)
//  - 경기: 시·군 코드가 필요해서 아직 미지원 → 앱이 '몇 정거장 전'으로 대신 표시
async function busPos(q, env, raw) {
  if (!env.DATA_GO_KR_KEY) throw new Error("Cloudflare에 DATA_GO_KR_KEY가 없어요");
  const key = encodeURIComponent(env.DATA_GO_KR_KEY);
  const region = q.get("region") || "";
  const route = (q.get("route") || "").trim();
  if (!route) return { list: [], note: "노선 ID 없음" };

  if (region === "seoul") {
    const u = `http://ws.bus.go.kr/api/rest/buspos/getBusPosByRtid?serviceKey=${key}&busRouteId=${encodeURIComponent(route)}&resultType=json`;
    const t = await getText(u);
    const j = tryJSON(t);
    const items = asArray(j && j.msgBody && j.msgBody.itemList);
    const list = items.map((it) => ({
      lat: num(it.gpsY), lng: num(it.gpsX),
      plate: it.plainNo || it.vehId || "",
      crowd: seoulBusPosCrowd(it.congetion ?? it.congestion),
    })).filter((b) => b.lat && b.lng);
    return { source: "서울시", at: Date.now(), list, ...(raw && { raw: items.length ? items.slice(0, 2) : t.slice(0, 600) }) };
  }

  if (region === "incheon") {
    const routeId = route.startsWith("ICB") ? route : "ICB" + route;
    const u = `https://apis.data.go.kr/1613000/BusLcInfoInqireService/getRouteAcctoBusLcList?serviceKey=${key}&cityCode=23&routeId=${encodeURIComponent(routeId)}&numOfRows=100&pageNo=1&_type=json`;
    const t = await getText(u);
    const j = tryJSON(t);
    const body = (j && j.response && j.response.body) || {};
    const items = asArray(body.items && body.items.item);
    const list = items.map((it) => ({
      lat: num(it.gpslati), lng: num(it.gpslong),
      plate: it.vehicleno || "",
      at: it.nodenm || "",
    })).filter((b) => b.lat && b.lng);
    return { source: "국토부(TAGO)", at: Date.now(), list, ...(raw && { raw: items.length ? items.slice(0, 2) : t.slice(0, 600) }) };
  }

  return { list: [], note: "이 지역은 버스 위치 미지원" };
}
// 서울 버스위치 혼잡도: 3여유 4보통 5혼잡 6매우혼잡 (0 = 정보 없음)
function seoulBusPosCrowd(v) {
  return { 3: 1, 4: 2, 5: 3, 6: 4 }[num(v)] ?? null;
}
