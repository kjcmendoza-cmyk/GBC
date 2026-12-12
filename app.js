import { getAppData } from './davao-data.js';
import { DbService } from './firebase-config.js';

// Optional: Put your Facebook Page username here (e.g., 'gbcdavao') so Messenger opens your page directly
const MESSENGER_USERNAME = '100085307468701';

let appData;
let blockedDates = [];
let availability = {};
let map, marker;
let state = {
    materialQtys: {},
    checkoutTab: null,
    haulingPhotoBlobs: [],
    location: {
        lat: 7.0731,
        lng: 125.6128,
        address: '',
        mapUrl: ''
    }
};

function getLocalTodayStr() {
    const now = new Date();
    const offset = now.getTimezoneOffset() * 60000;
    return new Date(now.getTime() - offset).toISOString().split('T')[0];
}

function getLocalTomorrowStr() {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const offset = tomorrow.getTimezoneOffset() * 60000;
    return new Date(tomorrow.getTime() - offset).toISOString().split('T')[0];
}

document.addEventListener("DOMContentLoaded", async () => {
    [appData, blockedDates, availability] = await Promise.all([
        getAppData(),
        DbService.getBlockedDates().catch(() => []),
        DbService.getAvailability().catch(() => ({}))
    ]);

    initUI();
    initMapPicker();
    attachListeners();
    validateAllDates();
});

function initUI() {
    // Populate Barangays
const brgySelects = document.querySelectorAll('.brgy-select');
const brgyHTML = `<option value="" data-fee="0" selected disabled>-- Select Barangay / District --</option>` +
    appData.barangays
        .map(b => `<option value="${b.name}" data-fee="${b.fee}">${b.name}</option>`)
        .join('');
brgySelects.forEach(select => {
    select.innerHTML = brgyHTML;
});

    // Populate Materials (Tab 1) with individual load steppers
    const matGrid = document.getElementById('material-list');
    const availableMaterials = appData.materials.filter(m => m.inStock);

    const firstAvailableId = availableMaterials[0]?.id;
    appData.materials.forEach(m => {
        state.materialQtys[m.id] = m.id === firstAvailableId ? 1 : 0;
    });
    if (appData.materials.length === 0) {
        matGrid.innerHTML = `<p class="sub-text">No materials are listed right now. Please call dispatch for updates.</p>`;
    } else {
        renderMaterialCards();
    }

    // Initialize Dates to tomorrow & prevent selecting past dates
    const todayStr = getLocalTodayStr();
    const tomorrowStr = getLocalTomorrowStr();

    ['supply-date', 'hauling-date', 'rental-date'].forEach(id => {
        const input = document.getElementById(id);
        input.min = todayStr;
        input.value = tomorrowStr;

        const warnEl = document.createElement('small');
        warnEl.id = `${id}-warning`;
        warnEl.className = 'date-warning-text';
        input.parentElement.appendChild(warnEl);
    });

    // Allow flexible PH phone formats (+639..., spaces, dashes) before JS normalization

    calcSupply();
    calcHauling();
    calcRental();
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Loads requested on a tab = dump truck slots that booking needs
function getRequestedTruckLoads(tab) {
    if (tab === 'supply') {
        return getSelectedMaterials().reduce((sum, item) => sum + item.qty, 0);
    }
    const inputId = tab === 'hauling' ? 'hauling-qty' : 'rental-haul-qty';
    return Math.max(1, parseInt(document.getElementById(inputId)?.value, 10) || 1);
}

function conflictMessage(c) {
    const resName = c.resource === 'backhoe' ? 'PC30 Backhoe' : 'Dump Truck';
    if (c.resource === 'truck' && c.need > c.max) {
        return `We can schedule up to ${c.max} truck load${c.max > 1 ? 's' : ''} per day. For ${c.need} loads, please split the order or call dispatch.`;
    }
    if (c.resource === 'truck' && c.remaining > 0) {
        return `Only ${c.remaining} truck load${c.remaining > 1 ? 's' : ''} left on ${c.date}. Reduce your loads or choose another date.`;
    }
    const reason = c.notes ? ` (${c.notes})` : '';
    return `${resName} is unavailable on ${c.date}${reason}. Please choose another date.`;
}

function addDaysToDateStr(dateStr, daysToAdd) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d + daysToAdd);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function getBlockedConflict(tab) {
    const dateInput = document.getElementById(`${tab}-date`);
    const selectedDate = dateInput?.value;
    if (!selectedDate) return null;

    const checks = [];
    if (tab === 'supply') {
        checks.push({ resource: 'truck', date: selectedDate });
    } else if (tab === 'hauling') {
        checks.push({ resource: 'truck', date: selectedDate });
        if (document.getElementById('hauling-backhoe').checked) {
            checks.push({ resource: 'backhoe', date: selectedDate });
        }
    } else if (tab === 'rental') {
        const days = Math.max(1, parseInt(document.getElementById('rental-qty')?.value || 1, 10));
        for (let i = 0; i < days; i++) {
            checks.push({ resource: 'backhoe', date: addDaysToDateStr(selectedDate, i) });
        }
        if (document.getElementById('rental-hauling').checked) {
            checks.push({ resource: 'truck', date: selectedDate });
        }
    }

    const maxTrucks = appData.fleet?.trucks || 4;
    const maxBackhoes = appData.fleet?.backhoes || 2;

    for (const check of checks) {
        const dayUsage = availability[check.date] || {};
        const isBackhoe = check.resource === 'backhoe';
        const fullBlock = (isBackhoe ? dayUsage.fullBlockBackhoe : dayUsage.fullBlockTruck) || blockedDates.some(
            b => b.date === check.date && b.resource === check.resource && (!b.units || b.units === 'all')
        );
        const used = (isBackhoe ? dayUsage.backhoes : dayUsage.trucks) || 0;
        const max = isBackhoe ? maxBackhoes : maxTrucks;
        const need = isBackhoe ? 1 : Math.max(1, getRequestedTruckLoads(tab));
        const remaining = fullBlock ? 0 : Math.max(0, max - used);

        if (need > remaining) {
            return {
                resource: check.resource,
                date: check.date,
                need,
                max,
                remaining,
                notes: dayUsage.notes?.[check.resource] || (remaining === 0 ? 'Fully booked' : '')
            };
        }
    }

    return null;
}

function validateTabDate(tab) {
    const warnEl = document.getElementById(`${tab}-date-warning`);
    if (!warnEl) return null;

    const conflict = getBlockedConflict(tab);
    if (conflict) {
        warnEl.innerText = `⚠️ ${conflictMessage(conflict)}`;
        warnEl.style.display = 'block';
    } else {
        warnEl.style.display = 'none';
    }
    return conflict;
}

