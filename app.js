import {
    DEMO_MODE,
    DbService,
    SHIFT_LABELS,
    getManilaNow,
    getBarangayTier,
    isShiftClosed,
    isFarBarangay,
    getFreeTrucks,
    planTruckAllocation,
    planMultiDayTruckAllocation
} from './firebase-config.js';
import { DefaultData, getAppData } from './davao-data.js';

const state = {
    activeTab: 'tab-supply',
    barangays: DefaultData.barangays.map(b => ({ ...b })),
    materials: DefaultData.materials.map(m => ({ ...m })),
    rates: { ...DefaultData.rates },
    fleet: { ...DefaultData.fleet },
    quantities: {},
    blockedDates: [],
    availability: {},
    pinnedCoords: null,
    pinnedLabel: '',
    shiftChoice: { supply: 'AM', hauling: 'AM' },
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
let unsubAvailability = null;

// =========================================
// HELPERS & FORMATTING
// =========================================
function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatPeso(amount) {
    return '₱' + Number(amount || 0).toLocaleString('en-PH', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2
    });
}

function getTodayISO() {
    return getManilaNow().date;
}

function addDaysISO(isoDate, daysToAdd) {
    const [y, m, d] = String(isoDate).split('-').map(Number);
    const dt = new Date(y, m - 1, d + daysToAdd);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function formatReadableDate(isoDate) {
    if (!isoDate) return '—';
    const [y, m, d] = String(isoDate).split('-').map(Number);
    if (!y || !m || !d) return isoDate;
    const dateObj = new Date(y, m - 1, d);
    return dateObj.toLocaleDateString('en-PH', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    });
}

function formatFriendlyDayLabel(isoDate) {
    const today = getTodayISO();
    if (isoDate === today) return 'Today';
    if (isoDate === addDaysISO(today, 1)) return 'Tomorrow';
    return formatReadableDate(isoDate);
}
function formatCompactScheduleDate(isoDate) {
    if (!isoDate) return '—';
    const today = getTodayISO();
    const [y, m, d] = String(isoDate).split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    const shortDate = dateObj.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' });

    if (isoDate === today) return `Today · ${shortDate}`;
    if (isoDate === addDaysISO(today, 1)) return `Tomorrow · ${shortDate}`;

    const weekday = dateObj.toLocaleDateString('en-PH', { weekday: 'short' });
    return `${weekday}, ${shortDate}`;
}

function renderScheduleBreakdownCard(note) {
    const isMulti = note.schedule.length > 1;
    const title = isMulti
        ? `Multi-Day Delivery Plan · ${note.totalDays} Days`
        : 'Split-Shift Delivery Plan';
    const subtitle = `${note.totalLoads} ${note.totalLoads === 1 ? 'load' : 'loads'} scheduled across ${isMulti ? `${note.totalDays} days` : 'Morning & Afternoon'}`;

    const itemsHtml = note.schedule.map(slice => {
        const dateLabel = formatCompactScheduleDate(slice.date);
        let shiftText = '';

        if (note.tier === 3) {
            const loads = Number(slice.am || 0);
            shiftText = `${loads} ${loads === 1 ? 'load' : 'loads'} (Full Day)`;
        } else {
            const parts = [];
            if (slice.am > 0) parts.push(`${slice.am} Morning`);
            if (slice.pm > 0) parts.push(`${slice.pm} Afternoon`);
            shiftText = parts.join(' · ');
        }

        return `
            <div class="schedule-day-chip">
                <span class="schedule-day-date">${escapeHtml(dateLabel)}</span>
                <span class="schedule-day-shifts">${escapeHtml(shiftText)}</span>
            </div>
        `;
    }).join('');

    return `
        <div class="schedule-plan-card">
            <div class="schedule-plan-header">
                <span class="schedule-plan-title">${escapeHtml(title)}</span>
                <span class="schedule-plan-sub">${escapeHtml(subtitle)}</span>
            </div>
            <div class="schedule-plan-grid">
                ${itemsHtml}
            </div>
        </div>
    `;
}
function showToast(message, type = 'default') {
    const toast = document.getElementById('app-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = 'app-toast show' + (type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toast.classList.remove('show');
    }, 3600);
}

window.closeModal = function (id) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
};

function getAllBarangays() {
    const list = Array.isArray(state.barangays) ? [...state.barangays] : [];
    const hasCustom = list.some(b => b.customQuote || /custom quote/i.test(b.name || ''));
    if (!hasCustom) {
        list.push({
            name: 'Other / Outer Davao Area (Custom Quote)',
            district: 'Outer / Custom Quote',
            fee: 0,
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
    const raw = Number(brgy[feeKey] ?? brgy.fee ?? brgy.deliveryFee ?? 0);
    const isCustom = Boolean(
        brgy.customQuote ||
        brgy.isCustom ||
        /other|custom quote|outer davao|paquibato|marilog/i.test(brgy.name || '') ||
        raw < 0
    );
    return {
        isSelected: true,
        isCustom,
        amount: isCustom ? 0 : raw
    };
}

function syncMaterialQuantities() {
    const next = {};
    state.materials.forEach(mat => {
        next[mat.id] = mat.inStock === false ? 0 : (state.quantities[mat.id] || 0);
    });
    state.quantities = next;
}

function resolveMaterialId(key) {
    const direct = state.materials.find(m => m.id === key);
    if (direct) return direct.id;

    if (key === 'sand' || key === 'washed-sand') {
        return state.materials.find(m => /sand/i.test(m.id) || /sand/i.test(m.name))?.id || key;
    }
    if (key === 'gravel') {
        return state.materials.find(m => /gravel/i.test(m.id) || /gravel/i.test(m.name))?.id || key;
    }
    if (key === 'escombro') {
        return state.materials.find(m => /escombro|fill/i.test(m.id) || /escombro|fill/i.test(m.name))?.id || key;
    }
    return key;
}

// =========================================
// INITIALIZATION & DATA SYNC
// =========================================
document.addEventListener('DOMContentLoaded', async () => {
    syncMaterialQuantities();
    initTabs();
    populateBarangaySelects();
    initDates();
    initShiftPickers();
    renderMaterials();
    initCalculator();
    initSteppersAndInputs();
    initPhotoUpload();
    initCheckoutForm();
    initReceiptActions();
    initSavedTicketBanner();
    initMap();
    recalculateAll();
    await loadLiveAppData();
});

async function loadLiveAppData() {
    try {
        const [appDataRes, availRes] = await Promise.allSettled([
            getAppData(),
            DbService.getAvailability()
        ]);

        const appData = appDataRes.status === 'fulfilled' ? appDataRes.value : null;
        const avail = availRes.status === 'fulfilled' ? availRes.value : null;

        if (appData) {
            state.barangays = Array.isArray(appData.barangays) ? appData.barangays : state.barangays;
            state.materials = Array.isArray(appData.materials) ? appData.materials : state.materials;
            state.rates = { ...DefaultData.rates, ...(appData.rates || {}) };
            state.fleet = { ...DefaultData.fleet, ...(appData.fleet || {}) };
        }

        state.availability = avail || {};

        const rentalRateEl = document.getElementById('rental-rate');
        if (rentalRateEl) {
            rentalRateEl.textContent = formatPeso(state.rates.backhoeDaily);
        }

        syncMaterialQuantities();
        populateBarangaySelects();
        renderMaterials();
        recalculateAll();
    } catch (err) {
        console.warn('Using default rates/barangays fallback:', err);
    }

    if (typeof unsubAvailability === 'function') unsubAvailability();
    unsubAvailability = DbService.subscribeAvailability((avail) => {
        state.availability = avail || {};
        renderShiftPickers();
        checkDateAvailabilityWarning();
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
            checkDateAvailabilityWarning();
        });
    });
}

// =========================================
// BARANGAYS, DATES & AVAILABILITY CHECKS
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
        placeholder.textContent = '-- Select Distance Zone --';
        sel.appendChild(placeholder);

        groups.forEach((items, district) => {
            const optgroup = document.createElement('optgroup');
            optgroup.label = district;
            items.forEach(b => {
                const opt = document.createElement('option');
                opt.value = b.name;
                const feeInfo = getBarangayFee(b, 'deliveryFee');
                if (feeInfo.isCustom) {
                    opt.textContent = b.name;
                } else if (feeInfo.amount === 0) {
                    opt.textContent = `${b.name} (Free Delivery)`;
                } else {
                    opt.textContent = `${b.name} (+${formatPeso(feeInfo.amount)}/load)`;
                }
                optgroup.appendChild(opt);
            });
            sel.appendChild(optgroup);
        });

        if (prevVal) sel.value = prevVal;

        if (!sel.dataset.bound) {
            sel.dataset.bound = '1';
            sel.addEventListener('change', (e) => {
                const chosen = e.target.value;
                selects.forEach(other => {
                    if (other !== e.target) other.value = chosen;
                });
                recalculateAll();
            });
        }
    });
}

function initDates() {
    const today = getTodayISO();
    const defaultDate = isShiftClosed(today, 'PM') ? addDaysISO(today, 1) : today;
    const dateIds = ['supply-date', 'hauling-date', 'rental-date'];
    dateIds.forEach(id => {
        const input = document.getElementById(id);
        if (!input) return;
        input.min = today;
        if (!input.value) input.value = defaultDate;
        input.addEventListener('change', (e) => {
            const val = e.target.value;
            dateIds.forEach(otherId => {
                const other = document.getElementById(otherId);
                if (other && other !== e.target && !other.value) {
                    other.value = val;
                }
            });
            renderShiftPickers();
            checkDateAvailabilityWarning();
            updateMobileBar();
        });
    });
}

// =========================================
// 3-TIER SHIFT PICKER & MULTI-DAY SCHEDULER (SUPPLY & HAULING)
// =========================================
function getMaxTrucks() {
    return Math.max(1, Number(state.fleet.trucks || 4));
}

