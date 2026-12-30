/* Atlas — Google Maps Timeline Tracker */

const MODE_CONFIG = {
  'in passenger vehicle': { label: 'Car / Cab', color: '#a855f7', icon: '🚗' },
  'motorcycling':         { label: 'Motorcycle', color: '#f59e0b', icon: '🏍️' },
  'walking':              { label: 'Walking', color: '#10b981', icon: '🚶' },
  'in train':             { label: 'Train', color: '#22d3ee', icon: '🚆' },
  'in subway':            { label: 'Metro / Subway', color: '#3b82f6', icon: '🚇' },
  'in bus':               { label: 'Bus', color: '#f43f5e', icon: '🚌' },
  'other':                { label: 'Other', color: '#94a3b8', icon: '📍' }
};

const TILE_LAYERS = {
  dark: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attr: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    isDark: true
  },
  light: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attr: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    isDark: false
  },
  topo: {
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    attr: '&copy; OpenStreetMap contributors, SRTM | Style: &copy; OpenTopoMap (CC-BY-SA)',
    isDark: false
  }
};

const state = {
  rawCount: 0,
  visits: [],
  activities: [],
  paths: [],
  minDate: null,
  maxDate: null,
  filterFrom: null,
  filterTo: null,
  selectedMode: null,
  geocodeCache: new Map(),
  // Playback
  waypoints: [],
  totalDist: 0,
  isPlaying: false,
  playProgress: 0, // 0..1
  speedIndex: 4,   // default 10x
  speeds: [1, 2, 3, 5, 10, 25],
  baseMetersPerSec: 12500,
  followCamera: true,
  lastFrameTime: 0
};

let map, baseTileLayer;
let visitClusterLayer, routeLayerGroup, pathLayerGroup, heatLayer;
let playbackTrailLayer, travelerMarker;

/* ---------- Helpers ---------- */

function parseGeo(str) {
  if (!str || typeof str !== 'string' || !str.startsWith('geo:')) return null;
  const parts = str.slice(4).split(',');
  if (parts.length !== 2) return null;
  const lat = parseFloat(parts[0]);
  const lng = parseFloat(parts[1]);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return [lat, lng];
}