function validateAllDates() {
    validateTabDate('supply');
    validateTabDate('hauling');
    validateTabDate('rental');
}
async function refreshLiveAvailability() {
    const [latestBlocks, latestAvail] = await Promise.all([
        DbService.getBlockedDates().catch(() => blockedDates),
        DbService.getAvailability().catch(() => availability)
    ]);
    blockedDates = latestBlocks;
    availability = latestAvail;
}
function initMapPicker() {
    if (typeof L === 'undefined') return;

    const davaoCenter = [7.0731, 125.6128];
    map = L.map('davao-map').setView(davaoCenter, 13);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19
    }).addTo(map);

    marker = L.marker(davaoCenter, { draggable: true }).addTo(map);

    marker.on('dragend', () => {
        const pos = marker.getLatLng();
        updatePinnedLocation(pos.lat, pos.lng, true);
    });

    map.on('click', (e) => {
        marker.setLatLng(e.latlng);
        updatePinnedLocation(e.latlng.lat, e.latlng.lng, true);
    });

    document.getElementById('btn-use-gps').addEventListener('click', () => {
        if (!navigator.geolocation) {
            showToast("Geolocation is not supported by your browser.");
            return;
        }
        const label = document.getElementById('map-pinned-label');
        label.innerText = "Locating your GPS position...";
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                const { latitude, longitude } = pos.coords;
                map.setView([latitude, longitude], 16);
                marker.setLatLng([latitude, longitude]);
                updatePinnedLocation(latitude, longitude, true);
            },
            () => {
                label.innerText = "Unable to access GPS. Please search or tap the map.";
            },
            { enableHighAccuracy: true }
        );
    });

    const searchInput = document.getElementById('map-search-input');
    const resultsList = document.getElementById('map-search-results');
    let debounceTimer;

    const DAVAO_QUICK_PLACES = [
        { name: 'Emily Homes, Cabantian, Davao City', lat: 7.1319, lng: 125.6194 },
        { name: 'Deca Homes, Cabantian, Davao City', lat: 7.1342, lng: 125.6258 },
        { name: 'Deca Homes, Indangan, Davao City', lat: 7.1536, lng: 125.6031 },
        { name: 'Deca Homes, Mintal, Davao City', lat: 7.0931, lng: 125.4986 },
        { name: 'Deca Homes, Mulig / Toril, Davao City', lat: 7.0319, lng: 125.4892 },
        { name: 'Cabantian, Buhangin District, Davao City', lat: 7.1292, lng: 125.6225 },
        { name: 'Indangan, Buhangin District, Davao City', lat: 7.1514, lng: 125.6053 },
        { name: 'Buhangin Proper, Davao City', lat: 7.1156, lng: 125.6164 },
        { name: 'Communal, Buhangin District, Davao City', lat: 7.1389, lng: 125.6361 },
        { name: 'Tigatto, Buhangin District, Davao City', lat: 7.1317, lng: 125.5986 },
        { name: 'Mandug, Buhangin District, Davao City', lat: 7.1636, lng: 125.5881 },
        { name: 'Waan (GBC HQ), Buhangin District, Davao City', lat: 7.1469, lng: 125.5956, isPreset: true },
        { name: 'Lanang / SM Lanang, Davao City', lat: 7.0991, lng: 125.6305 },
        { name: 'J.P. Laurel Ave, Bajada, Davao City', lat: 7.0886, lng: 125.6133 },
        { name: 'Sasa, Buhangin District, Davao City', lat: 7.1144, lng: 125.6561 },
        { name: 'Panacan, Bunawan District, Davao City', lat: 7.1458, lng: 125.6583 },
        { name: 'Tibungco, Bunawan District, Davao City', lat: 7.1856, lng: 125.6458 },
        { name: 'Bunawan Proper, Davao City', lat: 7.2297, lng: 125.6369 },
        { name: 'Roxas Avenue, Poblacion District, Davao City', lat: 7.0719, lng: 125.6131 },
        { name: 'Barrio Obrero, Poblacion District, Davao City', lat: 7.0844, lng: 125.6169 },
        { name: 'Agdao Public Market / District, Davao City', lat: 7.0864, lng: 125.6267 },
        { name: 'San Pedro Street, Poblacion, Davao City', lat: 7.0644, lng: 125.6078 },
        { name: 'Bankerohan, Poblacion District, Davao City', lat: 7.0683, lng: 125.6019 },
        { name: 'Matina Crossing / Centerpoint, Talomo, Davao City', lat: 7.0569, lng: 125.5758 },
        { name: 'Matina Aplaya, Talomo District, Davao City', lat: 7.0436, lng: 125.5739 },
        { name: 'Ecoland / SM City Davao, Talomo, Davao City', lat: 7.0497, lng: 125.5883 },
        { name: 'Ma-a, Talomo District, Davao City', lat: 7.0711, lng: 125.5867 },
        { name: 'Bangkal, Talomo District, Davao City', lat: 7.0558, lng: 125.5564 },
        { name: 'Talomo Proper, Davao City', lat: 7.0469, lng: 125.5486 },
        { name: 'Puan, Talomo District, Davao City', lat: 7.0439, lng: 125.5342 },
        { name: 'Catalunan Grande, Talomo District, Davao City', lat: 7.0853, lng: 125.5364 },
        { name: 'Catalunan Pequeño, Talomo District, Davao City', lat: 7.0664, lng: 125.5228 },
        { name: 'Mintal, Tugbok District, Davao City', lat: 7.0906, lng: 125.5019 },
        { name: 'Tugbok Proper, Davao City', lat: 7.0833, lng: 125.5000 },
        { name: 'Toril Poblacion, Davao City', lat: 7.0186, lng: 125.4956 },
        { name: 'Calinan Poblacion, Davao City', lat: 7.1869, lng: 125.4542 }
    ];

    function getLocalMatches(query) {
        const qLower = query.toLowerCase();
        return DAVAO_QUICK_PLACES.filter(p => p.name.toLowerCase().includes(qLower));
    }

    async function fetchRemoteDavaoPlaces(query) {
        const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length >= 2);
        const matchesQuery = (name) => {
            const lower = name.toLowerCase();
            return lower !== 'davao city' && queryWords.some(w => lower.includes(w));
        };

        // 1. Try Photon (OpenStreetMap)
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4500);
        try {
            const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(query + ' Davao City')}&lat=7.0731&lon=125.6128&limit=8`;
            const res = await fetch(photonUrl, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (res.ok) {
                const data = await res.json();
                const results = (data.features || [])
                    .filter(f => {
                        const [lng, lat] = f.geometry.coordinates;
                        return lat >= 6.95 && lat <= 7.45 && lng >= 125.25 && lng <= 125.70;
                    })
                    .map(f => {
                        const p = f.properties;
                        const label = [p.name, p.street, p.district || p.suburb, p.city || 'Davao City']
                            .filter(Boolean)
                            .filter((v, i, arr) => arr.indexOf(v) === i)
                            .join(', ');
                        return {
                            lat: f.geometry.coordinates[1],
                            lng: f.geometry.coordinates[0],
                            name: label
                        };
                    })
                    .filter(item => matchesQuery(item.name));
                if (results.length > 0) return results;
            }
        } catch (_) {
            clearTimeout(timeoutId);
        }

        // 2. Fallback to Nominatim if Photon is slow or returns no street match
        try {
            const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query + ', Davao City')}&viewbox=125.25,7.45,125.70,6.95&bounded=1&limit=6`;
            const res = await fetch(nomUrl);
            if (!res.ok) return [];
            const data = await res.json();
            return data
                .map(item => ({
                    lat: parseFloat(item.lat),
                    lng: parseFloat(item.lon),
                    name: item.display_name.split(',').slice(0, 4).join(',').trim()
                }))
                .filter(item => matchesQuery(item.name));
        } catch (_) {
            return [];
        }
    }

    function renderPlaceResults(places) {
        resultsList.innerHTML = '';
        if (!places.length) {
            resultsList.innerHTML = `<li style="color:#64748B; cursor:default;">No matching places found. Try a nearby street or barangay.</li>`;
            resultsList.style.display = 'block';
            return;
        }
        places.slice(0, 6).forEach(place => {
            const li = document.createElement('li');
            li.textContent = place.name;
            li.addEventListener('click', () => selectSearchPlace(place));
            resultsList.appendChild(li);
        });
        resultsList.style.display = 'block';
    }

    function selectSearchPlace(place) {
        searchInput.value = place.name;
        resultsList.style.display = 'none';
        map.setView([place.lat, place.lng], 16);
        marker.setLatLng([place.lat, place.lng]);
        const shouldReverse = !DAVAO_QUICK_PLACES.some(p => p.name === place.name);
        updatePinnedLocation(place.lat, place.lng, shouldReverse, place.name);
    }

    let searchSeq = 0;
    async function runPlaceSearch() {
        const query = searchInput.value.trim();
        if (query.length < 3) {
            resultsList.style.display = 'none';
            return [];
        }

        const seq = ++searchSeq;
        const localMatches = getLocalMatches(query);

        if (localMatches.length > 0) {
            renderPlaceResults(localMatches);
        } else {
            resultsList.innerHTML = `<li style="color:#64748B; cursor:default;">Searching Davao City...</li>`;
            resultsList.style.display = 'block';
        }

        const remoteMatches = await fetchRemoteDavaoPlaces(query);
        if (seq !== searchSeq) return localMatches;

        const combined = [...localMatches];
        for (const r of remoteMatches) {
            if (!combined.some(m => m.name.toLowerCase() === r.name.toLowerCase())) {
                combined.push(r);
            }
        }

        renderPlaceResults(combined);
        return combined;
    }

    searchInput.addEventListener('input', () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(runPlaceSearch, 350);
    });

    searchInput.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            clearTimeout(debounceTimer);
            await runPlaceSearch();
        }
    });

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.map-search-wrap')) {
            resultsList.style.display = 'none';
        }
    });
}