function getZoneTier(brgy) {
    if (!brgy) return 1;
    if (getBarangayFee(brgy, 'deliveryFee').isCustom) return 3;
    return getBarangayTier(brgy);
}

function isFarZone(brgy) {
    return getZoneTier(brgy) === 3;
}

function getSelectedShift(prefix) {
    return document.querySelector(`input[name="${prefix}-shift"]:checked`)?.value || '';
}

function getShiftContext(prefix) {
    const isSupply = prefix === 'supply';
    const summary = isSupply ? getSupplySummary() : getHaulingSummary();
    const date = document.getElementById(`${prefix}-date`)?.value || '';
    const day = state.availability[date] || {};
    const maxTrucks = getMaxTrucks();
    const brgy = findBarangay(summary.brgyName);
    const tier = getZoneTier(brgy);
    return {
        date,
        day,
        maxTrucks,
        count: Math.max(1, isSupply ? summary.totalLoads : summary.loads),
        tier,
        far: tier === 3,
        free: getFreeTrucks(day, maxTrucks)
    };
}

function formatScheduleSlices(schedule = [], tier = 1) {
    if (!Array.isArray(schedule) || schedule.length === 0) return '';
    return schedule.map(slice => {
        const dayStr = formatFriendlyDayLabel(slice.date);
        if (tier === 3) {
            const loads = Number(slice.am || 0);
            return `${dayStr}: ${loads} ${loads === 1 ? 'load' : 'loads'} (Full Day)`;
        }
        const parts = [];
        if (slice.am > 0) parts.push(`AM ×${slice.am}`);
        if (slice.pm > 0) parts.push(`PM ×${slice.pm}`);
        return `${dayStr}: ${parts.join(' + ')}`;
    }).join(' • ');
}

function formatOrderDateRange(order) {
    if (!order) return '—';
    const start = order.startDate || order.preferredDate || order.details?.date;
    const end = order.endDate || start;
    if (!start) return '—';
    if (!end || end === start) return formatReadableDate(start);
    return `${formatReadableDate(start)} – ${formatReadableDate(end)}`;
}

// Finds the earliest open date and shift within the next 30 days using multi-day allocation.
function findNextAvailableSlot(ctx, preferredShift = 'AM') {
    const today = getTodayISO();
    const startDate = ctx.date && ctx.date > today ? ctx.date : today;
    const shiftOrder = ctx.tier === 3
        ? ['AM']
        : preferredShift === 'PM'
            ? ['PM', 'AM']
            : ['AM', 'PM'];

    for (let offset = 0; offset <= 30; offset++) {
        const candidateDate = addDaysISO(startDate, offset);
        const day = state.availability[candidateDate] || {};
        const free = getFreeTrucks(day, ctx.maxTrucks);

        for (const candidateShift of shiftOrder) {
            if (candidateDate === ctx.date && candidateShift === preferredShift) continue;
            const firstCap = ctx.tier === 3
                ? Math.min(free.am, free.pm)
                : free[candidateShift.toLowerCase()];
            if (firstCap <= 0) continue;

            const plan = planMultiDayTruckAllocation({
                availability: state.availability,
                startDate: candidateDate,
                startShift: candidateShift,
                count: ctx.count,
                tier: ctx.tier,
                maxTrucks: ctx.maxTrucks
            });
            if (plan.ok) {
                return {
                    date: candidateDate,
                    shift: candidateShift,
                    plan
                };
            }
        }
    }
    return null;
}

function findNextAvailableRentalDate(startDate, days, options = {}) {
    const today = getTodayISO();
    const base = startDate && startDate > today ? startDate : today;
    for (let offset = 1; offset <= 30; offset++) {
        const candidateDate = addDaysISO(base, offset);
        const slots = buildSlotRequestsForService('rental', candidateDate, days, options);
        if (!findSlotConflict(slots)) {
            return candidateDate;
        }
    }
    return '';
}

function formatNextSlotButtonLabel(nextSlot, isFar) {
    if (!nextSlot) return '';
    const dayLabel = formatFriendlyDayLabel(nextSlot.date);
    const multiTag = nextSlot.plan?.totalDays > 1 ? ` (${nextSlot.plan.totalDays}-Day Plan)` : '';
    if (isFar) return `Switch to ${dayLabel} • Morning${multiTag || ' (Full Day)'}`;
    if (nextSlot.plan?.shift === 'AM+PM' && !multiTag) return `Switch to ${dayLabel} • Morning + Afternoon`;
    const shiftShort = nextSlot.shift === 'PM' ? 'Afternoon' : 'Morning';
    return `Switch to ${dayLabel} • ${shiftShort}${multiTag}`;
}

// Text for the small slot counter and whether that shift can be picked at all.
function describeShift(shift, ctx) {
    if (ctx.tier === 3 && shift === 'PM') return { open: false, text: 'Not for upland/remote areas' };
    if (!ctx.date) return { open: true, text: 'Pick a date to see trucks' };
    if (isShiftClosed(ctx.date, shift, new Date(), ctx.tier)) {
        if (ctx.date < getTodayISO()) return { open: false, text: 'Date has passed' };
        if (ctx.tier === 2 && shift === 'PM') return { open: false, text: 'Closed at 2:00 PM' };
        return { open: false, text: 'Closed for today' };
    }
    const left = ctx.tier === 3 ? Math.min(ctx.free.am, ctx.free.pm) : ctx.free[shift.toLowerCase()];
    if (left <= 0) return { open: false, text: 'Fully booked' };
    return { open: true, text: `${left} of ${ctx.maxTrucks} trucks left${ctx.tier === 3 ? ' (full day)' : ''}` };
}

function getShiftNote(shift, ctx) {
    const tier3Note = 'Upland / remote area: Morning dispatch only, and your truck is reserved for the whole day.';
    if (!ctx.date) return { text: ctx.tier === 3 ? tier3Note : '', isWarning: false, nextSlot: null };

    const today = getTodayISO();
    const warn = (text, preferred = shift || 'AM') => ({
        text,
        isWarning: true,
        nextSlot: findNextAvailableSlot(ctx, preferred)
    });
    const blockNote = ctx.day.notes?.truck ? ` (${ctx.day.notes.truck})` : '';

    if (ctx.date < today) {
        return warn('That date has passed.', 'AM');
    }

    if (!shift) {
        if (ctx.date === today && ctx.tier === 3 && isShiftClosed(today, 'AM', new Date(), 3)) {
            return warn('Same-day dispatch to upland/remote areas closed at 11:30 AM.', 'AM');
        }
        if (ctx.date === today && isShiftClosed(today, 'PM', new Date(), ctx.tier)) {
            const cutoffLabel = ctx.tier === 2 ? '2:00 PM' : '3:00 PM';
            return warn(`Same-day dispatch closed at ${cutoffLabel}.`, 'AM');
        }
        return warn(`No trucks available on ${formatReadableDate(ctx.date)}${blockNote}.`, 'AM');
    }

    const plan = planMultiDayTruckAllocation({
        availability: state.availability,
        startDate: ctx.date,
        startShift: shift,
        count: ctx.count,
        tier: ctx.tier,
        maxTrucks: ctx.maxTrucks
    });

    if (!plan.ok) {
        const left = ctx.tier === 3 ? Math.min(ctx.free.am, ctx.free.pm) : ctx.free[shift.toLowerCase()];
        const when = ctx.tier === 3 ? 'for a full-day trip' : shift === 'AM' ? 'in the Morning' : 'in the Afternoon';
        return warn(
            `Not enough trucks: you need ${ctx.count} loads, with ${left} ${left === 1 ? 'truck' : 'trucks'} free ${when}.`,
            shift
        );
    }

    if (plan.schedule.length > 1) {
        const breakdown = formatScheduleSlices(plan.schedule, ctx.tier);
        return {
            text: `Multi-day schedule (${plan.totalDays} days): ${breakdown}.`,
            isWarning: true,
            nextSlot: null,
            schedule: plan.schedule,
            totalDays: plan.totalDays,
            totalLoads: ctx.count,
            tier: ctx.tier
        };
    }

    if (plan.shiftLoads.am > 0 && plan.shiftLoads.pm > 0 && ctx.tier !== 3) {
        return {
            text: `Split schedule: ${plan.shiftLoads.am} ${plan.shiftLoads.am === 1 ? 'load' : 'loads'} in the Morning and ${plan.shiftLoads.pm} in the Afternoon.`,
            isWarning: true,
            nextSlot: null,
            schedule: plan.schedule,
            totalDays: 1,
            totalLoads: ctx.count,
            tier: ctx.tier
        };
    }

    if (ctx.tier === 3) return { text: tier3Note, isWarning: false, nextSlot: null };
    if (ctx.date === today && shift === 'PM' && isShiftClosed(today, 'AM', new Date(), ctx.tier)) {
        const pmNote = ctx.tier === 2 ? ' (2:00 PM cutoff for outer urban areas)' : '';
        return {
            text: `Morning dispatch closed at 11:30 AM. Afternoon is still open today${pmNote}.`,
            isWarning: false,
            nextSlot: null
        };
    }
    return { text: '', isWarning: false, nextSlot: null };
}

