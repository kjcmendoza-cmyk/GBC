import {
    DEMO_MODE,
    DbService,
    AuthService,
    getManilaNow,
    getFreeTrucks,
    getOrderShiftLabel
} from './firebase-config.js';
import { DefaultData } from './davao-data.js';

const adminState = {
    orders: [],
    ticketStatuses: {},
    availability: {},
    blockedDates: [],
    settings: {
        barangays: [...DefaultData.barangays],
        materials: DefaultData.materials.map(m => ({ ...m })),
        rates: { ...DefaultData.rates },
        fleet: { ...DefaultData.fleet }
    },
    alertsEnabled: false,
    initialOrdersLoaded: false,
    knownOrderIds: new Set(),
    unreadNewOrders: 0,
    calendarMonth: '',
    selectedCalendarDate: ''
};

let unsubOrders = null;
let unsubTickets = null;
let unsubAvail = null;
let adminToastTimer = null;
const pendingStatusUpdates = new Set();

// =========================================
// HELPERS & NORMALIZATION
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

function parseNumericPeso(val) {
    if (typeof val === 'number') return val;
    const match = String(val ?? '').match(/-?\d[\d,]*(?:\.\d+)?/);
    if (!match) return 0;
    const num = parseFloat(match[0].replace(/,/g, ''));
    return Number.isFinite(num) ? num : 0;
}

// Dispatch dates always follow Davao (Asia/Manila) time, whatever the device is set to.
function getLocalISODate(offsetDays = 0) {
    return getManilaNow(new Date(Date.now() + offsetDays * 86400000)).date;
}

function formatReadableDate(isoDate) {
    if (!isoDate) return '—';
    const [y, m, d] = String(isoDate).split('-').map(Number);
    if (!y || !m || !d) return isoDate;
    return new Date(y, m - 1, d).toLocaleDateString('en-PH', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    });
}

function formatShortDate(isoDate) {
    if (!isoDate) return '—';
    const [y, m, d] = String(isoDate).split('-').map(Number);
    if (!y || !m || !d) return isoDate;
    return new Date(y, m - 1, d).toLocaleDateString('en-PH', {
        month: 'short',
        day: 'numeric'
    });
}

function formatOrderDateSpan(order) {
    const start = order.startDate || order.preferredDate;
    const end = order.endDate || start;
    if (!start) return '—';
    if (!end || end === start) return formatReadableDate(start);
    return `${formatReadableDate(start)} – ${formatReadableDate(end)}`;
}

function formatOrderScheduleSummary(order) {
    if (!Array.isArray(order.schedule) || order.schedule.length <= 1) return '';
    const isTier3 = Number(order.tier) === 3 || Boolean(order.farZone);
    return order.schedule.map(slice => {
        const dayLabel = formatShortDate(slice.date);
        if (isTier3) {
            const loads = Number(slice.am || 0);
            return `${dayLabel}: ${loads} ${loads === 1 ? 'load' : 'loads'} (Full Day)`;
        }
        const parts = [];
        if (slice.am > 0) parts.push(`AM ×${slice.am}`);
        if (slice.pm > 0) parts.push(`PM ×${slice.pm}`);
        return `${dayLabel}: ${parts.join(' + ')}`;
    }).join(' • ');
}

function showAdminToast(message, type = 'default') {
    const toast = document.getElementById('admin-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = 'app-toast show' + (type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : '');
    clearTimeout(adminToastTimer);
    adminToastTimer = setTimeout(() => {
        toast.classList.remove('show');
    }, 3400);
}

window.closeModal = function (id) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
};

window.openPhotoLightbox = function (url) {
    const modal = document.getElementById('photo-lightbox-modal');
    const img = document.getElementById('photo-lightbox-img');
    if (modal && img) {
        img.src = url;
        modal.style.display = 'flex';
    }
};

function playNewOrderChime() {
    if (!adminState.alertsEnabled) return;
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(660, ctx.currentTime);
        osc.frequency.setValueAtTime(880, ctx.currentTime + 0.14);
        gain.gain.setValueAtTime(0.14, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.42);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.44);
    } catch (_) {
        // Ignore browser autoplay restrictions until interacted
    }
}

function normalizeBooking(raw) {
    const d = raw.details || {};
    const c = raw.customer || {};
    const rawType = String(raw.type || raw.serviceType || 'supply').toLowerCase();
    const serviceLabel = rawType === 'rental'
        ? 'Rental'
        : rawType === 'hauling'
            ? 'Hauling'
            : 'Supply';

    const ticketId = raw.ticketId || raw.id;
    const statusRef = adminState.ticketStatuses[ticketId]?.paymentRef;
    const paymentRef = (statusRef || raw.paymentRef || '').trim();
    const totalEstimate = d.total || raw.totalEstimate || formatPeso(raw.totalAmount || 0);

    return {
        ...raw,
        id: raw.id,
        ticketId,
        type: rawType,
        serviceType: serviceLabel,
        status: raw.status || 'pending',
        startDate: raw.startDate || d.date || raw.preferredDate || '',
        endDate: raw.endDate || raw.startDate || d.date || raw.preferredDate || '',
        preferredDate: raw.startDate || d.date || raw.preferredDate || '',
        schedule: Array.isArray(raw.schedule) ? raw.schedule : null,
        tier: Number(raw.tier) || (raw.farZone ? 3 : 1),
        customerName: c.name || raw.customerName || 'Customer',
        customerPhone: c.phone || raw.customerPhone || '',
        barangay: d.barangay || raw.barangay || '',
        address: c.address || raw.address || '',
        notes: c.notes || raw.notes || '',
        qtyOrDays: rawType === 'rental'
            ? Math.max(1, Number(d.days || raw.totalLoads || 1))
            : Math.max(1, Number(d.qty || raw.totalLoads || 1)),
        materialSummary: d.material || raw.materialSummary || '',
        wasteType: d.wasteType || raw.wasteType || '',
        jobType: d.jobType || raw.jobType || '',
        items: Array.isArray(d.items) ? d.items : (Array.isArray(raw.items) ? raw.items : []),
        totalEstimate,
        numericTotal: typeof raw.totalAmount === 'number' ? raw.totalAmount : parseNumericPeso(totalEstimate),
        paymentMethod: d.paymentMethod || raw.paymentMethod || 'GCash',
        paymentRef,
        driver: raw.driver || raw.driverAssigned || '',
        pinnedCoords: d.pinnedCoords || raw.pinnedCoords || null,
        photoUrls: Array.isArray(d.photoUrls) ? d.photoUrls : (Array.isArray(raw.photoUrls) ? raw.photoUrls : [])
    };
}

