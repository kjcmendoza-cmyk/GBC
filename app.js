import { db, storage } from './firebase-config.js';
import {
    collection,
    addDoc,
    doc,
    updateDoc,
    onSnapshot,
    serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import {
    ref,
    uploadBytes,
    getDownloadURL
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js';
import { DAVAO_BARANGAYS, DEFAULT_RATES } from './davao-data.js';

const DEFAULT_MATERIALS = [
    {
        id: 'washed-sand',
        name: 'Washed Sand',
        price: 1800,
        inStock: true,
        desc: 'Screened river sand for concrete & plastering',
        image: 'washed-sand.jpg',
        swatch: 'swatch-sand'
    },
    {
        id: 'gravel',
        name: 'Crushed Gravel (3/4")',
        price: 2000,
        inStock: true,
        desc: 'Clean aggregate for slabs, footings & driveways',
        image: 'gravel.jpg',
        swatch: 'swatch-gravel'
    },
    {
        id: 'escombro',
        name: 'Escombro (Filling)',
        price: 1200,
        inStock: true,
        desc: 'Mixed quarry fill for lot elevation & sub-base',
        image: 'escombro.jpg',
        swatch: 'swatch-escombro'
    }
];

const state = {
    activeTab: 'tab-supply',
    rates: {
        haulingBase: DEFAULT_RATES?.haulingBase ?? 2500,
        haulingAddon: DEFAULT_RATES?.haulingAddon ?? 2200,
        backhoeDaily: DEFAULT_RATES?.backhoeDaily ?? 4500,
        backhoeAddon: DEFAULT_RATES?.backhoeAddon ?? 2500,
        trucks: DEFAULT_RATES?.trucks ?? 2,
        backhoes: DEFAULT_RATES?.backhoes ?? 1,
        materials: DEFAULT_RATES?.materials || DEFAULT_MATERIALS
    },
    quantities: {
        'washed-sand': 0,
        'gravel': 0,
        'escombro': 0
    },
    blockedDates: [],
    pinnedCoords: null,
    pinnedLabel: '',
    pendingCheckout: null,
    lastTicket: null,
    selectedPhotos: [],
    calcSections: [
        { id: 1, qty: 1, l: '', lu: 'm', w: '', wu: 'm', d: '', du: 'm' }
    ],
    nextSectionId: 2
};

let mapInstance = null;
let mapMarker = null;
let toastTimer = null;

// =========================================
// HELPERS & FORMATTING
// =========================================
function formatPeso(amount) {
    return '₱' + Number(amount || 0).toLocaleString('en-PH', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2
    });
}

function getTodayISO() {
    const now = new Date();
    const offset = now.getTimezoneOffset();
    const local = new Date(now.getTime() - offset * 60000);
    return local.toISOString().split('T')[0];
}

function formatReadableDate(isoDate) {
    if (!isoDate) return '—';
    const [y, m, d] = isoDate.split('-').map(Number);
    if (!y || !m || !d) return isoDate;
    const dateObj = new Date(y, m - 1, d);
    return dateObj.toLocaleDateString('en-PH', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    });
}

function showToast(message, type = 'default') {
    const toast = document.getElementById('app-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = 'app-toast show' + (type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toast.classList.remove('show');
    }, 3400);
}

window.closeModal = function (id) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
};

function getAllBarangays() {
    const list = Array.isArray(DAVAO_BARANGAYS) ? [...DAVAO_BARANGAYS] : [];
    const hasOther = list.some(b => /other|custom|outer/i.test(b.name || ''));
    if (!hasOther) {
        list.push({
            name: 'Other / Outer Davao Area (Custom Quote)',
            district: 'Outer / Custom',
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            customQuote: true
        });
    }
    return list;
}

function findBarangay(name) {
    if (!name) return null;
    return getAllBarangays().find(b => b.name === name) || null;
}

function getBarangayFee(brgy, feeKey) {
    if (!brgy) return { isSelected: false, isCustom: false, amount: 0 };
    const raw = Number(brgy[feeKey] ?? brgy.deliveryFee ?? 0);
    const isCustom = Boolean(
        brgy.customQuote ||
        brgy.isCustom ||
        /other|custom|outer|paquibato|marilog/i.test(brgy.name || '') ||
        raw <= 0
    );
    return {
        isSelected: true,
        isCustom,
        amount: isCustom ? 0 : raw
    };
}

// =========================================
// INITIALIZATION & FIRESTORE SYNC
// =========================================
document.addEventListener('DOMContentLoaded', () => {
    initTabs();
    populateBarangaySelects();
    initDates();
    renderMaterials();
    initCalculator();
    initSteppersAndInputs();
    initPhotoUpload();
    initCheckoutForm();
    initReceiptActions();
    initMap();
    subscribeFirestore();
    recalculateAll();
});

function subscribeFirestore() {
    try {
        onSnapshot(doc(db, 'settings', 'rates'), (snap) => {
            if (snap.exists()) {
                const data = snap.data();
                state.rates = {
                    ...state.rates,
                    ...data,
                    materials: Array.isArray(data.materials) && data.materials.length
                        ? mergeMaterialMetadata(data.materials)
                        : state.rates.materials
                };
                const rentalRateEl = document.getElementById('rental-rate');
                if (rentalRateEl) {
                    rentalRateEl.textContent = formatPeso(state.rates.backhoeDaily);
                }
                renderMaterials();
                recalculateAll();
            }
        });

        onSnapshot(collection(db, 'blocked_dates'), (snap) => {
            state.blockedDates = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        });
    } catch (err) {
        console.warn('Firestore live sync fallback active:', err);
    }
}

function mergeMaterialMetadata(firestoreMats) {
    return firestoreMats.map((m, idx) => {
        const fallback = DEFAULT_MATERIALS.find(d => d.id === m.id || d.name.toLowerCase() === (m.name || '').toLowerCase()) || DEFAULT_MATERIALS[idx] || DEFAULT_MATERIALS[0];
        return {
            ...fallback,
            ...m,
            id: m.id || fallback.id,
            inStock: m.inStock !== false
        };
    });
}

// =========================================
// TABS & MAP SLOT MANAGEMENT
// =========================================
function initTabs() {
    const buttons = document.querySelectorAll('.tab-btn');
    const contents = document.querySelectorAll('.tab-content');

    buttons.forEach(btn => {
        btn.addEventListener('click', () => {
            const target = btn.dataset.target;
            if (!target) return;

            buttons.forEach(b => b.classList.remove('active'));
            contents.forEach(c => c.classList.remove('active'));

            btn.classList.add('active');
            const activeSection = document.getElementById(target);
            if (activeSection) {
                activeSection.classList.add('active');
                const slot = activeSection.querySelector('.map-slot');
                const mapWrapper = document.getElementById('map-picker-wrapper');
                if (slot && mapWrapper && !slot.contains(mapWrapper)) {
                    slot.appendChild(mapWrapper);
                    if (mapInstance) {
                        setTimeout(() => mapInstance.invalidateSize(), 120);
                    }
                }
            }

            state.activeTab = target;
            updateMobileBar();
        });
    });
}