function formatDuration(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function formatDateTime(ms) {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
}

function toInputDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = deg => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function showFullTimelineLayers() {
  if (!map.hasLayer(visitClusterLayer)) map.addLayer(visitClusterLayer);
  if (!map.hasLayer(routeLayerGroup)) map.addLayer(routeLayerGroup);
  document.getElementById('layer-visits').checked = true;
  document.getElementById('layer-routes').checked = true;

  if (state.waypoints.length > 0) {
    const bounds = state.waypoints.map(p => [p.lat, p.lng]);
    map.flyToBounds(bounds, { padding: [50, 50], duration: 1.1 });
  }
}

function clearMapDataLayers() {
  map.removeLayer(visitClusterLayer);
  map.removeLayer(routeLayerGroup);
  map.removeLayer(pathLayerGroup);
  if (heatLayer) map.removeLayer(heatLayer);

  ['layer-visits', 'layer-routes', 'layer-paths', 'layer-heat'].forEach(id => {
    document.getElementById(id).checked = false;
  });
}

function getModeStyle(type) {
  return MODE_CONFIG[type] || MODE_CONFIG.other;
}

async function reverseGeocode(lat, lng) {
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  if (state.geocodeCache.has(key)) return state.geocodeCache.get(key);
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=14`,
      { headers: { 'Accept': 'application/json' } }
    );
    if (!res.ok) throw new Error('Geocode failed');
    const data = await res.json();
    const addr = data.address || {};
    const name = addr.suburb || addr.neighbourhood || addr.town || addr.city || addr.county || data.name || key;
    const region = addr.city || addr.state_district || addr.state || '';
    const label = region && region !== name ? `${name}, ${region}` : name;
    state.geocodeCache.set(key, label);
    return label;
  } catch {
    return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  }
}

/* ---------- Map Initialization ---------- */

function initMap() {
  map = L.map('map', {
    zoomControl: false,
    preferCanvas: true
  }).setView([13.08, 80.27], 6);

  L.control.zoom({ position: 'bottomright' }).addTo(map);

  baseTileLayer = L.tileLayer(TILE_LAYERS.light.url, {
    attribution: TILE_LAYERS.light.attr,
    maxZoom: 19
  }).addTo(map);

  visitClusterLayer = L.markerClusterGroup({
    maxClusterRadius: 42,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    disableClusteringAtZoom: 15
  }).addTo(map);

  routeLayerGroup = L.layerGroup().addTo(map);
  pathLayerGroup = L.layerGroup(); // off by default
  playbackTrailLayer = L.polyline([], {
    color: '#22d3ee',
    weight: 3.5,
    opacity: 0.9
  }).addTo(map);
}

/* ---------- Data Parsing ---------- */

function parseTimelineData(raw) {
  const visits = [];
  const activities = [];
  const paths = [];
  const allPathPoints = [];

  let minMs = Infinity;
  let maxMs = -Infinity;

  for (const item of raw) {
    const startMs = Date.parse(item.startTime);
    const endMs = Date.parse(item.endTime);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;

    if (startMs < minMs) minMs = startMs;
    if (endMs > maxMs) maxMs = endMs;

    if (item.visit) {
      const tc = item.visit.topCandidate || {};
      const coords = parseGeo(tc.placeLocation);
      if (coords) {
        visits.push({
          startMs,
          endMs,
          durationMs: Math.max(0, endMs - startMs),
          lat: coords[0],
          lng: coords[1],
          placeID: tc.placeID || `${coords[0].toFixed(3)},${coords[1].toFixed(3)}`,
          semanticType: tc.semanticType || 'Visited Place',
          probability: parseFloat(item.visit.probability || tc.probability || 0)
        });
      }
    } else if (item.activity) {
      const act = item.activity;
      const startCoords = parseGeo(act.start);
      const endCoords = parseGeo(act.end);
      if (startCoords && endCoords) {
        const type = act.topCandidate?.type || 'other';
        activities.push({
          startMs,
          endMs,
          durationMs: Math.max(0, endMs - startMs),
          start: startCoords,
          end: endCoords,
          type,
          distanceMeters: parseFloat(act.distanceMeters || 0)
        });
      }
    } else if (Array.isArray(item.timelinePath)) {
      const pts = [];
      for (const p of item.timelinePath) {
        const coords = parseGeo(p.point);
        if (!coords) continue;
        const offsetMin = parseFloat(p.durationMinutesOffsetFromStartTime || 0);
        const tMs = startMs + offsetMin * 60000;
        const pt = { lat: coords[0], lng: coords[1], tMs };
        pts.push(pt);
        allPathPoints.push(pt);
      }
      if (pts.length > 0) {
        paths.push({ startMs, endMs, points: pts });
      }
    }
  }

  allPathPoints.sort((a, b) => a.tMs - b.tMs);

  // Stitch intermediate GPS points into each activity for smoother road-following routes
  let ptr = 0;
  activities.sort((a, b) => a.startMs - b.startMs);
  for (const act of activities) {
    while (ptr < allPathPoints.length && allPathPoints[ptr].tMs < act.startMs) ptr++;
    const mid = [];
    let scan = ptr;
    while (scan < allPathPoints.length && allPathPoints[scan].tMs <= act.endMs) {
      mid.push([allPathPoints[scan].lat, allPathPoints[scan].lng]);
      scan++;
    }
    act.polyline = [act.start, ...mid, act.end];
  }

  state.rawCount = raw.length;
  state.visits = visits;
  state.activities = activities;
  state.paths = paths;
  state.minDate = minMs;
  state.maxDate = maxMs;

  // Set default date inputs
  const fromEl = document.getElementById('date-from');
  const toEl = document.getElementById('date-to');
  fromEl.value = toInputDate(minMs);
  toEl.value = toInputDate(maxMs);
  state.filterFrom = minMs;
  state.filterTo = maxMs;
}

/* ---------- Filtering & Rendering ---------- */

function getFilteredData() {
  const from = state.filterFrom ?? -Infinity;
  const to = state.filterTo ?? Infinity;

  const visits = state.visits.filter(v => v.startMs >= from && v.startMs <= to);
  const activities = state.activities.filter(a => {
    const inTime = a.startMs >= from && a.startMs <= to;
    const inMode = !state.selectedMode || a.type === state.selectedMode;
    return inTime && inMode;
  });
  const paths = state.paths.filter(p => p.startMs >= from && p.startMs <= to);

  return { visits, activities, paths };
}

function renderAll(shouldFitBounds = false) {
  const { visits, activities, paths } = getFilteredData();

  renderKPIs(visits, activities);
  renderModeBreakdown(activities);
  renderMapLayers(visits, activities, paths, shouldFitBounds);
  renderPlacesList(visits);
  renderTimelineFeed(visits, activities);
  buildPlaybackWaypoints(visits, activities, paths);
}

function renderKPIs(visits, activities) {
  const totalKm = activities.reduce((acc, a) => acc + a.distanceMeters, 0) / 1000;
  const uniqueSpots = new Set(visits.map(v => v.placeID)).size;
  const activeDays = new Set([
    ...visits.map(v => toInputDate(v.startMs)),
    ...activities.map(a => toInputDate(a.startMs))
  ]).size;

  document.getElementById('kpi-distance').textContent = `${Math.round(totalKm).toLocaleString()} km`;
  document.getElementById('kpi-visits').textContent = visits.length.toLocaleString();
  document.getElementById('kpi-trips').textContent = activities.length.toLocaleString();
  document.getElementById('kpi-places').textContent = uniqueSpots.toLocaleString();
  document.getElementById('kpi-days').textContent = activeDays.toLocaleString();
}

function renderModeBreakdown(filteredActivities) {
  // Always compute totals across the date range (ignoring selectedMode) so user can switch modes
  const from = state.filterFrom ?? -Infinity;
  const to = state.filterTo ?? Infinity;
  const dateActivities = state.activities.filter(a => a.startMs >= from && a.startMs <= to);

  const counts = {};
  let maxKm = 1;
  for (const a of dateActivities) {
    if (!counts[a.type]) counts[a.type] = { trips: 0, km: 0 };
    counts[a.type].trips += 1;
    counts[a.type].km += a.distanceMeters / 1000;
    if (counts[a.type].km > maxKm) maxKm = counts[a.type].km;
  }

  const container = document.getElementById('mode-breakdown');
  container.innerHTML = '';

  const sorted = Object.entries(counts).sort((a, b) => b[1].km - a[1].km);
  document.getElementById('clear-mode-btn').classList.toggle('hidden', !state.selectedMode);

  for (const [type, stat] of sorted) {
    const cfg = getModeStyle(type);
    const pct = Math.max(4, Math.round((stat.km / maxKm) * 100));
    const row = document.createElement('div');
    row.className = `mode-row ${state.selectedMode === type ? 'active' : ''}`;
    row.innerHTML = `
      <div class="mode-row-top">
        <span class="mode-name"><span>${cfg.icon}</span>${cfg.label}</span>
        <span class="mode-stats">${Math.round(stat.km).toLocaleString()} km · ${stat.trips}</span>
      </div>
      <div class="mode-bar-bg">
        <div class="mode-bar-fill" style="width:${pct}%; background:${cfg.color};"></div>
      </div>
    `;
    row.addEventListener('click', () => {
      state.selectedMode = state.selectedMode === type ? null : type;
      renderAll(false);
    });
    container.appendChild(row);
  }
}

function renderMapLayers(visits, activities, paths, shouldFitBounds) {
  visitClusterLayer.clearLayers();
  routeLayerGroup.clearLayers();
  pathLayerGroup.clearLayers();

  const bounds = [];

  // 1. Visits
  const visitIcon = L.divIcon({
    className: 'custom-visit-icon',
    html: '<div class="visit-marker"></div>',
    iconSize: [12, 12],
    iconAnchor: [6, 6]
  });

  const heatPoints = [];

  for (const v of visits) {
    bounds.push([v.lat, v.lng]);
    heatPoints.push([v.lat, v.lng, Math.min(1, Math.max(0.25, v.durationMs / 14400000))]);

    const marker = L.marker([v.lat, v.lng], { icon: visitIcon });
    marker.on('click', async () => {
      const placeName = await reverseGeocode(v.lat, v.lng);
      marker.bindPopup(`
        <div class="popup-card">
          <div class="popup-badge" style="background:rgba(34,211,238,0.18);color:#22d3ee;">Visit · ${formatDuration(v.durationMs)}</div>
          <div class="popup-title">${placeName}</div>
          <div class="popup-meta">${formatDateTime(v.startMs)}</div>
          <div class="popup-coords">${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}</div>
        </div>
      `).openPopup();
    });
    visitClusterLayer.addLayer(marker);
  }

  // 2. Routes
  for (const a of activities) {
    const cfg = getModeStyle(a.type);
    bounds.push(a.start, a.end);

    const line = L.polyline(a.polyline, {
      color: cfg.color,
      weight: 3,
      opacity: 0.72,
      smoothFactor: 1.5
    });

    line.on('mouseover', () => line.setStyle({ weight: 5, opacity: 1 }));
    line.on('mouseout', () => line.setStyle({ weight: 3, opacity: 0.72 }));
    line.bindPopup(`
      <div class="popup-card">
        <div class="popup-badge" style="background:${cfg.color}28;color:${cfg.color};">${cfg.icon} ${cfg.label}</div>
        <div class="popup-title">${(a.distanceMeters / 1000).toFixed(1)} km · ${formatDuration(a.durationMs)}</div>
        <div class="popup-meta">${formatDateTime(a.startMs)}</div>
      </div>
    `);
    routeLayerGroup.addLayer(line);
  }

  // 3. GPS Breadcrumbs
  for (const p of paths) {
    const coords = p.points.map(pt => [pt.lat, pt.lng]);
    for (const pt of p.points) {
      heatPoints.push([pt.lat, pt.lng, 0.25]);
    }
    if (coords.length > 1) {
      L.polyline(coords, {
        color: '#f59e0b',
        weight: 1.5,
        opacity: 0.45,
        dashArray: '3 5'
      }).addTo(pathLayerGroup);
    }
  }

  // 4. Heatmap
  if (heatLayer) {
    map.removeLayer(heatLayer);
  }
  heatLayer = L.heatLayer(heatPoints, {
    radius: 22,
    blur: 18,
    maxZoom: 14,
    gradient: { 0.2: '#0ea5e9', 0.5: '#a855f7', 0.8: '#f43f5e', 1.0: '#fde047' }
  });
  if (document.getElementById('layer-heat').checked) {
    heatLayer.addTo(map);
  }

  if (shouldFitBounds && bounds.length > 0) {
    map.flyToBounds(bounds, { padding: [50, 50], duration: 1.1 });
  }
}

function renderPlacesList(visits) {
  const grouped = new Map();
  for (const v of visits) {
    if (!grouped.has(v.placeID)) {
      grouped.set(v.placeID, {
        placeID: v.placeID,
        lat: v.lat,
        lng: v.lng,
        count: 0,
        totalMs: 0,
        lastMs: v.startMs
      });
    }
    const g = grouped.get(v.placeID);
    g.count += 1;
    g.totalMs += v.durationMs;
    if (v.startMs > g.lastMs) g.lastMs = v.startMs;
  }

  const topPlaces = Array.from(grouped.values())
    .sort((a, b) => b.count - a.count || b.totalMs - a.totalMs)
    .slice(0, 40);

  const container = document.getElementById('places-list');
  container.innerHTML = '';

  topPlaces.forEach((p, idx) => {
    const cachedName = state.geocodeCache.get(`${p.lat.toFixed(3)},${p.lng.toFixed(3)}`);
    const card = document.createElement('div');
    card.className = 'feed-card';
    card.innerHTML = `
      <div class="feed-card-top">
        <span class="feed-title">#${idx + 1} · ${cachedName || `${p.lat.toFixed(3)}, ${p.lng.toFixed(3)}`}</span>
        <span class="feed-badge">${p.count}×</span>
      </div>
      <div class="feed-sub">${formatDuration(p.totalMs)} total · Last: ${new Date(p.lastMs).toLocaleDateString()}</div>
    `;
    card.addEventListener('click', async () => {
      map.flyTo([p.lat, p.lng], 15, { duration: 1.0 });
      const name = await reverseGeocode(p.lat, p.lng);
      card.querySelector('.feed-title').textContent = `#${idx + 1} · ${name}`;
      L.popup()
        .setLatLng([p.lat, p.lng])
        .setContent(`
          <div class="popup-card">
            <div class="popup-badge" style="background:rgba(34,211,238,0.18);color:#22d3ee;">${p.count} Visits · ${formatDuration(p.totalMs)}</div>
            <div class="popup-title">${name}</div>
            <div class="popup-coords">${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</div>
          </div>
        `)
        .openOn(map);
    });
    container.appendChild(card);
  });
}