// =========================================
// INITIALIZATION & AUTH
// =========================================
document.addEventListener('DOMContentLoaded', () => {
    initAuth();
    initAdminTabs();
    initFilters();
    initBlockForm();
    initEditQuoteForm();
    initSettingsForm();
    initAlertToggle();
    initResetHistory();
});

function initAuth() {
    const loginScreen = document.getElementById('login-screen');
    const dashboard = document.getElementById('admin-dashboard');
    const loginForm = document.getElementById('login-form');
    const loginError = document.getElementById('login-error');
    const logoutBtn = document.getElementById('btn-logout');

    if (loginForm) {
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const email = document.getElementById('admin-email')?.value.trim() || '';
            const password = document.getElementById('admin-password')?.value || '';
            const btn = loginForm.querySelector('button[type="submit"]');

            if (loginError) loginError.style.display = 'none';
            if (btn) {
                btn.disabled = true;
                btn.textContent = 'Signing in...';
            }

            try {
                await AuthService.login(email, password);
                if (DEMO_MODE) {
                    localStorage.setItem('gbc_admin_auth', 'true');
                    if (loginScreen) loginScreen.style.display = 'none';
                    if (dashboard) dashboard.style.display = 'block';
                    startRealtimeListeners();
                }
            } catch (_) {
                if (loginError) {
                    loginError.textContent = 'Invalid dispatch credentials. Please verify your email and password.';
                    loginError.style.display = 'block';
                }
            } finally {
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = 'Sign In to Dispatch';
                }
            }
        });
    }

    if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
            if (DEMO_MODE) {
                localStorage.removeItem('gbc_admin_auth');
                if (loginScreen) loginScreen.style.display = 'flex';
                if (dashboard) dashboard.style.display = 'none';
                stopRealtimeListeners();
                return;
            }
            await AuthService.logout();
        });
    }

    AuthService.onAuthChange((user) => {
        if (user) {
            if (loginScreen) loginScreen.style.display = 'none';
            if (dashboard) dashboard.style.display = 'block';
            startRealtimeListeners();
        } else {
            if (loginScreen) loginScreen.style.display = 'flex';
            if (dashboard) dashboard.style.display = 'none';
            stopRealtimeListeners();
        }
    });
}

function initAdminTabs() {
    const buttons = document.querySelectorAll('.admin-tab-nav .tab-btn');
    const contents = document.querySelectorAll('.tab-content');

    buttons.forEach(btn => {
        btn.addEventListener('click', () => {
            const target = btn.dataset.target;
            buttons.forEach(b => b.classList.remove('active'));
            contents.forEach(c => c.classList.remove('active'));
            btn.classList.add('active');
            document.getElementById(target)?.classList.add('active');
        });
    });
}

function injectAdminEnhancementStyles() {
    if (document.getElementById('admin-calendar-alert-styles')) return;
    const style = document.createElement('style');
    style.id = 'admin-calendar-alert-styles';
    style.textContent = `
        .alert-count-badge {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-width: 20px;
            height: 20px;
            padding: 0 6px;
            border-radius: 999px;
            background: #F59E0B;
            color: #0E1116;
            font-size: 0.72rem;
            font-weight: 800;
            margin-left: 4px;
        }
        #btn-toggle-alerts.has-new-alert {
            border-color: #F59E0B !important;
            background: rgba(245, 158, 11, 0.2) !important;
            animation: alertBellPulse 1.4s ease-in-out infinite;
        }
        @keyframes alertBellPulse {
            0%, 100% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.55); }
            50% { box-shadow: 0 0 0 6px rgba(245, 158, 11, 0); }
        }
        .new-order-banner {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 0.75rem;
            flex-wrap: wrap;
            background: #FFFBEB;
            border: 1.5px solid #F59E0B;
            border-radius: 12px;
            padding: 0.75rem 1rem;
            margin-bottom: 1rem;
            color: #78350F;
            font-size: 0.86rem;
        }
        .new-order-banner-actions {
            display: flex;
            align-items: center;
            gap: 0.5rem;
        }
        .cal-shell {
            background: #FFFFFF;
            border: 1px solid #E2E8F0;
            border-radius: 14px;
            padding: 1rem;
        }
        .cal-topbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 0.75rem;
            flex-wrap: wrap;
            margin-bottom: 0.9rem;
        }
        .cal-month-title {
            font-size: 1.08rem;
            font-weight: 800;
            color: #0E1116;
            margin: 0;
        }
        .cal-nav-group {
            display: flex;
            align-items: center;
            gap: 0.4rem;
        }
        .cal-nav-btn {
            padding: 0.4rem 0.72rem;
            border-radius: 8px;
            border: 1px solid #CBD5E1;
            background: #F8FAFC;
            color: #1E293B;
            font-size: 0.8rem;
            font-weight: 700;
            cursor: pointer;
        }
        .cal-nav-btn:hover { background: #E2E8F0; }
        .cal-weekdays, .cal-grid {
            display: grid;
            grid-template-columns: repeat(7, minmax(0, 1fr));
            gap: 6px;
        }
        .cal-weekdays {
            margin-bottom: 6px;
            text-align: center;
            font-size: 0.74rem;
            font-weight: 700;
            color: #64748B;
            text-transform: uppercase;
        }
        .cal-cell {
            min-height: 86px;
            border: 1px solid #E2E8F0;
            border-radius: 10px;
            padding: 6px;
            background: #FFFFFF;
            cursor: pointer;
            display: flex;
            flex-direction: column;
            gap: 4px;
            transition: border-color 0.15s ease, background 0.15s ease;
        }
        .cal-cell:hover { border-color: #94A3B8; background: #F8FAFC; }
        .cal-cell.is-muted { background: #F8FAFC; opacity: 0.55; }
        .cal-cell.is-today { border-color: #1E3577; }
        .cal-cell.is-selected { border: 2px solid #F59E0B; background: #FFFBEB; }
        .cal-cell-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            font-size: 0.78rem;
            font-weight: 700;
            color: #1E293B;
        }
        .cal-block-dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            background: #DC2626;
        }
        .cal-event-pill {
            font-size: 0.68rem;
            font-weight: 700;
            padding: 2px 5px;
            border-radius: 5px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .cal-event-pill.st-pending { background: #FEF3C7; color: #92400E; }
        .cal-event-pill.st-confirmed { background: #DBEAFE; color: #1E40AF; }
        .cal-event-pill.st-completed { background: #D1FAE5; color: #065F46; }
        .cal-more-tag {
            font-size: 0.67rem;
            font-weight: 700;
            color: #475569;
        }
        .cal-day-drawer {
            margin-top: 1rem;
            padding-top: 0.9rem;
            border-top: 1px solid #E2E8F0;
        }
        .cal-day-drawer-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 0.5rem;
            flex-wrap: wrap;
            margin-bottom: 0.65rem;
        }
        .cal-agenda-list {
            display: grid;
            gap: 0.5rem;
        }
        .cal-agenda-item {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 0.75rem;
            flex-wrap: wrap;
            padding: 0.65rem 0.8rem;
            border-radius: 10px;
            border: 1px solid #E2E8F0;
            background: #F8FAFC;
            font-size: 0.82rem;
        }
        @media (max-width: 640px) {
            .cal-cell { min-height: 64px; padding: 4px; }
            .cal-event-pill { font-size: 0.62rem; padding: 1px 4px; }
        }
    `;
    document.head.appendChild(style);
}