// =========================================
// BARANGAYS & DATES
// =========================================
function populateBarangaySelects() {
    const selects = document.querySelectorAll('.brgy-select');
    const barangays = getAllBarangays();

    const groups = new Map();
    barangays.forEach(b => {
        const dist = b.district || 'Davao City';
        if (!groups.has(dist)) groups.set(dist, []);
        groups.get(dist).push(b);
    });

    selects.forEach(sel => {
        const prevVal = sel.value;
        sel.innerHTML = '';

        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '-- Select Barangay --';
        sel.appendChild(placeholder);

        groups.forEach((items, district) => {
            const optgroup = document.createElement('optgroup');
            optgroup.label = district;
            items.forEach(b => {
                const opt = document.createElement('option');
                opt.value = b.name;
                const feeInfo = getBarangayFee(b, 'deliveryFee');
                opt.textContent = feeInfo.isCustom
                    ? `${b.name}`
                    : `${b.name} (+${formatPeso(feeInfo.amount)}/load)`;
                optgroup.appendChild(opt);
            });
            sel.appendChild(optgroup);
        });

        if (prevVal) sel.value = prevVal;

        sel.addEventListener('change', (e) => {
            const chosen = e.target.value;
            selects.forEach(other => {
                if (other !== e.target) other.value = chosen;
            });
            recalculateAll();
        });
    });
}

function initDates() {
    const today = getTodayISO();
    const dateIds = ['supply-date', 'hauling-date', 'rental-date'];
    dateIds.forEach(id => {
        const input = document.getElementById(id);
        if (!input) return;
        input.min = today;
        input.addEventListener('change', (e) => {
            const val = e.target.value;
            dateIds.forEach(otherId => {
                const other = document.getElementById(otherId);
                if (other && other !== e.target && !other.value) {
                    other.value = val;
                }
            });
            checkBlockedDateWarning(val);
            updateMobileBar();
        });
    });
}

function checkBlockedDateWarning(dateStr) {
    if (!dateStr) return;
    const blocked = state.blockedDates.find(b => b.date === dateStr && (b.units === 'all' || !b.units));
    if (blocked) {
        showToast(`Note: ${formatReadableDate(dateStr)} has limited/blocked fleet (${blocked.notes || 'Full schedule'}).`, 'error');
    }
}

// =========================================
// MATERIAL CARDS (TAB 1)
// =========================================
function renderMaterials() {
    const grid = document.getElementById('material-list');
    if (!grid) return;

    grid.innerHTML = '';
    state.rates.materials.forEach(mat => {
        const inStock = mat.inStock !== false;
        if (!inStock) {
            state.quantities[mat.id] = 0;
        }
        const qty = state.quantities[mat.id] || 0;

        const card = document.createElement('div');
        card.className = 'mat-card' + (qty > 0 ? ' selected' : '') + (!inStock ? ' is-out' : '');

        card.innerHTML = `
            <div class="mat-photo-wrap ${mat.swatch || 'swatch-sand'}">
                <span class="stock-badge ${inStock ? 'is-in' : 'is-none'}">${inStock ? 'In Stock' : 'Out of Stock'}</span>
                ${qty > 0 && inStock ? `
                    <span class="mat-selected-badge">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                        <span>${qty} Selected</span>
                    </span>
                ` : ''}
                <img src="${mat.image || 'washed-sand.jpg'}" alt="${mat.name}" loading="lazy" onerror="this.style.display='none'">
            </div>
            <div class="mat-card-body">
                <div class="mat-card-top">
                    <h4>${mat.name}</h4>
                    <span class="mat-desc">${mat.desc || 'Per ~3.0 cu.m. dump truck load'}</span>
                    <p>${formatPeso(mat.price)} <small>/ load</small></p>
                </div>
                <div class="mat-card-stepper">
                    <button type="button" data-action="dec" aria-label="Decrease ${mat.name}">&minus;</button>
                    <span>${qty} ${qty === 1 ? 'load' : 'loads'}</span>
                    <button type="button" data-action="inc" aria-label="Increase ${mat.name}">+</button>
                </div>
            </div>
        `;

        card.addEventListener('click', (e) => {
            if (!inStock) {
                showToast(`${mat.name} is currently out of stock.`, 'error');
                return;
            }
            const btn = e.target.closest('button[data-action]');
            if (btn) {
                e.stopPropagation();
                if (btn.dataset.action === 'inc') {
                    state.quantities[mat.id] = (state.quantities[mat.id] || 0) + 1;
                } else if (btn.dataset.action === 'dec') {
                    state.quantities[mat.id] = Math.max(0, (state.quantities[mat.id] || 0) - 1);
                }
            } else if ((state.quantities[mat.id] || 0) === 0) {
                state.quantities[mat.id] = 1;
            }
            renderMaterials();
            recalculateAll();
        });

        grid.appendChild(card);
    });
}

// =========================================
// FOREMAN VOLUME CALCULATOR
// =========================================
function initCalculator() {
    const purposeSel = document.getElementById('calc-purpose');
    const addBtn = document.getElementById('btn-add-section');
    const wastageChk = document.getElementById('calc-wastage');
    const wastageWrap = document.getElementById('calc-wastage-wrap');
    const applyBtn = document.getElementById('btn-apply-calc');

    if (purposeSel) {
        purposeSel.addEventListener('change', () => {
            if (wastageWrap) {
                wastageWrap.style.display = purposeSel.value === 'concrete' ? 'inline-flex' : 'none';
            }
            updateCalculatorOutput();
        });
    }

    if (wastageChk) {
        wastageChk.addEventListener('change', updateCalculatorOutput);
    }

    if (addBtn) {
        addBtn.addEventListener('click', () => {
            state.calcSections.push({
                id: state.nextSectionId++,
                qty: 1,
                l: '',
                lu: 'm',
                w: '',
                wu: 'm',
                d: '',
                du: 'm'
            });
            renderCalcSections();
            updateCalculatorOutput();
        });
    }

    if (applyBtn) {
        applyBtn.addEventListener('click', applyCalculatorLoads);
    }

    renderCalcSections();
    updateCalculatorOutput();
}

function toMeters(val, unit) {
    const num = parseFloat(val);
    if (!num || num <= 0) return 0;
    if (unit === 'ft') return num * 0.3048;
    if (unit === 'in') return num * 0.0254;
    if (unit === 'cm') return num * 0.01;
    return num;
}

