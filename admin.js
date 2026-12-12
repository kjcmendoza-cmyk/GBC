import { DbService, AuthService, DEMO_MODE } from './firebase-config.js';
import { getAppData } from './davao-data.js';

let appData;
let dashboardInitialized = false;
let cachedOrders = [];
let cachedBlockedDates = [];
let lastRenderedOrders = [];
let unsubscribeOrders = null;
let unsubscribeTicketStatuses = null;
let unsubscribeAvailability = null;
let liveAvailability = null;
let isInitialOrdersSnapshot = true;
let seenPendingOrderIds = new Set();
let alertsEnabled = false;
let adminToastTimer;
function showAdminToast(message) {
  const toast = document.getElementById('admin-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(adminToastTimer);
  adminToastTimer = setTimeout(() => toast.classList.remove('show'), 3000);
}
function playNewOrderChime() {
    if (!alertsEnabled) return;
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;

        const playTone = (freq, startOffset, duration) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + startOffset);
            gain.gain.setValueAtTime(0.001, now + startOffset);
            gain.gain.exponentialRampToValueAtTime(0.18, now + startOffset + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + startOffset);
            osc.stop(now + startOffset + duration + 0.02);
        };

        playTone(784, 0, 0.16);
        playTone(1046.5, 0.18, 0.24);
        setTimeout(() => ctx.close().catch(() => {}), 700);
    } catch (_) {
        // Ignore audio restrictions if browser blocks autoplay
    }
}

function showNewOrderDesktopAlert(newOrders) {
    if (!alertsEnabled || !newOrders.length) return;
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const first = newOrders[0];
        const title = newOrders.length === 1
            ? `New GBC Ticket: ${first.ticketId || 'Pending'}`
            : `${newOrders.length} New GBC Bookings`;
        const body = newOrders.length === 1
            ? `${first.customer?.name || 'Customer'} • ${(first.type || '').toUpperCase()} • ${first.details?.total || ''}`
            : `Latest: ${first.ticketId || ''} (${first.details?.brgy || ''})`;
        new Notification(title, { body });
    }
}
const DETAIL_LABELS = {
    material: 'Material',
    type: 'Waste Type',
    job: 'Job Type',
    equipment: 'Unit',
    qty: 'Loads',
    days: 'Days',
    hasBackhoe: 'Backhoe Included',
    hasHaul: 'Hauling Added',
    haulQty: 'Hauling Loads',
    brgy: 'Barangay',
    date: 'Scheduled Date',
    total: 'Total Estimate'
};

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function sanitizeUrl(url) {
    const raw = String(url ?? '').trim();
    if (!raw) return '';
    if (/^(https?:\/\/|data:image\/|\/)/i.test(raw)) {
        return escapeHtml(raw);
    }
    return '';
}
function getLocalTodayStr() {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().split('T')[0];
}
document.addEventListener("DOMContentLoaded", () => {
    // Prevent selecting past dates when blocking
    const blockDateInput = document.getElementById('block-date');
    if (blockDateInput) {
        blockDateInput.min = getLocalTodayStr();
    }

    // Real Firebase Auth state listener
    AuthService.onAuthChange((user) => {
        if (user) {
            showDashboard();
        } else {
            document.getElementById('login-screen').style.display = 'flex';
            document.getElementById('admin-dashboard').style.display = 'none';
        }
    });

    document.getElementById('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = document.getElementById('admin-email').value.trim();
        const password = document.getElementById('admin-password').value;
        const errEl = document.getElementById('login-error');
        errEl.style.display = 'none';

        try {
            await AuthService.login(email, password);
            if (DEMO_MODE) {
                localStorage.setItem('gbc_admin_auth', 'true');
                showDashboard();
            }
        } catch (error) {
            errEl.innerText = "Login Failed: " + error.message;
            errEl.style.display = 'block';
        }
    });

   document.getElementById('btn-logout').addEventListener('click', async () => {
        if (unsubscribeOrders) unsubscribeOrders();
        if (unsubscribeTicketStatuses) unsubscribeTicketStatuses();
        unsubscribeTicketStatuses = null;
        if (unsubscribeAvailability) unsubscribeAvailability();
        unsubscribeAvailability = null;
        liveAvailability = null;
        isInitialOrdersSnapshot = true;
        seenPendingOrderIds.clear();
        await AuthService.logout();
        localStorage.removeItem('gbc_admin_auth');
        location.reload();
    });
});

async function showDashboard() {
    document.getElementById('login-screen').style.display = 'none';
    document.getElementById('admin-dashboard').style.display = 'block';

    appData = await getAppData();
    populateSettings();
    await loadBlockedDates();
    await refreshOrders();

    if (dashboardInitialized) return;
    dashboardInitialized = true;

    // Tab Navigation
    document.querySelectorAll('.admin-tab-nav .tab-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.admin-tab-nav .tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('#admin-dashboard .tab-content').forEach(c => c.classList.remove('active'));
            e.currentTarget.classList.add('active');
            document.getElementById(e.currentTarget.dataset.target).classList.add('active');
        });
    });

    document.getElementById('status-filter').addEventListener('change', renderOrders);
    document.getElementById('date-filter').addEventListener('change', renderOrders);
    document.getElementById('ref-filter')?.addEventListener('change', renderOrders);

    let searchTimer;
    document.getElementById('order-search').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(renderOrders, 200);
    });