function updateAlertIndicator() {
    const btn = document.getElementById('btn-toggle-alerts');
    const badge = document.getElementById('pending-alert-badge');
    const banner = document.getElementById('new-order-alert-banner');
    const pendingCount = getNormalizedOrders().filter(o => o.status === 'pending').length;

    if (badge) {
        badge.textContent = String(pendingCount);
        badge.style.display = pendingCount > 0 ? 'inline-flex' : 'none';
    }
    if (btn) {
        btn.classList.toggle('has-new-alert', adminState.unreadNewOrders > 0);
    }
    if (banner) {
        if (adminState.unreadNewOrders > 0) {
            const count = adminState.unreadNewOrders;
            banner.style.display = 'flex';
            banner.innerHTML = `
                <div>
                    <strong>New Dispatch Alert:</strong> ${count} new pending ${count === 1 ? 'order' : 'orders'} received.
                </div>
                <div class="new-order-banner-actions">
                    <button type="button" class="btn btn-primary" id="btn-view-new-orders">View Pending</button>
                    <button type="button" class="btn btn-secondary" id="btn-dismiss-new-alert">Dismiss</button>
                </div>
            `;
            document.getElementById('btn-view-new-orders')?.addEventListener('click', () => {
                adminState.unreadNewOrders = 0;
                const statusSel = document.getElementById('status-filter');
                if (statusSel) statusSel.value = 'pending';
                document.querySelector('.admin-tab-nav .tab-btn[data-target="admin-orders"]')?.click();
                renderDashboard();
            });
            document.getElementById('btn-dismiss-new-alert')?.addEventListener('click', () => {
                adminState.unreadNewOrders = 0;
                updateAlertIndicator();
            });
        } else {
            banner.style.display = 'none';
        }
    }
}

function initAlertToggle() {
    injectAdminEnhancementStyles();
    const btn = document.getElementById('btn-toggle-alerts');
    if (!btn) return;

    btn.addEventListener('click', async () => {
        adminState.alertsEnabled = !adminState.alertsEnabled;
        adminState.unreadNewOrders = 0;
        const label = document.getElementById('alert-bell-label');
        const icon = document.getElementById('alert-bell-icon');
        if (label) {
            label.textContent = adminState.alertsEnabled ? 'Alerts: Active' : 'Alerts: Muted';
        }
        if (icon) {
            icon.innerHTML = adminState.alertsEnabled
                ? '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>'
                : '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><line x1="1" y1="1" x2="23" y2="23"/>';
        }
        updateAlertIndicator();
        if (adminState.alertsEnabled) {
            if ('Notification' in window && Notification.permission === 'default') {
                try { await Notification.requestPermission(); } catch (_) {}
            }
            playNewOrderChime();
            showAdminToast('Live audio & visual dispatch alerts enabled.', 'success');
        } else {
            showAdminToast('Audio dispatch alerts muted.');
        }
    });
}

// =========================================
// REALTIME LISTENERS & INITIAL DATA LOAD
// =========================================
async function startRealtimeListeners() {
    stopRealtimeListeners();
    adminState.initialOrdersLoaded = false;
    adminState.knownOrderIds.clear();

    try {
        const [remoteSettings, blocked] = await Promise.all([
            DbService.getSettings(),
            DbService.getBlockedDates()
        ]);

        if (remoteSettings) {
            adminState.settings = {
                ...adminState.settings,
                ...remoteSettings,
                rates: { ...DefaultData.rates, ...(remoteSettings.rates || {}) },
                fleet: { ...DefaultData.fleet, ...(remoteSettings.fleet || {}) },
                materials: Array.isArray(remoteSettings.materials) && remoteSettings.materials.length
                    ? remoteSettings.materials.map((m, idx) => ({
                        ...(DefaultData.materials[idx] || DefaultData.materials[0]),
                        ...m,
                        inStock: m.inStock !== false
                    }))
                    : adminState.settings.materials
            };
        }
        adminState.blockedDates = Array.isArray(blocked) ? blocked : [];
        populateSettingsForm();
        renderDashboard();
    } catch (err) {
        console.warn('Error loading initial settings/blocks:', err);
    }

    unsubOrders = DbService.subscribeOrders(async (rawOrders) => {
        let hasNewPending = false;
        rawOrders.forEach(o => {
            if (adminState.initialOrdersLoaded && !adminState.knownOrderIds.has(o.id) && o.status === 'pending') {
                hasNewPending = true;
            }
            adminState.knownOrderIds.add(o.id);
        });

        adminState.orders = rawOrders;
        adminState.initialOrdersLoaded = true;

        if (hasNewPending) {
            adminState.unreadNewOrders += 1;
            playNewOrderChime();
            showAdminToast('New dispatch order received!', 'success');
            if (adminState.alertsEnabled && 'Notification' in window && Notification.permission === 'granted') {
                try {
                    new Notification('GBC Davao Dispatch', {
                        body: 'A new customer booking just arrived in the dispatch queue.',
                        icon: './gbc-logo.jpg'
                    });
                } catch (_) {}
            }
        }

        const ticketIds = rawOrders.map(o => o.ticketId || o.id).filter(Boolean);
        try {
            const fetchedStatuses = await DbService.getTicketStatuses(ticketIds);
            adminState.ticketStatuses = { ...adminState.ticketStatuses, ...fetchedStatuses };
        } catch (_) {
            // Fallback to live subscription
        }

        renderDashboard();
    });

    unsubTickets = DbService.subscribeTicketStatuses((updates) => {
        adminState.ticketStatuses = { ...adminState.ticketStatuses, ...updates };
        renderOrdersList();
    });

    unsubAvail = DbService.subscribeAvailability((avail) => {
        adminState.availability = avail || {};
        renderFleetStrip();
    });
}