function renderTimelineFeed(visits, activities) {
  const combined = [
    ...visits.map(v => ({ kind: 'visit', time: v.startMs, data: v })),
    ...activities.map(a => ({ kind: 'activity', time: a.startMs, data: a }))
  ]
    .sort((a, b) => b.time - a.time)
    .slice(0, 80);

  const container = document.getElementById('timeline-list');
  container.innerHTML = '';

  for (const item of combined) {
    const card = document.createElement('div');
    card.className = 'feed-card';
    if (item.kind === 'visit') {
      const v = item.data;
      card.innerHTML = `
        <div class="feed-card-top">
          <span class="feed-title">📍 Stayed at ${v.lat.toFixed(3)}, ${v.lng.toFixed(3)}</span>
          <span class="feed-badge">${formatDuration(v.durationMs)}</span>
        </div>
        <div class="feed-sub">${formatDateTime(v.startMs)}</div>
      `;
      card.addEventListener('click', async () => {
        map.flyTo([v.lat, v.lng], 15, { duration: 0.9 });
        const name = await reverseGeocode(v.lat, v.lng);
        card.querySelector('.feed-title').textContent = `📍 ${name}`;
      });
    } else {
      const a = item.data;
      const cfg = getModeStyle(a.type);
      card.innerHTML = `
        <div class="feed-card-top">
          <span class="feed-title">${cfg.icon} ${cfg.label}</span>
          <span class="feed-badge" style="background:${cfg.color}25;color:${cfg.color};">${(a.distanceMeters / 1000).toFixed(1)} km</span>
        </div>
        <div class="feed-sub">${formatDateTime(a.startMs)} · ${formatDuration(a.durationMs)}</div>
      `;
      card.addEventListener('click', () => {
        map.flyToBounds([a.start, a.end], { padding: [80, 80], duration: 0.9 });
      });
    }
    container.appendChild(card);
  }
}