const alertBtn = document.getElementById('btn-toggle-alerts');
    if (alertBtn) {
        alertBtn.addEventListener('click', async () => {
            if (!alertsEnabled && typeof Notification !== 'undefined' && Notification.permission === 'default') {
                await Notification.requestPermission().catch(() => {});
            }
            alertsEnabled = !alertsEnabled;
            alertBtn.textContent = alertsEnabled ? '🔔 Alerts: On' : '🔕 Alerts: Muted';
            if (alertsEnabled) playNewOrderChime();
        });
    }
    // Manual Block Date Submit
    document.getElementById('block-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button');
        btn.disabled = true;
        btn.innerText = "Blocking...";

        try {
            const resource = document.getElementById('block-resource').value;
            const units = document.getElementById('block-units').value;
            const date = document.getElementById('block-date').value;
            const notes = document.getElementById('block-notes').value.trim();

            await DbService.addBlockedDate({ resource, units, date, notes });
            e.target.reset();
            closeModal('block-date-modal');
            await loadBlockedDates();
        } catch (err) {
            showAdminToast("Failed to block date: " + err.message);
        } finally {
            btn.disabled = false;
            btn.innerText = "Block Date";
        }
    });

    // Edit Quote Submit
    document.getElementById('edit-quote-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.innerText = "Saving...";

        try {
            const id = document.getElementById('edit-order-id').value;
            const order = cachedOrders.find(o => o.id === id);
            const newQty = Math.max(1, parseInt(document.getElementById('edit-order-qty').value, 10) || 1);
            const newTotal = document.getElementById('edit-order-total').value.trim();
            const newDate = document.getElementById('edit-order-date').value || null;

            let updatedMaterial = null;
            if (order?.type === 'supply') {
                const matVal = document.getElementById('edit-order-material').value.trim();
                updatedMaterial = matVal || order.details?.material || null;
            }

            await DbService.updateOrderDetails(id, newQty, newTotal, updatedMaterial, newDate);
            closeModal('edit-quote-modal');
            await refreshOrders();
        } catch (err) {
            showAdminToast("Failed to update order: " + err.message);
        } finally {
            btn.disabled = false;
            btn.innerText = "Save Updated Quote";
        }
    });

    // Settings Submit
    document.getElementById('settings-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button');
        btn.disabled = true;
        btn.innerText = "Saving...";

        try {
            appData.fleet.trucks = parseInt(document.getElementById('set-trucks').value, 10);
            appData.fleet.backhoes = parseInt(document.getElementById('set-backhoes').value, 10);
            appData.rates.haulingBase = parseInt(document.getElementById('set-hauling').value, 10);
            appData.rates.haulingAddon = parseInt(document.getElementById('set-hauling-addon').value, 10);
            appData.rates.backhoeDaily = parseInt(document.getElementById('set-backhoe-daily').value, 10);
            appData.rates.backhoeAddon = parseInt(document.getElementById('set-backhoe-addon').value, 10);

            appData.materials.forEach((m, idx) => {
                m.price = parseInt(document.getElementById(`set-mat-${idx}`).value, 10);
                m.inStock = document.getElementById(`set-stock-${idx}`).checked;
            });

            await DbService.saveSettings(appData);
            renderFleetUtilizationStrip(liveAvailability);
            showAdminToast("Settings saved successfully!");
        } catch (err) {
            showAdminToast("Error saving settings: " + err.message);
        } finally {
            btn.disabled = false;
            btn.innerText = "Save All Settings";
        }
    });
}

async function loadBlockedDates() {
    const container = document.getElementById('blocked-dates-list');
    try {
        const blocks = await DbService.getBlockedDates();
        cachedBlockedDates = Array.isArray(blocks) ? blocks : [];

        if (!cachedBlockedDates.length) {
            container.innerHTML = '';
            renderFleetUtilizationStrip(liveAvailability);
            return;
        }

        container.innerHTML = `
            <div class="blocked-banner">
                <strong class="blocked-banner-title">Blocked Schedule Dates:</strong>
                <div class="blocked-chips">
                    ${cachedBlockedDates.map(b => {
                        const resLabel = b.resource === 'backhoe' ? 'PC30 Backhoe' : 'Dump Truck';
                        const unitTag = b.units === '1' ? ' [1 unit]' : '';
                        const noteText = b.notes ? ` (${escapeHtml(b.notes)})` : '';
                        return `
                            <span class="blocked-chip">
                                <strong>${resLabel}:</strong> ${escapeHtml(b.date)}${unitTag}${noteText}
                                <button type="button" onclick="removeBlockedDate('${escapeHtml(b.id)}')" title="Unblock">&times;</button>
                            </span>
                        `;
                    }).join('')}
                </div>
            </div>
        `;
        renderFleetUtilizationStrip(liveAvailability);
    } catch (err) {
        console.error("Error loading blocked dates:", err);
    }
}

window.removeBlockedDate = async function(id) {
    if (!confirm("Remove this blocked date?")) return;
    const target = cachedBlockedDates.find(b => b.id === id);
    const remainingForDate = target?.date
        ? cachedBlockedDates.filter(b => b.id !== id && b.date === target.date)
        : [];
    await DbService.deleteBlockedDate(id, remainingForDate);
    await loadBlockedDates();
};
function addDaysToDateStr(dateStr, daysToAdd) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d + daysToAdd);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function buildFleetUsageMap(orders = cachedOrders, blocks = cachedBlockedDates) {
    const usage = {};
    const ensureDate = (d) => {
        if (!usage[d]) {
            usage[d] = {
                trucks: 0,
                backhoes: 0,
                fullBlockTruck: false,
                fullBlockBackhoe: false,
                notes: {}
            };
        }
    };

    (orders || [])
        .filter(o => ['pending', 'confirmed'].includes(o.status) && o.details?.date)
        .forEach(o => {
            const start = o.details.date;
            if (o.type === 'supply') {
                ensureDate(start);
                usage[start].trucks += 1;
            } else if (o.type === 'hauling') {
                ensureDate(start);
                usage[start].trucks += 1;
                if (o.details.hasBackhoe) usage[start].backhoes += 1;
            } else if (o.type === 'rental') {
                const days = Math.max(1, parseInt(o.details.days || 1, 10));
                for (let i = 0; i < days; i++) {
                    const dayStr = addDaysToDateStr(start, i);
                    ensureDate(dayStr);
                    usage[dayStr].backhoes += 1;
                }
                if (o.details.hasHaul) {
                    ensureDate(start);
                    usage[start].trucks += 1;
                }
            }
        });

    (blocks || []).forEach(b => {
        if (!b.date) return;
        ensureDate(b.date);
        const isAll = !b.units || b.units === 'all';
        if (b.resource === 'backhoe') {
            if (isAll) usage[b.date].fullBlockBackhoe = true;
            else usage[b.date].backhoes += 1;
            if (b.notes) usage[b.date].notes.backhoe = b.notes;
        } else {
            if (isAll) usage[b.date].fullBlockTruck = true;
            else usage[b.date].trucks += 1;
            if (b.notes) usage[b.date].notes.truck = b.notes;
        }
    });

    return usage;
}