function renderShiftPickers() {
    ['supply', 'hauling'].forEach(prefix => {
        const picker = document.getElementById(`${prefix}-shift-picker`);
        if (!picker) return;

        const ctx = getShiftContext(prefix);
        const status = { AM: describeShift('AM', ctx), PM: describeShift('PM', ctx) };

        // Keep the customer's own pick; fall back to the other shift only while it is unavailable.
        const choice = state.shiftChoice[prefix];
        const other = choice === 'AM' ? 'PM' : 'AM';
        const selected = status[choice].open ? choice : status[other].open ? other : '';

        picker.querySelectorAll(`input[name="${prefix}-shift"]`).forEach(radio => {
            radio.disabled = !status[radio.value].open;
            radio.checked = radio.value === selected;
        });

        ['AM', 'PM'].forEach(shift => {
            const slotsEl = document.getElementById(`${prefix}-slots-${shift.toLowerCase()}`);
            if (slotsEl) slotsEl.textContent = status[shift].text;
        });

        const noteEl = document.getElementById(`${prefix}-shift-note`);
        if (noteEl) {
            const note = getShiftNote(selected, ctx);
            noteEl.classList.toggle('is-warning', note.isWarning && !note.schedule);

            if (!note.text) {
                noteEl.innerHTML = '';
            } else if (note.schedule && note.schedule.length > 0) {
                noteEl.innerHTML = renderScheduleBreakdownCard(note);
            } else if (note.nextSlot) {
                const btnText = formatNextSlotButtonLabel(note.nextSlot, ctx.far);
                noteEl.innerHTML = `
                    <span>${escapeHtml(note.text)}</span>
                    <button type="button" class="btn-next-slot" data-date="${escapeHtml(note.nextSlot.date)}" data-shift="${escapeHtml(note.nextSlot.shift)}">${escapeHtml(btnText)}</button>
                `;
                const switchBtn = noteEl.querySelector('.btn-next-slot');
                if (switchBtn) {
                    switchBtn.addEventListener('click', () => {
                        const nextDate = switchBtn.dataset.date;
                        const nextShift = switchBtn.dataset.shift;
                        const dateInput = document.getElementById(`${prefix}-date`);
                        if (dateInput && nextDate) {
                            dateInput.value = nextDate;
                            ['supply-date', 'hauling-date', 'rental-date'].forEach(otherId => {
                                const otherInput = document.getElementById(otherId);
                                if (otherInput && otherInput !== dateInput && !otherInput.value) {
                                    otherInput.value = nextDate;
                                }
                            });
                        }
                        if (nextShift) {
                            state.shiftChoice[prefix] = nextShift;
                        }
                        renderShiftPickers();
                        updateMobileBar();
                        const shiftName = nextShift === 'PM' ? 'Afternoon' : 'Morning';
                        showToast(`Switched to ${formatFriendlyDayLabel(nextDate)} (${shiftName})!`, 'success');
                    });
                }
            } else {
                noteEl.textContent = note.text;
            }
        }
    });
}

function initShiftPickers() {
    if (!document.getElementById('next-slot-styles')) {
        const styleEl = document.createElement('style');
        styleEl.id = 'next-slot-styles';
        styleEl.textContent = `
            .btn-next-slot {
                display: inline-flex;
                align-items: center;
                gap: 0.3rem;
                margin-top: 0.42rem;
                margin-left: 0.25rem;
                padding: 0.36rem 0.72rem;
                min-height: 34px;
                border-radius: 8px;
                border: 1px solid #F59E0B;
                background: #16285C;
                color: #FFFFFF;
                font-size: 0.76rem;
                font-weight: 700;
                cursor: pointer;
                transition: background 0.15s ease, transform 0.15s ease;
            }
            .btn-next-slot:hover {
                background: #274496;
                transform: translateY(-1px);
            }
        `;
        document.head.appendChild(styleEl);
    }

    ['supply', 'hauling'].forEach(prefix => {
        document.querySelectorAll(`input[name="${prefix}-shift"]`).forEach(radio => {
            radio.addEventListener('change', () => {
                state.shiftChoice[prefix] = radio.value;
                renderShiftPickers();
                checkDateAvailabilityWarning();
            });
        });
    });

    // Apply the same-day cutoffs even while the page stays open.
    const refresh = () => {
        const today = getTodayISO();
        ['supply-date', 'hauling-date', 'rental-date'].forEach(id => {
            const input = document.getElementById(id);
            if (input) input.min = today;
        });
        renderShiftPickers();
    };
    setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refresh();
    });
    renderShiftPickers();
}

// Shift wording used on the checkout window, ticket, PNG and chat message.
function formatShiftText(order) {
    if (!order || order.type === 'rental' || !order.shift) return '';
    const tier = Number(order.tier) || (order.farZone ? 3 : 1);
    if (Array.isArray(order.schedule) && order.schedule.length > 1) {
        return formatScheduleSlices(order.schedule, tier);
    }
    if (tier === 3 || order.farZone) return `${SHIFT_LABELS.AM} (truck held all day)`;
    if (order.shift === 'AM+PM') {
        const loads = order.shiftLoads || { am: 0, pm: 0 };
        return `Morning ×${loads.am} (8 AM – 12 PM) + Afternoon ×${loads.pm} (1 – 5 PM)`;
    }
    return SHIFT_LABELS[order.shift] || '';
}

function renderTicketScheduleHtml(order) {
    if (!order || order.type === 'rental' || !order.shift) return '';
    const tier = Number(order.tier) || (order.farZone ? 3 : 1);

    if (Array.isArray(order.schedule) && order.schedule.length > 0) {
        const rows = order.schedule.map(slice => {
            const dateLabel = formatCompactScheduleDate(slice.date);
            let badgesHtml = '';
            if (tier === 3) {
                const loads = Number(slice.am || 0);
                badgesHtml = `<span class="ticket-shift-tag is-full">Full Day &bull; ${loads} ${loads === 1 ? 'load' : 'loads'}</span>`;
            } else {
                const tags = [];
                if (slice.am > 0) tags.push(`<span class="ticket-shift-tag is-am">Morning &times;${slice.am}</span>`);
                if (slice.pm > 0) tags.push(`<span class="ticket-shift-tag is-pm">Afternoon &times;${slice.pm}</span>`);
                badgesHtml = tags.join('');
            }
            return `
                <div class="ticket-schedule-row">
                    <span class="ticket-schedule-date">${escapeHtml(dateLabel)}</span>
                    <div class="ticket-schedule-tags">${badgesHtml}</div>
                </div>
            `;
        }).join('');
        return `<div class="ticket-schedule-list">${rows}</div>`;
    }

    const fallback = formatShiftText(order);
    return fallback ? `<strong>${escapeHtml(fallback)}</strong>` : '';
}

function buildSlotRequestsForService(serviceType, dateStr, qtyOrDays, options = {}) {
    const maxTrucks = getMaxTrucks();
    const slots = [];

    if (serviceType === 'supply' || serviceType === 'hauling') {
        const tier = options.tier !== undefined ? Number(options.tier) : (options.far ? 3 : 1);
        slots.push({
            date: dateStr,
            resource: 'truck',
            count: Math.max(1, qtyOrDays),
            shift: options.shift || state.shiftChoice[serviceType],
            tier,
            far: tier === 3
        });
        if (serviceType === 'hauling' && options.includeBackhoe) {
            slots.push({ date: dateStr, resource: 'backhoe', count: 1 });
        }
    } else if (serviceType === 'rental') {
        const days = Math.max(1, qtyOrDays);
        for (let i = 0; i < days; i++) {
            slots.push({ date: addDaysISO(dateStr, i), resource: 'backhoe', count: 1 });
        }
        if (options.addHauling) {
            const truckUnits = Math.max(1, options.haulLoads || 1);
            slots.push({ date: dateStr, resource: 'truck', count: truckUnits, tier: 1 });
        }
    }

    return slots;
}

function findSlotConflict(slotRequests) {
    const maxTrucks = getMaxTrucks();
    const maxBackhoes = Math.max(1, Number(state.fleet.backhoes || 2));

    for (const req of slotRequests) {
        const day = state.availability[req.date] || {};
        const isBackhoe = req.resource === 'backhoe';
        const note = day.notes?.[isBackhoe ? 'backhoe' : 'truck'] || '';

        if (isBackhoe) {
            const used = Number(day.backhoes || 0);
            if (day.fullBlockBackhoe || used + req.count > maxBackhoes) {
                return { ...req, note };
            }
        } else {
            const reqTier = req.tier !== undefined ? Number(req.tier) : (req.far ? 3 : 1);
            const plan = planMultiDayTruckAllocation({
                availability: state.availability,
                startDate: req.date,
                startShift: req.shift || 'FULL',
                count: req.count,
                tier: reqTier,
                maxTrucks
            });
            if (!plan.ok) return { ...req, note };
        }
    }
    return null;
}

function checkDateAvailabilityWarning() {
    // A booking that just filled the last slot must not warn its own customer.
    if (document.getElementById('receipt-modal')?.style.display === 'flex') return;

    let serviceType = 'supply';
    let dateStr = '';
    let qtyOrDays = 1;
    let options = {};

    if (state.activeTab === 'tab-supply') {
        serviceType = 'supply';
        dateStr = document.getElementById('supply-date')?.value || '';
        const ctx = getShiftContext('supply');
        qtyOrDays = ctx.count;
        options = { shift: getSelectedShift('supply'), tier: ctx.tier, far: ctx.far };
    } else if (state.activeTab === 'tab-hauling') {
        serviceType = 'hauling';
        dateStr = document.getElementById('hauling-date')?.value || '';
        const haul = getHaulingSummary();
        const ctx = getShiftContext('hauling');
        qtyOrDays = haul.loads;
        options = {
            includeBackhoe: haul.includeBackhoe,
            shift: getSelectedShift('hauling'),
            tier: ctx.tier,
            far: ctx.far
        };
    } else {
        serviceType = 'rental';
        dateStr = document.getElementById('rental-date')?.value || '';
        const rent = getRentalSummary();
        qtyOrDays = rent.days;
        options = { addHauling: rent.addHauling, haulLoads: rent.haulLoads };
    }

    if (!dateStr) return;

    const slots = buildSlotRequestsForService(serviceType, dateStr, qtyOrDays, options);
    const conflict = findSlotConflict(slots);
    if (!conflict) return;

    const reason = conflict.note ? ` (${conflict.note})` : '';
    if (conflict.resource === 'truck' && serviceType !== 'rental') {
        const prefix = serviceType;
        const note = getShiftNote(getSelectedShift(prefix), getShiftContext(prefix));
        // Inline shift note already displays the 1-tap switch button; keep browsing feedback gentle.
        if (note.nextSlot) {
            const dayLabel = formatFriendlyDayLabel(note.nextSlot.date);
            const shiftLabel = note.nextSlot.shift === 'PM' ? 'Afternoon' : 'Morning';
            showToast(`${note.text} Next open: ${dayLabel} (${shiftLabel}).`, 'default');
        } else if (note.text) {
            showToast(note.text, 'error');
        }
        return;
    }

    const unitLabel = conflict.resource === 'backhoe' ? 'Komatsu PC30 Backhoe' : 'Dump Truck';
    const nextRentalDate = serviceType === 'rental'
        ? findNextAvailableRentalDate(dateStr, qtyOrDays, options)
        : '';
    const nextHint = nextRentalDate
        ? ` Next open: ${formatFriendlyDayLabel(nextRentalDate)}.`
        : ' Please pick another date.';
    showToast(
        `${unitLabel} unavailable on ${formatReadableDate(conflict.date)}${reason}.${nextHint}`,
        nextRentalDate ? 'default' : 'error'
    );
}