let reverseGeocodeTimer;
function updatePinnedLocation(lat, lng, reverseLookup = true, presetAddress = '') {
    const label = document.getElementById('map-pinned-label');
    const resultsList = document.getElementById('map-search-results');
    if (resultsList) resultsList.style.display = 'none';
    const mapUrl = `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
    clearTimeout(reverseGeocodeTimer);

    if (!reverseLookup) {
        state.location = { lat, lng, address: presetAddress, mapUrl };
        label.innerHTML = `<strong>Pinned:</strong> ${escapeHtml(presetAddress)}`;
        const custAddressEl = document.getElementById('cust-address');
        if (custAddressEl) custAddressEl.value = presetAddress;
        autoMatchBarangayFee(presetAddress, lat, lng);
        return;
    }

    label.innerText = "Fetching street address...";
    reverseGeocodeTimer = setTimeout(async () => {
        let resolvedAddress;
        try {
            const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`);
            const data = await res.json();
    resolvedAddress = data.display_name || presetAddress || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
} catch {
    resolvedAddress = presetAddress || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

        state.location = { lat, lng, address: resolvedAddress, mapUrl };
        label.innerHTML = `<strong>Pinned:</strong> ${escapeHtml(resolvedAddress)}`;

        const searchInputEl = document.getElementById('map-search-input');
        if (searchInputEl) searchInputEl.value = resolvedAddress;

        const custAddressEl = document.getElementById('cust-address');
        if (custAddressEl) custAddressEl.value = resolvedAddress;

        autoMatchBarangayFee(resolvedAddress, lat, lng);
    }, 400);
}

function getDistanceKmFromWaan(lat, lng) {
    const waanLat = 7.1365, waanLng = 125.6050; // Waan, Davao City HQ
    const toRad = deg => (deg * Math.PI) / 180;
    const dLat = toRad(lat - waanLat);
    const dLng = toRad(lng - waanLng);
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(waanLat)) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function selectBarangayByKeyword(keyword) {
    document.querySelectorAll('.brgy-select').forEach(select => {
        for (let i = 0; i < select.options.length; i++) {
            if (select.options[i].value.toLowerCase().includes(keyword)) {
                select.selectedIndex = i;
                break;
            }
        }
    });
}

function autoMatchBarangayFee(addressText, lat, lng) {
    const lower = addressText.toLowerCase();

    const zoneMap = [
        { key: 'waan', terms: ['waan'] },
        { key: 'calinan', terms: ['calinan', 'lacson', 'wangan', 'subasta', 'sirib', 'tamayong', 'baguio district', 'malagos', 'marilog', 'buda'] },
        { key: 'toril', terms: ['toril', 'daliao', 'lubogan', 'lizada', 'sirawan', 'binugao', 'marapangi', 'mulig', 'catigan', 'eden', 'bayabas', 'bato'] },
        { key: 'tugbok', terms: ['tugbok', 'mintal', 'catalunan', 'tacunan', 'ulos', 'biao', 'manambulan', 'los amigos', 'matina pangi'] },
        { key: 'talomo', terms: ['talomo', 'matina', 'ecoland', 'maa', 'ma-a', 'bangkal', 'bago aplaya', 'bago gallera', 'dumoy', 'puan', 'ulasan', 'langub', 'magtuod'] },
        { key: 'buhangin', terms: ['buhangin', 'cabantian', 'communal', 'indangan', 'mandug', 'tigatto', 'acacia', 'sasa', 'panacan', 'ilang', 'tibungco', 'bunawan', 'lasang', 'pampanga', 'lanang', 'damosa', 'bajad', 'mamay'] },
        { key: 'agdao', terms: ['agdao', 'lapu-lapu', 'ubalde', 'leon garcia', 'cabaguio', 'r. castillo'] },
        { key: 'poblacion', terms: ['poblacion', 'san pedro', 'claveria', 'rojas', 'roxas', 'obrero', 'bankerohan', 'bucana', 'bolton', 'jacinto', 'quirino', 'torres'] }
    ];

    const matchedZone = zoneMap.find(z => z.terms.some(t => lower.includes(t)));

    if (matchedZone) {
        selectBarangayByKeyword(matchedZone.key);
    } else if (typeof lat === 'number' && typeof lng === 'number') {
        // Fallback by straight-line distance from Waan HQ so outer pins never default to ₱0
        const km = getDistanceKmFromWaan(lat, lng);
        if (km > 22) selectBarangayByKeyword('calinan');
        else if (km > 13) selectBarangayByKeyword('toril');
        else selectBarangayByKeyword('buhangin');
    }

    calcSupply();
    calcHauling();
    calcRental();
}

function panMapToBarangay(brgyName) {
    if (!map || !marker) return;

    // Reset any previous pin so stale coordinates/URLs aren't sent with the new barangay
    if (state.location.address || state.location.mapUrl) {
        state.location = { lat: 7.0731, lng: 125.6128, address: '', mapUrl: '' };
        const label = document.getElementById('map-pinned-label');
        if (label) {
            label.innerText = "Barangay changed — tap the map or drag the pin to mark your exact drop-off/site spot.";
        }
        const searchInput = document.getElementById('map-search-input');
        if (searchInput) searchInput.value = '';
    }

    const lower = brgyName.toLowerCase();
    const coords = {
        waan: [7.1469, 125.5956],
        poblacion: [7.0644, 125.6078],
        agdao: [7.0864, 125.6267],
        buhangin: [7.1156, 125.6164],
        talomo: [7.0544, 125.5683],
        toril: [7.0186, 125.4956],
        tugbok: [7.0833, 125.5000],
        calinan: [7.1869, 125.4542]
    };
    const key = Object.keys(coords).find(k => lower.includes(k));
    if (key) {
        map.setView(coords[key], 14);
        marker.setLatLng(coords[key]);
    }
}
function compressImage(file, maxDimension = 640, quality = 0.6) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const objectUrl = URL.createObjectURL(file);

        img.onload = () => {
            URL.revokeObjectURL(objectUrl);
            let { width, height } = img;
            if (width > maxDimension || height > maxDimension) {
                if (width > height) {
                    height = Math.round((height * maxDimension) / width);
                    width = maxDimension;
                } else {
                    width = Math.round((width * maxDimension) / height);
                    height = maxDimension;
                }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            canvas.toBlob(
                (blob) => (blob ? resolve(blob) : reject(new Error('Image compression failed'))),
                'image/jpeg',
                quality
            );
        };

        img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error('Invalid image file'));
        };

        img.src = objectUrl;
    });
}