function renderCalcSections() {
    const container = document.getElementById('calc-sections');
    if (!container) return;

    container.innerHTML = '';
    state.calcSections.forEach((sec, index) => {
        const card = document.createElement('div');
        card.className = 'calc-section-card';
        card.innerHTML = `
            <div class="calc-section-header">
                <span>Section ${index + 1}</span>
                ${state.calcSections.length > 1
                    ? `<button type="button" class="btn-remove-section" data-id="${sec.id}">Remove</button>`
                    : ''}
            </div>
            <div class="calc-qty-row">
                <label class="calc-field-label">Identical Units / Count</label>
                <input type="number" class="calc-qty-input" data-field="qty" min="1" value="${sec.qty}">
            </div>
            <div class="calc-section-grid">
                <div>
                    <span class="calc-field-label">Length</span>
                    <div class="calc-dim-pair">
                        <input type="number" step="any" min="0" placeholder="0" data-field="l" value="${sec.l}">
                        <select data-field="lu">
                            <option value="m" ${sec.lu === 'm' ? 'selected' : ''}>m</option>
                            <option value="ft" ${sec.lu === 'ft' ? 'selected' : ''}>ft</option>
                            <option value="in" ${sec.lu === 'in' ? 'selected' : ''}>in</option>
                            <option value="cm" ${sec.lu === 'cm' ? 'selected' : ''}>cm</option>
                        </select>
                    </div>
                </div>
                <div>
                    <span class="calc-field-label">Width</span>
                    <div class="calc-dim-pair">
                        <input type="number" step="any" min="0" placeholder="0" data-field="w" value="${sec.w}">
                        <select data-field="wu">
                            <option value="m" ${sec.wu === 'm' ? 'selected' : ''}>m</option>
                            <option value="ft" ${sec.wu === 'ft' ? 'selected' : ''}>ft</option>
                            <option value="in" ${sec.wu === 'in' ? 'selected' : ''}>in</option>
                            <option value="cm" ${sec.wu === 'cm' ? 'selected' : ''}>cm</option>
                        </select>
                    </div>
                </div>
                <div>
                    <span class="calc-field-label">Thickness / Depth</span>
                    <div class="calc-dim-pair">
                        <input type="number" step="any" min="0" placeholder="0" data-field="d" value="${sec.d}">
                        <select data-field="du">
                            <option value="m" ${sec.du === 'm' ? 'selected' : ''}>m</option>
                            <option value="ft" ${sec.du === 'ft' ? 'selected' : ''}>ft</option>
                            <option value="in" ${sec.du === 'in' ? 'selected' : ''}>in</option>
                            <option value="cm" ${sec.du === 'cm' ? 'selected' : ''}>cm</option>
                        </select>
                    </div>
                </div>
            </div>
        `;

        const removeBtn = card.querySelector('.btn-remove-section');
        if (removeBtn) {
            removeBtn.addEventListener('click', () => {
                state.calcSections = state.calcSections.filter(s => s.id !== sec.id);
                renderCalcSections();
                updateCalculatorOutput();
            });
        }

        card.querySelectorAll('input, select').forEach(el => {
            el.addEventListener('input', () => {
                const field = el.dataset.field;
                sec[field] = field === 'qty' ? Math.max(1, parseInt(el.value, 10) || 1) : el.value;
                updateCalculatorOutput();
            });
            el.addEventListener('change', () => {
                const field = el.dataset.field;
                sec[field] = field === 'qty' ? Math.max(1, parseInt(el.value, 10) || 1) : el.value;
                updateCalculatorOutput();
            });
        });

        container.appendChild(card);
    });
}

function computeCalculatedLoads() {
    let rawVol = 0;
    state.calcSections.forEach(sec => {
        const l = toMeters(sec.l, sec.lu);
        const w = toMeters(sec.w, sec.wu);
        const d = toMeters(sec.d, sec.du);
        const qty = Math.max(1, parseInt(sec.qty, 10) || 1);
        rawVol += l * w * d * qty;
    });

    const purpose = document.getElementById('calc-purpose')?.value || 'concrete';
    const addWastage = document.getElementById('calc-wastage')?.checked ?? true;
    const LOAD_CAPACITY = 2.8; // Conservative compacted/settled volume per ~3.0 cu.m. dump truck

    if (rawVol <= 0) {
        return { rawVol: 0, adjustedVol: 0, loads: {} };
    }

    if (purpose === 'concrete') {
        const factor = addWastage ? 1.05 : 1.0;
        const concreteVol = rawVol * factor;
        const sandVol = concreteVol * 0.45;
        const gravelVol = concreteVol * 0.90;
        return {
            rawVol,
            adjustedVol: concreteVol,
            loads: {
                'washed-sand': Math.max(1, Math.ceil(sandVol / LOAD_CAPACITY)),
                'gravel': Math.max(1, Math.ceil(gravelVol / LOAD_CAPACITY))
            },
            note: `1:2:4 mix (~${sandVol.toFixed(2)} m³ sand, ~${gravelVol.toFixed(2)} m³ gravel)`
        };
    }

    if (purpose === 'filling') {
        const fillVol = rawVol * 1.25;
        return {
            rawVol,
            adjustedVol: fillVol,
            loads: {
                'escombro': Math.max(1, Math.ceil(fillVol / LOAD_CAPACITY))
            },
            note: 'Includes +25% compaction allowance for lot filling'
        };
    }

    if (purpose === 'gravel') {
        const gravelVol = rawVol * 1.10;
        return {
            rawVol,
            adjustedVol: gravelVol,
            loads: {
                'gravel': Math.max(1, Math.ceil(gravelVol / LOAD_CAPACITY))
            },
            note: 'Includes +10% grading & leveling allowance'
        };
    }

    const sandVol = rawVol * 1.10;
    return {
        rawVol,
        adjustedVol: sandVol,
        loads: {
            'washed-sand': Math.max(1, Math.ceil(sandVol / LOAD_CAPACITY))
        },
        note: 'Includes +10% bedding & leveling allowance'
    };
}

function updateCalculatorOutput() {
    const box = document.getElementById('calc-breakdown');
    if (!box) return;

    const result = computeCalculatedLoads();
    if (result.rawVol <= 0) {
        box.innerHTML = 'Enter dimensions above to estimate loads.';
        return;
    }

    const matNames = {
        'washed-sand': 'Washed Sand',
        'gravel': 'Crushed Gravel (3/4")',
        'escombro': 'Escombro (Filling)'
    };

    const rowsHtml = Object.entries(result.loads).map(([id, count]) => `
        <div class="calc-load-row">
            <span>${matNames[id] || id}</span>
            <strong>${count} ${count === 1 ? 'load' : 'loads'}</strong>
        </div>
    `).join('');

    box.innerHTML = `
        <span class="calc-kicker">Estimated Volume</span>
        <span class="calc-volume">${result.adjustedVol.toFixed(2)} cu.m.</span>
        ${rowsHtml}
        <span class="calc-ref">${result.note}</span>
    `;
}

function applyCalculatorLoads() {
    const result = computeCalculatedLoads();
    if (result.rawVol <= 0) {
        showToast('Enter project dimensions first to calculate loads.', 'error');
        return;
    }

    let skippedOutOfStock = [];
    Object.entries(result.loads).forEach(([id, count]) => {
        const mat = state.rates.materials.find(m => m.id === id);
        if (mat && mat.inStock === false) {
            skippedOutOfStock.push(mat.name);
        } else {
            state.quantities[id] = count;
        }
    });

    renderMaterials();
    recalculateAll();

    if (skippedOutOfStock.length) {
        showToast(`Applied available loads. ${skippedOutOfStock.join(', ')} is currently out of stock.`, 'error');
    } else {
        showToast('Recommended loads applied to your material order!', 'success');
    }
}