// =========================================
// MATERIAL CARDS (TAB 1)
// =========================================
function renderMaterials() {
    const grid = document.getElementById('material-list');
    if (!grid) return;

    grid.innerHTML = '';
    state.materials.forEach(mat => {
        const inStock = mat.inStock !== false;
        if (!inStock) {
            state.quantities[mat.id] = 0;
        }
        const qty = state.quantities[mat.id] || 0;
        const swatchClass = mat.swatch
            ? (mat.swatch.startsWith('swatch-') ? mat.swatch : `swatch-${mat.swatch}`)
            : `swatch-${mat.id}`;

        const card = document.createElement('div');
        card.className = 'mat-card' + (qty > 0 ? ' selected' : '') + (!inStock ? ' is-out' : '');

        card.innerHTML = `
            <div class="mat-photo-wrap ${escapeHtml(swatchClass)}">
                <span class="stock-badge ${inStock ? 'is-in' : 'is-none'}">${inStock ? 'In Stock' : 'Out of Stock'}</span>
                ${qty > 0 && inStock ? `
                    <span class="mat-selected-badge">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                        <span>${qty} Selected</span>
                    </span>
                ` : ''}
                <img src="${escapeHtml(mat.image || 'washed-sand.jpg')}" alt="${escapeHtml(mat.name)}" loading="lazy" onerror="this.style.display='none'">
            </div>
            <div class="mat-card-body">
                <div class="mat-card-top">
                    <h4>${escapeHtml(mat.name)}</h4>
                    <span class="mat-desc">${escapeHtml(mat.desc || 'Per ~3.0 cu.m. dump truck load')}</span>
                    <p>${formatPeso(mat.price)} <small>/ load</small></p>
                </div>
                <div class="mat-card-stepper">
                    <button type="button" data-action="dec" aria-label="Decrease ${escapeHtml(mat.name)}">&minus;</button>
                    <span>${qty} ${qty === 1 ? 'load' : 'loads'}</span>
                    <button type="button" data-action="inc" aria-label="Increase ${escapeHtml(mat.name)}">+</button>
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
            checkDateAvailabilityWarning();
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
    const LOAD_CAPACITY = 2.8;

    if (rawVol <= 0) {
        return { rawVol: 0, adjustedVol: 0, loads: {} };
    }

    const sandId = resolveMaterialId('sand');
    const gravelId = resolveMaterialId('gravel');
    const escombroId = resolveMaterialId('escombro');

    if (purpose === 'concrete') {
        const factor = addWastage ? 1.05 : 1.0;
        const concreteVol = rawVol * factor;
        const sandVol = concreteVol * 0.45;
        const gravelVol = concreteVol * 0.90;
        return {
            rawVol,
            adjustedVol: concreteVol,
            loads: {
                [sandId]: Math.max(1, Math.ceil(sandVol / LOAD_CAPACITY)),
                [gravelId]: Math.max(1, Math.ceil(gravelVol / LOAD_CAPACITY))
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
                [escombroId]: Math.max(1, Math.ceil(fillVol / LOAD_CAPACITY))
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
                [gravelId]: Math.max(1, Math.ceil(gravelVol / LOAD_CAPACITY))
            },
            note: 'Includes +10% grading & leveling allowance'
        };
    }

    const sandVol = rawVol * 1.10;
    return {
        rawVol,
        adjustedVol: sandVol,
        loads: {
            [sandId]: Math.max(1, Math.ceil(sandVol / LOAD_CAPACITY))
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

    const rowsHtml = Object.entries(result.loads).map(([id, count]) => {
        const mat = state.materials.find(m => m.id === id);
        const label = mat ? mat.name : id;
        return `
            <div class="calc-load-row">
                <span>${escapeHtml(label)}</span>
                <strong>${count} ${count === 1 ? 'load' : 'loads'}</strong>
            </div>
        `;
    }).join('');

    box.innerHTML = `
        <span class="calc-kicker">Estimated Volume</span>
        <span class="calc-volume">${result.adjustedVol.toFixed(2)} cu.m.</span>
        ${rowsHtml}
        <span class="calc-ref">${escapeHtml(result.note)}</span>
    `;
}

function applyCalculatorLoads() {
    const result = computeCalculatedLoads();
    if (result.rawVol <= 0) {
        showToast('Enter project dimensions first to calculate loads.', 'error');
        return;
    }

    const skippedOutOfStock = [];
    Object.entries(result.loads).forEach(([id, count]) => {
        const resolvedId = resolveMaterialId(id);
        const mat = state.materials.find(m => m.id === resolvedId);
        if (mat && mat.inStock === false) {
            skippedOutOfStock.push(mat.name);
        } else {
            state.quantities[resolvedId] = count;
        }
    });

    renderMaterials();
    recalculateAll();

    const helperDetails = document.querySelector('.volume-helper');
    if (helperDetails) helperDetails.removeAttribute('open');
    document.getElementById('material-list')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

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
    bindStepper('hauling-minus', 'hauling-plus', 'hauling-qty', 1, 20, () => {
        recalculateAll();
        checkDateAvailabilityWarning();
    });
    bindStepper('rental-minus', 'rental-plus', 'rental-qty', 1, 14, () => {
        recalculateAll();
        checkDateAvailabilityWarning();
    });
    bindStepper('rental-haul-minus', 'rental-haul-plus', 'rental-haul-qty', 1, 20, () => {
        recalculateAll();
        checkDateAvailabilityWarning();
    });

    const haulingBackhoe = document.getElementById('hauling-backhoe');
    if (haulingBackhoe) {
        haulingBackhoe.addEventListener('change', () => {
            recalculateAll();
            checkDateAvailabilityWarning();
        });
    }

    const rentalHauling = document.getElementById('rental-hauling');
    const rentalHaulOpts = document.getElementById('rental-hauling-options');
    if (rentalHauling) {
        rentalHauling.addEventListener('change', () => {
            if (rentalHaulOpts) {
                rentalHaulOpts.style.display = rentalHauling.checked ? 'flex' : 'none';
            }
            recalculateAll();
            checkDateAvailabilityWarning();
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
// PHOTO UPLOAD & COMPRESSION (TAB 2)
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

async function compressImageToBlob(file, maxWidth = 600, quality = 0.52) {
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (ev) => {
            const img = new Image();
            img.onload = () => {
                const scale = Math.min(1, maxWidth / Math.max(img.width, img.height, 1));
                const width = Math.round(img.width * scale);
                const height = Math.round(img.height * scale);

                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    resolve(file);
                    return;
                }
                ctx.drawImage(img, 0, 0, width, height);
                canvas.toBlob(
                    (blob) => resolve(blob || file),
                    'image/jpeg',
                    quality
                );
            };
            img.onerror = () => resolve(file);
            img.src = ev.target.result;
        };
        reader.onerror = () => resolve(file);
        reader.readAsDataURL(file);
    });
}

// =========================================
// LIVE PRICE BREAKDOWN & MOBILE BAR
// =========================================
function getSupplySummary() {
    let totalLoads = 0;
    let matCost = 0;
    const lineItems = [];

    state.materials.forEach(mat => {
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

    const haulingFee = loads * Number(state.rates.haulingBase || 1500);
    const backhoeFee = includeBackhoe ? Number(state.rates.backhoeAddon || 1500) : 0;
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
    const haulCost = addHauling ? haulLoads * Number(state.rates.haulingAddon || 1200) : 0;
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
            supDelEl.textContent = 'Pin site or select zone';
            supDelEl.className = 'fee-placeholder';
        } else if (sup.feeInfo.isCustom) {
            supDelEl.textContent = 'Custom quote';
            supDelEl.className = 'fee-placeholder';
        } else if (sup.feeInfo.amount === 0) {
            supDelEl.textContent = '₱0 (Free)';
            supDelEl.className = '';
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
    const haulBtn = document.getElementById('hauling-checkout-btn');
    if (haulFeeEl) haulFeeEl.textContent = formatPeso(haul.haulingFee);
    if (haulBhRow) haulBhRow.style.display = haul.includeBackhoe ? 'flex' : 'none';
    if (haulBhFee) haulBhFee.textContent = formatPeso(haul.backhoeFee);
    if (haulLocEl) {
        if (!haul.feeInfo.isSelected) {
            haulLocEl.textContent = 'Pin site or select zone';
            haulLocEl.className = 'fee-placeholder';
        } else if (haul.feeInfo.isCustom) {
            haulLocEl.textContent = 'Custom quote';
            haulLocEl.className = 'fee-placeholder';
        } else if (haul.feeInfo.amount === 0) {
            haulLocEl.textContent = '₱0 (Free)';
            haulLocEl.className = '';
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
    if (haulBtn) haulBtn.classList.toggle('is-muted', !haul.brgyName);
    // 3. Rental Tab
    const rent = getRentalSummary();
    const rentBaseEl = document.getElementById('rental-base');
    const rentMobEl = document.getElementById('rental-mob');
    const rentHaulRow = document.getElementById('rental-haul-row');
    const rentHaulFee = document.getElementById('rental-haul-fee');
    const rentTotEl = document.getElementById('rental-total');
    const rentBtn = document.getElementById('rental-checkout-btn');
    if (rentBaseEl) rentBaseEl.textContent = formatPeso(rent.baseCost);
    if (rentMobEl) {
        if (!rent.feeInfo.isSelected) {
            rentMobEl.textContent = 'Pin site or select zone';
            rentMobEl.className = 'fee-placeholder';
        } else if (rent.feeInfo.isCustom) {
            rentMobEl.textContent = 'Custom quote';
            rentMobEl.className = 'fee-placeholder';
        } else if (rent.feeInfo.amount === 0) {
            rentMobEl.textContent = '₱0 (Free)';
            rentMobEl.className = '';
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
    if (rentBtn) rentBtn.classList.toggle('is-muted', !rent.brgyName);
    renderShiftPickers();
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
let reverseGeocodeTimer = null;
let reverseGeocodeSeq = 0;

function initMap() {
    const mapEl = document.getElementById('davao-map');
    if (!mapEl || typeof L === 'undefined') return;

    const davaoCenter = [7.0950, 125.5950]; // Central Davao City (Poblacion / Talomo / Buhangin)
    mapInstance = L.map('davao-map').setView(davaoCenter, 12);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19
    }).addTo(mapInstance);

    mapMarker = L.marker(davaoCenter, { draggable: true }).addTo(mapInstance);

    mapInstance.on('click', (e) => {
        setPinnedLocation(e.latlng.lat, e.latlng.lng, null, null, { reverseLookup: true });
    });

    mapMarker.on('dragend', () => {
        const pos = mapMarker.getLatLng();
        setPinnedLocation(pos.lat, pos.lng, null, null, { reverseLookup: true });
    });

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
                    setPinnedLocation(pos.coords.latitude, pos.coords.longitude, 'Current GPS location', 16, { reverseLookup: true });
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
                searchInput.value = place.display_name.split(',')[0].trim();
                resultsList.style.display = 'none';
                setPinnedLocation(lat, lng, place.display_name, 16);
            });
            resultsList.appendChild(li);
        });

        resultsList.style.display = 'block';
    } catch (_) {
        resultsList.style.display = 'none';
    }
}

async function reverseGeocodeDavao(lat, lng) {
    // 1. Primary: OpenStreetMap Nominatim
    try {
        const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
            { headers: { 'Accept-Language': 'en' } }
        );
        if (res.ok) {
            const data = await res.json();
            if (data && data.display_name) {
                const addr = data.address || {};
                const shortName =
                    addr.road ||
                    addr.suburb ||
                    addr.neighbourhood ||
                    addr.village ||
                    data.display_name.split(',')[0];
                return {
                    shortName: shortName.trim(),
                    fullAddress: data.display_name
                };
            }
        }
    } catch (_) {
        // Fall through to Photon
    }

    // 2. Fallback: Komoot Photon (avoids rate-limit blanks when dragging pin repeatedly)
    try {
        const res = await fetch(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lng}`);
        if (res.ok) {
            const data = await res.json();
            const props = data?.features?.[0]?.properties;
            if (props) {
                const parts = [
                    props.street || props.name,
                    props.district || props.suburb || props.locality,
                    props.city || 'Davao City'
                ].filter(Boolean);
                return {
                    shortName: (props.street || props.name || parts[0] || 'Pinned Location').trim(),
                    fullAddress: parts.join(', ')
                };
            }
        }
    } catch (_) {
        // Both failed
    }

    return {
        shortName: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
        fullAddress: 'Pinned on map'
    };
}