function attachListeners() {
    // Tab Navigation + Move Map Widget to Active Tab
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const targetSection = document.getElementById(btn.dataset.target);
            if (!targetSection) return;

            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
            btn.classList.add('active');
            targetSection.classList.add('active');

            const slot = targetSection.querySelector('.map-slot');
            const mapWrapper = document.getElementById('map-picker-wrapper');
            if (slot && mapWrapper && map) {
                slot.appendChild(mapWrapper);
                setTimeout(() => map.invalidateSize(), 50);
            }

            updateMobileCheckoutBar();
        });
    });

    document.getElementById('mobile-checkout-btn')?.addEventListener('click', () => {
        const activeTarget = document.querySelector('.tab-btn.active')?.dataset.target || 'tab-supply';
        const tabKey = activeTarget.replace('tab-', '');
        prepareCheckout(tabKey);
    });

    // Material Per-Card Steppers & Full-Card Tap (0 -> 1)
    document.getElementById('material-list').addEventListener('click', (e) => {
        const minusBtn = e.target.closest('.mat-minus');
        const plusBtn = e.target.closest('.mat-plus');
        const card = e.target.closest('.mat-card');
        if (!card || card.classList.contains('is-out')) return;

        const id = (minusBtn || plusBtn || card).dataset.id;
        const current = state.materialQtys[id] || 0;

        if (minusBtn) {
            state.materialQtys[id] = Math.max(0, current - 1);
        } else if (plusBtn) {
            state.materialQtys[id] = current + 1;
        } else if (current === 0) {
            // Tapping anywhere on an unselected card adds 1 load
            state.materialQtys[id] = 1;
        } else {
            return;
        }

        renderMaterialCards();
        calcSupply();
    });

    // Steppers (Hauling & Rental)
    const bindStepper = (minusId, plusId, inputId, callback) => {
        document.getElementById(minusId).addEventListener('click', () => {
            const v = parseInt(document.getElementById(inputId).value, 10);
            if (v > 1) {
                document.getElementById(inputId).value = v - 1;
                callback();
            }
        });
        document.getElementById(plusId).addEventListener('click', () => {
            const input = document.getElementById(inputId);
            const v = parseInt(input.value, 10);
            const max = input.max ? parseInt(input.max, 10) : Infinity;
            if (v < max) {
                input.value = v + 1;
                callback();
            }
        });
    };
    bindStepper('hauling-minus', 'hauling-plus', 'hauling-qty', calcHauling);
    bindStepper('rental-minus', 'rental-plus', 'rental-qty', () => {
    calcRental();
    validateTabDate('rental');
});
    bindStepper('rental-haul-minus', 'rental-haul-plus', 'rental-haul-qty', calcRental);

    // Date change validation
    document.getElementById('supply-date').addEventListener('change', () => validateTabDate('supply'));
    document.getElementById('hauling-date').addEventListener('change', () => validateTabDate('hauling'));
    document.getElementById('rental-date').addEventListener('change', () => validateTabDate('rental'));

    // Dynamic Selects & Checkboxes
    document.getElementById('supply-brgy').addEventListener('change', (e) => {
        panMapToBarangay(e.target.value);
        calcSupply();
    });

    document.getElementById('hauling-brgy').addEventListener('change', (e) => {
        panMapToBarangay(e.target.value);
        calcHauling();
    });
    document.getElementById('hauling-backhoe').addEventListener('change', (e) => {
        document.getElementById('hauling-backhoe-row').style.display = e.target.checked ? 'flex' : 'none';
        calcHauling();
        validateTabDate('hauling');
    });

    document.getElementById('rental-brgy').addEventListener('change', (e) => {
        panMapToBarangay(e.target.value);
        calcRental();
    });
document.getElementById('rental-hauling').addEventListener('change', (e) => {
    document.getElementById('rental-hauling-options').style.display = e.target.checked ? 'flex' : 'none';
    document.getElementById('rental-haul-row').style.display = e.target.checked ? 'flex' : 'none';
    calcRental();
    validateTabDate('rental');
});
    // Multi-Section Volume Calculator
    addCalcSectionRow();

    document.getElementById('btn-add-section').addEventListener('click', () => {
        addCalcSectionRow();
    });

    const calcSectionsEl = document.getElementById('calc-sections');
    calcSectionsEl.addEventListener('input', runVolumeCalc);
    calcSectionsEl.addEventListener('change', runVolumeCalc);
    calcSectionsEl.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.btn-remove-section');
        if (!removeBtn) return;
        removeBtn.closest('.calc-section-card').remove();
        [...calcSectionsEl.children].forEach((card, i) => {
            card.querySelector('.calc-section-header span').textContent = `Section #${i + 1}`;
        });
        runVolumeCalc();
    });

    document.getElementById('calc-purpose').addEventListener('change', () => {
        const isConcrete = document.getElementById('calc-purpose').value === 'concrete';
        document.getElementById('calc-wastage-wrap').style.display = isConcrete ? 'inline-flex' : 'none';
        runVolumeCalc();
    });

    document.getElementById('calc-wastage').addEventListener('change', runVolumeCalc);

    document.getElementById('btn-apply-calc').addEventListener('click', () => {
    const result = runVolumeCalc();
    if (!result || result.totalVol <= 0) {
        showToast("Please enter valid dimensions in at least one section first.");
        return;
    }

    const wanted = result.purpose === 'concrete'
        ? { sand: result.sandLoads, gravel: result.gravelLoads }
        : result.purpose === 'filling'
            ? { escombro: result.loads }
            : { [result.purpose]: result.loads };

    const names = { sand: 'Washed Sand', gravel: 'Crushed Gravel', escombro: 'Filling (Escombro)' };
    const unavailable = Object.keys(wanted)
        .filter(id => !appData.materials.some(m => m.id === id && m.inStock))
        .map(id => names[id] || id);

    if (unavailable.length) {
        showToast(`${unavailable.join(' and ')} ${unavailable.length > 1 ? 'are' : 'is'} out of stock. Your current selection was not changed.`);
        return;
    }

    Object.keys(state.materialQtys).forEach(k => { state.materialQtys[k] = 0; });
    Object.assign(state.materialQtys, wanted);

    renderMaterialCards();
    calcSupply();
    showToast('Estimated loads applied to your order.', 'success');
});

    // Hauling Photo Compression & Preview
    document.getElementById('hauling-photos').addEventListener('change', async function () {
        const preview = document.getElementById('photo-preview');
        preview.innerHTML = '';
        state.haulingPhotoBlobs = [];

        const files = [...this.files].slice(0, 3);
        for (const file of files) {
            try {
                const compressedBlob = await compressImage(file);
                state.haulingPhotoBlobs.push(compressedBlob);

                const img = document.createElement('img');
                img.src = URL.createObjectURL(compressedBlob);
                preview.appendChild(img);
            } catch (err) {
                console.error("Photo compression error:", err);
            }
        }
    });

    // Checkout Form Submit
    document.getElementById('checkout-form').addEventListener('submit', handleCheckoutSubmit);
}

function toMeters(val, unit) {
    if (unit === 'ft') return val * 0.3048;
    if (unit === 'in') return val * 0.0254;
    if (unit === 'cm') return val * 0.01;
    return val;
}

const MATERIAL_VISUALS = {
  sand: {
    photo: 'images/washed-sand.jpg',
    fallbackClass: 'swatch-sand',
    desc: 'Screened river sand for concrete & plastering'
  },
  gravel: {
    photo: 'images/crushed-gravel.jpg',
    fallbackClass: 'swatch-gravel',
    desc: '3/4" crushed aggregates for slabs & footings'
  },
  escombro: {
    photo: 'images/escombro.jpg',
    fallbackClass: 'swatch-escombro',
    desc: 'Compacting limestone fill for lot elevation'
  }
};

function getMaterialVisual(mat) {
  const key = `${mat.id || ''} ${mat.name || ''}`.toLowerCase();
  if (key.includes('gravel')) return MATERIAL_VISUALS.gravel;
  if (key.includes('escombro') || key.includes('fill')) return MATERIAL_VISUALS.escombro;
  return MATERIAL_VISUALS.sand;
}