function stopRealtimeListeners() {
    if (typeof unsubOrders === 'function') { unsubOrders(); unsubOrders = null; }
    if (typeof unsubTickets === 'function') { unsubTickets(); unsubTickets = null; }
    if (typeof unsubAvail === 'function') { unsubAvail(); unsubAvail = null; }
}

async function refreshBlockedDates() {
    try {
        adminState.blockedDates = await DbService.getBlockedDates();
        renderBlockedDates();
    } catch (_) {
        // Ignore refresh error
    }
}

// =========================================
// FILTERS & DASHBOARD RENDERING
// =========================================
function initFilters() {
    ['order-search', 'status-filter', 'ref-filter', 'date-filter'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', renderDashboard);
        el.addEventListener('change', renderDashboard);
    });
}

function getNormalizedOrders() {
    return adminState.orders.map(normalizeBooking);
}

function getFilteredOrders() {
    const search = (document.getElementById('order-search')?.value || '').trim().toLowerCase();
    const statusFilter = document.getElementById('status-filter')?.value || 'All';
    const refFilter = document.getElementById('ref-filter')?.value || 'all';
    const dateFilter = document.getElementById('date-filter')?.value || 'all';

    const today = getLocalISODate(0);
    const tomorrow = getLocalISODate(1);

    return getNormalizedOrders().filter(o => {
        if (statusFilter !== 'All' && o.status !== statusFilter) return false;

        const hasRef = Boolean(o.paymentRef);
        if (refFilter === 'has-ref' && !hasRef) return false;
        if (refFilter === 'no-ref' && hasRef) return false;

        const start = o.startDate || o.preferredDate;
        const end = o.endDate || start;
        if (dateFilter === 'today' && (!start || start > today || end < today)) return false;
        if (dateFilter === 'tomorrow' && (!start || start > tomorrow || end < tomorrow)) return false;
        if (dateFilter === 'upcoming' && (!end || end < today)) return false;

        if (search) {
            const haystack = [
                o.ticketId,
                o.customerName,
                o.customerPhone,
                o.barangay,
                o.address,
                o.serviceType,
                o.paymentRef,
                o.paymentMethod,
                o.driver
            ].join(' ').toLowerCase();
            if (!haystack.includes(search)) return false;
        }

        return true;
    });
}

function renderDashboard() {
    updateAlertIndicator();
    renderKpiSummary();
    renderFleetStrip();
    renderBlockedDates();
    renderOrdersList();
    renderDispatchCalendar();
}

function orderCoversDate(order, isoDate) {
    if (Array.isArray(order.schedule) && order.schedule.length > 0) {
        return order.schedule.some(s => s.date === isoDate);
    }
    const start = order.startDate || order.preferredDate;
    const end = order.endDate || start;
    return Boolean(start && start <= isoDate && end >= isoDate);
}

function renderDispatchCalendar() {
    const container = document.getElementById('dispatch-calendar-wrap');
    if (!container) return;

    const today = getLocalISODate(0);
    if (!adminState.calendarMonth) adminState.calendarMonth = today.slice(0, 7);
    if (!adminState.selectedCalendarDate) adminState.selectedCalendarDate = today;

    const [year, month] = adminState.calendarMonth.split('-').map(Number);
    const firstDay = new Date(year, month - 1, 1);
    const startWeekday = firstDay.getDay();
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthTitle = firstDay.toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });

    const activeOrders = getNormalizedOrders().filter(o => o.status !== 'cancelled');
    const blockedSet = new Set(adminState.blockedDates.map(b => b.date).filter(Boolean));

    const cells = [];
    for (let i = 0; i < startWeekday; i++) {
        cells.push('<div class="cal-cell is-muted"></div>');
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const dayOrders = activeOrders.filter(o => orderCoversDate(o, iso));
        const isBlocked = blockedSet.has(iso);
        const cls = 'cal-cell'
            + (iso === today ? ' is-today' : '')
            + (iso === adminState.selectedCalendarDate ? ' is-selected' : '');

        const pills = dayOrders.slice(0, 2).map(o => {
            const shiftTag = o.type === 'rental' ? 'PC30' : getOrderShiftLabel(o);
            return `<div class="cal-event-pill st-${escapeHtml(o.status)}">${escapeHtml(shiftTag)} · ${escapeHtml(o.customerName)}</div>`;
        }).join('');
        const more = dayOrders.length > 2 ? `<span class="cal-more-tag">+${dayOrders.length - 2} more</span>` : '';

        cells.push(`
            <div class="${cls}" data-cal-date="${iso}">
                <div class="cal-cell-head">
                    <span>${day}</span>
                    ${isBlocked ? '<span class="cal-block-dot" title="Blocked date"></span>' : ''}
                </div>
                ${pills}
                ${more}
            </div>
        `);
    }

    const selectedDate = adminState.selectedCalendarDate;
    const selectedOrders = activeOrders.filter(o => orderCoversDate(o, selectedDate));
    const selectedBlocks = adminState.blockedDates.filter(b => b.date === selectedDate);

    const agendaHtml = selectedOrders.length
        ? selectedOrders.map(o => `
            <div class="cal-agenda-item">
                <div>
                    <strong>${escapeHtml(o.ticketId)}</strong> &bull; ${escapeHtml(o.serviceType)} (${escapeHtml(getOrderShiftLabel(o))})
                    <div style="color:#475569; margin-top:2px;">
                        ${escapeHtml(o.customerName)} &bull; ${escapeHtml(o.barangay)} &bull; <strong>${escapeHtml(o.totalEstimate)}</strong>
                    </div>
                </div>
                <div style="display:flex; align-items:center; gap:0.45rem;">
                    <span class="status-badge status-${escapeHtml(o.status)}">${escapeHtml(o.status)}</span>
                    <button type="button" class="btn btn-purple-outline" onclick="openEditQuoteModal('${escapeHtml(o.id)}')">Edit</button>
                </div>
            </div>
        `).join('')
        : '<p style="color:var(--text-muted); font-size:0.84rem;">No active bookings scheduled for this date.</p>';

    const blockNotice = selectedBlocks.length
        ? `<div style="margin-bottom:0.6rem; font-size:0.8rem; color:#B91C1C; font-weight:700;">
            Blocked: ${selectedBlocks.map(b => `${b.resource === 'truck' ? 'Dump Truck' : 'PC30 Backhoe'}${b.notes ? ` (${escapeHtml(b.notes)})` : ''}`).join(', ')}
           </div>`
        : '';

    container.innerHTML = `
        <div class="cal-shell">
            <div class="cal-topbar">
                <h3 class="cal-month-title">${escapeHtml(monthTitle)}</h3>
                <div class="cal-nav-group">
                    <button type="button" class="cal-nav-btn" id="cal-prev-month">&larr; Prev</button>
                    <button type="button" class="cal-nav-btn" id="cal-today-btn">Today</button>
                    <button type="button" class="cal-nav-btn" id="cal-next-month">Next &rarr;</button>
                </div>
            </div>
            <div class="cal-weekdays">
                <div>Sun</div><div>Mon</div><div>Tue</div><div>Wed</div><div>Thu</div><div>Fri</div><div>Sat</div>
            </div>
            <div class="cal-grid">${cells.join('')}</div>

            <div class="cal-day-drawer">
                <div class="cal-day-drawer-head">
                    <strong>Schedule for ${escapeHtml(formatReadableDate(selectedDate))} (${selectedOrders.length})</strong>
                    <button type="button" class="btn btn-toolbar-card" id="cal-open-orders-btn">Filter in Live Orders</button>
                </div>
                ${blockNotice}
                <div class="cal-agenda-list">${agendaHtml}</div>
            </div>
        </div>
    `;

    const shiftMonth = (delta) => {
        const dt = new Date(year, month - 1 + delta, 1);
        adminState.calendarMonth = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
        renderDispatchCalendar();
    };

    document.getElementById('cal-prev-month')?.addEventListener('click', () => shiftMonth(-1));
    document.getElementById('cal-next-month')?.addEventListener('click', () => shiftMonth(1));
    document.getElementById('cal-today-btn')?.addEventListener('click', () => {
        adminState.calendarMonth = today.slice(0, 7);
        adminState.selectedCalendarDate = today;
        renderDispatchCalendar();
    });
    document.getElementById('cal-open-orders-btn')?.addEventListener('click', () => {
        const dateFilter = document.getElementById('date-filter');
        if (dateFilter) dateFilter.value = selectedDate === today ? 'today' : 'all';
        document.querySelector('.admin-tab-nav .tab-btn[data-target="admin-orders"]')?.click();
        renderDashboard();
    });

    container.querySelectorAll('.cal-cell[data-cal-date]').forEach(cell => {
        cell.addEventListener('click', () => {
            adminState.selectedCalendarDate = cell.dataset.calDate;
            renderDispatchCalendar();
        });
    });
}