let routeCalcSeq = 0;

function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function getRoadDistanceKm(destLat, destLng) {
    const hq = DefaultData.hqCoords || { lat: 7.1438, lng: 125.5892 };
    try {
        const url = `https://router.project-osrm.org/route/v1/driving/${hq.lng},${hq.lat};${destLng},${destLat}?overview=false`;
        const res = await fetch(url);
        if (res.ok) {
            const data = await res.json();
            const meters = data?.routes?.[0]?.distance;
            if (typeof meters === 'number') {
                return { km: Number((meters / 1000).toFixed(1)), estimated: false };
            }
        }
    } catch (_) {}

    // Fallback if OSRM is unreachable: straight-line * 1.35 road factor
    const estKm = haversineKm(hq.lat, hq.lng, destLat, destLng) * 1.35;
    return { km: Number(estKm.toFixed(1)), estimated: true };
}

function applyBarangaySelection(brgyName) {
    if (!brgyName) return;
    document.querySelectorAll('.brgy-select').forEach(sel => {
        sel.value = brgyName;
    });
    recalculateAll();
}

async function updateDistanceTierFromPin(lat, lng) {
    const seq = ++routeCalcSeq;
    const { km, estimated } = await getRoadDistanceKm(lat, lng);
    if (seq !== routeCalcSeq) return; // Ignore stale response

    state.pinnedDistanceKm = km;
    const tiers = getAllBarangays();
    const matched = tiers.find(t => !t.customQuote && km <= Number(t.maxKm))
                 || tiers.find(t => t.customQuote)
                 || tiers[tiers.length - 1];

    if (matched) {
        applyBarangaySelection(matched.name);
    }

    const labelEl = document.getElementById('map-pinned-label');
    if (labelEl) {
        const kmTag = `${estimated ? '~' : ''}${km} km by road from Waan HQ`;
        labelEl.textContent = `Pinned: ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)} • ${kmTag} (${state.pinnedLabel})`;
    }
}

function setPinnedLocation(lat, lng, labelText, zoomLevel, options = {}) {
    const fixedLat = Number(lat.toFixed(6));
    const fixedLng = Number(lng.toFixed(6));
    state.pinnedCoords = { lat: fixedLat, lng: fixedLng };
    state.pinnedLabel = labelText || 'Pinned on map';

    if (mapMarker) mapMarker.setLatLng([lat, lng]);
    if (mapInstance) {
        if (zoomLevel) {
            mapInstance.setView([lat, lng], zoomLevel);
        } else {
            mapInstance.panTo([lat, lng]);
        }
    }

    const labelEl = document.getElementById('map-pinned-label');
    const searchInput = document.getElementById('map-search-input');
    const resultsList = document.getElementById('map-search-results');
    if (resultsList) resultsList.style.display = 'none';

    if (labelEl) {
        const statusText = options.reverseLookup ? 'Locating street & road distance...' : 'Calculating road distance...';
        labelEl.textContent = `Pinned: ${fixedLat}, ${fixedLng} (${statusText})`;
    }

    syncCheckoutAddressFromPin();

    // Calculate road distance from Waan HQ and select matching distance tier
    updateDistanceTierFromPin(fixedLat, fixedLng);

    if (options.reverseLookup) {
        const seq = ++reverseGeocodeSeq;
        clearTimeout(reverseGeocodeTimer);
        reverseGeocodeTimer = setTimeout(async () => {
            const { shortName, fullAddress } = await reverseGeocodeDavao(fixedLat, fixedLng);
            if (seq !== reverseGeocodeSeq) return; // Ignore stale responses

            state.pinnedLabel = fullAddress;
            syncCheckoutAddressFromPin();
            if (searchInput) searchInput.value = shortName;
            if (labelEl) {
                const kmPart = typeof state.pinnedDistanceKm === 'number'
                    ? ` • ${state.pinnedDistanceKm} km by road from Waan HQ`
                    : '';
                labelEl.textContent = `Pinned: ${fixedLat}, ${fixedLng}${kmPart} (${fullAddress})`;
            }
        }, 300);
    }
}

function getPinnedAddressText() {
    if (!state.pinnedCoords) return '';
    const coordsTag = `(${state.pinnedCoords.lat.toFixed(5)}, ${state.pinnedCoords.lng.toFixed(5)})`;
    const label = (state.pinnedLabel || '').trim();
    if (!label || label === 'Pinned on map' || label === 'Current GPS location') {
        return `Pinned Location ${coordsTag}`;
    }
    return `${label} ${coordsTag}`;
}

function syncCheckoutAddressFromPin() {
    const addrEl = document.getElementById('cust-address');
    if (addrEl) {
        addrEl.value = getPinnedAddressText();
    }
}