// =========================================
// STEPPERS & ADD-ONS (TABS 2 & 3)
// =========================================
function initSteppersAndInputs() {
    bindStepper('hauling-minus', 'hauling-plus', 'hauling-qty', 1, 20, recalculateAll);
    bindStepper('rental-minus', 'rental-plus', 'rental-qty', 1, 14, recalculateAll);
    bindStepper('rental-haul-minus', 'rental-haul-plus', 'rental-haul-qty', 1, 20, recalculateAll);

    const haulingBackhoe = document.getElementById('hauling-backhoe');
    if (haulingBackhoe) haulingBackhoe.addEventListener('change', recalculateAll);

    const rentalHauling = document.getElementById('rental-hauling');
    const rentalHaulOpts = document.getElementById('rental-hauling-options');
    if (rentalHauling) {
        rentalHauling.addEventListener('change', () => {
            if (rentalHaulOpts) {
                rentalHaulOpts.style.display = rentalHauling.checked ? 'flex' : 'none';
            }
            recalculateAll();
        });
    }
}

function bindStepper(minusId, plusId, inputId, min, max, onChange) {
    const minus = document.getElementById(minusId);
    const plus = document.getElementById(plusId);
    const input = document.getElementById(inputId);
    if (!minus || !plus || !input) return;

    minus.addEventListener('click', () => {
        const cur = parseInt(input.value, 10) || min;
        input.value = Math.max(min, cur - 1);
        onChange();
    });

    plus.addEventListener('click', () => {
        const cur = parseInt(input.value, 10) || min;
        input.value = Math.min(max, cur + 1);
        onChange();
    });
}

// =========================================
// PHOTO UPLOAD (TAB 2)
// =========================================
function initPhotoUpload() {
    const input = document.getElementById('hauling-photos');
    const preview = document.getElementById('photo-preview');
    if (!input || !preview) return;

    input.addEventListener('change', () => {
        const files = Array.from(input.files || []).slice(0, 3);
        if ((input.files || []).length > 3) {
            showToast('Maximum 3 photos allowed. Keeping first 3.', 'error');
        }
        state.selectedPhotos = files;
        preview.innerHTML = '';

        files.forEach(file => {
            const reader = new FileReader();
            reader.onload = (ev) => {
                const img = document.createElement('img');
                img.src = ev.target.result;
                img.alt = 'Waste pile preview';
                preview.appendChild(img);
            };
            reader.readAsDataURL(file);
        });
    });
}

// =========================================
// LIVE PRICE BREAKDOWN & MOBILE BAR
// =========================================
function getSupplySummary() {
    let totalLoads = 0;
    let matCost = 0;
    const lineItems = [];

    state.rates.materials.forEach(mat => {
        const qty = mat.inStock === false ? 0 : (state.quantities[mat.id] || 0);
        if (qty > 0) {
            const sub = qty * Number(mat.price || 0);
            totalLoads += qty;
            matCost += sub;
            lineItems.push({
                label: `${mat.name} (${qty} ${qty === 1 ? 'load' : 'loads'})`,
                amount: sub
            });
        }
    });

    const brgyName = document.getElementById('supply-brgy')?.value || '';
    const brgy = findBarangay(brgyName);
    const feeInfo = getBarangayFee(brgy, 'deliveryFee');
    const delTotal = feeInfo.isSelected && !feeInfo.isCustom ? feeInfo.amount * totalLoads : 0;
    const grandTotal = matCost + delTotal;

    return {
        totalLoads,
        matCost,
        brgyName,
        feeInfo,
        delTotal,
        grandTotal,
        lineItems
    };
}

function getHaulingSummary() {
    const wasteType = document.getElementById('hauling-type')?.value || 'Construction Debris';
    const loads = Math.max(1, parseInt(document.getElementById('hauling-qty')?.value, 10) || 1);
    const includeBackhoe = document.getElementById('hauling-backhoe')?.checked || false;
    const brgyName = document.getElementById('hauling-brgy')?.value || '';
    const brgy = findBarangay(brgyName);

    const haulingFee = loads * Number(state.rates.haulingBase || 2500);
    const backhoeFee = includeBackhoe ? Number(state.rates.backhoeAddon || 2500) : 0;
    const feeInfo = getBarangayFee(brgy, 'haulingSurcharge');
    const locTotal = feeInfo.isSelected && !feeInfo.isCustom ? feeInfo.amount * loads : 0;
    const grandTotal = haulingFee + backhoeFee + locTotal;

    return {
        wasteType,
        loads,
        includeBackhoe,
        brgyName,
        haulingFee,
        backhoeFee,
        feeInfo,
        locTotal,
        grandTotal
    };
}

function getRentalSummary() {
    const jobType = document.getElementById('rental-job')?.value || 'Foundation';
    const days = Math.max(1, parseInt(document.getElementById('rental-qty')?.value, 10) || 1);
    const addHauling = document.getElementById('rental-hauling')?.checked || false;
    const haulLoads = addHauling ? Math.max(1, parseInt(document.getElementById('rental-haul-qty')?.value, 10) || 1) : 0;
    const brgyName = document.getElementById('rental-brgy')?.value || '';
    const brgy = findBarangay(brgyName);

    const baseCost = days * Number(state.rates.backhoeDaily || 4500);
    const haulCost = addHauling ? haulLoads * Number(state.rates.haulingAddon || 2200) : 0;
    const feeInfo = getBarangayFee(brgy, 'mobilizationFee');
    const mobCost = feeInfo.isSelected && !feeInfo.isCustom ? feeInfo.amount : 0;
    const grandTotal = baseCost + haulCost + mobCost;

    return {
        jobType,
        days,
        addHauling,
        haulLoads,
        brgyName,
        baseCost,
        haulCost,
        feeInfo,
        mobCost,
        grandTotal
    };
}

