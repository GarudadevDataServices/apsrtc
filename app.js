/* APSRTC live bus tracker — static, no backend.
   Architecture:
     1. Instant town schedule & active-trip discovery via Firestore serviceDetails (2 queries/town).
     2. On-demand click-to-track via encrypted /trackingdetails/bydocid (RSA-OAEP SHA-512 + AES-256-GCM),
        auto-refreshing pinned buses safely within APSRTC's ~10 req/min rate limit. */
"use strict";
const C = window.CONFIG;
const FS_ROOT = `projects/${C.FS_PROJECT}/databases/(default)/documents`;
const FS = `https://firestore.googleapis.com/v1/${FS_ROOT}`;
const SERVICE_FIELDS = ["oprsNo", "serviceType", "sourceName", "destinationName",
  "routeName", "serviceStartTime", "serviceEndTime", "depotName", "wayPointString", "currentSeqNo", "tripStatus"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_PINNED = 5;

/* ---------- small helpers ---------- */
const [PID, LINK, NAME, MANDAL, DIST, LAT, LON, FLAGS] = [0, 1, 2, 3, 4, 5, 6, 7];
function haversine(a, b) {
  const R = 6371, dLat = (b[LAT] - a[LAT]) * Math.PI / 180, dLon = (b[LON] - a[LON]) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[LAT] * Math.PI / 180) * Math.cos(b[LAT] * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function nearestDepots(town, count) {
  return PLACES
    .filter(p => (p[FLAGS] & 2) && p[PID] !== town[PID])
    .map(p => [p, haversine(town, p)])
    .sort((a, b) => a[1] - b[1])
    .slice(0, count)
    .map(x => x[0]);
}
function uv(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return +v.integerValue;
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("mapValue" in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, uv(x)]));
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(uv);
  return null;
}
function unwrapFields(fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k, uv(v)]));
}
function formatISTDate(ms) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "numeric", year: "numeric"
  }).formatToParts(new Date(ms));
  const get = t => parts.find(p => p.type === t)?.value;
  return `${get("day")}-${MONTHS[+get("month") - 1]}-${get("year")}`;
}
function nowHourIST() {
  return +new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false
  }).format(new Date());
}

/* ---------- Firestore serviceDetails API ---------- */
async function queryServiceDetails(fieldPath, placeId, dates, signal) {
  const dateFilter = dates.length === 1
    ? { fieldFilter: { field: { fieldPath: "journeyDate" }, op: "EQUAL", value: { stringValue: dates[0] } } }
    : { fieldFilter: { field: { fieldPath: "journeyDate" }, op: "IN", value: { arrayValue: { values: dates.map(d => ({ stringValue: d })) } } } };

  const body = {
    structuredQuery: {
      select: { fields: SERVICE_FIELDS.map(f => ({ fieldPath: f })) },
      from: [{ collectionId: "serviceDetails" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath }, op: "EQUAL", value: { integerValue: String(placeId) } } },
            dateFilter,
          ],
        },
      },
      limit: 5000,
    },
  };

  const r = await fetch(`${FS}:runQuery?key=${C.FS_KEY}`, {
    method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!r.ok) return [];
  const rows = [];
  for (const item of await r.json()) {
    if (!item.document) continue;
    const docId = item.document.name.slice(item.document.name.lastIndexOf("/") + 1);
    const f = unwrapFields(item.document.fields);
    rows.push({
      serviceDocId: docId,
      oprsNo: f.oprsNo || "",
      serviceType: f.serviceType || "",
      sourceName: f.sourceName || "",
      destinationName: f.destinationName || "",
      routeName: f.routeName || "",
      serviceStartTime: f.serviceStartTime || "",
      serviceEndTime: f.serviceEndTime || "",
      depotName: f.depotName || "",
      wayPointString: f.wayPointString || "",
      currentSeqNo: +(f.currentSeqNo || 0),
      tripStatus: String(f.tripStatus ?? ""),
    });
  }
  return rows;
}