// =========================================
// CHECKOUT PREPARATION & SUBMISSION
// =========================================
window.prepareCheckout = function (serviceType) {
    if (!state.pinnedCoords) {
        showToast('Please pin your exact site location on the map first.', 'error');
        document.getElementById('map-picker-wrapper')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
    }

    const maxTrucks = Math.max(1, Number(state.fleet.trucks || 4));

    if (serviceType === 'supply') {
        const sup = getSupplySummary();
        const date = document.getElementById('supply-date')?.value || '';
        if (sup.totalLoads <= 0) {
            showToast('Please select at least 1 load of material first.', 'error');
            return;
        }
        if (!sup.brgyName) {
            showToast('Please pin your site or select a Delivery Distance Zone.', 'error');
            document.getElementById('supply-brgy')?.focus();
            return;
        }
        if (!date) {
            showToast('Please choose your Preferred Delivery Date.', 'error');
            document.getElementById('supply-date')?.focus();
            return;
        }

        renderShiftPickers();
        const shift = getSelectedShift('supply');
        const shiftCtx = getShiftContext('supply');
        const slotRequests = buildSlotRequestsForService('supply', date, sup.totalLoads, {
            shift,
            tier: shiftCtx.tier,
            far: shiftCtx.far
        });
        if (!shift || findSlotConflict(slotRequests)) {
            const note = getShiftNote(shift, shiftCtx);
            const nextHint = note.nextSlot
                ? ` Tap "Switch to ${formatFriendlyDayLabel(note.nextSlot.date)}" below the shift selector.`
                : ' Please pick another date.';
            showToast(`${note.text}${nextHint}`, 'error');
            return;
        }
        const plan = planMultiDayTruckAllocation({
            availability: state.availability,
            startDate: date,
            startShift: shift,
            count: sup.totalLoads,
            tier: shiftCtx.tier,
            maxTrucks
        });
        const peakUnits = plan.schedule.reduce((m, s) => Math.max(m, s.am, s.pm), 1);

        const totalDisplay = sup.feeInfo.isCustom
            ? `${formatPeso(sup.grandTotal)} + Custom Delivery`
            : formatPeso(sup.grandTotal);

        state.pendingCheckout = {
            type: 'supply',
            serviceType: 'Supply',
            barangay: sup.brgyName,
            preferredDate: plan.startDate || date,
            startDate: plan.startDate || date,
            endDate: plan.endDate || date,
            schedule: plan.schedule,
            tier: shiftCtx.tier,
            qty: sup.totalLoads,
            truckUnits: peakUnits,
            shift: plan.shift,
            shiftLoads: plan.shiftLoads,
            farZone: shiftCtx.far,
            materialSummary: sup.lineItems.map(i => i.label).join(', '),
            items: [
                ...sup.lineItems,
                {
                    label: sup.feeInfo.isCustom
                        ? `Delivery Fee (${sup.brgyName})`
                        : sup.feeInfo.amount === 0
                            ? `Delivery Fee (${sup.brgyName})`
                            : `Delivery Fee (${formatPeso(sup.feeInfo.amount)} × ${sup.totalLoads} loads)`,
                    amount: sup.feeInfo.isCustom ? 'Custom quote' : sup.delTotal
                }
            ],
            baseAmount: sup.matCost,
            deliveryFee: sup.delTotal,
            isCustomDelivery: sup.feeInfo.isCustom,
            totalEstimate: totalDisplay,
            numericTotal: sup.grandTotal,
            slotRequests
        };
    } else if (serviceType === 'hauling') {
        const haul = getHaulingSummary();
        const date = document.getElementById('hauling-date')?.value || '';
        if (!haul.brgyName) {
            showToast('Please pin your site or select a Pickup Distance Zone.', 'error');
            document.getElementById('hauling-brgy')?.focus();
            return;
        }
        if (!date) {
            showToast('Please choose your Preferred Pickup Date.', 'error');
            document.getElementById('hauling-date')?.focus();
            return;
        }

        renderShiftPickers();
        const shift = getSelectedShift('hauling');
        const shiftCtx = getShiftContext('hauling');
        const slotRequests = buildSlotRequestsForService('hauling', date, haul.loads, {
            includeBackhoe: haul.includeBackhoe,
            shift,
            tier: shiftCtx.tier,
            far: shiftCtx.far
        });
        const conflict = findSlotConflict(slotRequests);
        if (!shift || conflict?.resource === 'truck') {
            const note = getShiftNote(shift, shiftCtx);
            const nextHint = note.nextSlot
                ? ` Tap "Switch to ${formatFriendlyDayLabel(note.nextSlot.date)}" below the shift selector.`
                : ' Please pick another date.';
            showToast(`${note.text}${nextHint}`, 'error');
            return;
        }
        const plan = planMultiDayTruckAllocation({
            availability: state.availability,
            startDate: date,
            startShift: shift,
            count: haul.loads,
            tier: shiftCtx.tier,
            maxTrucks
        });
        const peakUnits = plan.schedule.reduce((m, s) => Math.max(m, s.am, s.pm), 1);
        if (conflict) {
            const label = conflict.resource === 'backhoe' ? 'Komatsu PC30 Backhoe' : 'Dump Truck';
            showToast(`Sorry, our ${label} is unavailable on ${formatReadableDate(conflict.date)}. Please pick another date.`, 'error');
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
                : haul.feeInfo.amount === 0
                    ? `Location Surcharge (${haul.brgyName})`
                    : `Location Surcharge (${formatPeso(haul.feeInfo.amount)} × ${haul.loads})`,
            amount: haul.feeInfo.isCustom ? 'Custom quote' : haul.locTotal
        });

        const totalDisplay = haul.feeInfo.isCustom
            ? `${formatPeso(haul.grandTotal)} + Custom Surcharge`
            : formatPeso(haul.grandTotal);

        state.pendingCheckout = {
            type: 'hauling',
            serviceType: 'Hauling',
            barangay: haul.brgyName,
            preferredDate: plan.startDate || date,
            startDate: plan.startDate || date,
            endDate: plan.endDate || date,
            schedule: plan.schedule,
            tier: shiftCtx.tier,
            qty: haul.loads,
            truckUnits: peakUnits,
            shift: plan.shift,
            shiftLoads: plan.shiftLoads,
            farZone: shiftCtx.far,
            wasteType: haul.wasteType,
            includeBackhoe: haul.includeBackhoe,
            items,
            baseAmount: haul.haulingFee + haul.backhoeFee,
            deliveryFee: haul.locTotal,
            isCustomDelivery: haul.feeInfo.isCustom,
            totalEstimate: totalDisplay,
            numericTotal: haul.grandTotal,
            slotRequests
        };
    } else if (serviceType === 'rental') {
        const rent = getRentalSummary();
        const date = document.getElementById('rental-date')?.value || '';
        if (!rent.brgyName) {
            showToast('Please pin your site or select a Mobilization Distance Zone.', 'error');
            document.getElementById('rental-brgy')?.focus();
            return;
        }
        if (!date) {
            showToast('Please choose your Equipment Start Date.', 'error');
            document.getElementById('rental-date')?.focus();
            return;
        }

        const slotRequests = buildSlotRequestsForService('rental', date, rent.days, {
            addHauling: rent.addHauling,
            haulLoads: rent.haulLoads
        });
        const conflict = findSlotConflict(slotRequests);
        if (conflict) {
            const label = conflict.resource === 'backhoe' ? 'Komatsu PC30 Backhoe' : 'Dump Truck';
            const nextRentalDate = findNextAvailableRentalDate(date, rent.days, {
                addHauling: rent.addHauling,
                haulLoads: rent.haulLoads
            });
            const nextHint = nextRentalDate
                ? ` Next open: ${formatFriendlyDayLabel(nextRentalDate)}.`
                : ' Please pick another date.';
            showToast(`Sorry, our ${label} is unavailable on ${formatReadableDate(conflict.date)}.${nextHint}`, 'error');
            return;
        }

        const endRentalDate = addDaysISO(date, Math.max(0, rent.days - 1));
        const items = [
            {
                label: `Komatsu PC30 (${rent.jobType} • ${rent.days} ${rent.days === 1 ? 'day' : 'days'})`,
                amount: rent.baseCost
            },
            {
                label: `Equipment Mobilization (${rent.brgyName})`,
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
            type: 'rental',
            serviceType: 'Rental',
            barangay: rent.brgyName,
            preferredDate: date,
            startDate: date,
            endDate: endRentalDate,
            days: rent.days,
            truckUnits: rent.addHauling ? Math.min(rent.haulLoads, maxTrucks) : 1,
            jobType: rent.jobType,
            addHauling: rent.addHauling,
            haulLoads: rent.haulLoads,
            items,
            baseAmount: rent.baseCost + rent.haulCost,
            deliveryFee: rent.mobCost,
            isCustomDelivery: rent.feeInfo.isCustom,
            totalEstimate: totalDisplay,
            numericTotal: rent.grandTotal,
            slotRequests
        };
    }

    const brgyPreview = document.getElementById('checkout-schedule-brgy');
    const datePreview = document.getElementById('checkout-schedule-date');
    if (brgyPreview) brgyPreview.textContent = state.pendingCheckout.barangay;
    if (datePreview) datePreview.textContent = formatOrderDateRange(state.pendingCheckout);

    const shiftHtml = renderTicketScheduleHtml(state.pendingCheckout);
    const shiftWrap = document.getElementById('checkout-schedule-shift-wrap');
    const shiftLabel = document.getElementById('checkout-schedule-shift-label');
    const shiftPreview = document.getElementById('checkout-schedule-shift');
    const isMultiDay = Array.isArray(state.pendingCheckout?.schedule) && state.pendingCheckout.schedule.length > 1;
    if (shiftWrap) shiftWrap.style.display = shiftHtml ? 'block' : 'none';
    if (shiftLabel) shiftLabel.textContent = isMultiDay ? 'Dispatch Schedule' : 'Preferred Shift';
    if (shiftPreview) shiftPreview.innerHTML = shiftHtml;

    syncCheckoutAddressFromPin();

    const modal = document.getElementById('checkout-modal');
    if (modal) modal.style.display = 'flex';
};