function renderFleetUtilizationStrip(usageOverride = null) {
    const container = document.getElementById('fleet-utilization-strip');
    if (!container || !appData) return;

    const maxTrucks = appData.fleet?.trucks || 4;
    const maxBackhoes = appData.fleet?.backhoes || 2;
    const todayStr = getLocalTodayStr();
    const tomorrowStr = addDaysToDateStr(todayStr, 1);
    const usage = usageOverride || buildFleetUsageMap(cachedOrders, cachedBlockedDates);

    // Anchor to Monday of the current week (Mon = 0 ... Sun = 6)
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const todayObj = new Date(ty, tm - 1, td);
    const dayOfWeek = todayObj.getDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const mondayStr = addDaysToDateStr(todayStr, diffToMonday);

    const truckLabel = maxTrucks === 1 ? 'Truck' : 'Trucks';
    const backhoeLabel = maxBackhoes === 1 ? 'Backhoe' : 'Backhoes';
    const cards = [];

    for (let i = 0; i < 7; i++) {
        const dateStr = addDaysToDateStr(mondayStr, i);
        const dayData = usage[dateStr] || {
            trucks: 0,
            backhoes: 0,
            fullBlockTruck: false,
            fullBlockBackhoe: false,
            notes: {}
        };

        const remTrucks = dayData.fullBlockTruck
            ? 0
            : Math.max(0, maxTrucks - dayData.trucks);
        const remBackhoes = dayData.fullBlockBackhoe
            ? 0
            : Math.max(0, maxBackhoes - dayData.backhoes);

        const [y, m, d] = dateStr.split('-').map(Number);
        const dt = new Date(y, m - 1, d);
        const weekday = dt.toLocaleDateString('en-PH', { weekday: 'short' });
        const monthDay = dt.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' });

        const isPast = dateStr < todayStr;
        const isToday = dateStr === todayStr;
        const isTomorrow = dateStr === tomorrowStr;
        const isFull = remTrucks === 0 && remBackhoes === 0;
        const isTight = !isFull && (remTrucks === 0 || remBackhoes === 0);

        let cardClass = 'fleet-day-card';
        if (isFull) cardClass += ' is-full';
        else if (isTight) cardClass += ' is-tight';
        if (isToday) cardClass += ' is-today';
        if (isPast) cardClass += ' is-past';

        const getPillClass = (rem, max) => {
            if (rem === 0) return 'fleet-pill pill-full';
            if (rem === 1 && max > 1) return 'fleet-pill pill-low';
            return 'fleet-pill pill-ok';
        };

        const dayTagHtml = isToday
            ? `<span class="fleet-day-tag tag-today">Today</span>`
            : isTomorrow
                ? `<span class="fleet-day-tag tag-tomorrow">Tmrw</span>`
                : '';

        const noteParts = [
            dayData.notes?.truck ? `Trucks: ${dayData.notes.truck}` : '',
            dayData.notes?.backhoe ? `Backhoe: ${dayData.notes.backhoe}` : ''
        ].filter(Boolean);
        const titleAttr = noteParts.length ? ` title="${escapeHtml(noteParts.join(' | '))}"` : '';

        cards.push(`
            <div class="${cardClass}"${titleAttr}>
                <div class="fleet-card-head">
                    <div class="fleet-day-left">
                        <span class="fleet-weekday">${escapeHtml(weekday)}</span>
                        ${dayTagHtml}
                    </div>
                    <span class="fleet-date-label">${escapeHtml(monthDay)}</span>
                </div>
                <div class="fleet-metric-list">
                    <div class="fleet-metric-row">
                        <span class="fleet-metric-name">🚚 ${truckLabel}</span>
                        <span class="${getPillClass(remTrucks, maxTrucks)}">${remTrucks}/${maxTrucks}</span>
                    </div>
                    <div class="fleet-metric-row">
                        <span class="fleet-metric-name">🚜 ${backhoeLabel}</span>
                        <span class="${getPillClass(remBackhoes, maxBackhoes)}">${remBackhoes}/${maxBackhoes}</span>
                    </div>
                </div>
            </div>
        `);
    }

    container.innerHTML = `
        <div class="fleet-panel">
            <div class="fleet-panel-header">
                <div class="fleet-panel-title">
                    <strong>7-Day Fleet Availability</strong>
                    <span>Current week (Mon – Sun)</span>
                </div>
                <div class="fleet-legend">
                    <span><i class="dot dot-ok"></i>Open</span>
                    <span><i class="dot dot-tight"></i>Tight</span>
                    <span><i class="dot dot-full"></i>Full</span>
                </div>
            </div>
            <div class="fleet-cards-grid">
                ${cards.join('')}
            </div>
        </div>
    `;
}
function parsePesoNumber(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
    if (raw === null || raw === undefined) return 0;
    const match = String(raw).match(/-?\d[\d,]*(?:\.\d+)?/);
    if (!match) return 0;
    const num = parseFloat(match[0].replace(/,/g, ''));
    return Number.isFinite(num) ? num : 0;
}