/* ---------- Smooth Journey Playback ---------- */

function buildPlaybackWaypoints(visits, activities, paths) {
  stopPlayback();
  const pts = [];

  for (const v of visits) {
    pts.push({ lat: v.lat, lng: v.lng, tMs: v.startMs, label: 'Visiting location' });
  }
  for (const a of activities) {
    const cfg = getModeStyle(a.type);
    pts.push({ lat: a.start[0], lng: a.start[1], tMs: a.startMs, label: `${cfg.icon} ${cfg.label}` });
    pts.push({ lat: a.end[0], lng: a.end[1], tMs: a.endMs, label: `${cfg.icon} Arrived` });
  }
  for (const p of paths) {
    for (const pt of p.points) {
      pts.push({ lat: pt.lat, lng: pt.lng, tMs: pt.tMs, label: 'Moving' });
    }
  }

  pts.sort((a, b) => a.tMs - b.tMs);

  // Deduplicate stationary points (< 1m apart) and compute cumulative distance
  // so the tracker moves at a constant speed along the entire path.
  const filtered = [];
  let cumDist = 0;
  for (const pt of pts) {
    if (filtered.length === 0) {
      filtered.push({ ...pt, cumDist: 0 });
    } else {
      const prev = filtered[filtered.length - 1];
      const d = haversineMeters(prev, pt);
      if (d >= 1) {
        cumDist += d;
        filtered.push({ ...pt, cumDist });
      }
    }
  }

  state.waypoints = filtered;
  state.totalDist = cumDist;
  state.playProgress = 0;
  document.getElementById('timeline-scrubber').value = 0;
  playbackTrailLayer.setLatLngs([]);

  if (travelerMarker) {
    map.removeLayer(travelerMarker);
    travelerMarker = null;
  }

  if (filtered.length > 0) {
    document.getElementById('playback-date').textContent = formatDateTime(filtered[0].tMs);
    document.getElementById('playback-status').textContent = `${filtered.length.toLocaleString()} waypoints ready`;
  } else {
    document.getElementById('playback-date').textContent = '—';
    document.getElementById('playback-status').textContent = 'No waypoints in range';
  }
}