function renderKpiSummary() {
    const container = document.getElementById('revenue-load-summary');
    if (!container) return;

    const today = getLocalISODate(0);
    let activeOrdersCount = 0;
    let todayDispatchCount = 0;
    let projectedRevenue = 0;
    let completedRevenue = 0;
    let totalActiveLoads = 0;

    getNormalizedOrders().forEach(o => {
        if (o.status === 'pending' || o.status === 'confirmed') {
            activeOrdersCount++;
            projectedRevenue += o.numericTotal;
            totalActiveLoads += o.qtyOrDays;
            const start = o.startDate || o.preferredDate;
            const end = o.endDate || start;
            if (start && start <= today && end >= today) todayDispatchCount++;
        } else if (o.status === 'completed') {
            completedRevenue += o.numericTotal;
        }
    });

    container.innerHTML = `
        <div class="kpi-grid">
            <div class="kpi-card is-amber">
                <div class="kpi-card-label">Active Dispatch Queue</div>
                <div class="kpi-card-value">${activeOrdersCount} ${activeOrdersCount === 1 ? 'Order' : 'Orders'}</div>
                <div class="kpi-card-sub">${todayDispatchCount} scheduled today &bull; ${totalActiveLoads} total loads/days</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label">Pipeline Estimate</div>
                <div class="kpi-card-value">${formatPeso(projectedRevenue)}</div>
                <div class="kpi-card-sub">Pending &amp; confirmed bookings</div>
            </div>
            <div class="kpi-card is-emerald">
                <div class="kpi-card-label">Completed Revenue</div>
                <div class="kpi-card-value">${formatPeso(completedRevenue)}</div>
                <div class="kpi-card-sub">Delivered &amp; settled tickets</div>
            </div>
        </div>
    `;
}