function parseOrderAmount(order) {
    if (typeof order?.totalAmount === 'number' && Number.isFinite(order.totalAmount)) {
        return order.totalAmount;
    }
    const raw = order?.details?.total ?? order?.quote?.total ?? order?.total ?? order?.amount ?? 0;
    return parsePesoNumber(raw);
}

function getOrderVolumeUnits(order) {
    if (!order || !order.details) return 0;
    if (order.type === 'rental') {
        const days = Math.max(1, parseInt(order.details.days || 1, 10));
        const addonLoads = order.details.hasHaul ? Math.max(1, parseInt(order.details.haulQty || 1, 10)) : 0;
        return days + addonLoads;
    }
    return Math.max(1, parseInt(order.details.qty || 1, 10));
}

function formatPeso(amount) {
    return '₱' + Number(amount || 0).toLocaleString('en-PH', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2
    });
}

function renderRevenueSummary(sourceOrders = cachedOrders) {
    const container = document.getElementById('revenue-load-summary');
    if (!container) return;

    const list = Array.isArray(sourceOrders) ? sourceOrders : [];
    let realizedRevenue = 0;
    let pendingPipeline = 0;
    let activeLoadsOrDays = 0;

    list.forEach(o => {
        if (!o || o.status === 'cancelled') return;
        const amt = parseOrderAmount(o);
        if (o.status === 'confirmed' || o.status === 'completed') {
            realizedRevenue += amt;
        } else if (o.status === 'pending') {
            pendingPipeline += amt;
        }
        if (o.status === 'pending' || o.status === 'confirmed' || o.status === 'completed') {
            activeLoadsOrDays += getOrderVolumeUnits(o);
        }
    });

    container.innerHTML = `
        <div class="kpi-grid">
            <div class="kpi-card is-emerald">
                <div class="kpi-card-label">Confirmed + Completed</div>
                <div class="kpi-card-value">${escapeHtml(formatPeso(realizedRevenue))}</div>
                <div class="kpi-card-sub">Realized dispatch revenue</div>
            </div>
            <div class="kpi-card is-amber">
                <div class="kpi-card-label">Pending Pipeline</div>
                <div class="kpi-card-value">${escapeHtml(formatPeso(pendingPipeline))}</div>
                <div class="kpi-card-sub">Awaiting confirmation</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-card-label">Loads / Rental Days</div>
                <div class="kpi-card-value">${activeLoadsOrDays}</div>
                <div class="kpi-card-sub">Active truck &amp; backhoe units</div>
            </div>
        </div>
    `;
}