function updatePlaybackVisuals(progress) {
  const pts = state.waypoints;
  if (pts.length < 2 || state.totalDist <= 0) return;

  const targetDist = Math.max(0, Math.min(1, progress)) * state.totalDist;

  // Binary search for segment containing targetDist
  let lo = 0;
  let hi = pts.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pts[mid].cumDist <= targetDist) lo = mid;
    else hi = mid - 1;
  }

  const idx = lo;
  const p1 = pts[idx];
  const p2 = pts[idx + 1];
  const segDist = p2.cumDist - p1.cumDist;
  const frac = segDist > 0 ? (targetDist - p1.cumDist) / segDist : 0;

  const lat = p1.lat + (p2.lat - p1.lat) * frac;
  const lng = p1.lng + (p2.lng - p1.lng) * frac;

  if (!travelerMarker) {
    const icon = L.divIcon({
      className: 'traveler-icon-wrap',
      html: '<div class="traveler-beacon"></div>',
      iconSize: [18, 18],
      iconAnchor: [9, 9]
    });
    travelerMarker = L.marker([lat, lng], { icon, zIndexOffset: 2000 }).addTo(map);
  } else {
    travelerMarker.setLatLng([lat, lng]);
  }

  // Draw full traveled path from start up to current position
  const trailCoords = pts.slice(0, idx + 1).map(p => [p.lat, p.lng]);
  trailCoords.push([lat, lng]);
  playbackTrailLayer.setLatLngs(trailCoords);

  if (state.followCamera) {
    map.panTo([lat, lng], { animate: false });
  }

  document.getElementById('timeline-scrubber').value = Math.round(progress * 1000);
  document.getElementById('playback-date').textContent = formatDateTime(p1.tMs);
  document.getElementById('playback-status').textContent = p1.label;
}