function recalculateAll() {
    // 1. Supply Tab
    const sup = getSupplySummary();
    const volEst = document.getElementById('supply-vol-estimate');
    if (volEst) {
        if (sup.totalLoads === 0) {
            volEst.textContent = '1 Load (~2.8 – 3.0 cu.m.)';
        } else {
            const minVol = (sup.totalLoads * 2.8).toFixed(1);
            const maxVol = (sup.totalLoads * 3.0).toFixed(1);
            volEst.textContent = `${sup.totalLoads} ${sup.totalLoads === 1 ? 'Load' : 'Loads'} (~${minVol} – ${maxVol} cu.m.)`;
        }
    }

    const supMatEl = document.getElementById('supply-mat-cost');
    const supDelEl = document.getElementById('supply-del-fee');
    const supTotEl = document.getElementById('supply-total');
    const supBtn = document.getElementById('supply-checkout-btn');

    if (supMatEl) supMatEl.textContent = formatPeso(sup.matCost);
    if (supDelEl) {
        if (!sup.feeInfo.isSelected) {
            supDelEl.textContent = 'Select barangay';
            supDelEl.className = 'fee-placeholder';
        } else if (sup.feeInfo.isCustom) {
            supDelEl.textContent = 'Custom quote';
            supDelEl.className = 'fee-placeholder';
        } else {
            supDelEl.textContent = sup.totalLoads > 0
                ? `${formatPeso(sup.delTotal)} (${formatPeso(sup.feeInfo.amount)} × ${sup.totalLoads})`
                : `${formatPeso(sup.feeInfo.amount)} / load`;
            supDelEl.className = '';
        }
    }
    if (supTotEl) {
        supTotEl.textContent = sup.feeInfo.isCustom
            ? `${formatPeso(sup.grandTotal)} + Delivery`
            : formatPeso(sup.grandTotal);
    }
    if (supBtn) {
        const ready = sup.totalLoads > 0 && Boolean(sup.brgyName);
        supBtn.classList.toggle('is-muted', !ready);
    }

    // 2. Hauling Tab
    const haul = getHaulingSummary();
    const haulFeeEl = document.getElementById('hauling-fee');
    const haulBhRow = document.getElementById('hauling-backhoe-row');
    const haulBhFee = document.getElementById('hauling-backhoe-fee');
    const haulLocEl = document.getElementById('hauling-loc-fee');
    const haulTotEl = document.getElementById('hauling-total');

    if (haulFeeEl) haulFeeEl.textContent = formatPeso(haul.haulingFee);
    if (haulBhRow) haulBhRow.style.display = haul.includeBackhoe ? 'flex' : 'none';
    if (haulBhFee) haulBhFee.textContent = formatPeso(haul.backhoeFee);
    if (haulLocEl) {
        if (!haul.feeInfo.isSelected) {
            haulLocEl.textContent = 'Select barangay';
            haulLocEl.className = 'fee-placeholder';
        } else if (haul.feeInfo.isCustom) {
            haulLocEl.textContent = 'Custom quote';
            haulLocEl.className = 'fee-placeholder';
        } else {
            haulLocEl.textContent = `${formatPeso(haul.locTotal)} (${formatPeso(haul.feeInfo.amount)} × ${haul.loads})`;
            haulLocEl.className = '';
        }
    }
    if (haulTotEl) {
        haulTotEl.textContent = haul.feeInfo.isCustom
            ? `${formatPeso(haul.grandTotal)} + Surcharge`
            : formatPeso(haul.grandTotal);
    }

    // 3. Rental Tab
    const rent = getRentalSummary();
    const rentBaseEl = document.getElementById('rental-base');
    const rentMobEl = document.getElementById('rental-mob');
    const rentHaulRow = document.getElementById('rental-haul-row');
    const rentHaulFee = document.getElementById('rental-haul-fee');
    const rentTotEl = document.getElementById('rental-total');

    if (rentBaseEl) rentBaseEl.textContent = formatPeso(rent.baseCost);
    if (rentMobEl) {
        if (!rent.feeInfo.isSelected) {
            rentMobEl.textContent = 'Select barangay';
            rentMobEl.className = 'fee-placeholder';
        } else if (rent.feeInfo.isCustom) {
            rentMobEl.textContent = 'Custom quote';
            rentMobEl.className = 'fee-placeholder';
        } else {
            rentMobEl.textContent = formatPeso(rent.mobCost);
            rentMobEl.className = '';
        }
    }
    if (rentHaulRow) rentHaulRow.style.display = rent.addHauling ? 'flex' : 'none';
    if (rentHaulFee) rentHaulFee.textContent = formatPeso(rent.haulCost);
    if (rentTotEl) {
        rentTotEl.textContent = rent.feeInfo.isCustom
            ? `${formatPeso(rent.grandTotal)} + Mobilization`
            : formatPeso(rent.grandTotal);
    }

    updateMobileBar();
}

function updateMobileBar() {
    const totalEl = document.getElementById('mobile-bar-total');
    const metaEl = document.getElementById('mobile-bar-meta');
    const btnEl = document.getElementById('mobile-checkout-btn');
    if (!totalEl || !metaEl || !btnEl) return;

    if (state.activeTab === 'tab-supply') {
        const sup = getSupplySummary();
        totalEl.textContent = sup.feeInfo.isCustom && sup.totalLoads > 0
            ? `${formatPeso(sup.grandTotal)}+`
            : formatPeso(sup.grandTotal);
        metaEl.textContent = sup.totalLoads === 0
            ? 'Select material loads'
            : `${sup.totalLoads} ${sup.totalLoads === 1 ? 'load' : 'loads'}${sup.brgyName ? ' • ' + sup.brgyName : ''}`;
        const ready = sup.totalLoads > 0 && Boolean(sup.brgyName);
        btnEl.classList.toggle('is-muted', !ready);
        btnEl.onclick = () => window.prepareCheckout('supply');
    } else if (state.activeTab === 'tab-hauling') {
        const haul = getHaulingSummary();
        totalEl.textContent = haul.feeInfo.isCustom ? `${formatPeso(haul.grandTotal)}+` : formatPeso(haul.grandTotal);
        metaEl.textContent = `${haul.loads} ${haul.loads === 1 ? 'load' : 'loads'} hauling${haul.brgyName ? ' • ' + haul.brgyName : ''}`;
        btnEl.classList.toggle('is-muted', !haul.brgyName);
        btnEl.onclick = () => window.prepareCheckout('hauling');
    } else {
        const rent = getRentalSummary();
        totalEl.textContent = rent.feeInfo.isCustom ? `${formatPeso(rent.grandTotal)}+` : formatPeso(rent.grandTotal);
        metaEl.textContent = `PC30 • ${rent.days} ${rent.days === 1 ? 'day' : 'days'}${rent.brgyName ? ' • ' + rent.brgyName : ''}`;
        btnEl.classList.toggle('is-muted', !rent.brgyName);
        btnEl.onclick = () => window.prepareCheckout('rental');
    }
}

// =========================================
// INTERACTIVE DAVAO MAP PICKER
// =========================================
function initMap() {
    const mapEl = document.getElementById('davao-map');
    if (!mapEl || typeof L === 'undefined') return;

    const davaoCenter = [7.1907, 125.4553];
    mapInstance = L.map('davao-map').setView(davaoCenter, 12);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19
    }).addTo(mapInstance);

    mapMarker = L.marker(davaoCenter, { draggable: true }).addTo(mapInstance);

    mapInstance.on('click', (e) => {
        setPinnedLocation(e.latlng.lat, e.latlng.lng, 'Pinned on map');
    });

    mapMarker.on('dragend', () => {
        const pos = mapMarker.getLatLng();
        setPinnedLocation(pos.lat, pos.lng, 'Adjusted pin location');
    });

    // GPS Button
    const gpsBtn = document.getElementById('btn-use-gps');
    if (gpsBtn) {
        gpsBtn.addEventListener('click', () => {
            if (!navigator.geolocation) {
                showToast('GPS is not supported by your browser.', 'error');
                return;
            }
            gpsBtn.disabled = true;
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    gpsBtn.disabled = false;
                    setPinnedLocation(pos.coords.latitude, pos.coords.longitude, 'Current GPS location', 16);
                    showToast('Site location pinned via GPS!', 'success');
                },
                () => {
                    gpsBtn.disabled = false;
                    showToast('Unable to get GPS fix. You can search or tap the map instead.', 'error');
                },
                { enableHighAccuracy: true, timeout: 10000 }
            );
        });
    }

    // Search Input
    const searchInput = document.getElementById('map-search-input');
    const resultsList = document.getElementById('map-search-results');
    let searchTimer = null;

    if (searchInput && resultsList) {
        searchInput.addEventListener('input', () => {
            clearTimeout(searchTimer);
            const q = searchInput.value.trim();
            if (q.length < 3) {
                resultsList.style.display = 'none';
                return;
            }
            searchTimer = setTimeout(() => searchDavaoLocation(q, resultsList, searchInput), 380);
        });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('.map-search-wrap')) {
                resultsList.style.display = 'none';
            }
        });
    }
}