async function fetchTownTrips(town, signal) {
  const now = Date.now();
  const dates = [formatISTDate(now)];
  if (nowHourIST() < 9) dates.push(formatISTDate(now - 86400000));

  const useExactId = town[LINK] > 0;
  const [fromRows, toRows] = await Promise.all([
    queryServiceDetails(useExactId ? "sourceId" : "sourceLinkId", town[PID], dates, signal),
    queryServiceDetails(useExactId ? "destinationId" : "destinationLinkId", town[PID], dates, signal),
  ]);

  const trips = new Map();
  for (const svc of fromRows) trips.set(svc.serviceDocId, { dir: "from", svc });
  for (const svc of toRows) {
    if (!trips.has(svc.serviceDocId)) trips.set(svc.serviceDocId, { dir: "to", svc });
  }

  if (trips.size < 400) {
    const pidStr = String(town[PID]);
    const depots = nearestDepots(town, 5);
    const extraJobs = depots.flatMap(d => [
      queryServiceDetails("sourceLinkId", d[PID], dates, signal),
      queryServiceDetails("destinationLinkId", d[PID], dates, signal),
    ]);
    const batches = await Promise.all(extraJobs);
    for (const rows of batches) {
      for (const svc of rows) {
        if (trips.has(svc.serviceDocId) || !svc.wayPointString) continue;
        const wps = svc.wayPointString.split(",");
        const idx = wps.indexOf(pidStr);
        if (idx === -1) continue;
        const dir = svc.currentSeqNo && svc.currentSeqNo > idx + 1 ? "from" : "to";
        trips.set(svc.serviceDocId, { dir, svc });
      }
    }
  }

  return [...trips.values()];
}

/* ---------- Encrypted tracking API (/trackingdetails/bydocid) ---------- */
let RSA_KEY = null;
async function getTrackPubKey() {
  if (!RSA_KEY) {
    const raw = Uint8Array.from(atob(C.TRACK_PUB_B64), c => c.charCodeAt(0));
    RSA_KEY = await crypto.subtle.importKey("spki", raw, { name: "RSA-OAEP", hash: "SHA-512" }, false, ["encrypt"]);
  }
  return RSA_KEY;
}
function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64decode(str) {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(norm), c => c.charCodeAt(0));
}

async function fetchTrackingDoc(docId, signal) {
  const rawAes = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await crypto.subtle.importKey("raw", rawAes, "AES-GCM", false, ["encrypt", "decrypt"]);
  const plain = new TextEncoder().encode(JSON.stringify({ docId }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plain));
  const payload = new Uint8Array(12 + ct.length);
  payload.set(iv, 0); payload.set(ct, 12);
  const encKey = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, await getTrackPubKey(), rawAes));

  const url = `${C.API}/trackingdetails/bydocid?key=${encodeURIComponent(b64url(encKey))}&data=${encodeURIComponent(b64url(payload))}`;
  const r = await fetch(url, { signal, headers: { "Accept": "application/json", "userId": C.USER_ID, "x-api-key": C.X_API_KEY } });
  if (r.status === 429) return { rateLimited: true };
  if (!r.ok) return null;
  const body = await r.json();
  if (!body || typeof body.data !== "string") return null;
  const encResp = b64decode(body.data);
  const dec = await crypto.subtle.decrypt({ name: "AES-GCM", iv: encResp.slice(0, 12) }, aesKey, encResp.slice(12));
  const inner = JSON.parse(new TextDecoder().decode(dec));
  return inner && inner.data ? inner.data : null;
}

/* ---------- map ---------- */
let map, canvasRenderer, townMarker = null;
const buses = new Map(); // docId -> {dir, marker, from, to, t0, k, pulseUntil, svc, t}
const COLORS = { from: "#2563eb", to: "#ea580c" };
const RADIUS = 8;