function playbackLoop(timestamp) {
  if (!state.isPlaying) return;
  if (!state.lastFrameTime) state.lastFrameTime = timestamp;
  const dt = Math.min(0.1, (timestamp - state.lastFrameTime) / 1000);
  state.lastFrameTime = timestamp;

  const speed = state.speeds[state.speedIndex];
  const distStep = dt * state.baseMetersPerSec * speed;
  state.playProgress += distStep / state.totalDist;

  if (state.playProgress >= 1) {
    state.playProgress = 1;
    updatePlaybackVisuals(1);
    stopPlayback();
    showFullTimelineLayers();
    document.getElementById('playback-status').textContent = 'Journey complete';
    return;
  }

  updatePlaybackVisuals(state.playProgress);
  requestAnimationFrame(playbackLoop);
}

function startPlayback() {
  if (state.waypoints.length < 2 || state.totalDist <= 0) return;

  // Clear existing static lines/layers from the map when playback starts
  clearMapDataLayers();

  if (state.playProgress >= 1 || state.playProgress === 0) {
    state.playProgress = 0;
    playbackTrailLayer.setLatLngs([]);
  }

  state.isPlaying = true;
  state.lastFrameTime = 0;
  document.getElementById('play-icon').classList.add('hidden');
  document.getElementById('pause-icon').classList.remove('hidden');
  requestAnimationFrame(playbackLoop);
}