function renderFleetStrip() {
    const container = document.getElementById('fleet-utilization-strip');
    if (!container) return;

    const totalTrucks = Math.max(1, Number(adminState.settings.fleet?.trucks || 4));
    const totalBackhoes = Math.max(1, Number(adminState.settings.fleet?.backhoes || 2));
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    const cardsHtml = Array.from({ length: 7 }, (_, i) => {
        const iso = getLocalISODate(i);
        const [y, m, d] = iso.split('-').map(Number);
        const dt = new Date(y, m - 1, d);
        const dayName = weekdays[dt.getDay()];
        const dateLabel = `${months[dt.getMonth()]} ${d}`;

        const dayAvail = adminState.availability[iso] || {};
        const bookedBackhoes = dayAvail.fullBlockBackhoe ? totalBackhoes : Number(dayAvail.backhoes || 0);

        const freeTrucks = getFreeTrucks(dayAvail, totalTrucks);
        const availBackhoes = Math.max(0, totalBackhoes - bookedBackhoes);

        const fewestTrucks = Math.min(freeTrucks.am, freeTrucks.pm);
        const isFull = freeTrucks.am === 0 && freeTrucks.pm === 0 && availBackhoes === 0;
        const isTight = !isFull && (fewestTrucks <= 1 || availBackhoes === 0);

        const cardCls = 'fleet-day-card'
            + (i === 0 ? ' is-today' : '')
            + (isFull ? ' is-full' : isTight ? ' is-tight' : '');

        const truckPill = free => {
            const cls = free === 0 ? 'pill-full' : free === 1 ? 'pill-low' : 'pill-ok';
            return `<span class="fleet-pill ${cls}">${free}/${totalTrucks}</span>`;
        };
        const bhPillCls = availBackhoes === 0 ? 'pill-full' : 'pill-ok';

        return `
            <div class="${cardCls}">
                <div class="fleet-card-head">
                    <div class="fleet-day-left">
                        <span class="fleet-weekday">${dayName}</span>
                        ${i === 0 ? '<span class="fleet-day-tag tag-today">Today</span>' : ''}
                        ${i === 1 ? '<span class="fleet-day-tag tag-tomorrow">Tmrw</span>' : ''}
                    </div>
                    <span class="fleet-date-label">${dateLabel}</span>
                </div>
                <div class="fleet-metric-list">
                    <div class="fleet-metric-row">
                        <span class="fleet-metric-name">AM Trucks</span>
                        ${truckPill(freeTrucks.am)}
                    </div>
                    <div class="fleet-metric-row">
                        <span class="fleet-metric-name">PM Trucks</span>
                        ${truckPill(freeTrucks.pm)}
                    </div>
                    <div class="fleet-metric-row">
                        <span class="fleet-metric-name">PC30</span>
                        <span class="fleet-pill ${bhPillCls}">${availBackhoes}/${totalBackhoes}</span>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = `
        <div class="fleet-panel">
            <div class="fleet-panel-header">
                <div class="fleet-panel-title">
                    <strong>7-Day Fleet Availability</strong>
                    <span>Available / Total Units</span>
                </div>
                <div class="fleet-legend">
                    <span><i class="dot dot-ok"></i> Open</span>
                    <span><i class="dot dot-tight"></i> Tight</span>
                    <span><i class="dot dot-full"></i> Full</span>
                </div>
            </div>
            <div class="fleet-cards-grid">${cardsHtml}</div>
        </div>
    `;
}

function renderBlockedDates() {
    const container = document.getElementById('blocked-dates-list');
    if (!container) return;

    const today = getLocalISODate(0);
    const activeBlocks = adminState.blockedDates.filter(b => !b.date || b.date >= today);

    if (!activeBlocks.length) {
        container.innerHTML = '';
        return;
    }

    const chips = activeBlocks.map(b => {
        const resLabel = b.resource === 'truck' ? 'Dump Truck' : 'PC30 Backhoe';
        const unitLabel = b.units === 'all' || !b.units ? 'All Units' : `${b.units} Unit`;
        const notePart = b.notes ? ` (${escapeHtml(b.notes)})` : '';
        return `
            <span class="blocked-chip">
                <strong>${formatReadableDate(b.date)}</strong> &bull; ${resLabel} (${unitLabel})${notePart}
                <button type="button" title="Remove block" onclick="removeBlockedDate('${escapeHtml(b.id)}')">&times;</button>
            </span>
        `;
    }).join('');

    container.innerHTML = `
        <div class="blocked-banner">
            <strong class="blocked-banner-title">Active Blocked Dates</strong>
            <div class="blocked-chips">${chips}</div>
        </div>
    `;
}

function renderOrdersList() {
    const container = document.getElementById('orders-list');
    if (!container) return;

    const orders = getFilteredOrders();
    if (!orders.length) {
        container.innerHTML = `
            <div class="order-card">
                <p style="text-align:center; color: var(--text-muted); padding: 1.25rem 0;">
                    No dispatch orders match your current filters.
                </p>
            </div>
        `;
        return;
    }

    container.innerHTML = orders.map(o => {
        const isRental = o.type === 'rental';
        const editBtnLabel = isRental ? 'Edit Date/₱' : 'Edit Qty/₱';
        const paymentMethodText = o.paymentMethod === 'COD'
            ? 'Cash on Delivery (COD)'
            : 'GCash / Bank Transfer';

        const mapLinkHtml = o.pinnedCoords && typeof o.pinnedCoords.lat === 'number'
            ? `<a class="map-link" href="https://maps.google.com/?q=${o.pinnedCoords.lat},${o.pinnedCoords.lng}" target="_blank" rel="noopener">Open Site Pin (${o.pinnedCoords.lat.toFixed(4)}, ${o.pinnedCoords.lng.toFixed(4)})</a>`
            : '';

        const itemsHtml = o.items.length
            ? `<ul class="order-details-list">${o.items.map(i => `<li>${escapeHtml(i.label)}: <strong>${typeof i.amount === 'number' ? formatPeso(i.amount) : escapeHtml(i.amount)}</strong></li>`).join('')}</ul>`
            : `<p>${escapeHtml(o.materialSummary || o.wasteType || o.jobType || `${o.qtyOrDays} ${isRental ? 'day(s)' : 'load(s)'}`)}</p>`;

        const photosHtml = o.photoUrls.length
            ? `<div class="photo-preview-grid" style="margin-top:8px;">
                ${o.photoUrls.map(url => `<img src="${escapeHtml(url)}" alt="Site photo" style="cursor:pointer;" onclick="openPhotoLightbox('${escapeHtml(url)}')">`).join('')}
               </div>`
            : '';

        // Rentals and legacy bookings hold the whole day.
        const isMultiDay = Array.isArray(o.schedule) && o.schedule.length > 1;
        const shiftLabel = isMultiDay ? `${o.schedule.length}-Day Plan` : getOrderShiftLabel(o);
        const shiftClass = shiftLabel === 'AM' ? 'shift-am' : shiftLabel === 'PM' ? 'shift-pm' : 'shift-full';
        const multiDaySummary = formatOrderScheduleSummary(o);

        return `
            <article class="order-card status-border-${escapeHtml(o.status)}">
                <div class="order-header">
                    <div class="order-title-group">
                        <span class="order-ticket-id">${escapeHtml(o.ticketId)}</span>
                        <span class="order-type-pill">${escapeHtml(o.serviceType)}</span>
                        <span class="order-type-pill">${escapeHtml(formatOrderDateSpan(o))}</span>
                        <span class="order-type-pill shift-pill ${shiftClass}">${escapeHtml(shiftLabel)}</span>
                    </div>
                    <span class="status-badge status-${escapeHtml(o.status)}">${escapeHtml(o.status)}</span>
                </div>

                <div class="order-body-grid">
                    <div>
                        <div class="order-col-label">Customer &amp; Site</div>
                        <p><strong>${escapeHtml(o.customerName)}</strong> &bull; <a href="tel:${escapeHtml(o.customerPhone)}">${escapeHtml(o.customerPhone)}</a></p>
                        <p><strong>Barangay:</strong> ${escapeHtml(o.barangay)}</p>
                        <p><strong>Address:</strong> ${escapeHtml(o.address)}</p>
                        ${o.notes ? `<p><strong>Notes:</strong> ${escapeHtml(o.notes)}</p>` : ''}
                        ${mapLinkHtml ? `<p style="margin-top:6px;">${mapLinkHtml}</p>` : ''}
                        ${photosHtml}
                    </div>

                    <div>
                        <div class="order-col-label">Scope &amp; Payment</div>
                        ${itemsHtml}
                        ${multiDaySummary ? `<p style="margin-top:4px; font-size:0.8rem; color:#1E3577;"><strong>Schedule:</strong> ${escapeHtml(multiDaySummary)}</p>` : ''}
                        ${o.type === 'supply' && o.materialSummary ? `<p style="margin-top:4px; font-size:0.8rem; color:var(--text-muted);"><strong>Summary:</strong> ${escapeHtml(o.materialSummary)}</p>` : ''}
                        <p style="margin-top:6px;"><strong>Total Estimate:</strong> <span style="color:var(--green-hover); font-weight:800;">${escapeHtml(o.totalEstimate)}</span></p>
                        <p><strong>Payment:</strong> ${escapeHtml(paymentMethodText)} ${o.paymentRef ? `<span class="paid-ref">Ref: ${escapeHtml(o.paymentRef)}</span>` : ''}</p>

                        <div class="driver-assign-bar">
                            <input type="text" id="driver-input-${escapeHtml(o.id)}" placeholder="Assign driver / plate #..." value="${escapeHtml(o.driver)}">
                            <button type="button" class="btn btn-purple-outline" onclick="saveDriverAssignment('${escapeHtml(o.id)}')">Save Driver</button>
                        </div>
                    </div>
                </div>

                <div class="order-actions-bar">
                    ${o.status === 'pending' ? `<button type="button" class="btn btn-primary" onclick="updateOrderStatus('${escapeHtml(o.id)}', 'confirmed', this)">Confirm Order</button>` : ''}
                    ${o.status === 'confirmed' ? `<button type="button" class="btn btn-primary" onclick="updateOrderStatus('${escapeHtml(o.id)}', 'completed', this)">Mark Completed</button>` : ''}
                    <button type="button" class="btn btn-purple-outline" onclick="openEditQuoteModal('${escapeHtml(o.id)}')">${editBtnLabel}</button>
                    ${o.status !== 'cancelled' && o.status !== 'completed' ? `<button type="button" class="btn btn-secondary" onclick="updateOrderStatus('${escapeHtml(o.id)}', 'cancelled', this)">Cancel &amp; Free Slot</button>` : ''}
                </div>
            </article>
        `;
    }).join('');
}

// =========================================
// ORDER MUTATIONS & EDIT QUOTE MODAL
// =========================================
window.updateOrderStatus = async function (orderId, newStatus, button) {
    if (pendingStatusUpdates.has(orderId)) return;
    pendingStatusUpdates.add(orderId);
    if (button) button.disabled = true;

    try {
        await DbService.updateOrderStatus(orderId, newStatus);
        if (DEMO_MODE) {
            adminState.orders = await DbService.getOrders();
            adminState.availability = await DbService.getAvailability();
            renderDashboard();
        }
        showAdminToast(`Order marked as ${newStatus}.`, 'success');
    } catch (_) {
        showAdminToast('Failed to update order status.', 'error');
    } finally {
        pendingStatusUpdates.delete(orderId);
        if (button) button.disabled = false;
    }
};

window.saveDriverAssignment = async function (orderId) {
    const input = document.getElementById(`driver-input-${orderId}`);
    const val = input ? input.value.trim() : '';
    try {
        await DbService.assignOrderDriver(orderId, val);
        if (DEMO_MODE) {
            adminState.orders = await DbService.getOrders();
            renderOrdersList();
        }
        showAdminToast(val ? `Assigned to ${val}` : 'Driver assignment cleared.', 'success');
    } catch (_) {
        showAdminToast('Could not save driver assignment.', 'error');
    }
};

window.openEditQuoteModal = function (orderId) {
    const order = getNormalizedOrders().find(o => o.id === orderId);
    if (!order) return;

    const idEl = document.getElementById('edit-order-id');
    const qtyLabel = document.getElementById('edit-qty-label');
    const qtyInput = document.getElementById('edit-order-qty');
    const matGroup = document.getElementById('edit-material-group');
    const matInput = document.getElementById('edit-order-material');
    const totalInput = document.getElementById('edit-order-total');
    const dateInput = document.getElementById('edit-order-date');
    const modal = document.getElementById('edit-quote-modal');

    if (idEl) idEl.value = order.id;

    const isRental = order.type === 'rental';
    if (qtyLabel) {
        qtyLabel.textContent = isRental ? 'Verified Number of Days' : 'Verified Number of Loads';
    }
    if (qtyInput) {
        qtyInput.value = order.qtyOrDays;
    }

    if (matGroup && matInput) {
        if (order.type === 'supply') {
            matGroup.style.display = 'block';
            matInput.value = order.materialSummary || '';
        } else {
            matGroup.style.display = 'none';
            matInput.value = '';
        }
    }

    if (totalInput) totalInput.value = order.totalEstimate || '';
    if (dateInput) dateInput.value = order.preferredDate || getLocalISODate(0);
    if (modal) modal.style.display = 'flex';
};

function initEditQuoteForm() {
    const form = document.getElementById('edit-quote-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const orderId = document.getElementById('edit-order-id')?.value;
        if (!orderId) return;

        const order = getNormalizedOrders().find(o => o.id === orderId);
        const qty = Math.max(1, parseInt(document.getElementById('edit-order-qty')?.value, 10) || 1);
        const totalStr = document.getElementById('edit-order-total')?.value.trim() || '';
        const newDate = document.getElementById('edit-order-date')?.value || null;
        const matBreakdown = order && order.type === 'supply'
            ? (document.getElementById('edit-order-material')?.value.trim() || '')
            : null;

        const btn = form.querySelector('button[type="submit"]');
        if (btn?.disabled) return;
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Saving...';
        }

        try {
            const fleetLimits = {
                trucks: Math.max(1, Number(adminState.settings.fleet?.trucks || 4)),
                backhoes: Math.max(1, Number(adminState.settings.fleet?.backhoes || 2))
            };
            await DbService.updateOrderDetails(orderId, qty, totalStr, matBreakdown, newDate);
            if (DEMO_MODE) {
                adminState.orders = await DbService.getOrders();
                adminState.availability = await DbService.getAvailability();
                renderDashboard();
            }
            window.closeModal('edit-quote-modal');
            showAdminToast('Verified quote & fleet slots updated!', 'success');
        } catch (_) {
            showAdminToast('Could not update quote.', 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Save Updated Quote';
            }
        }
    });
}

// =========================================
// MANUAL BLOCKED DATES
// =========================================
function initBlockForm() {
    const form = document.getElementById('block-form');
    const dateInput = document.getElementById('block-date');
    if (dateInput) dateInput.min = getLocalISODate(0);
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const resource = document.getElementById('block-resource')?.value || 'backhoe';
        const units = document.getElementById('block-units')?.value || 'all';
        const date = document.getElementById('block-date')?.value || '';
        const notes = document.getElementById('block-notes')?.value.trim() || '';

        if (!date) {
            showAdminToast('Please choose a date to block.', 'error');
            return;
        }

        const btn = form.querySelector('button[type="submit"]');
        if (btn?.disabled) return;
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Blocking...';
        }

        try {
            await DbService.addBlockedDate({ resource, units, date, notes });
            form.reset();
            window.closeModal('block-date-modal');
            await refreshBlockedDates();
            if (DEMO_MODE) {
                adminState.availability = await DbService.getAvailability();
                renderFleetStrip();
            }
            showAdminToast('Date blocked on fleet calendar.', 'success');
        } catch (_) {
            showAdminToast('Could not block date.', 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Block Date';
            }
        }
    });
}

window.removeBlockedDate = async function (blockId) {
    try {
        await DbService.deleteBlockedDate(blockId, adminState.blockedDates);
        await refreshBlockedDates();
        if (DEMO_MODE) {
            adminState.availability = await DbService.getAvailability();
            renderFleetStrip();
        }
        showAdminToast('Blocked date removed.', 'success');
    } catch (_) {
        showAdminToast('Failed to remove blocked date.', 'error');
    }
};

// =========================================
// RATES & FLEET SETTINGS (TAB B)
// =========================================
function populateSettingsForm() {
    const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val;
    };

    const rates = adminState.settings.rates || DefaultData.rates;
    const fleet = adminState.settings.fleet || DefaultData.fleet;

    setVal('set-trucks', fleet.trucks ?? 4);
    setVal('set-backhoes', fleet.backhoes ?? 2);
    setVal('set-hauling', rates.haulingBase ?? 1500);
    setVal('set-hauling-addon', rates.haulingAddon ?? 1200);
    setVal('set-backhoe-daily', rates.backhoeDaily ?? 4500);
    setVal('set-backhoe-addon', rates.backhoeAddon ?? 1500);

    const matContainer = document.getElementById('materials-settings');
    if (!matContainer) return;

    matContainer.innerHTML = adminState.settings.materials.map((m, idx) => `
        <div class="form-group input-row">
            <label for="mat-price-${idx}">${escapeHtml(m.name)}</label>
            <div class="currency-input-wrap">
                <span class="currency-prefix">₱</span>
                <input type="number" id="mat-price-${idx}" min="0" value="${Number(m.price || 0)}" required>
            </div>
            <label class="stock-toggle-label">
                <input type="checkbox" id="mat-stock-${idx}" ${m.inStock !== false ? 'checked' : ''}>
                <span>In Stock</span>
            </label>
        </div>
    `).join('');
}

function initSettingsForm() {
    const form = document.getElementById('settings-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = form.querySelector('button[type="submit"]');
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Saving...';
        }

        try {
            const updatedMaterials = adminState.settings.materials.map((m, idx) => ({
                ...m,
                price: Math.max(0, Number(document.getElementById(`mat-price-${idx}`)?.value || m.price)),
                inStock: document.getElementById(`mat-stock-${idx}`)?.checked ?? true
            }));

            const updatedSettings = {
                ...adminState.settings,
                fleet: {
                    trucks: Math.max(1, parseInt(document.getElementById('set-trucks')?.value, 10) || 4),
                    backhoes: Math.max(1, parseInt(document.getElementById('set-backhoes')?.value, 10) || 2)
                },
                rates: {
                    haulingBase: Math.max(0, Number(document.getElementById('set-hauling')?.value || 1500)),
                    haulingAddon: Math.max(0, Number(document.getElementById('set-hauling-addon')?.value || 1200)),
                    backhoeDaily: Math.max(0, Number(document.getElementById('set-backhoe-daily')?.value || 4500)),
                    backhoeAddon: Math.max(0, Number(document.getElementById('set-backhoe-addon')?.value || 1500))
                },
                materials: updatedMaterials
            };

            await DbService.saveSettings(updatedSettings);
            adminState.settings = updatedSettings;
            renderFleetStrip();
            showAdminToast('Live pricing & fleet settings saved!', 'success');
        } catch (_) {
            showAdminToast('Error saving settings. Check admin permissions.', 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Save All Settings';
            }
        }
    });
}

// =========================================
// CSV EXPORT
// =========================================
window.exportOrdersCsv = function () {
    const orders = getFilteredOrders();
    if (!orders.length) {
        showAdminToast('No orders to export.', 'error');
        return;
    }

    const headers = [
        'Ticket ID',
        'Status',
        'Service',
        'Preferred Date',
        'Customer Name',
        'Mobile',
        'Barangay',
        'Address',
        'Loads / Days',
        'Total Estimate',
        'Payment Method',
        'Payment Ref',
        'Driver Assigned',
        'Notes'
    ];

    const escapeCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

    const rows = orders.map(o => [
        o.ticketId,
        o.status,
        o.serviceType,
        formatOrderDateSpan(o),
        o.customerName,
        o.customerPhone,
        o.barangay,
        o.address,
        o.qtyOrDays,
        o.totalEstimate,
        o.paymentMethod,
        o.paymentRef,
        o.driver,
        o.notes
    ].map(escapeCsv).join(','));

    const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `GBC-Davao-Orders-${getLocalISODate(0)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showAdminToast(`Exported ${orders.length} orders to CSV.`, 'success');
};

// =========================================
// RESET HISTORY
// =========================================
function initResetHistory() {
    const confirmBtn = document.getElementById('btn-confirm-reset-history');
    if (!confirmBtn) return;

    confirmBtn.addEventListener('click', async () => {
        if (confirmBtn.disabled) return;
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Clearing History...';

        try {
            await DbService.resetHistory();
            adminState.orders = [];
            adminState.ticketStatuses = {};
            adminState.availability = {};
            adminState.blockedDates = [];
            adminState.knownOrderIds.clear();
            adminState.unreadNewOrders = 0;

            window.closeModal('reset-history-modal');
            renderDashboard();
            showAdminToast('All order history and test slots cleared!', 'success');
        } catch (err) {
            console.error('Failed to reset history:', err);
            showAdminToast('Could not reset history. Check admin permissions.', 'error');
        } finally {
            confirmBtn.disabled = false;
            confirmBtn.textContent = 'Yes, Clear All History';
        }
    });
}