function initMap() {
  map = L.map("map", { preferCanvas: true, zoomControl: true }).setView([15.9, 80.4], 8);
  canvasRenderer = L.canvas({ padding: 0.5 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
  let t = null;
  map.on("moveend", () => { clearTimeout(t); t = setTimeout(setCounts, 150); });
}
function viewBounds() { return map.getBounds().pad(C.VIEW_PAD); }

function tooltipHtml(svc, t) {
  const spd = t && t.speed != null ? ` · ${Math.round(+t.speed)} km/h` : "";
  return `<b>${svc.oprsNo || "?"}</b> · ${svc.sourceName || ""} → ${svc.destinationName || ""}${spd}`;
}

function popupHtml(dir, svc, t) {
  const ts = t && (t.locationTime || t.refreshedAt);
  const upd = ts ? new Date(+ts).toLocaleTimeString() : "—";
  const ageMin = ts ? Math.round((Date.now() - +ts) / 60000) : null;
  const ageTag = ageMin != null ? (ageMin <= C.FRESH_MIN ? `${ageMin}m ago` : `<span style="color:#d97706">${ageMin}m ago (stale)</span>`) : "";
  const spd = t && t.speed != null ? ` · ${Math.round(+t.speed)} km/h` : "";
  const bus = t && (t.busNumber || t.vehicleNumber) || "?";
  const depot = (t && t.depotName) || svc.depotName || "";
  const route = svc.routeName ? ` (${svc.routeName})` : "";
  return `<b>${svc.oprsNo || "?"}</b> · ${svc.serviceType || ""}${route}<br>
    ${dir === "from" ? "Departing" : "Inbound"} · ${svc.sourceName || ""} → ${svc.destinationName || ""}<br>
    Bus ${bus}${spd}<br>
    <small>${depot ? depot + " depot · " : ""}dep ${svc.serviceStartTime || "?"} · GPS ${upd} (${ageTag})</small>`;
}

function upsertBus(docId, dir, svc, t, openPopup = false) {
  const lat = +t.latitude, lng = +t.longitude;
  if (!lat || !lng) return;
  let b = buses.get(docId);
  if (!b) {
    const marker = L.circleMarker([lat, lng], {
      renderer: canvasRenderer, radius: RADIUS, weight: 2, color: "#fff",
      fillColor: COLORS[dir], fillOpacity: 0.95,
    }).addTo(map);
    b = { dir, marker, from: [lat, lng], to: [lat, lng], t0: 0, k: 1, pulseUntil: performance.now() + 4000, svc, t };
    marker.bindTooltip(tooltipHtml(svc, t), { direction: "top", offset: [0, -6] });
    marker.bindPopup(popupHtml(dir, svc, t));
    buses.set(docId, b);
    kick();
  } else {
    if (b.to[0] !== lat || b.to[1] !== lng) {
      const ll = b.marker.getLatLng();
      b.from = [ll.lat, ll.lng];
      b.to = [lat, lng];
      b.t0 = performance.now();
      b.k = 0;
      kick();
    }
    b.svc = svc; b.t = t;
    b.marker.setTooltipContent(tooltipHtml(svc, t));
    b.marker.setPopupContent(popupHtml(b.dir, b.svc, b.t));
  }
  if (openPopup) {
    map.panTo([lat, lng], { animate: true });
    b.marker.openPopup();
  }
}
function removeBus(docId) {
  const b = buses.get(docId);
  if (b) { map.removeLayer(b.marker); buses.delete(docId); }
}

let animating = false;
function kick() { if (!animating) { animating = true; requestAnimationFrame(animate); } }
function animate() {
  const now = performance.now(), view = viewBounds();
  let busy = false;
  for (const b of buses.values()) {
    if (b.k < 1) {
      if (!view.contains(b.to) && !view.contains(b.from)) {
        b.marker.setLatLng(b.to); b.k = 1;
      } else {
        b.k = Math.min(1, (now - b.t0) / C.ANIM_MS);
        b.marker.setLatLng([b.from[0] + (b.to[0] - b.from[0]) * b.k, b.from[1] + (b.to[1] - b.from[1]) * b.k]);
        if (b.k < 1) busy = true;
      }
    }
    if (b.pulseUntil > now) {
      b.marker.setRadius(RADIUS + 4 * Math.abs(Math.sin((b.pulseUntil - now) / 180)));
      busy = true;
    } else if (b.marker.getRadius() !== RADIUS) {
      b.marker.setRadius(RADIUS);
    }
  }
  if (busy) requestAnimationFrame(animate); else animating = false;
}

/* ---------- status & counts ---------- */
function setStatus(msg) { document.getElementById("status").textContent = msg; }
let activeTrips = []; // active trips (tripStatus === "1") for the selected town
const trackedState = new Map(); // docId -> { status: "live"|"stale"|"loading"|"nodata"|"429", pinned: bool }

function setCounts() {
  let f = 0, t = 0, v = 0;
  for (const item of activeTrips) item.dir === "from" ? f++ : t++;
  const view = map.getBounds();
  for (const b of buses.values()) if (view.contains(b.to)) v++;
  document.getElementById("countFrom").textContent = f;
  document.getElementById("countTo").textContent = t;
  document.getElementById("countLive").textContent = buses.size;
  document.getElementById("countView").textContent = v;
}

/* ---------- clickable active bus list ---------- */
function renderActiveList() {
  const feed = document.getElementById("feed");
  const filter = (document.getElementById("busFilter").value || "").trim().toUpperCase();
  const rows = filter
    ? activeTrips.filter(p => `${p.svc.oprsNo} ${p.svc.sourceName} ${p.svc.destinationName} ${p.svc.serviceType}`.toUpperCase().includes(filter))
    : activeTrips;

  document.getElementById("activeCount").textContent = `(${rows.length})`;
  if (!rows.length) {
    feed.innerHTML = `<li style="cursor:default;color:#94a3b8;">${activeTrips.length ? "No matching active buses." : "No active buses right now."}</li>`;
    return;
  }

  feed.innerHTML = rows.map(p => {
    const st = trackedState.get(p.docId);
    let cls = "";
    let badge = "Track";
    if (st) {
      if (st.status === "loading") { cls = "loading"; badge = "…"; }
      else if (st.status === "live") { cls = "pinned"; badge = "LIVE ×"; }
      else if (st.status === "stale") { cls = "stale"; badge = "STALE ×"; }
      else if (st.status === "nodata") { badge = "No GPS"; }
      else if (st.status === "429") { badge = "Wait"; }
    }
    return `<li data-id="${p.docId}" class="${cls}" title="${p.svc.serviceType} · dep ${p.svc.serviceStartTime}">
      <i class="dot" style="background:${COLORS[p.dir]};margin-right:2px;flex-shrink:0;"></i>
      <b>${p.svc.oprsNo || "?"}</b>
      <span class="rt">${p.svc.sourceName} → ${p.svc.destinationName}</span>
      <span class="t">${p.svc.serviceStartTime || ""}</span>
      <span class="badge">${badge}</span>
    </li>`;
  }).join("");
}

/* ---------- on-demand tracking + safe pinned auto-refresh ---------- */
const engine = (() => {
  let ctl = null, timer = null, plan = [], town = null;

  async function trackOne(item, openPopup = false) {
    if (!ctl || ctl.signal.aborted) return;
    const signal = ctl.signal;
    const docId = item.docId;
    trackedState.set(docId, { status: "loading", pinned: true });
    renderActiveList();

    try {
      const t = await fetchTrackingDoc(docId, signal);
      if (signal.aborted) return;
      if (t && t.rateLimited) {
        trackedState.set(docId, { status: "429", pinned: false });
        setStatus("Rate limited (10 req/min) — wait a few seconds before tracking another bus.");
        renderActiveList();
        return;
      }
      if (!t || !+t.latitude || !+t.longitude) {
        trackedState.set(docId, { status: "nodata", pinned: false });
        setStatus(`No GPS signal for ${item.svc.oprsNo || docId}.`);
        renderActiveList();
        return;
      }
      const lt = +(t.locationTime || t.refreshedAt || 0);
      const fresh = lt && (Date.now() - lt) / 60000 <= C.FRESH_MIN;
      trackedState.set(docId, { status: fresh ? "live" : "stale", pinned: true });
      upsertBus(docId, item.dir, item.svc, t, openPopup);
      setCounts();
      renderActiveList();
      setStatus(`Tracking ${buses.size} bus${buses.size === 1 ? "" : "es"} · updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`);
    } catch (_) {
      if (!signal.aborted) {
        trackedState.set(docId, { status: "nodata", pinned: false });
        renderActiveList();
      }
    }
  }

  function unpin(docId) {
    trackedState.delete(docId);
    removeBus(docId);
    setCounts();
    renderActiveList();
    setStatus(buses.size ? `Tracking ${buses.size} bus${buses.size === 1 ? "" : "es"}.` : `${activeTrips.length} active buses. Click one to track.`);
  }

  async function refreshPinned() {
    clearTimeout(timer);
    if (!ctl || ctl.signal.aborted || document.hidden) return;
    const pinned = activeTrips.filter(p => trackedState.get(p.docId)?.pinned);
    for (const item of pinned) {
      if (!ctl || ctl.signal.aborted) return;
      await trackOne(item, false);
      await new Promise(r => setTimeout(r, 400));
    }
    if (town && !ctl.signal.aborted) {
      // Refresh active list from Firestore (no rate limit) to pick up newly departed buses
      const latest = await fetchTownTrips(town, ctl.signal);
      if (!ctl.signal.aborted) {
        plan = latest;
        activeTrips = plan.filter(p => p.svc.tripStatus === "1");
        document.getElementById("countSched").textContent = plan.length;
        setCounts();
        renderActiveList();
      }
    }
    if (ctl && !ctl.signal.aborted && !document.hidden) {
      const interval = Math.max(15000, Math.max(1, pinned.length) * 7500);
      timer = setTimeout(refreshPinned, interval);
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (!ctl) return;
    if (document.hidden) clearTimeout(timer);
    else timer = setTimeout(refreshPinned, 1000);
  });

  return {
    signal: () => ctl.signal,
    reset() {
      if (ctl) ctl.abort();
      clearTimeout(timer);
      plan = []; town = null;
      ctl = new AbortController();
    },
    start(selectedTown, newPlan) {
      town = selectedTown;
      plan = newPlan;
      timer = setTimeout(refreshPinned, 20000);
    },
    toggle(docId) {
      const st = trackedState.get(docId);
      if (st && st.pinned) return unpin(docId);
      const pinnedCount = [...trackedState.values()].filter(v => v.pinned).length;
      if (pinnedCount >= MAX_PINNED) {
        setStatus(`Max ${MAX_PINNED} pinned buses at once (click a LIVE bus to unpin).`);
        return;
      }
      const item = activeTrips.find(p => p.docId === docId);
      if (item) trackOne(item, true);
    },
  };
})();

/* ---------- town selection ---------- */
async function selectTown(town) {
  engine.reset();
  const signal = engine.signal();
  for (const id of [...buses.keys()]) removeBus(id);
  trackedState.clear();
  activeTrips = [];
  document.getElementById("feed").innerHTML = "";
  document.getElementById("busFilter").value = "";
  document.getElementById("busFilter").hidden = true;
  document.getElementById("activeCount").textContent = "";
  document.getElementById("countSched").textContent = "…";
  window.SELECTED = { id: town[PID], name: town[NAME], row: town };

  map.setView([town[LAT], town[LON]], 11);
  if (townMarker) map.removeLayer(townMarker);
  townMarker = L.circleMarker([town[LAT], town[LON]], { radius: 6, color: "#111", weight: 2, fillColor: "#fde047", fillOpacity: 1 })
    .addTo(map).bindTooltip(town[NAME]);
  setCounts();
  setStatus(`Loading active buses for ${town[NAME]}…`);

  const plan = await fetchTownTrips(town, signal);
  if (signal.aborted) return;
  for (const p of plan) p.docId = p.svc.serviceDocId;
  activeTrips = plan.filter(p => p.svc.tripStatus === "1");
  // Sort: inbound ("to") and departing ("from") by start time
  activeTrips.sort((a, b) => (a.svc.serviceStartTime || "").localeCompare(b.svc.serviceStartTime || ""));

  document.getElementById("countSched").textContent = plan.length;
  document.getElementById("busFilter").hidden = activeTrips.length === 0;
  setCounts();
  renderActiveList();
  setStatus(`${activeTrips.length} active buses (${plan.length} today). Click any bus to track live GPS.`);
  engine.start(town, plan);
}

/* ---------- searchable town dropdown & list wiring ---------- */
function setupSearch() {
  const input = document.getElementById("town");
  const list = document.getElementById("suggest");
  function render(raw) {
    const q = raw.trim().toUpperCase();
    if (q.length < 2) { list.hidden = true; return; }
    const rank = i => { const p = PLACES[i]; return (p[NAME].startsWith(q) ? 0 : 1) - (p[FLAGS] & 2 ? 0.3 : 0) - (p[FLAGS] & 1 ? 0.1 : 0); };
    const hits = [];
    for (let i = 0; i < PLACES.length; i++) if (PLACES[i][NAME].includes(q)) hits.push(i);
    hits.sort((a, b) => rank(a) - rank(b) || PLACES[a][NAME].length - PLACES[b][NAME].length);
    list.innerHTML = hits.slice(0, 40).map(i =>
      `<li data-i="${i}">${PLACES[i][NAME]}<span>${PLACES[i][DIST]}${PLACES[i][FLAGS] & 2 ? " · depot" : ""}</span></li>`).join("");
    list.hidden = hits.length === 0;
  }
  input.addEventListener("input", () => render(input.value));
  input.addEventListener("focus", () => render(input.value));
  list.addEventListener("mousedown", e => {
    const li = e.target.closest("li"); if (!li) return;
    const p = PLACES[+li.dataset.i];
    input.value = p[NAME]; list.hidden = true; input.blur();
    selectTown(p);
  });
  document.addEventListener("click", e => { if (!e.target.closest(".search")) list.hidden = true; });

  document.getElementById("busFilter").addEventListener("input", renderActiveList);
  document.getElementById("feed").addEventListener("click", e => {
    const li = e.target.closest("li[data-id]");
    if (li) engine.toggle(li.dataset.id);
  });
}

window.addEventListener("DOMContentLoaded", () => {
  initMap(); setupSearch();
  setStatus(`${PLACES.length.toLocaleString()} towns loaded. Pick one to begin.`);
});