async function searchDavaoLocation(queryText, resultsList, searchInput) {
    try {
        const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(queryText + ', Davao City, Philippines')}&limit=5`;
        const res = await fetch(url);
        const places = await res.json();

        resultsList.innerHTML = '';
        if (!Array.isArray(places) || places.length === 0) {
            resultsList.style.display = 'none';
            return;
        }

        places.forEach(place => {
            const li = document.createElement('li');
            li.textContent = place.display_name;
            li.addEventListener('click', () => {
                const lat = parseFloat(place.lat);
                const lng = parseFloat(place.lon);
                searchInput.value = place.display_name.split(',')[0];
                resultsList.style.display = 'none';
                setPinnedLocation(lat, lng, place.display_name, 16);
                matchBarangayFromText(place.display_name);
            });
            resultsList.appendChild(li);
        });

        resultsList.style.display = 'block';
    } catch (err) {
        resultsList.style.display = 'none';
    }
}

function setPinnedLocation(lat, lng, labelText, zoomLevel) {
    state.pinnedCoords = { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
    state.pinnedLabel = labelText;

    if (mapMarker) mapMarker.setLatLng([lat, lng]);
    if (mapInstance) {
        if (zoomLevel) {
            mapInstance.setView([lat, lng], zoomLevel);
        } else {
            mapInstance.panTo([lat, lng]);
        }
    }

    const labelEl = document.getElementById('map-pinned-label');
    if (labelEl) {
        labelEl.textContent = `Pinned: ${state.pinnedCoords.lat}, ${state.pinnedCoords.lng} (${labelText})`;
    }

    matchNearestBarangay(lat, lng);
}

function matchBarangayFromText(text) {
    if (!text) return;
    const lower = text.toLowerCase();
    const match = getAllBarangays().find(b => !b.customQuote && lower.includes(b.name.toLowerCase()));
    if (match) {
        document.querySelectorAll('.brgy-select').forEach(sel => {
            sel.value = match.name;
        });
        recalculateAll();
    }
}

function matchNearestBarangay(lat, lng) {
    const withCoords = getAllBarangays().filter(b => typeof b.lat === 'number' && typeof b.lng === 'number');
    if (!withCoords.length) return;

    let best = null;
    let bestDist = Infinity;
    withCoords.forEach(b => {
        const d = Math.hypot(b.lat - lat, b.lng - lng);
        if (d < bestDist) {
            bestDist = d;
            best = b;
        }
    });

    if (best && bestDist < 0.06) {
        document.querySelectorAll('.brgy-select').forEach(sel => {
            if (!sel.value) sel.value = best.name;
        });
        recalculateAll();
    }
}

// =========================================
// CHECKOUT PREPARATION & SUBMISSION
// =========================================
window.prepareCheckout = function (serviceType) {
    if (serviceType === 'supply') {
        const sup = getSupplySummary();
        const date = document.getElementById('supply-date')?.value || '';
        if (sup.totalLoads <= 0) {
            showToast('Please select at least 1 load of material first.', 'error');
            return;
        }
        if (!sup.brgyName) {
            showToast('Please select your Delivery Barangay.', 'error');
            document.getElementById('supply-brgy')?.focus();
            return;
        }
        if (!date) {
            showToast('Please choose your Preferred Delivery Date.', 'error');
            document.getElementById('supply-date')?.focus();
            return;
        }

        const totalDisplay = sup.feeInfo.isCustom
            ? `${formatPeso(sup.grandTotal)} + Custom Delivery`
            : formatPeso(sup.grandTotal);

        state.pendingCheckout = {
            serviceType: 'Supply',
            barangay: sup.brgyName,
            preferredDate: date,
            totalLoads: sup.totalLoads,
            materialSummary: sup.lineItems.map(i => i.label).join(', '),
            items: [
                ...sup.lineItems,
                {
                    label: sup.feeInfo.isCustom
                        ? `Delivery Fee (${sup.brgyName})`
                        : `Delivery Fee (${formatPeso(sup.feeInfo.amount)} × ${sup.totalLoads} loads)`,
                    amount: sup.feeInfo.isCustom ? 'Custom quote' : sup.delTotal
                }
            ],
            baseAmount: sup.matCost,
            deliveryFee: sup.delTotal,
            isCustomDelivery: sup.feeInfo.isCustom,
            totalEstimate: totalDisplay,
            numericTotal: sup.grandTotal
        };
    } else if (serviceType === 'hauling') {
        const haul = getHaulingSummary();
        const date = document.getElementById('hauling-date')?.value || '';
        if (!haul.brgyName) {
            showToast('Please select your Pickup Barangay.', 'error');
            document.getElementById('hauling-brgy')?.focus();
            return;
        }
        if (!date) {
            showToast('Please choose your Preferred Pickup Date.', 'error');
            document.getElementById('hauling-date')?.focus();
            return;
        }

        const items = [
            {
                label: `${haul.wasteType} Hauling (${haul.loads} ${haul.loads === 1 ? 'load' : 'loads'})`,
                amount: haul.haulingFee
            }
        ];
        if (haul.includeBackhoe) {
            items.push({
                label: 'Komatsu PC30 Backhoe Loading Add-on',
                amount: haul.backhoeFee
            });
        }
        items.push({
            label: haul.feeInfo.isCustom
                ? `Location Surcharge (${haul.brgyName})`
                : `Location Surcharge (${formatPeso(haul.feeInfo.amount)} × ${haul.loads})`,
            amount: haul.feeInfo.isCustom ? 'Custom quote' : haul.locTotal
        });

        const totalDisplay = haul.feeInfo.isCustom
            ? `${formatPeso(haul.grandTotal)} + Custom Surcharge`
            : formatPeso(haul.grandTotal);

        state.pendingCheckout = {
            serviceType: 'Hauling',
            barangay: haul.brgyName,
            preferredDate: date,
            totalLoads: haul.loads,
            wasteType: haul.wasteType,
            includeBackhoe: haul.includeBackhoe,
            items,
            baseAmount: haul.haulingFee + haul.backhoeFee,
            deliveryFee: haul.locTotal,
            isCustomDelivery: haul.feeInfo.isCustom,
            totalEstimate: totalDisplay,
            numericTotal: haul.grandTotal
        };
    } else if (serviceType === 'rental') {
        const rent = getRentalSummary();
        const date = document.getElementById('rental-date')?.value || '';
        if (!rent.brgyName) {
            showToast('Please select your Mobilization Barangay.', 'error');
            document.getElementById('rental-brgy')?.focus();
            return;
        }
        if (!date) {
            showToast('Please choose your Equipment Start Date.', 'error');
            document.getElementById('rental-date')?.focus();
            return;
        }

        const items = [
            {
                label: `Komatsu PC30 (${rent.jobType} • ${rent.days} ${rent.days === 1 ? 'day' : 'days'})`,
                amount: rent.baseCost
            },
            {
                label: rent.feeInfo.isCustom
                    ? `Equipment Mobilization (${rent.brgyName})`
                    : `Equipment Mobilization (${rent.brgyName})`,
                amount: rent.feeInfo.isCustom ? 'Custom quote' : rent.mobCost
            }
        ];
        if (rent.addHauling) {
            items.push({
                label: `Dump Truck Hauling (${rent.haulLoads} ${rent.haulLoads === 1 ? 'load' : 'loads'})`,
                amount: rent.haulCost
            });
        }

        const totalDisplay = rent.feeInfo.isCustom
            ? `${formatPeso(rent.grandTotal)} + Custom Mobilization`
            : formatPeso(rent.grandTotal);

        state.pendingCheckout = {
            serviceType: 'Rental',
            barangay: rent.brgyName,
            preferredDate: date,
            totalLoads: rent.days,
            jobType: rent.jobType,
            addHauling: rent.addHauling,
            haulLoads: rent.haulLoads,
            items,
            baseAmount: rent.baseCost + rent.haulCost,
            deliveryFee: rent.mobCost,
            isCustomDelivery: rent.feeInfo.isCustom,
            totalEstimate: totalDisplay,
            numericTotal: rent.grandTotal
        };
    }

    const brgyPreview = document.getElementById('checkout-schedule-brgy');
    const datePreview = document.getElementById('checkout-schedule-date');
    if (brgyPreview) brgyPreview.textContent = state.pendingCheckout.barangay;
    if (datePreview) datePreview.textContent = formatReadableDate(state.pendingCheckout.preferredDate);

    const modal = document.getElementById('checkout-modal');
    if (modal) modal.style.display = 'flex';
};

function initCheckoutForm() {
    const form = document.getElementById('checkout-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!state.pendingCheckout) return;

        const name = document.getElementById('cust-name')?.value.trim() || '';
        const phone = document.getElementById('cust-phone')?.value.trim() || '';
        const address = document.getElementById('cust-address')?.value.trim() || '';
        const notes = document.getElementById('cust-notes')?.value.trim() || '';
        const paymentMethod = document.querySelector('input[name="payment-method"]:checked')?.value || 'GCash';

        const cleanPhone = phone.replace(/[\s\-()]/g, '');
        if (!/^(\+639|09)\d{9}$/.test(cleanPhone)) {
            showToast('Enter a valid PH mobile number (e.g. 0917 123 4567).', 'error');
            document.getElementById('cust-phone')?.focus();
            return;
        }

        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Generating Ticket...';
        }

        try {
            const ticketId = 'GBC-' + Math.floor(100000 + Math.random() * 900000);
            let photoUrls = [];

            if (state.pendingCheckout.serviceType === 'Hauling' && state.selectedPhotos.length > 0) {
                for (let i = 0; i < state.selectedPhotos.length; i++) {
                    const file = state.selectedPhotos[i];
                    const photoRef = ref(storage, `hauling_photos/${ticketId}_${i + 1}_${file.name}`);
                    const snap = await uploadBytes(photoRef, file);
                    const url = await getDownloadURL(snap.ref);
                    photoUrls.push(url);
                }
            }

            const orderPayload = {
                ...state.pendingCheckout,
                ticketId,
                customerName: name,
                customerPhone: phone,
                address,
                notes,
                paymentMethod,
                paymentRef: '',
                pinnedCoords: state.pinnedCoords || null,
                photoUrls,
                status: 'pending',
                createdAt: serverTimestamp()
            };

            const docRef = await addDoc(collection(db, 'orders'), orderPayload);

            state.lastTicket = {
                docId: docRef.id,
                ...orderPayload
            };

            window.closeModal('checkout-modal');
            renderReceiptModal(state.lastTicket);
        } catch (err) {
            console.error('Order creation failed:', err);
            showToast('Could not submit booking. Please check your connection and try again.', 'error');
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Generate Order Ticket';
            }
        }
    });
}

// =========================================
// RECEIPT MODAL, GCASH VS COD & QUOTE PNG
// =========================================
function renderReceiptModal(ticket) {
    const ticketEl = document.getElementById('receipt-ticket');
    const summaryEl = document.getElementById('receipt-summary');
    const qrBox = document.getElementById('qr-payment-box');
    const refInput = document.getElementById('payment-ref-input');
    const refStatus = document.getElementById('payment-ref-status');

    if (ticketEl) ticketEl.textContent = ticket.ticketId;
    if (refInput) refInput.value = '';
    if (refStatus) refStatus.textContent = '';

    const paymentLabel = ticket.paymentMethod === 'COD'
        ? 'Cash on Delivery (COD)'
        : 'GCash / Bank Transfer';

    if (qrBox) {
        qrBox.style.display = ticket.paymentMethod === 'COD' ? 'none' : 'block';
    }

    if (summaryEl) {
        const itemsHtml = (ticket.items || []).map(item => `
            <div class="ticket-item-row">
                <span>${item.label}</span>
                <strong>${typeof item.amount === 'number' ? formatPeso(item.amount) : item.amount}</strong>
            </div>
        `).join('');

        summaryEl.innerHTML = `
            <div class="ticket-grid">
                <div>
                    <small>Customer</small>
                    <strong>${ticket.customerName}</strong>
                </div>
                <div>
                    <small>Mobile</small>
                    <strong>${ticket.customerPhone}</strong>
                </div>
                <div>
                    <small>Service</small>
                    <strong>${ticket.serviceType}</strong>
                </div>
                <div>
                    <small>Preferred Date</small>
                    <strong>${formatReadableDate(ticket.preferredDate)}</strong>
                </div>
                <div>
                    <small>Barangay</small>
                    <strong>${ticket.barangay}</strong>
                </div>
                <div>
                    <small>Payment Method</small>
                    <strong>${paymentLabel}</strong>
                </div>
                <div class="ticket-span-2">
                    <small>Site Address</small>
                    <strong>${ticket.address}</strong>
                </div>
            </div>
            <div class="ticket-items">${itemsHtml}</div>
            <div class="ticket-total-row">
                <span>Total Estimate</span>
                <span>${ticket.totalEstimate}</span>
            </div>
        `;
    }

    const modal = document.getElementById('receipt-modal');
    if (modal) modal.style.display = 'flex';
}

function initReceiptActions() {
    const saveRefBtn = document.getElementById('btn-save-ref');
    if (saveRefBtn) {
        saveRefBtn.addEventListener('click', async () => {
            const refVal = document.getElementById('payment-ref-input')?.value.trim() || '';
            const statusEl = document.getElementById('payment-ref-status');
            if (!refVal) {
                showToast('Please enter your GCash or bank reference number first.', 'error');
                return;
            }
            if (!state.lastTicket?.docId) return;

            saveRefBtn.disabled = true;
            try {
                await updateDoc(doc(db, 'orders', state.lastTicket.docId), {
                    paymentRef: refVal
                });
                state.lastTicket.paymentRef = refVal;
                if (statusEl) {
                    statusEl.style.color = '#047857';
                    statusEl.textContent = `Saved Ref #: ${refVal}`;
                }
                showToast('Payment reference attached to your ticket!', 'success');
            } catch (err) {
                showToast('Could not save reference right now.', 'error');
            } finally {
                saveRefBtn.disabled = false;
            }
        });
    }

    const downloadBtn = document.getElementById('btn-download-quote');
    if (downloadBtn) {
        downloadBtn.addEventListener('click', () => {
            if (state.lastTicket) downloadQuotePng(state.lastTicket);
        });
    }

    const waBtn = document.getElementById('btn-whatsapp');
    if (waBtn) {
        waBtn.addEventListener('click', () => {
            if (!state.lastTicket) return;
            const msg = buildShareMessage(state.lastTicket);
            window.open(`https://wa.me/639174347647?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
        });
    }

    const msgBtn = document.getElementById('btn-messenger');
    if (msgBtn) {
        msgBtn.addEventListener('click', async () => {
            if (!state.lastTicket) return;
            const msg = buildShareMessage(state.lastTicket);
            try {
                await navigator.clipboard.writeText(msg);
                showToast('Ticket copied! Paste it in Messenger to confirm.', 'success');
            } catch (_) {
                showToast('Opening Messenger...', 'default');
            }
            window.open('https://m.me/gbcsandandgravelsupply', '_blank', 'noopener');
        });
    }
}

function buildShareMessage(t) {
    const lines = [
        `GBC DAVAO DISPATCH TICKET: ${t.ticketId}`,
        `Service: ${t.serviceType}`,
        `Name: ${t.customerName} (${t.customerPhone})`,
        `Date: ${formatReadableDate(t.preferredDate)}`,
        `Location: ${t.barangay} - ${t.address}`,
        ...(t.pinnedCoords ? [`Map Pin: https://maps.google.com/?q=${t.pinnedCoords.lat},${t.pinnedCoords.lng}`] : []),
        '---',
        ...(t.items || []).map(i => `• ${i.label}: ${typeof i.amount === 'number' ? formatPeso(i.amount) : i.amount}`),
        `Total Estimate: ${t.totalEstimate}`,
        `Payment: ${t.paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : 'GCash / Bank Transfer'}${t.paymentRef ? ` (Ref: ${t.paymentRef})` : ''}`,
        ...(t.notes ? [`Notes: ${t.notes}`] : [])
    ];
    return lines.join('\n');
}

function downloadQuotePng(t) {
    const canvas = document.createElement('canvas');
    const width = 760;
    const itemCount = (t.items || []).length;
    const height = 560 + itemCount * 36;
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);

    // Top Obsidian Header
    ctx.fillStyle = '#0E1116';
    ctx.fillRect(0, 0, width, 128);

    ctx.fillStyle = '#F59E0B';
    ctx.font = 'bold 14px Inter, sans-serif';
    ctx.fillText('OFFICIAL DISPATCH ESTIMATE & TICKET', 40, 42);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '800 30px Plus Jakarta Sans, Inter, sans-serif';
    ctx.fillText('GBC DAVAO SUPPLY & HAULING', 40, 80);

    ctx.fillStyle = '#CBD5E1';
    ctx.font = '500 14px Inter, sans-serif';
    ctx.fillText('Purok 8, Waan, Davao City  •  0917 434 7647 / 0993 967 6948', 40, 106);

    // Ticket Pill
    ctx.fillStyle = '#FFFBEB';
    ctx.fillRect(40, 150, width - 80, 52);
    ctx.strokeStyle = '#FDE68A';
    ctx.lineWidth = 2;
    ctx.strokeRect(40, 150, width - 80, 52);

    ctx.fillStyle = '#0E1116';
    ctx.font = 'bold 18px Inter, sans-serif';
    ctx.fillText(`Ticket ID: ${t.ticketId}`, 58, 182);

    ctx.fillStyle = '#047857';
    ctx.textAlign = 'right';
    ctx.fillText(`${t.serviceType.toUpperCase()} • ${formatReadableDate(t.preferredDate)}`, width - 58, 182);
    ctx.textAlign = 'left';

    // Customer Info
    let y = 242;
    const metaRows = [
        ['Customer:', `${t.customerName} (${t.customerPhone})`],
        ['Barangay:', t.barangay],
        ['Site Address:', t.address],
        ['Payment:', `${t.paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : 'GCash / Bank Transfer'}${t.paymentRef ? ' • Ref: ' + t.paymentRef : ''}`]
    ];

    metaRows.forEach(([label, val]) => {
        ctx.fillStyle = '#64748B';
        ctx.font = '600 14px Inter, sans-serif';
        ctx.fillText(label, 40, y);

        ctx.fillStyle = '#0E1116';
        ctx.font = '700 15px Inter, sans-serif';
        ctx.fillText(String(val).slice(0, 58), 165, y);
        y += 32;
    });

    // Divider
    y += 10;
    ctx.strokeStyle = '#CBD5E1';
    ctx.beginPath();
    ctx.moveTo(40, y);
    ctx.lineTo(width - 40, y);
    ctx.stroke();
    y += 34;

    // Line Items
    (t.items || []).forEach(item => {
        ctx.fillStyle = '#334155';
        ctx.font = '500 15px Inter, sans-serif';
        ctx.fillText(item.label, 40, y);

        ctx.fillStyle = '#0E1116';
        ctx.font = '700 15px Inter, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(typeof item.amount === 'number' ? formatPeso(item.amount) : String(item.amount), width - 40, y);
        ctx.textAlign = 'left';
        y += 34;
    });

    // Total Bar
    y += 10;
    ctx.fillStyle = '#ECFDF5';
    ctx.fillRect(40, y, width - 80, 62);
    ctx.strokeStyle = '#A7F3D0';
    ctx.strokeRect(40, y, width - 80, 62);

    ctx.fillStyle = '#0E1116';
    ctx.font = '800 18px Inter, sans-serif';
    ctx.fillText('TOTAL ESTIMATE', 60, y + 38);

    ctx.fillStyle = '#047857';
    ctx.font = '800 22px Plus Jakarta Sans, Inter, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(t.totalEstimate, width - 60, y + 39);
    ctx.textAlign = 'left';

    const link = document.createElement('a');
    link.download = `${t.ticketId}-GBC-Quote.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    showToast('Official Quote PNG downloaded!', 'success');
}