window.exportOrdersCsv = function() {
    const rowsSource = Array.isArray(lastRenderedOrders) ? lastRenderedOrders : [];
    if (!rowsSource.length) {
        showAdminToast('No orders available to export.');
        return;
    }

    const stamp = typeof getLocalTodayStr === 'function'
        ? getLocalTodayStr()
        : new Date().toISOString().slice(0, 10);

    // Row layout:
    // 1: Title Banner | 2: Subtitle | 3: Spacer
    // 4: Summary Header | 5-7: Summary KPIs | 8: Spacer
    // 9: Table Header | 10..(10 + n - 1): Data Rows | (10 + n): Totals Row
    const startRow = 10;
    const endRow = startRow + rowsSource.length - 1;

    const statusStyles = {
        completed: 'background:#DCFCE7; color:#166534; font-weight:bold;',
        confirmed: 'background:#DBEAFE; color:#1E40AF; font-weight:bold;',
        pending:   'background:#FEF3C7; color:#92400E; font-weight:bold;',
        cancelled: 'background:#FEE2E2; color:#991B1B; font-weight:bold;'
    };

    const colWidths = [115, 95, 95, 105, 165, 110, 145, 230, 130, 175, 135, 70, 120, 180];
    const colGroup = `<colgroup>${colWidths.map(w => `<col width="${w}">`).join('')}</colgroup>`;

    const bodyRows = rowsSource.map((o, idx) => {
        const bg = idx % 2 === 1 ? '#F8FAFC' : '#FFFFFF';
        const statusKey = String(o.status || '').toLowerCase();
        const badgeStyle = statusStyles[statusKey] || 'background:#F1F5F9; color:#334155; font-weight:bold;';
        const spec = o.details?.material || o.details?.type || o.details?.job || '';
        const units = getOrderVolumeUnits(o);
        const qtyOrDays = o.type === 'rental'
            ? `${o.details?.days || 1} day(s)${o.details?.hasHaul ? ` + ${o.details?.haulQty || 1} load(s)` : ''}`
            : `${units} load(s)`;
        const amount = parseOrderAmount(o);

        return `
            <tr style="background:${bg};">
                <td style="border:1px solid #CBD5E1; padding:6px 8px; font-weight:bold; color:#1E1B4B;">${escapeHtml(o.ticketId || o.id || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; text-align:center; ${badgeStyle}">${escapeHtml(statusKey.toUpperCase())}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; text-transform:capitalize;">${escapeHtml(o.type || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; text-align:center;">${escapeHtml(o.details?.date || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; white-space:normal;">${escapeHtml(o.customer?.name || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; mso-number-format:'\\@';">${escapeHtml(o.customer?.phone || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; white-space:normal;">${escapeHtml(o.details?.brgy || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; white-space:normal;">${escapeHtml(o.customer?.address || '')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; white-space:normal;">${escapeHtml(o.driver || 'Unassigned')}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; white-space:normal;">${escapeHtml(spec)}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px;">${escapeHtml(qtyOrDays)}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; text-align:center; font-weight:bold;">${units}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; text-align:right; font-weight:bold; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">${amount}</td>
                <td style="border:1px solid #CBD5E1; padding:6px 8px; white-space:normal;">${escapeHtml(o.customer?.notes || '')}</td>
            </tr>
        `;
    }).join('');

    const html = `
        <html xmlns:o="urn:schemas-microsoft-com:office:office"
              xmlns:x="urn:schemas-microsoft-com:office:excel"
              xmlns="http://www.w3.org/TR/REC-html40">
        <head>
            <meta charset="UTF-8">
            <style>
                body, table, td, th { font-family: Arial, sans-serif; font-size: 10pt; vertical-align: middle; }
            </style>
        </head>
        <body>
            <table border="0" cellspacing="0" cellpadding="0">
                ${colGroup}
                <tr>
                    <td colspan="14" style="background:#2E1065; color:#FFFFFF; font-size:14pt; font-weight:bold; padding:10px 12px;">
                        GBC DAVAO — DISPATCH &amp; REVENUE REPORT
                    </td>
                </tr>
                <tr>
                    <td colspan="14" style="background:#4C1D95; color:#E9D5FF; font-size:9pt; padding:5px 12px;">
                        Exported on ${escapeHtml(stamp)} • Purok 8, Waan, Davao City
                    </td>
                </tr>
                <tr><td colspan="14" style="height:10px;"></td></tr>

                <!-- Summary & Live Calculation Block -->
                <tr>
                    <td colspan="2" style="background:#1E1B4B; color:#FFFFFF; font-weight:bold; padding:6px 8px; border:1px solid #1E1B4B;">REVENUE SUMMARY</td>
                    <td style="background:#1E1B4B; color:#FFFFFF; font-weight:bold; padding:6px 8px; border:1px solid #1E1B4B; text-align:right;">AMOUNT (PHP)</td>
                    <td style="background:#1E1B4B; color:#FFFFFF; font-weight:bold; padding:6px 8px; border:1px solid #1E1B4B; text-align:center;">TICKETS</td>
                    <td></td>
                    <td colspan="2" style="background:#1E1B4B; color:#FFFFFF; font-weight:bold; padding:6px 8px; border:1px solid #1E1B4B;">OPERATIONS SUMMARY</td>
                    <td style="background:#1E1B4B; color:#FFFFFF; font-weight:bold; padding:6px 8px; border:1px solid #1E1B4B; text-align:right;">TOTAL</td>
                    <td colspan="6"></td>
                </tr>
                <tr>
                    <td colspan="2" style="background:#ECFDF5; color:#065F46; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1;">Completed Revenue</td>
                    <td style="background:#ECFDF5; color:#065F46; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:right; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">=SUMIF(B${startRow}:B${endRow},"COMPLETED",M${startRow}:M${endRow})</td>
                    <td style="background:#ECFDF5; color:#065F46; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:center;">=COUNTIF(B${startRow}:B${endRow},"COMPLETED")</td>
                    <td></td>
                    <td colspan="2" style="background:#F5F3FF; color:#2E1065; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1;">Active Revenue (Excl. Cancelled)</td>
                    <td style="background:#F5F3FF; color:#2E1065; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:right; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">=SUMIF(B${startRow}:B${endRow},"&lt;&gt;CANCELLED",M${startRow}:M${endRow})</td>
                    <td colspan="6"></td>
                </tr>
                <tr>
                    <td colspan="2" style="background:#EFF6FF; color:#1E40AF; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1;">Confirmed Revenue</td>
                    <td style="background:#EFF6FF; color:#1E40AF; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:right; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">=SUMIF(B${startRow}:B${endRow},"CONFIRMED",M${startRow}:M${endRow})</td>
                    <td style="background:#EFF6FF; color:#1E40AF; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:center;">=COUNTIF(B${startRow}:B${endRow},"CONFIRMED")</td>
                    <td></td>
                    <td colspan="2" style="background:#F5F3FF; color:#2E1065; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1;">Active Loads / Rental Days</td>
                    <td style="background:#F5F3FF; color:#2E1065; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:right;">=SUMIF(B${startRow}:B${endRow},"&lt;&gt;CANCELLED",L${startRow}:L${endRow})</td>
                    <td colspan="6"></td>
                </tr>
                <tr>
                    <td colspan="2" style="background:#FFFBEB; color:#92400E; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1;">Pending Pipeline</td>
                    <td style="background:#FFFBEB; color:#92400E; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:right; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">=SUMIF(B${startRow}:B${endRow},"PENDING",M${startRow}:M${endRow})</td>
                    <td style="background:#FFFBEB; color:#92400E; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:center;">=COUNTIF(B${startRow}:B${endRow},"PENDING")</td>
                    <td></td>
                    <td colspan="2" style="background:#FEF2F2; color:#991B1B; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1;">Cancelled Orders Value</td>
                    <td style="background:#FEF2F2; color:#991B1B; font-weight:bold; padding:6px 8px; border:1px solid #CBD5E1; text-align:right; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">=SUMIF(B${startRow}:B${endRow},"CANCELLED",M${startRow}:M${endRow})</td>
                    <td colspan="6"></td>
                </tr>

                <tr><td colspan="14" style="height:10px;"></td></tr>

                <!-- Main Table Header (Row 9) -->
                <tr>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Ticket ID</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:center;">Status</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Service Type</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:center;">Scheduled Date</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Customer Name</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Phone</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Barangay</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Address</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Driver / Plate</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Material / Waste / Job</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Qty / Days</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:center;">Units</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:right;">Amount (PHP)</th>
                    <th style="background:#059669; color:#FFFFFF; padding:8px; border:1px solid #047857; text-align:left;">Notes</th>
                </tr>

                ${bodyRows}

                <!-- Bottom Totals Row -->
                <tr>
                    <td colspan="11" style="background:#2E1065; color:#FFFFFF; font-weight:bold; padding:8px 10px; border:1px solid #2E1065; text-align:right;">
                        ACTIVE TOTAL (EXCLUDING CANCELLED)
                    </td>
                    <td style="background:#2E1065; color:#34D399; font-weight:bold; padding:8px; border:1px solid #2E1065; text-align:center;">
                        =SUMIF(B${startRow}:B${endRow},"&lt;&gt;CANCELLED",L${startRow}:L${endRow})
                    </td>
                   <td style="background:#2E1065; color:#34D399; font-weight:bold; padding:8px; border:1px solid #2E1065; text-align:right; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">
                    =SUMIF(B${startRow}:B${endRow},"&lt;&gt;CANCELLED",M${startRow}:M${endRow})
                </td>
                <td style="background:#2E1065; color:#DDD6FE; font-size:8.5pt; padding:8px; border:1px solid #2E1065; mso-number-format:'\\₱\\#\\,\\#\\#0\\.00';">
                    =SUM(M${startRow}:M${endRow})
                </td>
                </tr>
            </table>
        </body>
        </html>
    `;

    const blob = new Blob(['\uFEFF' + html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `gbc-davao-orders-${stamp}.xls`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
};
window.editOrderQuote = function(id, currentQty, currentTotal) {
    const order = cachedOrders.find(o => o.id === id);
    document.getElementById('edit-order-id').value = id;
    document.getElementById('edit-order-qty').value = currentQty || 1;
    document.getElementById('edit-order-total').value = currentTotal || '₱0';
    document.getElementById('edit-order-date').value = order?.details?.date || '';

    const matGroup = document.getElementById('edit-material-group');
    const matInput = document.getElementById('edit-order-material');
    if (order?.type === 'supply' && order.details?.material) {
        matGroup.style.display = 'block';
        matInput.value = order.details.material;
    } else {
        matGroup.style.display = 'none';
        matInput.value = '';
    }

    document.getElementById('edit-quote-modal').style.display = 'flex';
};
const ticketStatusCache = new Map();
const ACTIVE_REF_CACHE_TTL_MS = 45000;

async function attachPaymentRefs(orders) {
    if (!Array.isArray(orders) || !orders.length) return orders;

    const now = Date.now();
    const keysToFetch = [];

    orders.forEach(o => {
        const key = String(o.ticketId || o.id || '').trim();
        if (!key) return;

        if (o.paymentRef) {
            ticketStatusCache.set(key, { paymentRef: o.paymentRef, fetchedAt: now });
            return;
        }

        const cached = ticketStatusCache.get(key);
        if (!cached) {
            keysToFetch.push(key);
            return;
        }

        // Once a paymentRef is found or the order is closed, no need to re-fetch
        if (cached.paymentRef || !['pending', 'confirmed'].includes(o.status)) {
            return;
        }

        // Re-check active unpaid orders after TTL (or immediately in DEMO_MODE)
        const ttl = DEMO_MODE ? 0 : ACTIVE_REF_CACHE_TTL_MS;
        if (now - cached.fetchedAt >= ttl) {
            keysToFetch.push(key);
        }
    });

    if (keysToFetch.length > 0) {
        const statusMap = await DbService.getTicketStatuses(keysToFetch);
        keysToFetch.forEach(key => {
            const matched = statusMap[key] || null;
            ticketStatusCache.set(key, {
                paymentRef: matched?.paymentRef || '',
                fetchedAt: now
            });
        });
    }

    return orders.map(o => {
        const key = String(o.ticketId || o.id || '').trim();
        const cached = key ? ticketStatusCache.get(key) : null;
        return {
            ...o,
            paymentRef: cached?.paymentRef || o.paymentRef || ''
        };
    });
}
async function refreshOrders() {
    const container = document.getElementById('orders-list');

    if (DEMO_MODE) {
        const rawOrders = await DbService.getOrders('All');
        cachedOrders = await attachPaymentRefs(rawOrders);
        renderOrders();
        renderFleetUtilizationStrip(liveAvailability);
        return;
    }

   if (!unsubscribeTicketStatuses) {
        unsubscribeTicketStatuses = DbService.subscribeTicketStatuses((updates) => {
            const now = Date.now();
            let changed = false;
            for (const [key, data] of Object.entries(updates)) {
                if (data?.paymentRef) {
                    const prev = ticketStatusCache.get(key);
                    if (!prev || prev.paymentRef !== data.paymentRef) {
                        ticketStatusCache.set(key, { paymentRef: data.paymentRef, fetchedAt: now });
                        changed = true;
                    }
                }
            }
            if (changed && cachedOrders.length) {
                cachedOrders = cachedOrders.map(o => {
                    const key = String(o.ticketId || o.id || '').trim();
                    const cached = key ? ticketStatusCache.get(key) : null;
                    return cached?.paymentRef ? { ...o, paymentRef: cached.paymentRef } : o;
                });
                renderOrders();
            }
        });
    }

    if (!unsubscribeAvailability) {
        unsubscribeAvailability = DbService.subscribeAvailability((availMap) => {
            liveAvailability = availMap;
            renderFleetUtilizationStrip(liveAvailability);
        });
    }
    if (!unsubscribeOrders) {
        container.innerHTML = `<p class="sub-text" style="text-align:center; padding: 1rem 0;">Connecting to live dispatch feed...</p>`;
        unsubscribeOrders = DbService.subscribeOrders(
            async (orders) => {
                const pendingOrders = orders.filter(o => o.status === 'pending');
                    const currentPendingIds = new Set(pendingOrders.map(o => o.id));

                    if (isInitialOrdersSnapshot) {
                        isInitialOrdersSnapshot = false;
                    } else {
                        const newPendingOrders = pendingOrders.filter(o => !seenPendingOrderIds.has(o.id));
                        if (newPendingOrders.length > 0) {
                            playNewOrderChime();
                            showNewOrderDesktopAlert(newPendingOrders);
                        }
                    }

                seenPendingOrderIds = currentPendingIds;
                cachedOrders = await attachPaymentRefs(orders);
                renderOrders();
                renderFleetUtilizationStrip(liveAvailability);
            },
            (err) => {
                container.innerHTML = `<p style="color:#B91C1C; text-align:center;">Failed to load orders: ${escapeHtml(err.message)}</p>`;
            }
        );
    }
}

function renderOrders() {
    const filter = document.getElementById('status-filter').value;
    const dateFilter = document.getElementById('date-filter')?.value || 'all';
    const search = (document.getElementById('order-search')?.value || '').trim().toLowerCase();
    const container = document.getElementById('orders-list');
    const refFilter = document.getElementById('ref-filter')?.value || 'all';

    let orders = [...cachedOrders];

    if (refFilter === 'has-ref') orders = orders.filter(o => Boolean(o.paymentRef));
    else if (refFilter === 'no-ref') orders = orders.filter(o => !o.paymentRef);

    if (filter !== 'All') {
        orders = orders.filter(o => o.status === filter);
    }

    const today = getLocalTodayStr();
    const tomorrow = addDaysToDateStr(today, 1);

    if (dateFilter === 'today') orders = orders.filter(o => o.details?.date === today);
    else if (dateFilter === 'tomorrow') orders = orders.filter(o => o.details?.date === tomorrow);
    else if (dateFilter === 'upcoming') orders = orders.filter(o => (o.details?.date || '') >= today);

    if (search) {
        orders = orders.filter(o =>
            (o.ticketId || '').toLowerCase().includes(search) ||
            (o.customer?.name || '').toLowerCase().includes(search) ||
            (o.details?.brgy || '').toLowerCase().includes(search) ||
            (o.customer?.phone || '').includes(search) ||
            (o.paymentRef || '').toLowerCase().includes(search)
        );
    }

    lastRenderedOrders = orders;
    renderRevenueSummary(orders);
    if (orders.length === 0) {
        container.innerHTML = `<p class="sub-text" style="text-align:center; padding: 1.5rem 0;">No orders found matching your filters.</p>`;
        return;
    }
    

    container.innerHTML = orders.map(o => {
        const detailItems = Object.entries(o.details || {}).map(([k, v]) => {
            const label = DETAIL_LABELS[k] || k;
            const val = typeof v === 'boolean' ? (v ? 'Yes' : 'No') : escapeHtml(v);
            return `<li>${escapeHtml(label)}: <strong>${val}</strong></li>`;
        }).join('');

        const photosHtml = (o.photos && o.photos.length > 0) ? `
        <div style="margin-top:8px;">
            <strong style="font-size:0.82rem;">Site Photos:</strong>
            <div class="photo-preview-grid">
                ${o.photos.map(url => {
                    const safeUrl = sanitizeUrl(url);
                    return safeUrl ? `
                        <a href="#" onclick="event.preventDefault(); openPhotoPreview(this.querySelector('img').src);">
    <img src="${safeUrl}" alt="Waste pile photo">
</a>
                    ` : '';
                }).join('')}
            </div>
        </div>
    ` : '';
const driverHtml = o.status === 'confirmed' ? `
            <div class="driver-assign-bar">
                <input type="text" id="driver-input-${escapeHtml(o.id)}" value="${escapeHtml(o.driver || '')}" placeholder="Driver Name / Plate #" style="flex:1; min-width:150px; padding:0.45rem 0.65rem; font-size:0.84rem;">
                <button type="button" class="btn btn-secondary" style="padding:0.45rem 0.75rem; font-size:0.82rem;" onclick="saveOrderDriver('${escapeHtml(o.id)}')">Save Driver</button>
                <button type="button" class="btn btn-purple-outline" style="padding:0.45rem 0.75rem; font-size:0.82rem;" onclick="copyDriverSlip('${escapeHtml(o.id)}')">📋 Copy Driver Slip</button>
            </div>
        ` : '';
        const waPhone = (o.customer?.phone || '').replace(/^0/, '63');
        const waMsg = encodeURIComponent(
            `Hello ${o.customer?.name || ''}! Your GBC Davao booking (${o.ticketId}) for ${o.details?.date || 'your scheduled date'} is CONFIRMED. Total Est: ${o.details?.total || ''}. Thank you!`
        );

        return `
            <div class="order-card status-border-${escapeHtml(o.status)}">
                <div class="order-header">
                    <div class="order-title-group">
                        <span class="order-ticket-id">${escapeHtml(o.ticketId || o.id)}</span>
                        <span class="order-type-pill">${escapeHtml(o.type || '')}</span>
                        ${o.details?.date ? `<span class="order-type-pill">📅 ${escapeHtml(o.details.date)}</span>` : ''}
                    </div>
                    <span class="status-badge status-${escapeHtml(o.status)}">${escapeHtml(o.status)}</span>
                </div>

                <div class="order-body-grid">
                    <div>
                        <div class="order-col-label">Customer &amp; Site</div>
                        <p><strong>${escapeHtml(o.customer?.name)}</strong> • <a href="tel:${escapeHtml(o.customer?.phone)}">${escapeHtml(o.customer?.phone)}</a></p>
                        <p>${escapeHtml(o.customer?.address)}</p>
                        ${o.customer?.notes ? `<p class="muted-note">Note: ${escapeHtml(o.customer.notes)}</p>` : ''}
                        ${sanitizeUrl(o.location?.mapUrl) ? `<p style="margin-top:4px;"><a href="${sanitizeUrl(o.location.mapUrl)}" target="_blank" rel="noopener" style="color:var(--purple-main); font-weight:700; font-size:0.83rem;">📍 Open Pinned Location</a></p>` : ''}
                    </div>

                    <div>
                        <div class="order-col-label">Dispatch &amp; Quote Details</div>
                        <ul class="order-details-list">${detailItems}</ul>
                        <p style="margin-top:6px;"><strong>Payment Ref:</strong> ${o.paymentRef ? `<span style="color:var(--green-hover); font-weight:700;">${escapeHtml(o.paymentRef)}</span>` : `<span class="muted-note">None saved yet</span>`}</p>
                    </div>
                </div>

                ${photosHtml}
                ${driverHtml}

                <div class="order-actions-bar">
                    ${o.status === 'pending' ? `<button class="btn btn-primary" style="flex:1;" onclick="updateStatus('${escapeHtml(o.id)}', 'confirmed')">Confirm</button>` : ''}
                    ${o.status === 'confirmed' ? `<button class="btn btn-whatsapp" style="flex:1;" onclick="updateStatus('${escapeHtml(o.id)}', 'completed')">Complete</button>` : ''}
                    ${o.status === 'confirmed' && waPhone ? `<a href="https://wa.me/${escapeHtml(waPhone)}?text=${waMsg}" target="_blank" rel="noopener" class="btn btn-secondary" style="flex:1; text-decoration:none;">WhatsApp</a>` : ''}
                    ${(o.status === 'pending' || o.status === 'confirmed') && o.type !== 'rental' ? `<button class="btn btn-purple-outline" onclick="editOrderQuote('${escapeHtml(o.id)}', '${escapeHtml(o.details?.qty || 1)}', '${escapeHtml(o.details?.total || '')}')">Edit Qty/₱</button>` : ''}
                    ${o.status !== 'completed' && o.status !== 'cancelled' ? `<button class="btn btn-secondary" style="flex:1;" onclick="updateStatus('${escapeHtml(o.id)}', 'cancelled')">Cancel</button>` : ''}
                </div>
            </div>
        `;
    }).join('');
}
window.openPhotoPreview = function(src) {
    if (!src) return;
    const modal = document.getElementById('photo-lightbox-modal');
    const img = document.getElementById('photo-lightbox-img');
    if (modal && img) {
        img.src = src;
        modal.style.display = 'flex';
    }
};
window.updateStatus = async function(id, status) {
    try {
        await DbService.updateOrderStatus(id, status);
        await refreshOrders();
    } catch (err) {
        showAdminToast("Failed to update status: " + err.message);
    }
};
window.saveOrderDriver = async function(id) {
    const input = document.getElementById(`driver-input-${id}`);
    if (!input) return;
    const driverVal = input.value.trim();
    try {
        await DbService.assignOrderDriver(id, driverVal);
        const order = cachedOrders.find(o => o.id === id);
        if (order) order.driver = driverVal;
        showAdminToast(driverVal ? `Driver "${driverVal}" saved!` : 'Driver assignment cleared.');
    } catch (err) {
        showAdminToast('Failed to save driver: ' + err.message);
    }
};

window.copyDriverSlip = async function(id) {
    const o = cachedOrders.find(item => item.id === id);
    if (!o) return;

    const inputEl = document.getElementById(`driver-input-${id}`);
    const driverName = (inputEl ? inputEl.value.trim() : o.driver) || 'Unassigned';

    const lines = [
        `🚚 *GBC DISPATCH SLIP: ${o.ticketId || id}*`,
        `Service: ${(o.type || '').toUpperCase()}`,
        `Date: ${o.details?.date || 'TBD'}`,
        `Driver / Plate #: ${driverName}`,
        ''
    ];

    if (o.details?.material) lines.push(`Material: ${o.details.material}`);
    if (o.details?.type) lines.push(`Waste Type: ${o.details.type}`);
    if (o.details?.job) lines.push(`Job Type: ${o.details.job}`);
    if (o.details?.qty) lines.push(`Loads: ${o.details.qty}`);
    if (o.details?.days) lines.push(`Days: ${o.details.days}`);
    if (o.details?.hasBackhoe) lines.push(`Backhoe Add-on: Yes`);
    if (o.details?.hasHaul) lines.push(`Hauling Add-on: Yes (${o.details.haulQty || 1} loads)`);

    lines.push(
        `Barangay: ${o.details?.brgy || '—'}`,
        `Address: ${o.customer?.address || '—'}`,
        `Customer: ${o.customer?.name || '—'} (${o.customer?.phone || '—'})`
    );

    if (o.customer?.notes) lines.push(`Notes: ${o.customer.notes}`);
    if (o.location?.mapUrl) lines.push(`📍 Map Pin: ${o.location.mapUrl}`);

    const slipText = lines.join('\n');
    try {
        await navigator.clipboard.writeText(slipText);
        showAdminToast('Driver dispatch slip copied to clipboard! Paste it in your drivers group chat.');
    } catch (_) {
        prompt('Copy this dispatch slip:', slipText);
    }
};
window.closeModal = function(id) {
    document.getElementById(id).style.display = 'none';
};

function populateSettings() {
    document.getElementById('set-trucks').value = appData.fleet.trucks;
    document.getElementById('set-backhoes').value = appData.fleet.backhoes;
    document.getElementById('set-hauling').value = appData.rates.haulingBase;
    document.getElementById('set-hauling-addon').value = appData.rates.haulingAddon ?? 1200;
    document.getElementById('set-backhoe-daily').value = appData.rates.backhoeDaily;
    document.getElementById('set-backhoe-addon').value = appData.rates.backhoeAddon;

    const matContainer = document.getElementById('materials-settings');
    matContainer.innerHTML = appData.materials.map((m, idx) => `
        <div class="form-group input-row">
            <label for="set-mat-${idx}">${escapeHtml(m.name)}</label>
            <div class="currency-input-wrap">
                <span class="currency-prefix">₱</span>
                <input type="number" id="set-mat-${idx}" value="${m.price}" min="0" required>
            </div>
            <label class="stock-toggle-label">
                <input type="checkbox" id="set-stock-${idx}" ${m.inStock ? 'checked' : ''}>
                <span>In Stock</span>
            </label>
        </div>
    `).join('');
}
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.modal').forEach(m => {
            m.style.display = 'none';
        });
    }
});