function stopPlayback() {
  state.isPlaying = false;
  document.getElementById('play-icon').classList.remove('hidden');
  document.getElementById('pause-icon').classList.add('hidden');
}

/* ---------- UI Event Bindings ---------- */

function bindEvents() {
  // Sidebar toggle
  document.getElementById('toggle-sidebar-btn').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('collapsed');
  });

  // Map style switcher
  document.querySelectorAll('.style-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.style-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const style = TILE_LAYERS[btn.dataset.style];
      document.getElementById('map').classList.toggle('map-dark', !!style.isDark);
      baseTileLayer.setUrl(style.url);
    });
  });

  // Date presets
  document.querySelectorAll('#date-presets .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#date-presets .chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      const preset = chip.dataset.preset;
      const maxMs = state.maxDate;
      let fromMs = state.minDate;
      let toMs = maxMs;

      if (preset === '2026') {
        fromMs = Date.parse('2026-01-01T00:00:00');
        toMs = Date.parse('2026-12-31T23:59:59');
      } else if (preset === '2025') {
        fromMs = Date.parse('2025-01-01T00:00:00');
        toMs = Date.parse('2025-12-31T23:59:59');
      } else if (preset === '30d') {
        fromMs = maxMs - 30 * 86400000;
      } else if (preset === '7d') {
        fromMs = maxMs - 7 * 86400000;
      }

      state.filterFrom = fromMs;
      state.filterTo = toMs;
      document.getElementById('date-from').value = toInputDate(fromMs);
      document.getElementById('date-to').value = toInputDate(toMs);
      renderAll(true);
    });
  });

  // Custom date inputs
  const applyCustomDates = () => {
    document.querySelectorAll('#date-presets .chip').forEach(c => c.classList.remove('active'));
    const f = document.getElementById('date-from').value;
    const t = document.getElementById('date-to').value;
    if (f) state.filterFrom = Date.parse(`${f}T00:00:00`);
    if (t) state.filterTo = Date.parse(`${t}T23:59:59`);
    renderAll(true);
  };
  document.getElementById('date-from').addEventListener('change', applyCustomDates);
  document.getElementById('date-to').addEventListener('change', applyCustomDates);

  document.getElementById('fit-bounds-btn').addEventListener('click', () => renderAll(true));
  document.getElementById('clear-mode-btn').addEventListener('click', () => {
    state.selectedMode = null;
    renderAll(false);
  });

  // Layer toggles
  document.getElementById('layer-visits').addEventListener('change', e => {
    e.target.checked ? map.addLayer(visitClusterLayer) : map.removeLayer(visitClusterLayer);
  });
  document.getElementById('layer-routes').addEventListener('change', e => {
    e.target.checked ? map.addLayer(routeLayerGroup) : map.removeLayer(routeLayerGroup);
  });
  document.getElementById('layer-paths').addEventListener('change', e => {
    e.target.checked ? map.addLayer(pathLayerGroup) : map.removeLayer(pathLayerGroup);
  });
  document.getElementById('layer-heat').addEventListener('change', e => {
    if (!heatLayer) return;
    e.target.checked ? map.addLayer(heatLayer) : map.removeLayer(heatLayer);
  });

  // Sidebar tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const isPlaces = btn.dataset.tab === 'places';
      document.getElementById('places-list').classList.toggle('hidden', !isPlaces);
      document.getElementById('timeline-list').classList.toggle('hidden', isPlaces);
    });
  });

  // Playback controls
  document.getElementById('play-btn').addEventListener('click', () => {
    state.isPlaying ? stopPlayback() : startPlayback();
  });

  const speedDisplay = document.getElementById('speed-display');
  const speedDownBtn = document.getElementById('speed-down-btn');
  const speedUpBtn = document.getElementById('speed-up-btn');

  function updateSpeedUI() {
    speedDisplay.textContent = `${state.speeds[state.speedIndex]}x`;
    speedDownBtn.disabled = state.speedIndex <= 0;
    speedUpBtn.disabled = state.speedIndex >= state.speeds.length - 1;
  }

  speedDownBtn.addEventListener('click', () => {
    if (state.speedIndex > 0) {
      state.speedIndex -= 1;
      updateSpeedUI();
    }
  });

  speedUpBtn.addEventListener('click', () => {
    if (state.speedIndex < state.speeds.length - 1) {
      state.speedIndex += 1;
      updateSpeedUI();
    }
  });

  updateSpeedUI();

  document.getElementById('follow-btn').addEventListener('click', e => {
    state.followCamera = !state.followCamera;
    e.currentTarget.classList.toggle('active', state.followCamera);
  });

  document.getElementById('reset-play-btn').addEventListener('click', () => {
    stopPlayback();
    state.playProgress = 0;
    document.getElementById('timeline-scrubber').value = 0;
    playbackTrailLayer.setLatLngs([]);

    if (travelerMarker) {
      map.removeLayer(travelerMarker);
      travelerMarker = null;
    }

    // Clear all data layers from the map and sync layer toggles
    clearMapDataLayers();

    if (state.waypoints.length > 0) {
      document.getElementById('playback-date').textContent = formatDateTime(state.waypoints[0].tMs);
      document.getElementById('playback-status').textContent = `${state.waypoints.length.toLocaleString()} waypoints ready`;
    } else {
      document.getElementById('playback-date').textContent = '—';
      document.getElementById('playback-status').textContent = 'No waypoints in range';
    }
  });

  document.getElementById('timeline-scrubber').addEventListener('input', e => {
    stopPlayback();
    state.playProgress = parseFloat(e.target.value) / 1000;
    updatePlaybackVisuals(state.playProgress);
  });

  // File upload & Drag/Drop
  const handleFile = file => {
    if (!file) return;
    stopPlayback();
    const overlay = document.getElementById('loading-overlay');
    const welcomeOverlay = document.getElementById('welcome-overlay');
    overlay.classList.remove('hidden');
    document.getElementById('loading-status').textContent = `Reading ${file.name}…`;
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const json = JSON.parse(ev.target.result);
        parseTimelineData(json);
        renderAll(true);
        welcomeOverlay.classList.add('hidden');
      } catch (err) {
        alert('Invalid Timeline JSON file.');
        console.error(err);
      } finally {
        overlay.classList.add('hidden');
      }
    };
    reader.readAsText(file);
  };

  document.getElementById('file-input').addEventListener('change', e => {
    handleFile(e.target.files[0]);
    e.target.value = '';
  });

  const dropOverlay = document.getElementById('drop-overlay');
  window.addEventListener('dragover', e => {
    e.preventDefault();
    dropOverlay.classList.remove('hidden');
  });
  dropOverlay.addEventListener('dragleave', () => dropOverlay.classList.add('hidden'));
  dropOverlay.addEventListener('drop', e => {
    e.preventDefault();
    dropOverlay.classList.add('hidden');
    handleFile(e.dataTransfer.files[0]);
  });
}

/* ---------- Boot ---------- */

async function boot() {
  initMap();
  bindEvents();
  if (window.innerWidth <= 768) {
    document.getElementById('sidebar').classList.add('collapsed');
  }
  document.getElementById('loading-overlay').classList.add('hidden');
}

boot();