function initCheckoutForm() {
    const form = document.getElementById('checkout-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!state.pendingCheckout) return;

        if (!state.pinnedCoords) {
            showToast('Please pin your exact site location on the map first.', 'error');
            window.closeModal('checkout-modal');
            return;
        }

        const name = document.getElementById('cust-name')?.value.trim() || '';
        const phone = document.getElementById('cust-phone')?.value.trim() || '';
        const address = getPinnedAddressText();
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
            const p = state.pendingCheckout;
            const ticketId = 'GBC-' + Math.floor(100000 + Math.random() * 900000);
            const photoUrls = [];

            if (p.type === 'hauling' && state.selectedPhotos.length > 0) {
                for (let i = 0; i < state.selectedPhotos.length; i++) {
                    const compressedBlob = await compressImageToBlob(state.selectedPhotos[i]);
                    const url = await DbService.uploadHaulingPhoto(compressedBlob, ticketId, i + 1);
                    if (url) photoUrls.push(url);
                }
            }

            const details = {
                date: p.startDate || p.preferredDate,
                barangay: p.barangay,
                items: p.items,
                total: p.totalEstimate,
                baseAmount: p.baseAmount,
                deliveryFee: p.deliveryFee,
                isCustomDelivery: p.isCustomDelivery,
                paymentMethod,
                pinnedCoords: state.pinnedCoords || null,
                photoUrls
            };

            if (p.type === 'supply') {
                details.qty = p.qty;
                details.material = p.materialSummary;
            } else if (p.type === 'hauling') {
                details.qty = p.qty;
                details.wasteType = p.wasteType;
                details.hasBackhoe = Boolean(p.includeBackhoe);
            } else if (p.type === 'rental') {
                details.days = p.days;
                details.jobType = p.jobType;
                details.hasHaul = Boolean(p.addHauling);
                details.haulLoads = p.haulLoads || 0;
            }

            const orderPayload = {
                ticketId,
                type: p.type,
                serviceType: p.serviceType,
                status: 'pending',
                truckUnits: p.truckUnits,
                startDate: p.startDate || p.preferredDate,
                endDate: p.endDate || p.preferredDate,
                ...(Array.isArray(p.schedule) ? { schedule: p.schedule } : {}),
                ...(p.tier ? { tier: p.tier } : {}),
                totalAmount: p.numericTotal,
                paymentRef: '',
                driver: '',
                customer: {
                    name,
                    phone,
                    address,
                    notes
                },
                details
            };

            const fleetLimits = {
                trucks: Math.max(1, Number(state.fleet.trucks || 4)),
                backhoes: Math.max(1, Number(state.fleet.backhoes || 2))
            };

            const docId = await DbService.reserveAndSaveOrder(orderPayload, p.slotRequests, fleetLimits);

            if (DEMO_MODE) {
                state.availability = await DbService.getAvailability();
            }

            state.lastTicket = {
                docId,
                ...orderPayload
            };
            saveLastTicketToStorage(state.lastTicket);
            renderSavedTicketBanner();

            window.closeModal('checkout-modal');
            renderReceiptModal(state.lastTicket);
        } catch (err) {
            console.error('Order creation failed:', err);
            const msg = String(err?.message || '');
            if (msg === 'SCHEDULE_SHIFTED') {
                window.closeModal('checkout-modal');
                renderShiftPickers();
                showToast('Another booking just took one of your scheduled slots. Please review the updated schedule and confirm.', 'error');
            } else if (msg.startsWith('SHIFT_CLOSED:')) {
                const closedShift = msg.split(':')[1] === 'PM' ? 'Afternoon' : 'Morning';
                window.closeModal('checkout-modal');
                renderShiftPickers();
                showToast(`${closedShift} dispatch just closed for today. Please check the shift and date again.`, 'error');
            } else if (msg.startsWith('SLOT_UNAVAILABLE:')) {
                const [, resource, conflictDate] = msg.split(':');
                const unitLabel = resource === 'backhoe' ? 'Komatsu PC30 Backhoe' : 'Dump Truck';
                window.closeModal('checkout-modal');
                renderShiftPickers();
                showToast(
                    `Sorry, our ${unitLabel} just filled up for ${formatReadableDate(conflictDate)}. Please check the shift or pick another date.`,
                    'error'
                );
            } else {
                showToast('Could not submit booking. Please check your connection and try again.', 'error');
            }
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

    const c = ticket.customer || {};
    const d = ticket.details || {};

    if (ticketEl) ticketEl.textContent = ticket.ticketId;
    if (refInput) refInput.value = ticket.paymentRef || '';
    if (refStatus) {
        refStatus.style.color = '#047857';
        refStatus.textContent = ticket.paymentRef ? `Saved Ref #: ${ticket.paymentRef}` : '';
    }

    const paymentLabel = d.paymentMethod === 'COD'
        ? 'Cash on Delivery (COD)'
        : 'GCash / Bank Transfer';

    if (qrBox) {
        qrBox.style.display = d.paymentMethod === 'COD' ? 'none' : 'block';
    }

    if (summaryEl) {
        const itemsHtml = (d.items || []).map(item => `
            <div class="ticket-item-row">
                <span>${escapeHtml(item.label)}</span>
                <strong>${typeof item.amount === 'number' ? formatPeso(item.amount) : escapeHtml(item.amount)}</strong>
            </div>
        `).join('');

        const scheduleMarkup = renderTicketScheduleHtml(ticket);
        const isMultiDay = Array.isArray(ticket.schedule) && ticket.schedule.length > 1;
        const shiftHtml = scheduleMarkup
            ? `<div class="ticket-span-2">
                    <small>${isMultiDay ? 'Dispatch Schedule' : 'Shift'}</small>
                    ${scheduleMarkup}
                </div>`
            : '';

        summaryEl.innerHTML = `
            <div class="ticket-grid">
                <div>
                    <small>Customer</small>
                    <strong>${escapeHtml(c.name)}</strong>
                </div>
                <div>
                    <small>Mobile</small>
                    <strong>${escapeHtml(c.phone)}</strong>
                </div>
                <div>
                    <small>Service</small>
                    <strong>${escapeHtml(ticket.serviceType)}</strong>
                </div>
                <div>
                    <small>${Array.isArray(ticket.schedule) && ticket.schedule.length > 1 ? 'Dispatch Dates' : 'Preferred Date'}</small>
                    <strong>${escapeHtml(formatOrderDateRange(ticket))}</strong>
                </div>
                <div>
                     <small>Distance Zone</small>
                     <strong>${escapeHtml(d.barangay)}</strong>
                </div>
                <div>
                    <small>Payment Method</small>
                    <strong>${escapeHtml(paymentLabel)}</strong>
                </div>
                ${shiftHtml}
                <div class="ticket-span-2">
                    <small>Site Address</small>
                    <strong>${escapeHtml(c.address)}</strong>
                </div>
            </div>
            <div class="ticket-items">${itemsHtml}</div>
            <div class="ticket-total-row">
                <span>Total Estimate</span>
                <span>${escapeHtml(d.total)}</span>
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
            if (!state.lastTicket?.ticketId) return;

            saveRefBtn.disabled = true;
            try {
                await DbService.savePaymentReference(state.lastTicket.ticketId, refVal);
                state.lastTicket.paymentRef = refVal;
                saveLastTicketToStorage(state.lastTicket);
                renderSavedTicketBanner();
                if (statusEl) {
                    statusEl.style.color = '#047857';
                    statusEl.textContent = `Saved Ref #: ${refVal}`;
                }
                showToast('Payment reference attached to your ticket!', 'success');
            } catch (_) {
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

const LAST_TICKET_STORAGE_KEY = 'gbc_last_active_ticket';

function saveLastTicketToStorage(ticket) {
    try {
        if (!ticket || !ticket.ticketId) return;
        const safeCopy = JSON.parse(JSON.stringify(ticket));
        if (safeCopy.details && Array.isArray(safeCopy.details.photoUrls)) {
            safeCopy.details.photoUrls = [];
        }
        localStorage.setItem(LAST_TICKET_STORAGE_KEY, JSON.stringify({
            savedAt: Date.now(),
            ticket: safeCopy
        }));
    } catch (_) {}
}

function loadLastTicketFromStorage() {
    try {
        const raw = localStorage.getItem(LAST_TICKET_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed?.ticket?.ticketId) return null;
        if (Date.now() - Number(parsed.savedAt || 0) > 48 * 60 * 60 * 1000) {
            localStorage.removeItem(LAST_TICKET_STORAGE_KEY);
            return null;
        }
        return parsed.ticket;
    } catch (_) {
        return null;
    }
}

function renderSavedTicketBanner() {
    const banner = document.getElementById('active-ticket-banner');
    if (!banner) return;
    if (!state.lastTicket?.ticketId) {
        banner.style.display = 'none';
        return;
    }
    const titleEl = document.getElementById('active-ticket-banner-title');
    const subEl = document.getElementById('active-ticket-banner-sub');
    const isCod = state.lastTicket.details?.paymentMethod === 'COD';
    const hasRef = Boolean(state.lastTicket.paymentRef);

    if (titleEl) {
        titleEl.textContent = `Active Ticket: ${state.lastTicket.ticketId} (${state.lastTicket.serviceType})`;
    }
    if (subEl) {
        subEl.textContent = isCod
            ? 'Cash on Delivery • Tap to view or share your dispatch ticket.'
            : hasRef
                ? `GCash Ref #${state.lastTicket.paymentRef} saved • Tap to view or share.`
                : 'Tap to scan GCash QR, attach your Ref #, or share with dispatch.';
    }
    banner.style.display = 'flex';
}

function initSavedTicketBanner() {
    const saved = loadLastTicketFromStorage();
    if (saved) {
        state.lastTicket = saved;
        renderSavedTicketBanner();
    }

    const reopenBtn = document.getElementById('btn-reopen-ticket');
    if (reopenBtn) {
        reopenBtn.addEventListener('click', () => {
            if (state.lastTicket) renderReceiptModal(state.lastTicket);
        });
    }

    const dismissBtn = document.getElementById('btn-dismiss-ticket');
    if (dismissBtn) {
        dismissBtn.addEventListener('click', () => {
            try {
                localStorage.removeItem(LAST_TICKET_STORAGE_KEY);
            } catch (_) {}
            state.lastTicket = null;
            renderSavedTicketBanner();
        });
    }
}

function buildShareMessage(t) {
    const c = t.customer || {};
    const d = t.details || {};
    const lines = [
        `GBC DAVAO DISPATCH TICKET: ${t.ticketId}`,
        `Service: ${t.serviceType}`,
        `Name: ${c.name} (${c.phone})`,
        `Date: ${formatOrderDateRange(t)}`,
        ...(formatShiftText(t) ? [`Schedule: ${formatShiftText(t)}`] : []),
        `Location: ${d.barangay} - ${c.address}`,
        ...(d.pinnedCoords ? [`Map Pin: https://maps.google.com/?q=${d.pinnedCoords.lat},${d.pinnedCoords.lng}`] : []),
        '---',
        ...(d.items || []).map(i => `• ${i.label}: ${typeof i.amount === 'number' ? formatPeso(i.amount) : i.amount}`),
        `Total Estimate: ${d.total}`,
        `Payment: ${d.paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : 'GCash / Bank Transfer'}${t.paymentRef ? ` (Ref: ${t.paymentRef})` : ''}`,
        ...(c.notes ? [`Notes: ${c.notes}`] : [])
    ];
    return lines.join('\n');
}

function wrapCanvasText(ctx, text, maxWidth) {
    const words = String(text ?? '').split(/\s+/).filter(Boolean);
    if (words.length === 0) return ['—'];
    const lines = [];
    let current = words[0];

    for (let i = 1; i < words.length; i++) {
        const test = `${current} ${words[i]}`;
        if (ctx.measureText(test).width <= maxWidth) {
            current = test;
        } else {
            lines.push(current);
            current = words[i];
        }
    }
    lines.push(current);
    return lines;
}

function drawRoundedBox(ctx, x, y, w, h, r, fill, stroke) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
    }
    if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 1;
        ctx.stroke();
    }
}