function buildMaterialCardHtml(mat, qty, formattedPrice) {
  const vis = getMaterialVisual(mat);
  const inStock = Boolean(mat.inStock);
  const isSelected = inStock && qty > 0;
  const name = escapeHtml(mat.name);
  const id = escapeHtml(mat.id);
  return `
    <div class="mat-card ${isSelected ? 'selected' : ''} ${inStock ? '' : 'is-out'}" data-id="${id}">
      <div class="mat-photo-wrap ${vis.fallbackClass}">
        <img src="${escapeHtml(mat.image || vis.photo)}" alt="${name}" loading="lazy" onerror="this.style.display='none'">
        <span class="stock-badge ${inStock ? 'is-in' : 'is-none'}">${inStock ? 'In Stock' : 'Out of Stock'}</span>
        ${isSelected ? `
        <span class="mat-selected-badge">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          <span>Selected</span>
        </span>` : ''}
      </div>
      <div class="mat-card-body">
        <div class="mat-card-top">
          <h4>${name}</h4>
          <span class="mat-desc">${escapeHtml(mat.desc || vis.desc)}</span>
          <p>${formattedPrice} <small>/ load</small></p>
        </div>
        <div class="mat-card-stepper">
          <button type="button" class="mat-minus" data-id="${id}" aria-label="Decrease ${name}" ${inStock ? '' : 'disabled'}>&minus;</button>
          <span>${qty} ${qty === 1 ? 'load' : 'loads'}</span>
          <button type="button" class="mat-plus" data-id="${id}" aria-label="Increase ${name}" ${inStock ? '' : 'disabled'}>+</button>
        </div>
      </div>
    </div>
  `;
}
function renderMaterialCards() {
    const matGrid = document.getElementById('material-list');

    matGrid.innerHTML = appData.materials.map(m => {
        const qty = m.inStock ? (state.materialQtys[m.id] || 0) : 0;
        const formattedPrice = `₱${Number(m.price || 0).toLocaleString('en-PH')}`;
        return buildMaterialCardHtml(m, qty, formattedPrice);
    }).join('');
}

function addCalcSectionRow() {
    const container = document.getElementById('calc-sections');
    const index = container.children.length + 1;
    const row = document.createElement('div');
    row.className = 'calc-section-card';
    row.innerHTML = `
        <div class="calc-section-header">
            <span>Section #${index}</span>
            ${index > 1 ? '<button type="button" class="btn-remove-section">Remove ×</button>' : ''}
        </div>
        <label class="calc-qty-row">
            <span class="calc-field-label">Identical units</span>
            <input type="number" class="calc-qty-input calc-sec-qty" value="1" min="1" step="1">
        </label>
        <div class="calc-section-grid">
            <div>
                <span class="calc-field-label">Length</span>
                <div class="calc-dim-pair">
                    <input type="number" class="calc-sec-l" placeholder="0" step="0.01" min="0">
                    <select class="calc-sec-l-unit">
                        <option value="m" selected>m</option>
                        <option value="ft">ft</option>
                        <option value="in">in</option>
                        <option value="cm">cm</option>
                    </select>
                </div>
            </div>
            <div>
                <span class="calc-field-label">Width</span>
                <div class="calc-dim-pair">
                    <input type="number" class="calc-sec-w" placeholder="0" step="0.01" min="0">
                    <select class="calc-sec-w-unit">
                        <option value="m" selected>m</option>
                        <option value="ft">ft</option>
                        <option value="in">in</option>
                        <option value="cm">cm</option>
                    </select>
                </div>
            </div>
            <div>
                <span class="calc-field-label">Depth</span>
                <div class="calc-dim-pair">
                    <input type="number" class="calc-sec-d" placeholder="0" step="0.01" min="0">
                    <select class="calc-sec-d-unit">
                        <option value="in" selected>in</option>
                        <option value="m">m</option>
                        <option value="ft">ft</option>
                        <option value="cm">cm</option>
                    </select>
                </div>
            </div>
        </div>
    `;
    container.appendChild(row);
}

function runVolumeCalc() {
    const purpose = document.getElementById('calc-purpose').value;
    const breakdown = document.getElementById('calc-breakdown');
    const rows = document.querySelectorAll('#calc-sections .calc-section-card');

    let rawVol = 0;
    rows.forEach(row => {
        const qty = Math.max(1, parseFloat(row.querySelector('.calc-sec-qty').value || 1));
        const l = toMeters(parseFloat(row.querySelector('.calc-sec-l').value || 0), row.querySelector('.calc-sec-l-unit').value);
        const w = toMeters(parseFloat(row.querySelector('.calc-sec-w').value || 0), row.querySelector('.calc-sec-w-unit').value);
        const d = toMeters(parseFloat(row.querySelector('.calc-sec-d').value || 0), row.querySelector('.calc-sec-d-unit').value);
        if (l > 0 && w > 0 && d > 0) {
            rawVol += qty * l * w * d;
        }
    });

    if (rawVol <= 0) {
        breakdown.innerHTML = 'Enter dimensions above to estimate loads.';
        return null;
    }

    if (purpose === 'concrete') {
        const addWastage = document.getElementById('calc-wastage').checked;
        const adjVol = addWastage ? rawVol * 1.05 : rawVol;
        const sandVol = adjVol * 0.50;
        const gravelVol = adjVol * 1.00;
        const sandLoads = Math.max(1, Math.ceil(sandVol / 2.8));
        const gravelLoads = Math.max(1, Math.ceil(gravelVol / 2.8));
        const cementBags = Math.ceil(adjVol * 9);

        breakdown.innerHTML = `
            <span class="calc-kicker">Estimated concrete${addWastage ? ' (+5% wastage)' : ''}</span>
            <strong class="calc-volume">${adjVol.toFixed(2)} m³</strong>
            <div class="calc-load-row"><span>Washed Sand · ${sandVol.toFixed(2)} m³</span><strong>${sandLoads} load${sandLoads > 1 ? 's' : ''}</strong></div>
            <div class="calc-load-row"><span>Crushed Gravel · ${gravelVol.toFixed(2)} m³</span><strong>${gravelLoads} load${gravelLoads > 1 ? 's' : ''}</strong></div>
            <span class="calc-ref">Hardware ref: ~<strong>${cementBags} bags</strong> of 40kg cement (at 9 bags/m³)</span>
        `;
        return { purpose, totalVol: adjVol, sandLoads, gravelLoads };
    }

    const factor = purpose === 'filling' ? 1.25 : 1.10;
    const label = purpose === 'filling' ? 'incl. 25% compaction' : 'incl. 10% leveling';
    const targetLabels = {
        filling: 'Filling (Escombro)',
        gravel: 'Crushed Gravel',
        sand: 'Washed Sand'
    };
    const targetName = targetLabels[purpose] || 'Crushed Gravel';
    const reqVol = rawVol * factor;
    const loads = Math.max(1, Math.ceil(reqVol / 2.8));

    breakdown.innerHTML = `
        <span class="calc-kicker">Required volume (${label})</span>
        <strong class="calc-volume">${reqVol.toFixed(2)} m³</strong>
        <div class="calc-load-row"><span>${targetName}</span><strong>${loads} load${loads > 1 ? 's' : ''}</strong></div>
    `;
    return { purpose, totalVol: reqVol, loads };
}

function getFee(selectId) {
    const sel = document.getElementById(selectId);
    return parseFloat(sel.options[sel.selectedIndex]?.dataset.fee || 0);
}

function getSelectedMaterials() {
    return appData.materials
        .filter(m => m.inStock && (state.materialQtys[m.id] || 0) > 0)
        .map(m => ({ ...m, qty: state.materialQtys[m.id] }));
}

