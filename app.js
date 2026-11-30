(() => {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const PROXY = (CFG.PROXY_URL && !CFG.PROXY_URL.startsWith("여기에")) ? CFG.PROXY_URL.replace(/\/$/, "") : "";
  const STORE_KEY = "commute.places.v1";
  const LABEL = { home: "집", work: "회사" };

  // 수도권 지하철 노선 색 (ODsay subwayCode 기준)
  const SUBWAY_COLOR = {
    1: "#0052A4", 2: "#00A84D", 3: "#EF7C1C", 4: "#00A5DE", 5: "#996CAC",
    6: "#CD7C2F", 7: "#747F00", 8: "#E6186C", 9: "#BDB092",
    21: "#7CA8D5", 22: "#ED8B00", // 인천1·2
    101: "#0090D2", 102: "#5D7A9C", 104: "#77C4A3", 107: "#77C4A3", 108: "#0C8E72",
    109: "#D4003B", 110: "#FDA600", 112: "#F5A200", 113: "#B7C452", 114: "#81A914",
    115: "#4E67A5", 116: "#F5A200", 117: "#B0CE18",
  };
  // ODsay 버스 type 기준
  const BUS_COLOR = {
    1: "#33CC99", 2: "#0068B7", 3: "#53B332", 4: "#E60012", 5: "#00A0E9",
    6: "#B5B5B5", 10: "#E60012", 11: "#3D5BAB", 12: "#5BB025", 13: "#F2B70A",
    14: "#E60012", 15: "#E60012", 26: "#E60012",
  };
  const WALK_COLOR = "#cbd5e1";

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- 저장소 ----------
  function loadPlaces() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
  }
  function savePlaces(p) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(p)); return true; } catch { return false; }
  }
  let places = loadPlaces();

  // ---------- 안내 ----------
  function notice(msg) {
    const n = $("#notice");
    if (!msg) { n.hidden = true; return; }
    n.innerHTML = msg; n.hidden = false;
  }
  const status = (msg) => { $("#status").textContent = msg || ""; };

  const keyMissing = (k) => !k || k.startsWith("여기에");

  // ---------- 카카오 SDK (주소 → 좌표) ----------
  let kakaoReady = null;
  function loadKakao() {
    if (kakaoReady) return kakaoReady;
    kakaoReady = new Promise((resolve, reject) => {
      if (keyMissing(CFG.KAKAO_JS_KEY)) return reject(new Error("config.js에 카카오 JavaScript 키를 넣어주세요."));
      const s = document.createElement("script");
      s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(CFG.KAKAO_JS_KEY)}&libraries=services&autoload=false`;
      s.onload = () => window.kakao.maps.load(() => resolve(window.kakao));
      s.onerror = () => reject(new Error("카카오 지도 SDK를 불러오지 못했어요. 카카오 개발자 사이트에 사이트 도메인이 등록됐는지 확인해 주세요."));
      document.head.appendChild(s);
    });
    kakaoReady.catch(() => { kakaoReady = null; });
    return kakaoReady;
  }

  async function geocode(query) {
    const kakao = await loadKakao();
    const svc = kakao.maps.services;
    // 1) 주소 검색
    const byAddr = await new Promise((res) => new svc.Geocoder().addressSearch(query, (r, st) => res(st === svc.Status.OK ? r : [])));
    if (byAddr.length) {
      const r = byAddr[0];
      return { lat: +r.y, lng: +r.x, address: (r.road_address && r.road_address.address_name) || r.address_name };
    }
    // 2) 장소(건물·역 이름) 검색
    const byPlace = await new Promise((res) => new svc.Places().keywordSearch(query, (r, st) => res(st === svc.Status.OK ? r : [])));
    if (byPlace.length) {
      const r = byPlace[0];
      return { lat: +r.y, lng: +r.x, address: `${r.place_name} (${r.road_address_name || r.address_name})` };
    }
    return null;
  }

  // ---------- 현재 위치 ----------
  function getPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error("이 브라우저는 위치 기능을 지원하지 않아요."));
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
        (e) => reject(new Error(e.code === 1
          ? "위치 권한이 꺼져 있어요. 브라우저 설정에서 이 사이트의 위치 권한을 허용해 주세요."
          : "현재 위치를 찾지 못했어요. 잠시 후 다시 시도해 주세요.")),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
      );
    });
  }

  // ---------- 캐시 & 사용량 (ODsay 무료: 하루 30회) ----------
  const CACHE_KEY = "commute.cache.v1";
  const USAGE_KEY = "commute.usage.v1";
  const CACHE_MINUTES = 10;   // 이 시간 안에
  const CACHE_METERS = 300;   // 이 거리 안에서 다시 누르면 저장된 결과 사용
  const DAILY_LIMIT = 30;

  function readJSON(k, fallback) {
    try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; }
  }
  function writeJSON(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 저장 불가 시 무시 */ }
  }
  function distanceM(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function getCached(target, here, dest) {
    const c = readJSON(CACHE_KEY, {})[target];
    if (!c) return null;
    const fresh = Date.now() - c.at < CACHE_MINUTES * 60000;
    const sameStart = distanceM(c.from, here) < CACHE_METERS;
    const sameDest = Math.abs(c.to.lat - dest.lat) < 1e-6 && Math.abs(c.to.lng - dest.lng) < 1e-6;
    return fresh && sameStart && sameDest ? c : null;
  }
  function putCache(target, here, dest, paths) {
    const all = readJSON(CACHE_KEY, {});
    all[target] = { at: Date.now(), from: here, to: { lat: dest.lat, lng: dest.lng }, paths };
    writeJSON(CACHE_KEY, all);
  }
  const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD
  function usedToday() {
    const u = readJSON(USAGE_KEY, {});
    return u.date === today() ? u.count : 0;
  }
  function addUsage() {
    writeJSON(USAGE_KEY, { date: today(), count: usedToday() + 1 });
  }
  function usageText() {
    const n = usedToday();
    return `오늘 검색 ${n}/${DAILY_LIMIT}회`;
  }

  // ---------- ODsay 대중교통 경로 ----------
  async function searchTransit(from, to) {
    if (keyMissing(CFG.ODSAY_KEY)) throw new Error("config.js에 ODsay API 키를 넣어주세요.");
    const url = "https://api.odsay.com/v1/api/searchPubTransPathT"
      + `?SX=${from.lng}&SY=${from.lat}&EX=${to.lng}&EY=${to.lat}`
      + `&apiKey=${encodeURIComponent(CFG.ODSAY_KEY)}`;
    let data;
    try {
      const res = await fetch(url);
      addUsage();
      data = await res.json();
    } catch {
      throw new Error("경로 서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.");
    }
    if (data.error) {
      const e = Array.isArray(data.error) ? data.error[0] : data.error;
      const code = String(e.code ?? "");
      const msg = e.msg || e.message || "알 수 없는 오류";
      if (code === "-98") throw new Error("출발지와 도착지가 700m 이내예요. 걸어가시는 게 빨라요 🚶");
      if (/key|인증|apikey|ApiKey/i.test(msg) || code === "500" || code === "-8") {
        throw new Error(`ODsay 키 오류: ${msg}. ODsay에 등록한 URI가 https://hipman78.github.io 인지 확인해 주세요.`);
      }
      throw new Error(`경로를 찾지 못했어요 (${msg})`);
    }
    return (data.result && data.result.path) || [];
  }

  // ---------- 화면 그리기 ----------
  let lastPaths = [];
  let rawPaths = []; // 선호 정류장 반영 전 원본
  let sortMode = "default";

  function laneInfo(sp) {
    const lane = (sp.lane && sp.lane[0]) || {};
    if (sp.trafficType === 1) {
      return { color: SUBWAY_COLOR[lane.subwayCode] || "#6b7280", label: lane.name || "지하철", icon: "🚇" };
    }
    if (sp.trafficType === 2) {
      const nums = (sp.lane || []).map((l) => l.busNo).filter(Boolean);
      return { color: BUS_COLOR[lane.type] || "#2563eb", label: nums.length ? nums.slice(0, 3).join("/") + (nums.length > 3 ? " 외" : "") : "버스", icon: "🚌" };
    }
    return { color: WALK_COLOR, label: "도보", icon: "🚶" };
  }

  // 실시간 반영 예상 소요(분). 실시간이 없으면 시간표 기준
  const etaOf = (p) => (p._eta != null ? p._eta : p.info.totalTime);

  function sorted(paths) {
    const p = paths.map((x, i) => ({ x, i }));
    const tr = (x) => (x.info.busTransitCount || 0) + (x.info.subwayTransitCount || 0);
    const by = {
      time: (a, b) => a.x.info.totalTime - b.x.info.totalTime,
      transfer: (a, b) => tr(a.x) - tr(b.x) || a.x.info.totalTime - b.x.info.totalTime,
      walk: (a, b) => a.x.info.totalWalk - b.x.info.totalWalk || a.x.info.totalTime - b.x.info.totalTime,
      live: (a, b) => etaOf(a.x) - etaOf(b.x),
    }[sortMode];
    if (by) p.sort(by);
    return p.map((o) => o.x);
  }

  function render() {
    const box = $("#results");
    if (!lastPaths.length) { box.innerHTML = ""; $("#sortBar").hidden = true; return; }
    $("#sortBar").hidden = false;

    shownPaths = sorted(lastPaths).slice(0, 6);
    box.innerHTML = shownPaths.map((path, pi) => {
      const info = path.info;
      const transfers = Math.max(0, (info.busTransitCount || 0) + (info.subwayTransitCount || 0) - 1);
      const subs = path.subPath || [];
      const total = subs.reduce((s, sp) => s + (sp.sectionTime || 0), 0) || 1;

      const bar = subs.filter((sp) => sp.sectionTime > 0).map((sp) => {
        const l = laneInfo(sp);
        return `<span style="width:${(sp.sectionTime / total) * 100}%;background:${l.color}"></span>`;
      }).join("");

      const chips = subs.map((sp, li) => ({ sp, li })).filter(({ sp }) => sp.trafficType !== 3 || sp.sectionTime > 0).map(({ sp, li }) => {
        const l = laneInfo(sp);
        if (sp.trafficType === 3) return `<span class="chip walk" data-leg="${li}">🚶 ${sp.sectionTime}분</span>`;
        return `<span class="chip" data-leg="${li}" style="background:${l.color}">${l.icon} ${esc(l.label)}</span>`;
      }).join('<span class="arrow">›</span>');

      const steps = subs.map((sp, li) => {
        const l = laneInfo(sp);
        if (sp.trafficType === 3) {
          if (!sp.sectionTime) return "";
          return `<li class="leg" data-leg="${li}"><span class="dot" style="background:${l.color}"></span><div>도보 ${sp.sectionTime}분 <small>(${sp.distance}m)</small></div><span class="go-map">🗺</span></li>`;
        }
        const dir = sp.way ? ` · ${esc(sp.way)} 방면` : "";
        return `<li class="leg" data-leg="${li}"><span class="dot" style="background:${l.color}"></span><div>
          <b>${l.icon} ${esc(l.label)}</b>${dir}<br>
          ${esc(sp.startName)}${sp._pref ? ` <span class="pref-tag">⭐ 내 정류장 (${sp._pref > 0 ? sp._pref + "정거장 전" : -sp._pref + "정거장 후"})</span>` : ""} 승차 → ${esc(sp.endName)} 하차<br>
          <small>${sp.stationCount}개 ${sp.trafficType === 1 ? "역" : "정류장"} · ${sp.sectionTime}분</small>
          ${PROXY ? `<div class="rt-step" data-leg="${li}"></div>` : ""}
          ${sp.trafficType === 2 ? `<button class="pref-btn" data-pref="${li}">📍 승차 정류장 바꾸기</button>` : ""}
        </div><span class="go-map">🗺</span></li>`;
      }).join("");

      return `<article class="route" data-pi="${pi}">
        <div class="head">
          <span class="time">${info.totalTime}분</span>
          <span class="meta">환승 ${transfers}회 · ${Number(info.payment || 0).toLocaleString()}원 · 도보 ${info.totalWalk}m</span>
        </div>
        <div class="bar">${bar}</div>
        <div class="chips">${chips}</div>
        ${PROXY ? '<div class="rt"></div>' : ""}
        <button class="map-btn">🗺 지도로 보기</button>
        <details><summary>자세히 보기</summary><ul class="steps">${steps}</ul></details>
      </article>`;
    }).join("");
    loadRealtime();
  }

  // ---------- 실시간 도착정보 (Cloudflare Worker 경유) ----------
  let shownPaths = [];
  const rtCache = new Map(); // key -> { at, promise }
  const RT_TTL = 20000;      // 같은 정류장은 20초 안에는 다시 묻지 않음
  const RT_AUTO = 30000;     // 화면을 보고 있으면 30초마다 자동 갱신
  const hhmmss = (t) => new Date(t).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

  setInterval(() => {
    if (PROXY && !document.hidden && shownPaths.length && $("#mapView").hidden) loadRealtime();
  }, RT_AUTO);
  document.addEventListener("visibilitychange", () => {
    // 다른 앱 보다가 돌아오면 바로 최신으로
    if (PROXY && !document.hidden && shownPaths.length) { rtCache.clear(); loadRealtime(); }
  });

  // ODsay subwayCode → 서울 실시간 API subwayId
  const SUBWAY_ID = {
    1: "1001", 2: "1002", 3: "1003", 4: "1004", 5: "1005", 6: "1006", 7: "1007", 8: "1008", 9: "1009",
    101: "1065", 104: "1063", 108: "1067", 109: "1077", 112: "1081", 113: "1092", 114: "1093", 116: "1075",
  };

  function legKey(sp) {
    return sp.trafficType === 2
      ? `b|${sp.startArsID || ""}|${sp.startLocalStationID || ""}`
      : `s|${sp.startName}`;
  }

  function legQuery(sp) {
    return sp.trafficType === 2
      ? `/bus?ars=${encodeURIComponent(sp.startArsID || "")}&local=${encodeURIComponent(sp.startLocalStationID || "")}&x=${sp.startX || ""}&y=${sp.startY || ""}`
      : `/subway?name=${encodeURIComponent(sp.startName || "")}`;
  }

  function fetchLeg(sp) {
    const key = legKey(sp);
    const c = rtCache.get(key);
    if (c && Date.now() - c.at < RT_TTL) return c.promise;
    const promise = fetch(PROXY + legQuery(sp)).then((r) => r.json()).catch(() => ({ list: [], error: "연결 실패" }));
    rtCache.set(key, { at: Date.now(), promise });
    return promise;
  }

  const normNo = (s) => String(s ?? "").replace(/\s|번/g, "").toUpperCase();

  // 이 구간(sp)에 해당하는 도착 예정(분) 목록 → [{min, label}]
  function matchArrivals(sp, data) {
    const list = (data && data.list) || [];
    const out = [];
    if (sp.trafficType === 2) {
      for (const lane of sp.lane || []) {
        const id = String(lane.busLocalBlID || "").replace(/\D/g, "");
        const hit = list.filter((a) =>
          (id && a.routeId && id === String(a.routeId).replace(/\D/g, "")) ||
          (lane.busNo && a.routeName && normNo(lane.busNo) === normNo(a.routeName)));
        for (const a of hit) {
          if (a.min1 != null) out.push({ min: a.min1, label: lane.busNo, crowd: a.crowd1, seat: a.seat1, stops: a.stops1, at: a.at1, unit: "정거장" });
          if (a.min2 != null) out.push({ min: a.min2, label: lane.busNo, crowd: a.crowd2, seat: a.seat2, stops: a.stops2, unit: "정거장" });
        }
      }
    } else {
      const lane = (sp.lane && sp.lane[0]) || {};
      const sid = SUBWAY_ID[lane.subwayCode];
      const cands = sid ? list.filter((a) => a.subwayId === sid) : list;
      const way = (sp.way || "").replace(/역$/, "");
      let dir = way ? cands.filter((a) => (a.lineName || "").includes(way + "방면")) : [];
      if (!dir.length && sp.wayCode) {
        const want = sp.wayCode === 1 ? /상행|내선/ : /하행|외선/;
        dir = cands.filter((a) => want.test(a.updn || ""));
      }
      for (const a of dir) if (a.min != null) out.push({ min: a.min, label: a.dest ? a.dest + "행" : "", stops: a.stops, at: a.at, unit: "역" });
    }
    const seen = new Set();
    return out.sort((a, b) => a.min - b.min).filter((a) => {
      const k = a.min + "|" + a.label;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  const CROWD = { 1: ["여유", "c1"], 2: ["보통", "c2"], 3: ["혼잡", "c3"], 4: ["매우혼잡", "c4"] };
  const crowdTag = (a) => {
    const parts = [];
    if (a.crowd && CROWD[a.crowd]) parts.push(`<span class="crowd ${CROWD[a.crowd][1]}">${CROWD[a.crowd][0]}</span>`);
    if (a.seat != null) parts.push(`<span class="seat">빈자리 ${a.seat}</span>`);
    return parts.join("");
  };
  const fmtArr = (a) => (a.min === 0 ? "곧 도착" : `${a.min}분 후`);
  // '5정거장 전' / '3역 전' (곧 도착이면 생략)
  const stopsTag = (a) => (a.stops != null && a.stops > 0 && a.min !== 0 ? ` <small class="stops">${a.stops}${a.unit || "정거장"} 전</small>` : "");
  const hhmm = (d) => d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });

  function loadRealtime() {
    if (!PROXY) return;
    const started = Date.now();
    const jobs = $$("#results .route").map(async (card) => {
      const path = shownPaths[+card.dataset.pi];
      const subs = path.subPath || [];
      const fi = subs.findIndex((sp) => sp.trafficType === 1 || sp.trafficType === 2);
      const box = $(".rt", card);
      if (fi < 0 || !box) return;
      const first = subs[fi];
      const walk = subs.slice(0, fi).reduce((s, sp) => s + (sp.sectionTime || 0), 0);
      const after = subs.slice(fi).reduce((s, sp) => s + (sp.sectionTime || 0), 0);
      if (!box.innerHTML.trim()) box.innerHTML = `<span class="rt-dim">⏱ 실시간 도착정보 확인 중…</span>`;
      else box.classList.add("updating");

      const data = await fetchLeg(first);
      const arr = matchArrivals(first, data);
      const l = laneInfo(first);
      if (!arr.length) {
        const dbg = `${PROXY}${legQuery(first)}&raw=1&odsay=${encodeURIComponent(JSON.stringify({
          no: (first.lane || []).map((l) => l.busNo || l.name), id: (first.lane || []).map((l) => l.busLocalBlID || l.subwayCode),
          way: first.way, wayCode: first.wayCode }))}`;
        path._eta = null;
        box.innerHTML = `<span class="rt-dim">⏱ ${esc(first.startName)} 실시간 정보 없음 (시간표 기준 ${path.info.totalTime}분)</span>
          <a class="rt-debug" href="${esc(dbg)}" target="_blank" rel="noopener">원인 보기</a>`;
        box.classList.remove("updating");
        return;
      }
      const catchIt = arr.find((a) => a.min >= walk);
      const shown = arr.slice(0, 3).map((a) =>
        `<span class="${a.min < walk ? "miss" : a === catchIt ? "catch" : ""}">${fmtArr(a)}</span>${a.min < walk ? "" : stopsTag(a) + crowdTag(a)}`).join(" · ");
      const atLine = catchIt && catchIt.at ? `<div class="rt-at">📍 지금 <b>${esc(catchIt.at)}</b> 지나는 중</div>` : "";
      let eta, leave = "";
      if (catchIt) {
        const t = new Date(started + (catchIt.min + after) * 60000);
        path._eta = catchIt.min + after;
        // 출발 안내: 정류장 도착 1분 여유를 두고 언제 나가면 되는지
        const spare = catchIt.min - walk - 1;
        leave = spare <= 0
          ? `<div class="leave now">🏃 지금 바로 출발하세요! <small>(걸어서 ${walk}분, ${esc(l.label)} ${fmtArr(catchIt)})</small></div>`
          : `<div class="leave">🚶 <b>${spare}분 뒤 (${hhmm(new Date(started + spare * 60000))})</b> 출발하면 ${esc(l.label)} 딱 맞게 타요</div>`;
        eta = `<div class="eta">→ 걸어서 ${walk}분 · <b>예상 도착 ${hhmm(t)}</b> <small>(지금부터 약 ${catchIt.min + after}분)</small></div>`;
      } else {
        path._eta = Infinity; // 탈 수 있는 차가 아직 안 보임 → 실시간 빠른순에서 뒤로
        eta = `<div class="eta">→ 지금 오는 차는 걸어가면 놓쳐요 (정류장까지 ${walk}분). 다음 차 정보 대기 중</div>`;
      }
      const src = `<div class="rt-src"><a href="${esc(PROXY + legQuery(first) + "&raw=1")}" target="_blank" rel="noopener">${esc(data.source || "")}</a>${data.at ? ` · ${hhmmss(data.at)} 기준` : ""} · 30초마다 자동 갱신</div>`;
      box.innerHTML = `${leave}<div>${l.icon} <b>${esc(first.startName)}</b> ${esc(l.label)}: ${shown}</div>${atLine}${eta}${src}`;
      box.classList.remove("updating");
    });
    Promise.all(jobs).then(markFastest);
  }

  // 실시간 기준으로 가장 빨리 도착하는 경로 표시 (+ '실시간 빠른순'이면 카드 순서도 바꿈)
  function markFastest() {
    const cards = $$("#results .route");
    const withEta = cards.filter((c) => Number.isFinite(shownPaths[+c.dataset.pi]._eta));
    cards.forEach((c) => { const b = $(".fast-badge", c); if (b) b.remove(); });
    if (withEta.length) {
      const best = withEta.reduce((a, b) => (shownPaths[+a.dataset.pi]._eta <= shownPaths[+b.dataset.pi]._eta ? a : b));
      $(".head", best).insertAdjacentHTML("beforeend", `<span class="fast-badge">⚡ 지금 출발하면 가장 빨라요</span>`);
    }
    if (sortMode === "live") {
      const box = $("#results");
      cards.slice().sort((a, b) => etaOf(shownPaths[+a.dataset.pi]) - etaOf(shownPaths[+b.dataset.pi])).forEach((c) => box.appendChild(c));
    }
  }

  // 자세히 보기를 열면 나머지 구간(환승)도 실시간 조회
  document.addEventListener("toggle", async (e) => {
    const d = e.target;
    if (!PROXY || d.tagName !== "DETAILS" || !d.open) return;
    const card = d.closest(".route");
    const path = shownPaths[+card.dataset.pi];
    for (const slot of $$(".rt-step", d)) {
      const sp = path.subPath[+slot.dataset.leg];
      slot.textContent = "⏱ 확인 중…";
      const arr = matchArrivals(sp, await fetchLeg(sp));
      slot.innerHTML = arr.length ? "⏱ 지금 기준: " + arr.slice(0, 3).map((a) => fmtArr(a) + stopsTag(a) + crowdTag(a)).join(" · ") : "⏱ 실시간 정보 없음";
    }
  }, true);



  // ---------- 지도에 실시간 버스 위치 ----------
  // 서울: 서울시 GPS / 인천: 국토부 GPS (Worker /buspos)
  // 노선 정류장 목록으로 '내가 탈 방향으로 오는 버스'만 골라서 표시, GPS가 없으면 '몇 정거장 전'으로 추정 위치 표시
  let busLayers = [], busTimer = null, busSeq = 0;
  function clearBuses() { busLayers.forEach((o) => o.setMap(null)); busLayers = []; }

  async function drawBuses(path) {
    if (!PROXY || !mapObj || !window.kakao) return;
    const seq = ++busSeq;
    const K = window.kakao.maps;
    const fresh = [];
    const notes = [];
    for (const sp of path.subPath || []) {
      if (sp.trafficType !== 2) continue;
      const lane = sp.lane && sp.lane[0];
      if (!lane) continue;
      const data = await fetchLeg(sp);
      const arr = matchArrivals(sp, data);
      let st = null;
      try { st = lane.busID ? await loadLaneStations(lane.busID) : null; } catch { st = null; }
      let oi = -1;
      if (st) {
        oi = st.findIndex((s) => s.stationID === String(sp.startID));
        if (oi < 0) oi = st.findIndex((s) => s.name === sp.startName);
      }
      let pos = [], src = "";
      if (data.region && lane.busLocalBlID) {
        try {
          const r = await fetch(`${PROXY}/buspos?region=${encodeURIComponent(data.region)}&route=${encodeURIComponent(lane.busLocalBlID)}`);
          const j = await r.json();
          pos = j.list || []; src = j.source || "";
        } catch { pos = []; }
      }
      const shown = [];
      if (pos.length && st && oi >= 0) {
        for (const b of pos) {
          // 가장 가까운 노선 정류장을 찾아서 승차 정류장보다 앞(오는 쪽)에 있는 버스만
          let best = -1, bd = Infinity;
          st.forEach((s, k) => { const d = distanceM({ lat: b.lat, lng: b.lng }, { lat: s.y, lng: s.x }); if (d < bd) { bd = d; best = k; } });
          if (bd > 500) continue;
          const ahead = oi - best;
          if (ahead < 0 || ahead > 30) continue;
          shown.push({ lat: b.lat, lng: b.lng, ahead, crowd: b.crowd });
        }
      } else if (pos.length && !st) {
        pos.forEach((b) => shown.push({ lat: b.lat, lng: b.lng, ahead: null, crowd: b.crowd }));
      }
      let approx = false;
      if (!shown.length && st && oi >= 0) {
        for (const a of arr) {
          if (a.stops != null && oi - a.stops >= 0) {
            const s = st[oi - a.stops];
            shown.push({ lat: s.y, lng: s.x, ahead: a.stops });
            approx = true;
          }
        }
      }
      shown.sort((a, b) => (a.ahead ?? 99) - (b.ahead ?? 99));
      shown.slice(0, 4).forEach((b, idx) => {
        const where = b.ahead == null ? "" : b.ahead === 0 ? " · 곧 도착" : ` · ${b.ahead}정거장 전`;
        const crowd = b.crowd && CROWD[b.crowd] ? ` <span class="crowd ${CROWD[b.crowd][1]}">${CROWD[b.crowd][0]}</span>` : "";
        fresh.push(new K.CustomOverlay({
          position: new K.LatLng(b.lat, b.lng),
          content: `<div class="buspin${idx ? " dim" : ""}">🚌 ${esc(lane.busNo || "")}${where}${approx ? " (추정)" : ""}${crowd}</div>`,
          yAnchor: 1.1, zIndex: 5,
        }));
      });
      if (shown.length) notes.push(`${lane.busNo} ${approx ? "정류장 기준 추정" : src + " GPS"}`);
      else notes.push(`${lane.busNo} 위치 정보 없음`);
    }
    if (seq !== busSeq || $("#mapView").hidden) return; // 그 사이 지도를 닫거나 다른 경로를 열었으면 버림
    clearBuses();
    fresh.forEach((o) => { o.setMap(mapObj); busLayers.push(o); });
    $("#mapBusNote").textContent = notes.length ? `🚌 실시간 버스 위치 (${notes.join(" · ")}) · 15초마다 갱신` : "";
  }

  function startBusTracking(path) {
    clearInterval(busTimer);
    clearBuses();
    $("#mapBusNote").textContent = PROXY ? "🚌 버스 위치 확인 중…" : "";
    drawBuses(path);
    busTimer = setInterval(() => {
      if ($("#mapView").hidden || document.hidden) return;
      drawBuses(currentMapPath);
    }, 15000);
  }
  function stopBusTracking() { clearInterval(busTimer); busTimer = null; busSeq++; clearBuses(); }

  // ---------- 경로 지도 보기 (카카오 지도, 추가 검색 횟수 없음) ----------
  let lastHere = null, lastDest = null, lastTarget = null;
  let mapObj = null, mapLayers = [];

  function closeMap(fromPop) {
    const v = $("#mapView");
    if (v.hidden) return;
    v.hidden = true;
    stopBusTracking();
    document.body.classList.remove("no-scroll");
    if (!fromPop && history.state && history.state.map) history.back();
  }
  window.addEventListener("popstate", () => closeMap(true));

  // 구간별 지도 상태: 구간 번호 → { lines:[Polyline], bounds, weight }
  let mapLegs = {};
  let mapAllBounds = null;

  function focusLeg(idx) {
    const keys = Object.keys(mapLegs);
    for (const k of keys) {
      const on = idx == null || +k === idx;
      for (const ln of mapLegs[k].lines) {
        ln.setOptions({ strokeOpacity: on ? 0.95 : 0.2, strokeWeight: on && idx != null ? mapLegs[k].weight + 3 : mapLegs[k].weight });
      }
    }
    $$("#mapLegend .chip").forEach((c) => c.classList.toggle("sel", (c.dataset.leg === "" ? null : +c.dataset.leg) === idx));
    const b = idx == null ? mapAllBounds : mapLegs[idx] && mapLegs[idx].bounds;
    if (b) mapObj.setBounds(b, 70, 50, 70, 50);
    const sp = idx == null ? null : currentMapPath.subPath[idx];
    $("#mapInfo").innerHTML = sp ? legDesc(sp) : "";
  }

  function legDesc(sp) {
    const l = laneInfo(sp);
    if (sp.trafficType === 3) return `🚶 도보 ${sp.sectionTime}분 <small>(${sp.distance}m)</small>`;
    return `${l.icon} <b>${esc(l.label)}</b>${sp.way ? ` · ${esc(sp.way)} 방면` : ""}<br>${esc(sp.startName)} 승차 → ${esc(sp.endName)} 하차 <small>(${sp.stationCount}개 ${sp.trafficType === 1 ? "역" : "정류장"} · ${sp.sectionTime}분)</small>`;
  }

  let currentMapPath = null;
  async function openMap(path, focus = null) {
    if (!lastHere || !lastDest) return;
    currentMapPath = path;
    const v = $("#mapView");
    if (v.hidden) {
      v.hidden = false;
      document.body.classList.add("no-scroll");
      history.pushState({ map: true }, "");
    }
    $("#mapTitle").textContent = `${LABEL[lastTarget]}까지 ${path.info.totalTime}분`;
    const subs = path.subPath || [];
    $("#mapLegend").innerHTML = `<span class="chip all" data-leg="">전체</span>` + subs
      .map((sp, i) => ({ sp, i }))
      .filter(({ sp }) => sp.trafficType !== 3 || sp.sectionTime > 0)
      .map(({ sp, i }) => {
        const l = laneInfo(sp);
        return sp.trafficType === 3
          ? `<span class="chip walk" data-leg="${i}">🚶 ${sp.sectionTime}분</span>`
          : `<span class="chip" data-leg="${i}" style="background:${l.color}">${l.icon} ${esc(l.label)}</span>`;
      }).join('<span class="arrow">›</span>');
    $("#mapInfo").innerHTML = "";

    let kakao;
    try { kakao = await loadKakao(); } catch (e) { $("#map").innerHTML = `<p class="map-err">${esc(e.message)}</p>`; return; }
    const K = kakao.maps;
    const P = (lat, lng) => new K.LatLng(lat, lng);

    if (!mapObj) mapObj = new K.Map($("#map"), { center: P(lastHere.lat, lastHere.lng), level: 6 });
    mapObj.relayout();
    mapLayers.forEach((o) => o.setMap(null));
    mapLayers = [];
    mapLegs = {};
    const add = (o) => { o.setMap(mapObj); mapLayers.push(o); return o; };
    const pin = (pt, html, cls) => add(new K.CustomOverlay({ position: pt, content: `<div class="pin ${cls || ""}">${html}</div>`, yAnchor: 1.25 }));
    const boundsOf = (pts) => { const b = new K.LatLngBounds(); pts.forEach((p) => b.extend(p)); return b; };

    const start = P(lastHere.lat, lastHere.lng), end = P(lastDest.lat, lastDest.lng);
    const allPts = [start, end];

    // 각 교통수단 구간의 좌표 (정류장 순서대로)
    const legPts = subs.map((sp) => {
      if (sp.trafficType === 3) return null;
      const st = (sp.passStopList && sp.passStopList.stations) || [];
      const pts = st.map((s) => P(+s.y, +s.x));
      if (!pts.length && sp.startY) pts.push(P(+sp.startY, +sp.startX), P(+sp.endY, +sp.endX));
      return pts;
    });

    let prevEnd = start;
    subs.forEach((sp, i) => {
      if (sp.trafficType === 3) {
        // 도보: 이전 지점 → 다음 교통수단 승차 지점(없으면 도착지)
        const next = legPts.slice(i + 1).find((p) => p && p.length);
        const to = next ? next[0] : end;
        const ln = add(new K.Polyline({ path: [prevEnd, to], strokeWeight: 4, strokeColor: "#64748b", strokeOpacity: 0.95, strokeStyle: "shortdash" }));
        mapLegs[i] = { lines: [ln], bounds: boundsOf([prevEnd, to]), weight: 4 };
        prevEnd = to;
        return;
      }
      const pts = legPts[i];
      if (!pts.length) return;
      const l = laneInfo(sp);
      const ln = add(new K.Polyline({ path: pts, strokeWeight: 7, strokeColor: l.color, strokeOpacity: 0.95, strokeStyle: "solid" }));
      mapLegs[i] = { lines: [ln], bounds: boundsOf(pts), weight: 7 };
      allPts.push(...pts);
      pin(pts[0], `${l.icon} ${esc(l.label)} <b>${esc(sp.startName)}</b> 승차`, "");
      pin(pts[pts.length - 1], `${esc(sp.endName)} 하차`, "off");
      prevEnd = pts[pts.length - 1];
    });

    pin(start, "📍 현재 위치", "here");
    pin(end, `${lastTarget === "home" ? "🏠" : "🏢"} ${LABEL[lastTarget]}`, "goal");
    mapAllBounds = boundsOf(allPts);
    focusLeg(focus);
    startBusTracking(path);
  }

  $("#mapClose").addEventListener("click", () => closeMap(false));
  $("#mapLegend").addEventListener("click", (e) => {
    const c = e.target.closest(".chip");
    if (!c) return;
    focusLeg(c.dataset.leg === "" ? null : +c.dataset.leg);
  });
  $("#results").addEventListener("click", (e) => {
    const card = e.target.closest(".route");
    if (!card) return;
    const path = shownPaths[+card.dataset.pi];
    const pb = e.target.closest(".pref-btn");
    if (pb) { e.stopPropagation(); return openPref(path, +pb.dataset.pref); }
    if (e.target.closest(".map-btn")) return openMap(path);
    // 구간(칩 또는 자세히 보기의 단계)을 누르면 그 구간을 지도로
    const leg = e.target.closest("[data-leg]:not(.rt-step)");
    if (leg && !e.target.closest("a")) openMap(path, +leg.dataset.leg);
  });


  // ---------- 선호 승차 정류장 (예: M6458은 한 정거장 전에서 타기) ----------
  // 저장: commute.prefs.v1 = { "버스ID|원래정류장ID": { prefIdx, origIdx, stationID, name, x, y, arsID, localStationID } }
  // 노선 정류장 목록은 ODsay busLaneDetail로 1번만 받아서 commute.lane.<버스ID> 에 저장
  const PREF_KEY = "commute.prefs.v1";
  let prefs = readJSON(PREF_KEY, {});
  const laneKey = (busID) => "commute.lane." + busID;
  const prefKeyOf = (busID, startID) => `${busID}|${startID}`;

  async function loadLaneStations(busID) {
    const cached = readJSON(laneKey(busID), null);
    if (cached && cached.length) return cached;
    if (keyMissing(CFG.ODSAY_KEY)) throw new Error("config.js에 ODsay API 키를 넣어주세요.");
    if (usedToday() >= DAILY_LIMIT) throw new Error(`오늘 무료 검색 ${DAILY_LIMIT}회를 다 써서 정류장 목록을 못 불러와요.`);
    const url = `https://api.odsay.com/v1/api/busLaneDetail?lang=0&busID=${encodeURIComponent(busID)}&apiKey=${encodeURIComponent(CFG.ODSAY_KEY)}`;
    const res = await fetch(url);
    addUsage();
    const data = await res.json();
    const st = (data.result && data.result.station) || [];
    if (!st.length) throw new Error("이 노선의 정류장 목록을 받지 못했어요.");
    const slim = st.map((s) => ({
      stationID: String(s.stationID ?? ""),
      name: s.stationName,
      x: +s.x, y: +s.y,
      arsID: String(s.arsID ?? s.stationArsID ?? ""),
      localStationID: String(s.localStationID ?? ""),
    }));
    writeJSON(laneKey(busID), slim);
    return slim;
  }

  // 경로 하나에 선호 정류장을 반영한 복사본을 만듦 (원본은 그대로)
  function applyPrefs(path) {
    const p = JSON.parse(JSON.stringify(path));
    const subs = p.subPath || [];
    subs.forEach((sp, i) => {
      if (sp.trafficType !== 2) return;
      const busID = sp.lane && sp.lane[0] && sp.lane[0].busID;
      const pref = busID && prefs[prefKeyOf(busID, sp.startID)];
      if (!pref) return;
      const diff = pref.origIdx - pref.prefIdx; // +면 앞 정류장에서 탐
      sp._orig = { startID: sp.startID, startName: sp.startName };
      sp._pref = diff;
      sp.startID = pref.stationID;
      sp.startName = pref.name;
      sp.startArsID = pref.arsID;
      sp.startLocalStationID = pref.localStationID;
      sp.startX = pref.x; sp.startY = pref.y;
      const extra = Math.round(diff * 1.5); // 정류장 하나에 약 1.5분
      sp.sectionTime = Math.max(1, (sp.sectionTime || 0) + extra);
      sp.stationCount = Math.max(1, (sp.stationCount || 0) + diff);
      const lane = readJSON(laneKey(busID), null);
      const orig = (sp.passStopList && sp.passStopList.stations) || [];
      if (lane && diff > 0) {
        const add = lane.slice(pref.prefIdx, pref.origIdx).map((s) => ({ x: s.x, y: s.y, stationName: s.name }));
        sp.passStopList = { stations: add.concat(orig) };
      } else if (diff < 0) {
        sp.passStopList = { stations: orig.slice(-diff) };
      }
      // 그 정류장까지 걷는 시간 다시 계산 (직선거리 × 1.3, 분당 67m)
      const walk = subs[i - 1];
      if (walk && walk.trafficType === 3) {
        const prevLeg = subs[i - 2];
        const from = prevLeg && prevLeg.endY ? { lat: +prevLeg.endY, lng: +prevLeg.endX } : lastHere;
        if (from) {
          const dist = Math.round(distanceM(from, { lat: pref.y, lng: pref.x }) * 1.3);
          const mins = Math.max(1, Math.ceil(dist / 67));
          p.info.totalWalk = Math.max(0, (p.info.totalWalk || 0) + dist - (walk.distance || 0));
          p.info.totalTime += mins - (walk.sectionTime || 0);
          walk.distance = dist; walk.sectionTime = mins;
        }
      }
      p.info.totalTime += extra;
    });
    return p;
  }

  function reapplyPrefs() {
    lastPaths = rawPaths.map(applyPrefs);
    rtCache.clear();
    render();
  }

  async function openPref(path, li) {
    const sp = path.subPath[li];
    const lane = sp.lane && sp.lane[0];
    const busID = lane && lane.busID;
    const origStartID = sp._orig ? sp._orig.startID : sp.startID;
    const origName = sp._orig ? sp._orig.startName : sp.startName;
    const v = $("#prefView");
    $("#prefTitle").textContent = `🚌 ${laneInfo(sp).label} 승차 정류장 고르기`;
    $("#prefList").innerHTML = `<p class="hint">정류장 목록 불러오는 중… (처음 한 번만 검색 1회 사용)</p>`;
    v.hidden = false;
    if (!busID) { $("#prefList").innerHTML = `<p class="hint">이 구간은 정류장을 바꿀 수 없어요.</p>`; return; }
    let st;
    try { st = await loadLaneStations(busID); }
    catch (e) { $("#prefList").innerHTML = `<p class="hint">${esc(e.message)}</p>`; return; }
    let oi = st.findIndex((s) => s.stationID === String(origStartID));
    if (oi < 0) oi = st.findIndex((s) => s.name === origName);
    if (oi < 0) { $("#prefList").innerHTML = `<p class="hint">원래 정류장(${esc(origName)})을 노선에서 찾지 못했어요.</p>`; return; }
    const cur = prefs[prefKeyOf(busID, origStartID)];
    const curIdx = cur ? cur.prefIdx : oi;
    const from = Math.max(0, oi - 6), to = Math.min(st.length - 1, oi + 3);
    let html = "";
    for (let k = from; k <= to; k++) {
      const d = oi - k;
      const tag = d === 0 ? "원래 추천 정류장" : d > 0 ? `${d}정거장 전` : `${-d}정거장 후`;
      html += `<button class="pref-item${k === curIdx ? " sel" : ""}" data-k="${k}">
        <span>${esc(st[k].name)}</span><small>${tag}</small></button>`;
    }
    $("#prefList").innerHTML = html;
    $("#prefList").onclick = (e) => {
      const b = e.target.closest(".pref-item");
      if (!b) return;
      const k = +b.dataset.k;
      const key = prefKeyOf(busID, origStartID);
      if (k === oi) delete prefs[key];
      else prefs[key] = { prefIdx: k, origIdx: oi, ...st[k] };
      writeJSON(PREF_KEY, prefs);
      v.hidden = true;
      reapplyPrefs();
      status(k === oi ? "원래 정류장으로 되돌렸어요." : `⭐ 앞으로 ${laneInfo(sp).label}은(는) '${st[k].name}'에서 타는 걸로 계산해요.`);
    };
  }
  $("#prefClose").addEventListener("click", () => { $("#prefView").hidden = true; });

  // ---------- 길찾기 실행 ----------
  let busy = false;
  async function go(target, force = false) {
    if (busy) return;
    const dest = places[target];
    if (!dest) { showSettings(); notice(`먼저 ${LABEL[target]} 주소를 등록해 주세요.`); return; }

    busy = true;
    notice("");
    $$(".dest").forEach((b) => b.classList.toggle("active", b.dataset.target === target));
    lastPaths = []; render(); $("#kakaoLink").hidden = true; $("#refresh").hidden = true; $$(".rt-refresh").forEach((b) => (b.hidden = true));

    try {
      status("📍 현재 위치 찾는 중…");
      const here = await getPosition();
      lastHere = here; lastDest = dest; lastTarget = target;
      const k = $("#kakaoLink");
      k.href = `https://map.kakao.com/link/from/현재위치,${here.lat},${here.lng}/to/${encodeURIComponent(LABEL[target])},${dest.lat},${dest.lng}`;
      k.hidden = false;

      const cached = !force && getCached(target, here, dest);
      if (cached) {
        rawPaths = cached.paths;
        const mins = Math.max(0, Math.round((Date.now() - cached.at) / 60000));
        status(`${mins ? mins + "분 전" : "방금"} 검색한 결과예요 (검색 횟수 안 씀) · ${usageText()}`);
        $("#refresh").hidden = false;
        $("#refresh").dataset.target = target;
      } else {
        if (usedToday() >= DAILY_LIMIT) {
          throw new Error(`오늘 무료 검색 ${DAILY_LIMIT}회를 다 썼어요. 내일 다시 쓸 수 있어요. (지금은 아래 카카오맵 링크를 이용해 주세요)`);
        }
        status(`🔎 ${LABEL[target]}까지 경로 찾는 중…`);
        rawPaths = await searchTransit(here, dest);
        if (!rawPaths.length) throw new Error("대중교통 경로가 없어요.");
        putCache(target, here, dest, rawPaths);
        status(`${LABEL[target]}까지 경로 ${rawPaths.length}개 · ${usageText()}`);
      }
      lastPaths = rawPaths.map(applyPrefs);
      render();
      $$(".rt-refresh").forEach((b) => (b.hidden = !PROXY));
    } catch (e) {
      status("");
      notice(esc(e.message));
    } finally {
      busy = false;
    }
  }

  // ---------- 설정 화면 ----------
  const draft = {};
  function showSettings() {
    $("#viewMain").hidden = true;
    $("#viewSettings").hidden = false;
    $$(".place").forEach((el) => {
      const key = el.dataset.key;
      const p = places[key];
      draft[key] = p || null;
      $("input", el).value = p ? p.query : "";
      const r = $(".resolved", el);
      r.className = "resolved" + (p ? " ok" : "");
      r.textContent = p ? `✓ ${p.address}` : "";
    });
  }
  function showMain() {
    $("#viewSettings").hidden = true;
    $("#viewMain").hidden = false;
  }

  async function findPlace(el) {
    const key = el.dataset.key;
    const q = $("input", el).value.trim();
    const r = $(".resolved", el);
    if (!q) { r.className = "resolved err"; r.textContent = "주소를 입력해 주세요."; return false; }
    r.className = "resolved"; r.textContent = "찾는 중…";
    try {
      const g = await geocode(q);
      if (!g) { draft[key] = null; r.className = "resolved err"; r.textContent = "찾지 못했어요. 주소를 조금 더 자세히 적어주세요."; return false; }
      draft[key] = { ...g, query: q };
      r.className = "resolved ok"; r.textContent = `✓ ${g.address}`;
      return true;
    } catch (e) {
      r.className = "resolved err"; r.textContent = e.message; return false;
    }
  }

  $$(".place").forEach((el) => {
    $(".find", el).addEventListener("click", () => findPlace(el));
    $("input", el).addEventListener("keydown", (e) => { if (e.key === "Enter") findPlace(el); });
    $("input", el).addEventListener("input", () => { draft[el.dataset.key] = null; $(".resolved", el).textContent = ""; });
  });

  $("#btnSave").addEventListener("click", async () => {
    const btn = $("#btnSave");
    btn.disabled = true;
    for (const el of $$(".place")) {
      if (!draft[el.dataset.key] && $("input", el).value.trim()) await findPlace(el);
    }
    btn.disabled = false;
    if (!draft.home && !draft.work) return;
    places = { ...(draft.home && { home: draft.home }), ...(draft.work && { work: draft.work }) };
    if (!savePlaces(places)) notice("이 브라우저에서는 주소를 저장할 수 없어요 (사생활 보호 모드인지 확인해 주세요).");
    else notice("");
    showMain();
    status("저장했어요. 집으로 / 회사로 버튼을 눌러보세요.");
  });

  // ---------- 이벤트 ----------
  $$(".dest").forEach((b) => b.addEventListener("click", () => go(b.dataset.target)));
  $("#refresh").addEventListener("click", (e) => go(e.currentTarget.dataset.target, true));
  $$(".rt-refresh").forEach((b) => b.addEventListener("click", () => { rtCache.clear(); loadRealtime(); }));
  $("#btnSettings").addEventListener("click", () => ($("#viewSettings").hidden ? showSettings() : showMain()));
  $$("#sortBar button").forEach((b) => b.addEventListener("click", () => {
    sortMode = b.dataset.sort;
    $$("#sortBar button").forEach((x) => x.classList.toggle("on", x === b));
    render();
  }));

  // ---------- 시작 ----------
  const missing = [];
  if (keyMissing(CFG.ODSAY_KEY)) missing.push("ODsay API 키");
  if (keyMissing(CFG.KAKAO_JS_KEY)) missing.push("카카오 JavaScript 키");
  if (missing.length) notice(`⚠️ <b>config.js</b>에 ${missing.join(", ")}를 넣어야 앱이 동작해요.`);

  if (!places.home && !places.work) showSettings();
})();