function getScheduleVisualRows(t) {
    if (!t || t.type === 'rental' || !t.shift) return [];
    const tier = Number(t.tier) || (t.farZone ? 3 : 1);

    if (Array.isArray(t.schedule) && t.schedule.length > 0) {
        return t.schedule.map(slice => {
            const dateLabel = formatCompactScheduleDate(slice.date);
            const badges = [];
            if (tier === 3) {
                const loads = Number(slice.am || 0);
                badges.push({
                    text: `Full Day • ${loads} ${loads === 1 ? 'load' : 'loads'}`,
                    bg: '#16285C',
                    border: '#16285C',
                    color: '#FFFFFF'
                });
            } else {
                if (slice.am > 0) {
                    badges.push({
                        text: `Morning ×${slice.am}`,
                        bg: '#FFFBEB',
                        border: '#FDE68A',
                        color: '#B45309'
                    });
                }
                if (slice.pm > 0) {
                    badges.push({
                        text: `Afternoon ×${slice.pm}`,
                        bg: '#EFF6FF',
                        border: '#BFDBFE',
                        color: '#1D4ED8'
                    });
                }
            }
            return { dateLabel, badges };
        });
    }

    const fallback = formatShiftText(t);
    if (!fallback) return [];
    return [{
        dateLabel: formatCompactScheduleDate(t.startDate || t.preferredDate || t.details?.date),
        badges: [{
            text: fallback,
            bg: '#FFFBEB',
            border: '#FDE68A',
            color: '#B45309'
        }]
    }];
}

function downloadQuotePng(t) {
    const c = t.customer || {};
    const d = t.details || {};
    const items = d.items || [];

    const canvas = document.createElement('canvas');
    const width = 760;
    const padX = 40;
    const valX = 175;
    const valMaxWidth = width - padX - valX;
    const lineHeight = 22;

    const scheduleRows = getScheduleVisualRows(t);
    const metaRows = [
        ['Customer:', `${c.name || '—'} (${c.phone || '—'})`],
        ...(scheduleRows.length > 0 ? [['Schedule:', '__SCHEDULE__']] : []),
        ['Distance Zone:', d.barangay || '—'],
        ['Site Address:', c.address || '—'],
        ...(d.pinnedCoords ? [['GPS Pin:', `${Number(d.pinnedCoords.lat).toFixed(5)}, ${Number(d.pinnedCoords.lng).toFixed(5)}`]] : []),
        ['Payment:', `${d.paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : 'GCash / Bank Transfer'}${t.paymentRef ? ' • Ref: ' + t.paymentRef : ''}`],
        ...(c.notes ? [['Site Notes:', c.notes]] : [])
    ];

    // Pre-measure wrapped lines & schedule row heights so canvas scales cleanly
    const measureCtx = canvas.getContext('2d');
    if (!measureCtx) return;
    measureCtx.font = '700 15px Inter, sans-serif';
    const measuredMeta = metaRows.map(([label, val]) => {
        if (val === '__SCHEDULE__') {
            return { label, isSchedule: true, rows: scheduleRows };
        }
        return {
            label,
            isSchedule: false,
            lines: wrapCanvasText(measureCtx, val, valMaxWidth)
        };
    });

    const schedRowH = 36;
    const schedRowGap = 6;
    const metaBlockHeight = measuredMeta.reduce((sum, row) => {
        if (row.isSchedule) {
            return sum + row.rows.length * schedRowH + Math.max(0, row.rows.length - 1) * schedRowGap + 14;
        }
        return sum + row.lines.length * lineHeight + 12;
    }, 0);
    const itemsBlockHeight = Math.max(1, items.length) * 34;
    const height = 242 + metaBlockHeight + 44 + itemsBlockHeight + 132;

    const dpr = Math.min(window.devicePixelRatio || 2, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);

    // Top Royal Navy Header
    ctx.fillStyle = '#1E3577';
    ctx.fillRect(0, 0, width, 128);

    ctx.fillStyle = '#F59E0B';
    ctx.font = 'bold 13px Inter, sans-serif';
    ctx.fillText('OFFICIAL DISPATCH ESTIMATE & TICKET', padX, 42);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '800 29px Plus Jakarta Sans, Inter, sans-serif';
    ctx.fillText('GBC DAVAO SUPPLY & HAULING', padX, 80);

    ctx.fillStyle = '#CBD5E1';
    ctx.font = '500 14px Inter, sans-serif';
    ctx.fillText('Purok 8, Waan, Davao City  •  0917 434 7647 / 0993 967 6948', padX, 106);

    // Ticket Pill
    ctx.fillStyle = '#FFFBEB';
    ctx.fillRect(padX, 150, width - padX * 2, 52);
    ctx.strokeStyle = '#FDE68A';
    ctx.lineWidth = 2;
    ctx.strokeRect(padX, 150, width - padX * 2, 52);

    ctx.fillStyle = '#0E1116';
    ctx.font = 'bold 17px Inter, sans-serif';
    ctx.fillText(`Ticket ID: ${t.ticketId}`, 58, 182);

    ctx.fillStyle = '#047857';
    ctx.textAlign = 'right';
    ctx.fillText(`${String(t.serviceType || '').toUpperCase()} • ${formatOrderDateRange(t)}`, width - 58, 182);
    ctx.textAlign = 'left';

    // Customer & Site Info
    let y = 242;
    measuredMeta.forEach(item => {
        ctx.fillStyle = '#64748B';
        ctx.font = '600 14px Inter, sans-serif';
        ctx.fillText(item.label, padX, y);

        if (item.isSchedule) {
            let rowTop = y - 16;
            item.rows.forEach(row => {
                // Card row matching the booking/receipt schedule rows
                drawRoundedBox(ctx, valX, rowTop, valMaxWidth, schedRowH, 8, '#F8FAFC', '#E2E8F0');

                // Date label on the left (e.g., "Today · Dec 15")
                ctx.fillStyle = '#0E1116';
                ctx.font = '700 13.5px Inter, sans-serif';
                ctx.fillText(row.dateLabel, valX + 12, rowTop + 23);

                // Shift pills aligned on the right (Morning ×2, Afternoon ×2)
                ctx.font = '700 12.5px Inter, sans-serif';
                let rightCursor = valX + valMaxWidth - 10;
                for (let i = row.badges.length - 1; i >= 0; i--) {
                    const b = row.badges[i];
                    const pillW = Math.ceil(ctx.measureText(b.text).width) + 20;
                    const pillH = 24;
                    const pillX = rightCursor - pillW;
                    const pillY = rowTop + (schedRowH - pillH) / 2;

                    drawRoundedBox(ctx, pillX, pillY, pillW, pillH, 6, b.bg, b.border);
                    ctx.fillStyle = b.color;
                    ctx.fillText(b.text, pillX + 10, pillY + 16);

                    rightCursor = pillX - 6;
                }

                rowTop += schedRowH + schedRowGap;
            });
            y = rowTop - schedRowGap + 24;
        } else {
            ctx.fillStyle = '#0E1116';
            ctx.font = '700 15px Inter, sans-serif';
            item.lines.forEach((line, idx) => {
                ctx.fillText(line, valX, y + idx * lineHeight);
            });
            y += item.lines.length * lineHeight + 12;
        }
    });

    // Divider
    y += 8;
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(width - padX, y);
    ctx.stroke();
    y += 32;

    // Line Items
    items.forEach(item => {
        ctx.fillStyle = '#334155';
        ctx.font = '500 15px Inter, sans-serif';
        ctx.fillText(item.label, padX, y);

        ctx.fillStyle = '#0E1116';
        ctx.font = '700 15px Inter, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(typeof item.amount === 'number' ? formatPeso(item.amount) : String(item.amount), width - padX, y);
        ctx.textAlign = 'left';
        y += 34;
    });

    // Total Bar
    y += 8;
    ctx.fillStyle = '#ECFDF5';
    ctx.fillRect(padX, y, width - padX * 2, 62);
    ctx.strokeStyle = '#A7F3D0';
    ctx.strokeRect(padX, y, width - padX * 2, 62);

    ctx.fillStyle = '#0E1116';
    ctx.font = '800 18px Inter, sans-serif';
    ctx.fillText('TOTAL ESTIMATE', 60, y + 38);

    ctx.fillStyle = '#047857';
    ctx.font = '800 22px Plus Jakarta Sans, Inter, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(d.total, width - 60, y + 39);
    ctx.textAlign = 'left';

    // Footer Note
    y += 86;
    ctx.fillStyle = '#64748B';
    ctx.font = '500 12px Inter, sans-serif';
    ctx.fillText('Generated via GBC Davao Online Dispatch • Present this ticket ID when confirming schedule.', padX, y);

    const link = document.createElement('a');
    link.download = `${t.ticketId}-GBC-Quote.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    showToast('Official Quote PNG downloaded!', 'success');
}