function calcSupply() {
    const selected = getSelectedMaterials();
    const totalLoads = selected.reduce((sum, item) => sum + item.qty, 0);
    const matCost = selected.reduce((sum, item) => sum + (item.price * item.qty), 0);
    const unitDelFee = getFee('supply-brgy');
    const delFee = totalLoads > 0 ? unitDelFee * totalLoads : 0;
    const total = matCost + delFee;

    document.getElementById('supply-mat-cost').innerText = `₱${matCost.toLocaleString()}`;
    document.getElementById('supply-del-fee').innerText = unitDelFee > 0 && totalLoads > 1
        ? `₱${delFee.toLocaleString()} (₱${unitDelFee.toLocaleString()} × ${totalLoads})`
        : `₱${delFee.toLocaleString()}`;
   document.getElementById('supply-total').innerText = `₱${total.toLocaleString()}`;
    document.getElementById('supply-checkout-btn')?.classList.toggle('is-muted', totalLoads === 0);
    document.getElementById('supply-vol-estimate').innerText = totalLoads > 0
        ? `${totalLoads} Load${totalLoads > 1 ? 's' : ''} (~${(totalLoads * 2.8).toFixed(1)} – ${(totalLoads * 3.0).toFixed(1)} cu.m.)`
        : '0 Loads selected';
    validateTabDate('supply');
    updateMobileCheckoutBar();
}

function calcHauling() {
    const qty = parseInt(document.getElementById('hauling-qty').value, 10);
    const baseFee = appData.rates.haulingBase * qty;
    const addBackhoe = document.getElementById('hauling-backhoe').checked;
    const backhoeFee = addBackhoe ? appData.rates.backhoeAddon : 0;
    const unitLocFee = getFee('hauling-brgy');
    const locFee = unitLocFee * qty;
    const total = baseFee + backhoeFee + locFee;

    document.getElementById('hauling-fee').innerText = `₱${baseFee.toLocaleString()}`;
    document.getElementById('hauling-backhoe-fee').innerText = `₱${backhoeFee.toLocaleString()}`;
    document.getElementById('hauling-loc-fee').innerText = unitLocFee > 0 && qty > 1
        ? `₱${locFee.toLocaleString()} (₱${unitLocFee.toLocaleString()} × ${qty})`
        : `₱${locFee.toLocaleString()}`;
    document.getElementById('hauling-total').innerText = `₱${total.toLocaleString()}`;
    validateTabDate('hauling');
    updateMobileCheckoutBar();
}

function calcRental() {
    const days = parseInt(document.getElementById('rental-qty').value, 10);
    const baseFee = appData.rates.backhoeDaily * days;
    const mobFee = getFee('rental-brgy');
    const addHaul = document.getElementById('rental-hauling').checked;
    const haulQty = parseInt(document.getElementById('rental-haul-qty').value, 10);
    const haulFee = addHaul ? (appData.rates.haulingAddon * haulQty) : 0;
    const total = baseFee + mobFee + haulFee;

    document.getElementById('rental-base').innerText = `₱${baseFee.toLocaleString()}`;
    document.getElementById('rental-mob').innerText = `₱${mobFee.toLocaleString()}`;
    document.getElementById('rental-haul-fee').innerText = `₱${haulFee.toLocaleString()}`;
    document.getElementById('rental-total').innerText = `₱${total.toLocaleString()}`;
    const rateEl = document.getElementById('rental-rate');
    if (rateEl) rateEl.innerText = `₱${Number(appData.rates.backhoeDaily || 0).toLocaleString('en-PH')}`;
    validateTabDate('rental');
    updateMobileCheckoutBar();
}
function updateMobileCheckoutBar() {
    const barTotal = document.getElementById('mobile-bar-total');
    const barMeta = document.getElementById('mobile-bar-meta');
    const mobileBtn = document.getElementById('mobile-checkout-btn');
    if (!barTotal || !barMeta) return;

    const activeTarget = document.querySelector('.tab-btn.active')?.dataset.target || 'tab-supply';
    mobileBtn?.classList.remove('is-muted');

    if (activeTarget === 'tab-supply') {
        const totalLoads = getSelectedMaterials().reduce((sum, item) => sum + item.qty, 0);
        barTotal.innerText = document.getElementById('supply-total').innerText;
        barMeta.innerText = totalLoads > 0
            ? `${totalLoads} load${totalLoads > 1 ? 's' : ''} • Sand & Gravel`
            : 'Select a material';
        mobileBtn?.classList.toggle('is-muted', totalLoads === 0);
        
    } else if (activeTarget === 'tab-hauling') {
        const loads = parseInt(document.getElementById('hauling-qty').value, 10) || 1;
        barTotal.innerText = document.getElementById('hauling-total').innerText;
        barMeta.innerText = `${loads} load${loads > 1 ? 's' : ''} • Debris Hauling`;
    } else if (activeTarget === 'tab-rental') {
        const days = parseInt(document.getElementById('rental-qty').value, 10) || 1;
        barTotal.innerText = document.getElementById('rental-total').innerText;
        barMeta.innerText = `${days} day${days > 1 ? 's' : ''} • PC30 Backhoe`;
    }
}
function renderReceiptCard(summaryText) {
    const container = document.getElementById('receipt-summary');
    if (!container) return;

    const lines = String(summaryText || '').split('\n').map(l => l.trim()).filter(Boolean);
    const metaRows = [];
    const itemRows = [];
    let totalAmount = '';
    let paymentRef = '';

    for (const rawLine of lines) {
        const line = rawLine.replace(/^\*+|\*+$/g, '').trim();
        if (!line || line === 'ORDER DETAILS:' || line.startsWith('📍 Map Pin:')) continue;
        if (line.startsWith('Payment Ref:')) {
            paymentRef = line.replace('Payment Ref:', '').trim();
        } else if (/^Total Est/i.test(line) && line.includes(':')) {
            totalAmount = line.split(':').slice(1).join(':').trim();
        } else if (line.startsWith('-') || line.startsWith('•')) {
            const clean = line.replace(/^[-•]\s*/, '');
            const idx = clean.lastIndexOf(':');
            if (idx > -1) {
                itemRows.push({ label: clean.slice(0, idx).trim(), amount: clean.slice(idx + 1).trim() });
            } else {
                itemRows.push({ label: clean, amount: '' });
            }
        } else if (line.includes(':') && !line.startsWith('http')) {
            const idx = line.indexOf(':');
            const key = line.slice(0, idx).trim();
            const val = line.slice(idx + 1).trim();
            if (val && !/ticket|ref/i.test(key)) {
                metaRows.push({ key, val });
            }
        }
    }

    container.innerHTML = `
        <div class="ticket-grid">
            ${metaRows.map(r => `
                <div class="${r.val.length > 26 ? 'ticket-span-2' : ''}">
                    <small>${escapeHtml(r.key)}</small>
                    <strong>${escapeHtml(r.val)}</strong>
                </div>
            `).join('')}
            ${paymentRef ? `
                <div class="ticket-span-2">
                    <small>Payment Reference</small>
                    <strong class="ticket-ref">✓ ${escapeHtml(paymentRef)}</strong>
                </div>
            ` : ''}
        </div>
        ${itemRows.length ? `
            <div class="ticket-items">
                ${itemRows.map(i => `
                    <div class="ticket-item-row">
                        <span>${escapeHtml(i.label)}</span>
                        <strong>${escapeHtml(i.amount)}</strong>
                    </div>
                `).join('')}
            </div>
        ` : ''}
        ${totalAmount ? `
            <div class="ticket-total-row">
                <span>Estimated Total</span>
                <strong>${escapeHtml(totalAmount)}</strong>
            </div>
        ` : ''}
    `;
}
let toastTimer = null;
function showToast(message, type = 'error') {
    const toast = document.getElementById('app-toast');
    if (!toast) return;

    toast.textContent = message;
    toast.className = `app-toast show toast-${type}`;

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toast.classList.remove('show');
    }, 3400);
}
window.prepareCheckout = async function (tab) {
    if (tab === 'supply' && getSelectedMaterials().length === 0) {
        showToast("Please select at least 1 load of material.");
        return;
    }

    const brgySelect = document.getElementById(`${tab}-brgy`);
    if (!brgySelect?.value) {
        showToast("Please select your Barangay / District (or pin your site on the map).");
        brgySelect?.focus();
        return;
    }

    await refreshLiveAvailability();

    const conflict = validateTabDate(tab);
    if (conflict) {
        showToast(conflictMessage(conflict));
        return;
    }

    const dateValue = document.getElementById(`${tab}-date`).value;
    if (!dateValue) {
        showToast('Please choose a preferred date.');
        document.getElementById(`${tab}-date`).focus();
        return;
    }
    const dateEl = document.getElementById('checkout-schedule-date');
    const brgyEl = document.getElementById('checkout-schedule-brgy');
    if (dateEl) dateEl.innerText = dateValue;
    if (brgyEl) brgyEl.innerText = brgySelect.value;

    state.checkoutTab = tab;
    document.getElementById('checkout-modal').style.display = 'flex';
};

window.closeModal = function (id) {
    document.getElementById(id).style.display = 'none';
};

function normalizePhPhone(raw) {
    const digits = raw.replace(/\D/g, '');
    if (/^09\d{9}$/.test(digits)) return digits;
    if (/^639\d{9}$/.test(digits)) return '0' + digits.slice(2);
    if (/^9\d{9}$/.test(digits)) return '0' + digits;
    return null;
}

async function handleCheckoutSubmit(e) {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');

    const normalizedPhone = normalizePhPhone(document.getElementById('cust-phone').value);
    if (!normalizedPhone) {
        showToast("Please enter a valid Philippine mobile number (e.g., 0917 123 4567 or 917 123 4567).");
        return;
    }

    btn.disabled = true;
    btn.innerText = "Processing...";

    try {
        await refreshLiveAvailability();
        const conflict = validateTabDate(state.checkoutTab);
        if (conflict) {
            closeModal('checkout-modal');
            showToast(conflictMessage(conflict));
            return;
        }

        const ticketId = 'GBC-' + Math.floor(100000 + Math.random() * 900000);
        const cust = {
            name: document.getElementById('cust-name').value.trim(),
            phone: normalizedPhone,
            address: document.getElementById('cust-address').value.trim(),
            notes: document.getElementById('cust-notes').value.trim()
        };

        let photoUrls = [];
        if (state.checkoutTab === 'hauling' && state.haulingPhotoBlobs.length > 0) {
            btn.innerText = `Uploading photos (${state.haulingPhotoBlobs.length})...`;
            photoUrls = await Promise.all(
                state.haulingPhotoBlobs.map((blob, idx) =>
                    DbService.uploadHaulingPhoto(blob, ticketId, idx + 1)
                )
            );
            btn.innerText = "Saving ticket...";
        }

        const orderData = {
            ticketId,
            customer: cust,
            location: state.location,
            photos: photoUrls,
            status: 'pending',
            type: state.checkoutTab
        };
        const payment = document.querySelector('input[name="payment-method"]:checked')?.value || 'GCash';

        // Textarea line breaks would be misread as separate receipt rows
        const addressLine = cust.address.replace(/\s*[\r\n]+\s*/g, ', ');
        const notesLine = cust.notes.replace(/\s*[\r\n]+\s*/g, ' ');

        let summaryText = `*GBC ORDER TICKET: ${ticketId}*\nName: ${cust.name}\nPhone: ${cust.phone}\nAddress: ${addressLine}\n\n*ORDER DETAILS:*\n`;

        if (state.checkoutTab === 'supply') {
            const selected = getSelectedMaterials();
            const totalLoads = selected.reduce((sum, item) => sum + item.qty, 0);
            const itemSummary = selected.map(item => `${item.name} (${item.qty} load${item.qty > 1 ? 's' : ''})`).join(', ');
            const brgy = document.getElementById('supply-brgy').value;
            const date = document.getElementById('supply-date').value;
            const total = document.getElementById('supply-total').innerText;
            orderData.details = { material: itemSummary, qty: totalLoads, brgy, date, total };
            summaryText += `Service: Supply Delivery\nItems: ${itemSummary}\nTotal Loads: ${totalLoads}\nBarangay: ${brgy}\nDate: ${date}\n*Total Est: ${total}*`;
        } else if (state.checkoutTab === 'hauling') {
            const type = document.getElementById('hauling-type').value;
            const qty = document.getElementById('hauling-qty').value;
            const brgy = document.getElementById('hauling-brgy').value;
            const date = document.getElementById('hauling-date').value;
            const hasBackhoe = document.getElementById('hauling-backhoe').checked;
            const total = document.getElementById('hauling-total').innerText;
            orderData.details = { type, qty, hasBackhoe, brgy, date, total };
            summaryText += `Service: Garbage Hauling\nType: ${type}\nLoads: ${qty}\nBackhoe Included: ${hasBackhoe ? 'Yes' : 'No'}\nBarangay: ${brgy}\nDate: ${date}\n*Total Est: ${total}*`;
            if (photoUrls.length > 0) {
                summaryText += `\nSite Photos: ${photoUrls.length} attached`;
            }
        } else if (state.checkoutTab === 'rental') {
            const job = document.getElementById('rental-job').value;
            const days = document.getElementById('rental-qty').value;
            const brgy = document.getElementById('rental-brgy').value;
            const date = document.getElementById('rental-date').value;
            const hasHaul = document.getElementById('rental-hauling').checked;
            const haulQty = parseInt(document.getElementById('rental-haul-qty').value, 10);
            const total = document.getElementById('rental-total').innerText;
            orderData.details = {
                job,
                equipment: 'PC30 Backhoe',
                days,
                hasHaul,
                haulQty: hasHaul ? haulQty : 0,
                brgy,
                date,
                total
            };
            const haulText = hasHaul ? `Yes (${haulQty} load${haulQty > 1 ? 's' : ''})` : 'No';
            summaryText += `Service: Equipment Rental\nUnit: PC30 Backhoe\nJob: ${job}\nDays: ${days}\nHauling Added: ${haulText}\nBarangay: ${brgy}\nStart Date: ${date}\n*Total Est: ${total}*`;
        }

        orderData.details.payment = payment;
        summaryText = summaryText.replace('\n*Total Est', `\nPayment: ${payment}\n*Total Est`);
        if (notesLine) summaryText += `\n\nNotes: ${notesLine}`;
        if (state.location.mapUrl) summaryText += `\n📍 Map Pin: ${state.location.mapUrl}`;

        // Build slot requests for this booking
        const slotRequests = [];
        const start = orderData.details.date;
        const loads = Math.max(1, parseInt(orderData.details.qty, 10) || 1);
        if (state.checkoutTab === 'supply') {
            orderData.truckUnits = loads;
            slotRequests.push({ date: start, resource: 'truck', count: loads });
        } else if (state.checkoutTab === 'hauling') {
            orderData.truckUnits = loads;
            slotRequests.push({ date: start, resource: 'truck', count: loads });
            if (orderData.details.hasBackhoe) {
                slotRequests.push({ date: start, resource: 'backhoe', count: 1 });
            }
        } else if (state.checkoutTab === 'rental') {
            const days = Math.max(1, parseInt(orderData.details.days || 1, 10));
            for (let i = 0; i < days; i++) {
                slotRequests.push({ date: addDaysToDateStr(start, i), resource: 'backhoe', count: 1 });
            }
            if (orderData.details.hasHaul) {
                const haulLoads = Math.max(1, orderData.details.haulQty || 1);
                orderData.truckUnits = haulLoads;
                slotRequests.push({ date: start, resource: 'truck', count: haulLoads });
            }
        }

        const fleetLimits = {
            trucks: appData.fleet?.trucks || 4,
            backhoes: appData.fleet?.backhoes || 2
        };

        try {
            await DbService.reserveAndSaveOrder(orderData, slotRequests, fleetLimits);
        } catch (txErr) {
            if (txErr.message?.startsWith('SLOT_UNAVAILABLE:')) {
                const [, res, conflictDate] = txErr.message.split(':');
                const resName = res === 'backhoe' ? 'PC30 Backhoe' : 'Dump Truck';
                await refreshLiveAvailability();
                validateTabDate(state.checkoutTab);
                closeModal('checkout-modal');
                showToast(`Sorry, the ${resName} was just booked for ${conflictDate}. Please choose another date.`);
                return;
            }
            throw txErr;
        }

        closeModal('checkout-modal');
        document.getElementById('receipt-ticket').innerText = ticketId;
        renderReceiptCard(summaryText);
        const qrBox = document.getElementById('qr-payment-box');
        if (qrBox) qrBox.style.display = payment === 'GCash' ? 'block' : 'none';
        document.getElementById('receipt-modal').style.display = 'flex';

        // Upgrade #2: Download Official Quote as PNG
        document.getElementById('btn-download-quote').onclick = () => {
            downloadQuoteImage(ticketId, summaryText);
        };

        // Upgrade #3: Save GCash / Bank Payment Reference & attach to ticket summary
        const refInput = document.getElementById('payment-ref-input');
        const refStatus = document.getElementById('payment-ref-status');
        const saveRefBtn = document.getElementById('btn-save-ref');

        const syncShareActions = (updatedSummary) => {
            const nextEncoded = encodeURIComponent(updatedSummary);
            document.getElementById('btn-download-quote').onclick = () => {
                downloadQuoteImage(ticketId, updatedSummary);
            };
            document.getElementById('btn-whatsapp').onclick = () => {
                window.open(`https://wa.me/639174347647?text=${nextEncoded}`, '_blank');
            };
            document.getElementById('btn-messenger').onclick = () => {
                const messengerUrl = MESSENGER_USERNAME
                    ? `https://m.me/${MESSENGER_USERNAME}`
                    : `https://m.me/`;
                navigator.clipboard.writeText(updatedSummary).then(() => {
                    showToast("Order details copied to clipboard! Paste them in the chat.");
                    window.open(messengerUrl, '_blank');
                }).catch(() => {
                    window.open(messengerUrl, '_blank');
                });
            };
        };

        syncShareActions(summaryText);

        if (refInput && refStatus && saveRefBtn) {
            refInput.value = '';
            refStatus.innerText = '';
            saveRefBtn.disabled = false;
            saveRefBtn.innerText = 'Save Ref';

            saveRefBtn.onclick = async () => {
                const refCode = refInput.value.trim();
                if (!refCode) {
                    refStatus.style.color = '#B91C1C';
                    refStatus.innerText = 'Please enter a reference number first.';
                    return;
                }
                saveRefBtn.disabled = true;
                saveRefBtn.innerText = 'Saving...';
                try {
                    await DbService.savePaymentReference(ticketId, refCode);

                    const refLine = `Payment Ref: ${refCode}`;
                    if (/^Payment Ref:.*$/m.test(summaryText)) {
                        summaryText = summaryText.replace(/^Payment Ref:.*$/m, refLine);
                    } else {
                        summaryText += `\n${refLine}`;
                    }

                    renderReceiptCard(summaryText);
                    syncShareActions(summaryText);

                    refStatus.style.color = '#047857';
                    refStatus.innerText = `✓ Reference ${refCode} added to ticket ${ticketId}.`;
                } catch (err) {
                    refStatus.style.color = '#B91C1C';
                    refStatus.innerText = `Could not save reference: ${err.message}`;
                } finally {
                    saveRefBtn.disabled = false;
                    saveRefBtn.innerText = 'Save Ref';
                }
            };
        }

    } catch (err) {
        console.error("Checkout error:", err);
        showToast("Unable to submit booking: " + err.message);
    } finally {
        btn.disabled = false;
        btn.innerText = "Generate Order Ticket";
    }
}
function downloadQuoteImage(ticketId, summaryText) {
    const canvas = document.createElement('canvas');
    const width = 820;
    const padding = 48;
    const maxTextWidth = width - padding * 2;
    const ctx = canvas.getContext('2d');

    // Wrap lines cleanly so long addresses or multi-item lists never clip
    ctx.font = '500 22px "Segoe UI", Inter, sans-serif';
    const rawLines = summaryText.replace(/\*/g, '').split('\n');
    const wrappedLines = [];

    for (const line of rawLines) {
        if (!line.trim()) {
            wrappedLines.push('');
            continue;
        }
        const words = line.split(' ');
        let current = '';
        for (const word of words) {
            const test = current ? `${current} ${word}` : word;
            if (ctx.measureText(test).width > maxTextWidth) {
                if (current) wrappedLines.push(current);
                current = word;
            } else {
                current = test;
            }
        }
        if (current) wrappedLines.push(current);
    }

    const headerHeight = 165;
    const footerHeight = 105;
    const lineHeight = 32;
    const height = headerHeight + wrappedLines.length * lineHeight + footerHeight + 110;

    canvas.width = width;
    canvas.height = height;

    // Background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);

    // Top Brand Banner
    ctx.fillStyle = '#1E3577';
    ctx.fillRect(0, 0, width, headerHeight);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '800 34px "Segoe UI", sans-serif';
    ctx.fillText('GBC SAND AND GRAVEL SUPPLY', padding, 62);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '600 18px "Segoe UI", sans-serif';
    ctx.fillText('Digital Dispatch & Order Ticket • Hauling • Mini Backhoe', padding, 96);

    ctx.fillStyle = '#C7D2FE';
    ctx.font = '500 16px "Segoe UI", sans-serif';
    ctx.fillText('Purok 8, Waan, Davao City  |  0917 434 7647 / 0993 967 6948', padding, 130);

    // Official Estimate Pill
    ctx.fillStyle = '#EEF2FA';
    ctx.fillRect(padding, headerHeight + 22, width - padding * 2, 46);
    ctx.fillStyle = '#1E3577';
    ctx.font = '800 18px "Segoe UI", sans-serif';
    ctx.fillText(`OFFICIAL SERVICE ESTIMATE   •   ${ticketId}`, padding + 18, headerHeight + 52);

    // Body Lines
    let y = headerHeight + 105;
    for (const line of wrappedLines) {
        if (!line) {
            y += 14;
            continue;
        }
        const isBoldLine = line.startsWith('Total Est:') || line.startsWith('ORDER DETAILS:') || line.startsWith('GBC ORDER TICKET:');
        ctx.fillStyle = line.startsWith('Total Est:') ? '#1E3577' : '#0F172A';
        ctx.font = isBoldLine ? '800 22px "Segoe UI", sans-serif' : '500 21px "Segoe UI", sans-serif';
        ctx.fillText(line, padding, y);
        y += lineHeight;
    }

    // Footer Note
    const footerY = height - footerHeight;
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(padding, footerY);
    ctx.lineTo(width - padding, footerY);
    ctx.stroke();

    ctx.fillStyle = '#475569';
    ctx.font = '500 16px "Segoe UI", sans-serif';
    ctx.fillText('Generated via GBC Sand and Gravel Supply Online Dispatch • Rates subject to site verification.', padding, footerY + 36);
    ctx.fillText(`Issued: ${new Date().toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })}`, padding, footerY + 64);

    // Trigger Download
    const link = document.createElement('a');
    link.download = `${ticketId}-Estimate.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
}
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.modal').forEach(m => {
            m.style.display = 'none';
        });
    }
});