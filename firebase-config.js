import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
    getFirestore,
    collection,
    addDoc,
    getDocs,
    getDoc,
    setDoc,
    updateDoc,
    deleteDoc,
    doc,
    query,
    where,
    orderBy,
    runTransaction,
    onSnapshot,
    limit
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import {
    getAuth,
    signInWithEmailAndPassword,
    onAuthStateChanged,
    signOut
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
    getStorage,
    ref,
    uploadBytes,
    getDownloadURL
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-storage.js";

const firebaseConfig = {
    apiKey: "AIzaSyAzMJzt0n9_Rdnz-FEPK_VrHxQ-7XfD2TA",
    authDomain: "gbc-business.firebaseapp.com",
    projectId: "gbc-business",
    storageBucket: "gbc-business.firebasestorage.app",
    messagingSenderId: "750031263819",
    appId: "1:750031263819:web:e3f83275f529f4d10f15ce",
    measurementId: "G-YVL1WKTK4N"
};

// Set to true for local browser-only testing, false for live Firebase
export const DEMO_MODE = false;
// Keep false on Firebase's free Spark plan (stores compressed hauling photos in Firestore)
export const USE_FIREBASE_STORAGE = false;

let db, auth, storage;

if (!DEMO_MODE) {
    const app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    auth = getAuth(app);
    if (USE_FIREBASE_STORAGE) storage = getStorage(app);
}
function addDaysToDateStr(dateStr, daysToAdd) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const dt = new Date(y, m - 1, d + daysToAdd);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

// =========================================
// 3-TIER DAVAO DISTANCE & SHIFT RULES (shared by app.js and admin.js)
// =========================================
export const SHIFT_LABELS = {
    AM: 'Morning: 8 AM – 12 PM',
    PM: 'Afternoon: 1 PM – 5 PM'
};
export const TIER_2_MAX_FEE = 1000;
export const FAR_ZONE_FEE = 1000; // Legacy alias

const AM_CUTOFF_MINUTES = 11 * 60 + 30; // 11:30 AM (690 mins)
const PM_CUTOFF_TIER_1 = 15 * 60;       // 3:00 PM (900 mins)
const PM_CUTOFF_TIER_2 = 14 * 60;       // 2:00 PM (840 mins)

function toCount(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

// Asia/Manila is UTC+8 all year (no daylight saving), independent of the device timezone.
export function getManilaNow(now = new Date()) {
    const manila = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    return {
        date: manila.toISOString().slice(0, 10),
        minutes: manila.getUTCHours() * 60 + manila.getUTCMinutes()
    };
}

/**
 * Classifies a Davao barangay into one of 3 dispatch tiers:
 * - Tier 1 (City Core): fee === 0 and not custom quote -> 1 shift/load, PM cutoff 3:00 PM
 * - Tier 2 (Highway / Outer Urban): 0 < fee <= 1000 -> 1 shift/load, PM cutoff 2:00 PM
 * - Tier 3 (Upland / Remote): customQuote or fee > 1000 -> Full-day hold (AM+PM), AM only
 */
export function getBarangayTier(brgy) {
    if (!brgy) return 1;
    const isCustom = Boolean(
        brgy.customQuote ||
        brgy.isCustom ||
        /other|custom quote|outer davao|paquibato|marilog/i.test(brgy.name || '')
    );
    const fees = [brgy.fee, brgy.deliveryFee, brgy.haulingSurcharge, brgy.mobilizationFee]
        .map(v => Number(v))
        .filter(v => Number.isFinite(v));
    const maxFee = fees.length ? Math.max(...fees) : 0;
    const hasNegative = fees.some(v => v < 0);

    if (isCustom || hasNegative || maxFee > TIER_2_MAX_FEE) return 3;
    if (maxFee > 0) return 2;
    return 1;
}

export function isFarBarangay(brgy) {
    return getBarangayTier(brgy) === 3;
}

export function isShiftClosed(dateStr, shift, now = new Date(), tier = 1) {
    const manila = getManilaNow(now);
    if (!dateStr) return false;
    if (dateStr < manila.date) return true;
    if (tier === 3 && shift === 'PM') return true;
    if (dateStr > manila.date) return false;

    if (shift === 'AM') {
        return manila.minutes >= AM_CUTOFF_MINUTES;
    }
    const pmCutoff = tier === 2 ? PM_CUTOFF_TIER_2 : PM_CUTOFF_TIER_1;
    return manila.minutes >= pmCutoff;
}

// Trucks already taken per shift. Legacy entries only have `trucks` (a full-day count).
export function getShiftUsage(day = {}) {
    return {
        am: toCount(day.trucks_am ?? day.trucks),
        pm: toCount(day.trucks_pm ?? day.trucks)
    };
}

export function getFreeTrucks(day = {}, maxTrucks = 4) {
    if (day.fullBlockTruck) return { am: 0, pm: 0 };
    const used = getShiftUsage(day);
    return {
        am: Math.max(0, maxTrucks - used.am),
        pm: Math.max(0, maxTrucks - used.pm)
    };
}

/**
 * Multi-Day Auto-Scheduling Engine.
 * Allocates `count` loads starting on `startDate` at `startShift` ('AM' | 'PM' | 'FULL'),
 * cascading remaining loads across consecutive shifts and consecutive calendar days up to 60 days ahead.
 */
export function planMultiDayTruckAllocation({
    availability = {},
    startDate = '',
    startShift = 'AM',
    count = 1,
    tier = 1,
    maxTrucks = 4,
    now = new Date(),
    maxScanDays = 60
}) {
    const units = Math.max(1, parseInt(count, 10) || 1);
    const effectiveTier = Number(tier) || 1;
    const isFullDayHold = effectiveTier === 3 || !startShift || startShift === 'FULL';
    const initialShift = effectiveTier === 3 ? 'AM' : (startShift === 'PM' ? 'PM' : 'AM');

    if (!startDate) {
        return {
            ok: false,
            schedule: [],
            startDate: '',
            endDate: '',
            totalDays: 0,
            shift: initialShift,
            shiftLoads: { am: 0, pm: 0 },
            reason: 'NO_DATE'
        };
    }

    const manilaToday = getManilaNow(now).date;
    if (startDate < manilaToday) {
        return {
            ok: false,
            schedule: [],
            startDate,
            endDate: startDate,
            totalDays: 0,
            shift: initialShift,
            shiftLoads: { am: 0, pm: 0 },
            reason: 'CLOSED'
        };
    }

    let remaining = units;
    const schedule = [];
    let firstSlotClosed = false;

    for (let offset = 0; offset < maxScanDays && remaining > 0; offset++) {
        const date = addDaysToDateStr(startDate, offset);
        const day = availability[date] || {};
        const free = getFreeTrucks(day, maxTrucks);

        if (isFullDayHold) {
            if (effectiveTier === 3 && isShiftClosed(date, 'AM', now, 3)) {
                if (offset === 0) firstSlotClosed = true;
                continue;
            }
            const cap = Math.min(free.am, free.pm);
            if (cap > 0) {
                const take = Math.min(remaining, cap);
                schedule.push({ date, am: take, pm: take });
                remaining -= take;
            }
            continue;
        }

        const shiftsForDay = offset === 0 && initialShift === 'PM' ? ['PM'] : ['AM', 'PM'];
        let dayAm = 0;
        let dayPm = 0;

        for (const s of shiftsForDay) {
            if (remaining <= 0) break;
            if (isShiftClosed(date, s, now, effectiveTier)) {
                if (offset === 0 && s === initialShift) firstSlotClosed = true;
                continue;
            }
            const cap = s === 'AM' ? free.am : free.pm;
            if (cap > 0) {
                const take = Math.min(remaining, cap);
                if (s === 'AM') dayAm += take;
                else dayPm += take;
                remaining -= take;
            }
        }

        if (dayAm > 0 || dayPm > 0) {
            schedule.push({ date, am: dayAm, pm: dayPm });
        }
    }

    if (remaining > 0 || schedule.length === 0) {
        return {
            ok: false,
            schedule: [],
            startDate,
            endDate: startDate,
            totalDays: 0,
            shift: initialShift,
            shiftLoads: { am: 0, pm: 0 },
            reason: firstSlotClosed ? 'CLOSED' : 'FULL'
        };
    }

    const actualStart = schedule[0].date;
    const actualEnd = schedule[schedule.length - 1].date;
    const firstSlice = schedule[0];
    let shiftCode = 'AM';
    if (isFullDayHold) {
        shiftCode = 'FULL';
    } else if (schedule.length > 1) {
        shiftCode = 'MULTI';
    } else if (firstSlice.am > 0 && firstSlice.pm > 0) {
        shiftCode = 'AM+PM';
    } else if (firstSlice.pm > 0) {
        shiftCode = 'PM';
    }

    return {
        ok: true,
        schedule,
        startDate: actualStart,
        endDate: actualEnd,
        totalDays: schedule.length,
        shift: shiftCode,
        shiftLoads: { am: firstSlice.am, pm: firstSlice.pm },
        reason: ''
    };
}

/**
 * Single-day truck allocation helper (preserved for compatibility & single-day checks).
 */
export function planTruckAllocation({ day = {}, date = '', count = 1, shift = null, far = false, tier = null, maxTrucks = 4, now = new Date() }) {
    const effectiveTier = tier !== null ? Number(tier) : (far ? 3 : 1);
    const units = Math.max(1, parseInt(count, 10) || 1);
    const free = getFreeTrucks(day, maxTrucks);
    const fail = (reason, failedShift) => ({ ok: false, am: 0, pm: 0, shift: failedShift, reason });
    const done = (am, pm) => ({
        ok: true,
        am,
        pm,
        shift: effectiveTier === 3 || !shift ? 'FULL' : am && pm ? 'AM+PM' : am ? 'AM' : 'PM',
        reason: ''
    });

    if (!shift) {
        return units <= Math.min(free.am, free.pm) ? done(units, units) : fail('FULL', 'FULL');
    }

    const wanted = effectiveTier === 3 ? 'AM' : shift;
    if (isShiftClosed(date, wanted, now, effectiveTier)) return fail('CLOSED', wanted);

    if (effectiveTier === 3) {
        return units <= Math.min(free.am, free.pm) ? done(units, units) : fail('FULL', 'AM');
    }
    if (wanted === 'PM') {
        return units <= free.pm ? done(0, units) : fail('FULL', 'PM');
    }

    const am = Math.min(units, free.am);
    const pm = units - am;
    const openPm = isShiftClosed(date, 'PM', now, effectiveTier) ? 0 : free.pm;
    return am > 0 && pm <= openPm ? done(am, pm) : fail('FULL', 'AM');
}

// Trucks an existing order holds in each shift. Orders without shiftLoads were full-day bookings.
export function getOrderShiftLoads(order) {
    if (Array.isArray(order?.schedule) && order.schedule.length > 0) {
        return {
            am: toCount(order.schedule[0].am),
            pm: toCount(order.schedule[0].pm)
        };
    }
    if (order?.shiftLoads) {
        return { am: toCount(order.shiftLoads.am), pm: toCount(order.shiftLoads.pm) };
    }
    const units = Math.max(1, parseInt(order?.truckUnits, 10) || 1);
    return { am: units, pm: units };
}

// Badge text for admin rows and tickets.
export function getOrderShiftLabel(order) {
    if (order?.type === 'rental' || !order?.shift || order.shift === 'FULL') return 'Full Day';
    if (Array.isArray(order?.schedule) && order.schedule.length > 1) {
        return `${order.schedule.length}-Day Plan`;
    }
    if (order.shift === 'AM+PM') {
        const loads = getOrderShiftLoads(order);
        return `AM ×${loads.am} + PM ×${loads.pm}`;
    }
    return order.shift;
}

function getOrderSlotRequests(order) {
    if (!order || !['pending', 'confirmed'].includes(order.status)) {
        return [];
    }
    const start = order.startDate || order.details?.date;
    if (!start) return [];

    const slots = [];
    const addTruckSlots = () => {
        if (Array.isArray(order.schedule) && order.schedule.length > 0) {
            order.schedule.forEach(slice => {
                if (slice?.date) {
                    slots.push({
                        date: slice.date,
                        resource: 'truck',
                        am: toCount(slice.am),
                        pm: toCount(slice.pm)
                    });
                }
            });
        } else {
            const loads = getOrderShiftLoads(order);
            slots.push({ date: start, resource: 'truck', am: loads.am, pm: loads.pm });
        }
    };

    if (order.type === 'supply') {
        addTruckSlots();
    } else if (order.type === 'hauling') {
        addTruckSlots();
        if (order.details?.hasBackhoe) {
            slots.push({ date: start, resource: 'backhoe', count: 1 });
        }
    } else if (order.type === 'rental') {
        const days = Math.max(1, parseInt(order.details?.days || 1, 10));
        for (let i = 0; i < days; i++) {
            slots.push({ date: addDaysToDateStr(start, i), resource: 'backhoe', count: 1 });
        }
        if (order.details?.hasHaul) {
            addTruckSlots();
        }
    }
    return slots;
}

function buildUpdatedAvailabilityDates(currentAvail, oldSlots, newSlots) {
    const deltas = {};
    const addDelta = (slot, sign) => {
        if (!slot.date) return;
        if (!deltas[slot.date]) deltas[slot.date] = { am: 0, pm: 0, backhoe: 0 };
        if (slot.resource === 'backhoe') {
            deltas[slot.date].backhoe += sign * slot.count;
        } else {
            deltas[slot.date].am += sign * slot.am;
            deltas[slot.date].pm += sign * slot.pm;
        }
    };

    oldSlots.forEach(s => addDelta(s, -1));
    newSlots.forEach(s => addDelta(s, 1));

    const dateUpdates = {};
    for (const [date, diff] of Object.entries(deltas)) {
        if (diff.am === 0 && diff.pm === 0 && diff.backhoe === 0) continue;
        const existing = currentAvail[date] || {};
        const day = { ...existing };
        if (diff.am !== 0 || diff.pm !== 0) {
            const used = getShiftUsage(existing);
            setTruckUsage(day, Math.max(0, used.am + diff.am), Math.max(0, used.pm + diff.pm));
        }
        if (diff.backhoe !== 0) {
            day.backhoes = Math.max(0, toCount(existing.backhoes) + diff.backhoe);
        }
        dateUpdates[date] = day;
    }
    return dateUpdates;
}

// `trucks` mirrors the busier shift so pages still on the old version never overbook.
function setTruckUsage(day, am, pm) {
    day.trucks_am = am;
    day.trucks_pm = pm;
    day.trucks = Math.max(am, pm);
}

function schedulesMatch(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].date !== b[i].date) return false;
        if (toCount(a[i].am) !== toCount(b[i].am)) return false;
        if (toCount(a[i].pm) !== toCount(b[i].pm)) return false;
    }
    return true;
}

// Checks every requested slot against fresh data, then returns the day entries to write.
function planReservation(currentAvail, orderData, slotRequests, fleetLimits) {
    const dateUpdates = {};
    let orderFields = {};

    for (const req of slotRequests) {
        if (req.resource === 'backhoe') {
            const day = dateUpdates[req.date] || { ...(currentAvail[req.date] || {}) };
            const used = toCount(day.backhoes);
            if (day.fullBlockBackhoe || used + req.count > fleetLimits.backhoes) {
                throw new Error(`SLOT_UNAVAILABLE:backhoe:${req.date}`);
            }
            day.backhoes = used + req.count;
            dateUpdates[req.date] = day;
        } else {
            const workingAvail = { ...currentAvail, ...dateUpdates };
            const reqTier = req.tier !== undefined ? Number(req.tier) : (req.far ? 3 : 1);
            const plan = planMultiDayTruckAllocation({
                availability: workingAvail,
                startDate: req.date,
                startShift: req.shift || 'FULL',
                count: req.count,
                tier: reqTier,
                maxTrucks: fleetLimits.trucks
            });

            if (!plan.ok) {
                throw new Error(plan.reason === 'CLOSED'
                    ? `SHIFT_CLOSED:${plan.shift}:${req.date}`
                    : `SLOT_UNAVAILABLE:truck:${req.date}`);
            }

            // Safeguard 2: Never silently shift dates if another customer grabbed a slot during checkout
            if (Array.isArray(orderData.schedule) && orderData.schedule.length > 0) {
                if (!schedulesMatch(orderData.schedule, plan.schedule)) {
                    throw new Error('SCHEDULE_SHIFTED');
                }
            }

            let peakUnits = 1;
            for (const slice of plan.schedule) {
                const day = dateUpdates[slice.date] || { ...(currentAvail[slice.date] || {}) };
                const used = getShiftUsage(day);
                setTruckUsage(day, used.am + slice.am, used.pm + slice.pm);
                dateUpdates[slice.date] = day;
                peakUnits = Math.max(peakUnits, slice.am, slice.pm);
            }

            const preservedStartDate = orderData.type === 'rental' && orderData.startDate
                ? orderData.startDate
                : plan.startDate;
            const preservedEndDate = orderData.type === 'rental' && orderData.endDate
                ? (orderData.endDate > plan.endDate ? orderData.endDate : plan.endDate)
                : plan.endDate;

            orderFields = {
                schedule: plan.schedule,
                startDate: preservedStartDate,
                endDate: preservedEndDate,
                shift: plan.shift,
                requestedShift: req.shift || null,
                tier: reqTier,
                farZone: reqTier === 3,
                shiftLoads: plan.shiftLoads,
                truckUnits: peakUnits
            };
            if (orderData.details) {
                orderData.details.date = preservedStartDate;
            }
        }
    }

    // Written onto the caller's object so the ticket shows the allocation actually reserved.
    Object.assign(orderData, orderFields);
    return dateUpdates;
}

// New truck allocation after an admin edits the load count or date (admin may override capacity).
function replanEditedOrder(currentAvail, existingOrder, updatedOrder, newQty, maxTrucks) {
    if (existingOrder.type === 'rental') return {};

    const oldDate = existingOrder.startDate || existingOrder.details?.date;
    const unchanged = newQty === Number(existingOrder.details?.qty)
        && updatedOrder.details.date === oldDate;
    if (unchanged) return {};

    const units = Math.min(newQty, maxTrucks);
    const targetDate = updatedOrder.details.date;
    const tier = Number(existingOrder.tier) || (existingOrder.farZone || existingOrder.shift === 'FULL' ? 3 : 1);

    if (!existingOrder.shiftLoads && !existingOrder.schedule) {
        return { truckUnits: units, startDate: targetDate, endDate: targetDate };
    }

    if (tier === 3 || existingOrder.shift === 'FULL') {
        const released = {
            ...currentAvail,
            ...buildUpdatedAvailabilityDates(currentAvail, getOrderSlotRequests(existingOrder), [])
        };
        const plan = planMultiDayTruckAllocation({
            availability: released,
            startDate: targetDate,
            startShift: 'AM',
            count: newQty,
            tier: 3,
            maxTrucks,
            now: new Date(0)
        });
        if (plan.ok) {
            return {
                schedule: plan.schedule,
                startDate: plan.startDate,
                endDate: plan.endDate,
                shift: plan.shift,
                shiftLoads: plan.shiftLoads,
                truckUnits: Math.min(newQty, maxTrucks)
            };
        }
        return {
            schedule: [{ date: targetDate, am: units, pm: units }],
            startDate: targetDate,
            endDate: targetDate,
            shift: 'FULL',
            shiftLoads: { am: units, pm: units },
            truckUnits: units
        };
    }

    // Free the order's own trucks before looking for room.
    const released = {
        ...currentAvail,
        ...buildUpdatedAvailabilityDates(currentAvail, getOrderSlotRequests(existingOrder), [])
    };
    const plan = planMultiDayTruckAllocation({
        availability: released,
        startDate: targetDate,
        startShift: existingOrder.requestedShift || 'AM',
        count: newQty,
        tier,
        maxTrucks,
        now: new Date(0)
    });

    if (plan.ok) {
        const peakUnits = plan.schedule.reduce((m, s) => Math.max(m, s.am, s.pm), 1);
        return {
            schedule: plan.schedule,
            startDate: plan.startDate,
            endDate: plan.endDate,
            shift: plan.shift,
            shiftLoads: plan.shiftLoads,
            truckUnits: peakUnits
        };
    }

    const free = getFreeTrucks(released[targetDate] || {}, maxTrucks);
    const am = existingOrder.requestedShift === 'PM' ? 0 : Math.min(newQty, free.am);
    const pm = Math.min(newQty - am, maxTrucks);
    const fallbackSchedule = [{ date: targetDate, am, pm }];

    return {
        schedule: fallbackSchedule,
        startDate: targetDate,
        endDate: targetDate,
        shift: am && pm ? 'AM+PM' : am ? 'AM' : 'PM',
        shiftLoads: { am, pm },
        truckUnits: Math.max(am, pm)
    };
}
export const DbService = {
    async savePaymentReference(ticketId, refCode) {
        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            const idx = orders.findIndex(o => o.ticketId === ticketId || o.id === ticketId);
            if (idx > -1) {
                orders[idx].paymentRef = refCode;
                orders[idx].paymentRefUpdatedAt = new Date().toISOString();
                localStorage.setItem('gbc_orders', JSON.stringify(orders));
            }
            return;
        }
        const cleanTicketId = String(ticketId || '').trim();
        if (!cleanTicketId) {
            throw new Error('Missing ticket ID.');
        }

        await setDoc(
            doc(db, "ticket_status", cleanTicketId),
            {
                ticketId: cleanTicketId,
                paymentRef: refCode,
                paymentRefUpdatedAt: new Date()
            },
            { merge: true }
        );
    },
    async getTicketStatuses(ticketIds = []) {
        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            const map = {};
            orders.forEach(o => {
                const key = o.ticketId || o.id;
                if (key && o.paymentRef) {
                    map[key] = {
                        ticketId: key,
                        paymentRef: o.paymentRef,
                        paymentRefUpdatedAt: o.paymentRefUpdatedAt || null
                    };
                }
            });
            return map;
        }

        const uniqueIds = [...new Set(
            (ticketIds || [])
                .map(id => String(id || '').trim())
                .filter(Boolean)
        )];

        if (!uniqueIds.length) return {};

        const snaps = await Promise.all(
            uniqueIds.map(async (id) => {
                try {
                    const snap = await getDoc(doc(db, "ticket_status", id));
                    return snap.exists() ? [id, snap.data()] : null;
                } catch (_) {
                    return null;
                }
            })
        );

        const statusMap = {};
        for (const entry of snaps) {
            if (entry) {
                const [id, data] = entry;
                statusMap[id] = data;
            }
        }
        return statusMap;
    },
    subscribeTicketStatuses(callback, maxResults = 50) {
        if (DEMO_MODE) return () => {};
        const q = query(
            collection(db, "ticket_status"),
            orderBy("paymentRefUpdatedAt", "desc"),
            limit(maxResults)
        );
        return onSnapshot(
            q,
            (snapshot) => {
                const updates = {};
                snapshot.docs.forEach(d => {
                    updates[d.id] = d.data();
                });
                callback(updates);
            },
            () => {}
        );
    },
    async saveOrder(orderData) {
        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            orders.unshift({
                id: orderData.ticketId,
                ...orderData,
                createdAt: new Date().toISOString()
            });
            localStorage.setItem('gbc_orders', JSON.stringify(orders));
            return orderData.ticketId;
        }
        const docRef = await addDoc(collection(db, "bookings"), {
            ...orderData,
            createdAt: new Date()
        });
        return docRef.id;
    },
    async reserveAndSaveOrder(orderData, slotRequests, fleetLimits) {
        if (DEMO_MODE) {
            const avail = JSON.parse(localStorage.getItem('gbc_availability') || '{}');
            Object.assign(avail, planReservation(avail, orderData, slotRequests, fleetLimits));
            localStorage.setItem('gbc_availability', JSON.stringify(avail));
            return await this.saveOrder(orderData);
        }

        const availRef = doc(db, "settings", "availability");
        const newBookingRef = doc(collection(db, "bookings"));

        await runTransaction(db, async (tx) => {
            const snap = await tx.get(availRef);
            const currentAvail = snap.exists() ? snap.data() : {};
            const dateUpdates = planReservation(currentAvail, orderData, slotRequests, fleetLimits);

            tx.set(availRef, dateUpdates, { merge: true });
            tx.set(newBookingRef, {
                ...orderData,
                createdAt: new Date()
            });
        });

        return newBookingRef.id;
    },
    async updateOrderDetails(id, newQty, newTotal, newMaterial = null, newDate = null) {
        const match = String(newTotal ?? '').match(/-?\d[\d,]*(?:\.\d+)?/);
        const parsedAmount = match ? parseFloat(match[0].replace(/,/g, '')) : 0;
        const totalAmount = Number.isFinite(parsedAmount) ? parsedAmount : 0;

        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            const avail = JSON.parse(localStorage.getItem('gbc_availability') || '{}');
            const demoSettings = JSON.parse(localStorage.getItem('gbc_settings') || '{}');
            const maxTrucks = Number(demoSettings?.fleet?.trucks) || 4;
            const idx = orders.findIndex(o => o.id === id);
            if (idx > -1 && orders[idx].details) {
                const oldSlots = getOrderSlotRequests(orders[idx]);
                if (orders[idx].type === 'rental') {
                    orders[idx].details.days = newQty;
                    const rentalStart = newDate || orders[idx].startDate || orders[idx].details.date;
                    if (rentalStart) {
                        const finalDays = Math.max(1, parseInt(newQty, 10) || 1);
                        orders[idx].startDate = rentalStart;
                        orders[idx].endDate = addDaysToDateStr(rentalStart, finalDays - 1);
                    }
                } else {
                    const before = { ...orders[idx], details: { ...orders[idx].details } };
                    const target = { details: { ...before.details, date: newDate || before.details.date } };
                    Object.assign(orders[idx], replanEditedOrder(avail, before, target, newQty, maxTrucks));
                    orders[idx].details.qty = newQty;
                }
                orders[idx].details.total = newTotal;
                orders[idx].totalAmount = totalAmount;
                if (newMaterial !== null) orders[idx].details.material = newMaterial;
                if (newDate) orders[idx].details.date = newDate;
                const newSlots = getOrderSlotRequests(orders[idx]);
                Object.assign(avail, buildUpdatedAvailabilityDates(avail, oldSlots, newSlots));
            }
            localStorage.setItem('gbc_orders', JSON.stringify(orders));
            localStorage.setItem('gbc_availability', JSON.stringify(avail));
            return;
        }

        const bookingRef = doc(db, "bookings", id);
        const availRef = doc(db, "settings", "availability");
        const globalRef = doc(db, "settings", "global");

        await runTransaction(db, async (tx) => {
            const [bookingSnap, availSnap, globalSnap] = await Promise.all([
                tx.get(bookingRef),
                tx.get(availRef),
                tx.get(globalRef)
            ]);
            if (!bookingSnap.exists()) throw new Error("Booking not found.");

            const existingOrder = bookingSnap.data();
            const currentAvail = availSnap.exists() ? availSnap.data() : {};
            const maxTrucks = (globalSnap.exists() && Number(globalSnap.data()?.fleet?.trucks)) || 4;

            const isRental = existingOrder.type === 'rental';
            const qtyField = isRental ? 'days' : 'qty';
            const updatedOrder = {
                ...existingOrder,
                details: {
                    ...(existingOrder.details || {}),
                    [qtyField]: newQty,
                    total: newTotal,
                    ...(newMaterial !== null ? { material: newMaterial } : {}),
                    ...(newDate ? { date: newDate } : {})
                }
            };

            const allocation = replanEditedOrder(currentAvail, existingOrder, updatedOrder, newQty, maxTrucks);
            Object.assign(updatedOrder, allocation);

            const bookingUpdates = {
                [`details.${qtyField}`]: newQty,
                "details.total": newTotal,
                totalAmount,
                ...allocation
            };
            if (newMaterial !== null) bookingUpdates["details.material"] = newMaterial;
            if (newDate) {
                    bookingUpdates["details.date"] = newDate;
                    if (!allocation.startDate) {
                        updatedOrder.startDate = newDate;
                        bookingUpdates.startDate = newDate;
                    }
                    if (!allocation.endDate) {
                        updatedOrder.endDate = newDate;
                        bookingUpdates.endDate = newDate;
                    }
                }
                if (isRental) {
                    const rentalStart = newDate || existingOrder.startDate || existingOrder.details?.date;
                    if (rentalStart) {
                        const finalDays = Math.max(1, parseInt(newQty, 10) || 1);
                        const rentalEnd = addDaysToDateStr(rentalStart, finalDays - 1);
                        updatedOrder.startDate = rentalStart;
                        updatedOrder.endDate = rentalEnd;
                        bookingUpdates.startDate = rentalStart;
                        bookingUpdates.endDate = rentalEnd;
                        if (updatedOrder.details?.hasHaul && Array.isArray(updatedOrder.schedule) && updatedOrder.schedule.length > 0) {
                            updatedOrder.schedule = updatedOrder.schedule.map((s, i) => i === 0 ? { ...s, date: rentalStart } : s);
                            bookingUpdates.schedule = updatedOrder.schedule;
                        }
                    }
                }

            const oldSlots = getOrderSlotRequests(existingOrder);
            const newSlots = getOrderSlotRequests(updatedOrder);
            const dateUpdates = buildUpdatedAvailabilityDates(currentAvail, oldSlots, newSlots);

            tx.update(bookingRef, bookingUpdates);
            if (Object.keys(dateUpdates).length > 0) {
                tx.set(availRef, dateUpdates, { merge: true });
            }
        });
    },
    subscribeOrders(callback, onError, maxResults = 100) {
        if (DEMO_MODE) {
            callback(JSON.parse(localStorage.getItem('gbc_orders') || '[]'));
            return () => {};
        }

        const recentMap = new Map();
        const activeMap = new Map();

        const emitMerged = () => {
            const merged = new Map([...recentMap, ...activeMap]);
            const list = Array.from(merged.values()).sort((a, b) => {
                const ta = a.createdAt?.toMillis ? a.createdAt.toMillis() : new Date(a.createdAt || 0).getTime();
                const tb = b.createdAt?.toMillis ? b.createdAt.toMillis() : new Date(b.createdAt || 0).getTime();
                return tb - ta;
            });
            callback(list);
        };

        const recentQuery = query(collection(db, "bookings"), orderBy("createdAt", "desc"), limit(maxResults));
        const activeQuery = query(collection(db, "bookings"), where("status", "in", ["pending", "confirmed"]));

        const unsubRecent = onSnapshot(
            recentQuery,
            (snapshot) => {
                recentMap.clear();
                snapshot.docs.forEach(d => recentMap.set(d.id, { id: d.id, ...d.data() }));
                emitMerged();
            },
            (err) => {
                if (onError) onError(err);
            }
        );

        const unsubActive = onSnapshot(
            activeQuery,
            (snapshot) => {
                activeMap.clear();
                snapshot.docs.forEach(d => activeMap.set(d.id, { id: d.id, ...d.data() }));
                emitMerged();
            },
            () => {}
        );

        return () => {
            unsubRecent();
            unsubActive();
        };
    },
    async getAvailability() {
        if (DEMO_MODE) {
            const data = localStorage.getItem('gbc_availability');
            return data ? JSON.parse(data) : {};
        }
        const snap = await getDoc(doc(db, "settings", "availability"));
        return snap.exists() ? snap.data() : {};
    },

    subscribeAvailability(callback) {
        if (DEMO_MODE) {
            callback(JSON.parse(localStorage.getItem('gbc_availability') || '{}'));
            return () => {};
        }
        return onSnapshot(
            doc(db, "settings", "availability"),
            (snap) => callback(snap.exists() ? snap.data() : {}),
            () => {}
        );
    },
    async getOrders(statusFilter = "All") {
        if (DEMO_MODE) {
            let orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            if (statusFilter !== "All") {
                orders = orders.filter(o => o.status === statusFilter);
            }
            return orders;
        }
        // Single-field orderBy avoids composite index errors while sorting newest first
        const q = query(collection(db, "bookings"), orderBy("createdAt", "desc"));
        const snapshot = await getDocs(q);
        let orders = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        if (statusFilter !== "All") {
            orders = orders.filter(o => o.status === statusFilter);
        }
        return orders;
    },

    async updateOrderStatus(id, newStatus) {
        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            const avail = JSON.parse(localStorage.getItem('gbc_availability') || '{}');
            const idx = orders.findIndex(o => o.id === id);
            if (idx > -1) {
                const oldSlots = getOrderSlotRequests(orders[idx]);
                orders[idx].status = newStatus;
                const newSlots = getOrderSlotRequests(orders[idx]);
                Object.assign(avail, buildUpdatedAvailabilityDates(avail, oldSlots, newSlots));
            }
            localStorage.setItem('gbc_orders', JSON.stringify(orders));
            localStorage.setItem('gbc_availability', JSON.stringify(avail));
            return;
        }

        const bookingRef = doc(db, "bookings", id);
        const availRef = doc(db, "settings", "availability");

        await runTransaction(db, async (tx) => {
            const [bookingSnap, availSnap] = await Promise.all([
                tx.get(bookingRef),
                tx.get(availRef)
            ]);
            if (!bookingSnap.exists()) throw new Error("Booking not found.");

            const existingOrder = bookingSnap.data();
            const currentAvail = availSnap.exists() ? availSnap.data() : {};

            const oldSlots = getOrderSlotRequests(existingOrder);
            const newSlots = getOrderSlotRequests({ ...existingOrder, status: newStatus });
            const dateUpdates = buildUpdatedAvailabilityDates(currentAvail, oldSlots, newSlots);

            tx.update(bookingRef, { status: newStatus });
            if (Object.keys(dateUpdates).length > 0) {
                tx.set(availRef, dateUpdates, { merge: true });
            }
        });
    },
    async assignOrderDriver(id, driverInfo) {
        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            const idx = orders.findIndex(o => o.id === id);
            if (idx > -1) orders[idx].driver = driverInfo;
            localStorage.setItem('gbc_orders', JSON.stringify(orders));
            return;
        }
        await updateDoc(doc(db, "bookings", id), { driver: driverInfo });
    },
    async getSettings() {
        if (DEMO_MODE) {
            const data = localStorage.getItem('gbc_settings');
            return data ? JSON.parse(data) : null;
        }
        const snap = await getDoc(doc(db, "settings", "global"));
        return snap.exists() ? snap.data() : null;
    },

    async saveSettings(settings) {
        if (DEMO_MODE) {
            localStorage.setItem('gbc_settings', JSON.stringify(settings));
            return;
        }
        await setDoc(doc(db, "settings", "global"), settings);
    },

    async uploadHaulingPhoto(blob, ticketId = 'temp', index = 1) {
        if (DEMO_MODE || !storage) {
            return await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result);
                reader.onerror = () => reject(new Error('Failed to encode photo'));
                reader.readAsDataURL(blob);
            });
        }

        const safeTicket = String(ticketId || 'temp').replace(/[^a-zA-Z0-9_-]/g, '');
        const safeIndex = Math.max(1, parseInt(index, 10) || 1);
        const photoRef = ref(storage, `hauling_photos/${safeTicket}/photo_${safeIndex}.jpg`);
        await uploadBytes(photoRef, blob, { contentType: blob.type || 'image/jpeg' });
        return await getDownloadURL(photoRef);
    },

    async getBlockedDates() {
        if (DEMO_MODE) {
            return JSON.parse(localStorage.getItem('gbc_blocked_dates') || '[]');
        }
        const q = query(collection(db, "blocked_dates"), orderBy("date", "asc"));
        const snapshot = await getDocs(q);
        return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    },

    async addBlockedDate(blockData) {
        const isAll = !blockData.units || blockData.units === 'all';
        const isBackhoe = blockData.resource === 'backhoe';

        if (DEMO_MODE) {
            const list = JSON.parse(localStorage.getItem('gbc_blocked_dates') || '[]');
            const avail = JSON.parse(localStorage.getItem('gbc_availability') || '{}');
            const item = { id: 'blk_' + Date.now(), ...blockData };
            list.push(item);

            if (blockData.date) {
                const day = avail[blockData.date] || { trucks: 0, backhoes: 0, notes: {} };
                if (isAll) {
                    day[isBackhoe ? 'fullBlockBackhoe' : 'fullBlockTruck'] = true;
                } else if (isBackhoe) {
                    day.backhoes = toCount(day.backhoes) + 1;
                } else {
                    const used = getShiftUsage(day);
                    setTruckUsage(day, used.am + 1, used.pm + 1);
                }
                if (blockData.notes) {
                    day.notes = { ...(day.notes || {}), [isBackhoe ? 'backhoe' : 'truck']: blockData.notes };
                }
                avail[blockData.date] = day;
            }
            localStorage.setItem('gbc_blocked_dates', JSON.stringify(list));
            localStorage.setItem('gbc_availability', JSON.stringify(avail));
            return item.id;
        }

        const newBlockRef = doc(collection(db, "blocked_dates"));
        const availRef = doc(db, "settings", "availability");

        await runTransaction(db, async (tx) => {
            const availSnap = await tx.get(availRef);
            const currentAvail = availSnap.exists() ? availSnap.data() : {};

            tx.set(newBlockRef, {
                ...blockData,
                createdAt: new Date()
            });

            if (blockData.date) {
                const existing = currentAvail[blockData.date] || {};
                const updatedDay = { ...existing };

                if (isAll) {
                    updatedDay[isBackhoe ? 'fullBlockBackhoe' : 'fullBlockTruck'] = true;
                } else if (isBackhoe) {
                    updatedDay.backhoes = toCount(existing.backhoes) + 1;
                } else {
                    const used = getShiftUsage(existing);
                    setTruckUsage(updatedDay, used.am + 1, used.pm + 1);
                }
                if (blockData.notes) {
                    updatedDay.notes = {
                        ...(existing.notes || {}),
                        [isBackhoe ? 'backhoe' : 'truck']: blockData.notes
                    };
                }
                tx.set(availRef, { [blockData.date]: updatedDay }, { merge: true });
            }
        });

        return newBlockRef.id;
    },

    async deleteBlockedDate(id, remainingBlocksForDate = []) {
        if (DEMO_MODE) {
            const list = JSON.parse(localStorage.getItem('gbc_blocked_dates') || '[]');
            const target = list.find(item => item.id === id);
            const nextList = list.filter(item => item.id !== id);
            const avail = JSON.parse(localStorage.getItem('gbc_availability') || '{}');

            if (target?.date && avail[target.date]) {
                const isAll = !target.units || target.units === 'all';
                const isBackhoe = target.resource === 'backhoe';
                const day = { ...avail[target.date] };
                const sameResRemaining = nextList.filter(
                    b => b.date === target.date && b.resource === target.resource
                );
                if (isAll) {
                    day[isBackhoe ? 'fullBlockBackhoe' : 'fullBlockTruck'] =
                        sameResRemaining.some(b => !b.units || b.units === 'all');
                } else if (isBackhoe) {
                    day.backhoes = Math.max(0, toCount(day.backhoes) - 1);
                } else {
                    const used = getShiftUsage(day);
                    setTruckUsage(day, Math.max(0, used.am - 1), Math.max(0, used.pm - 1));
                }
                const noteBlock = sameResRemaining.find(b => b.notes);
                const notes = { ...(day.notes || {}) };
                if (noteBlock) notes[isBackhoe ? 'backhoe' : 'truck'] = noteBlock.notes;
                else delete notes[isBackhoe ? 'backhoe' : 'truck'];
                day.notes = notes;
                avail[target.date] = day;
            }

            localStorage.setItem('gbc_blocked_dates', JSON.stringify(nextList));
            localStorage.setItem('gbc_availability', JSON.stringify(avail));
            return;
        }

        const blockRef = doc(db, "blocked_dates", id);
        const availRef = doc(db, "settings", "availability");

        await runTransaction(db, async (tx) => {
            const [blockSnap, availSnap] = await Promise.all([
                tx.get(blockRef),
                tx.get(availRef)
            ]);
            if (!blockSnap.exists()) return;

            const target = blockSnap.data();
            const currentAvail = availSnap.exists() ? availSnap.data() : {};

            tx.delete(blockRef);

            if (target.date) {
                const isAll = !target.units || target.units === 'all';
                const isBackhoe = target.resource === 'backhoe';
                const existing = currentAvail[target.date] || {};
                const updatedDay = { ...existing };

                const sameResRemaining = (remainingBlocksForDate || []).filter(
                    b => b.id !== id && b.date === target.date && b.resource === target.resource
                );

                if (isAll) {
                    updatedDay[isBackhoe ? 'fullBlockBackhoe' : 'fullBlockTruck'] =
                        sameResRemaining.some(b => !b.units || b.units === 'all');
                } else if (isBackhoe) {
                    updatedDay.backhoes = Math.max(0, toCount(existing.backhoes) - 1);
                } else {
                    const used = getShiftUsage(existing);
                    setTruckUsage(updatedDay, Math.max(0, used.am - 1), Math.max(0, used.pm - 1));
                }

                const noteBlock = sameResRemaining.find(b => b.notes);
                const notes = { ...(existing.notes || {}) };
                if (noteBlock) notes[isBackhoe ? 'backhoe' : 'truck'] = noteBlock.notes;
                else delete notes[isBackhoe ? 'backhoe' : 'truck'];
                updatedDay.notes = notes;

                tx.set(availRef, { [target.date]: updatedDay }, { merge: true });
            }
        });
    },

    async resetHistory() {
        if (DEMO_MODE) {
            localStorage.removeItem('gbc_orders');
            localStorage.removeItem('gbc_availability');
            localStorage.removeItem('gbc_blocked_dates');
            return;
        }

        const [bookingsSnap, ticketsSnap, blocksSnap] = await Promise.all([
            getDocs(collection(db, "bookings")),
            getDocs(collection(db, "ticket_status")),
            getDocs(collection(db, "blocked_dates"))
        ]);

        const deletions = [
            ...bookingsSnap.docs.map(d => deleteDoc(d.ref)),
            ...ticketsSnap.docs.map(d => deleteDoc(d.ref)),
            ...blocksSnap.docs.map(d => deleteDoc(d.ref))
        ];

        await Promise.all([
            ...deletions,
            setDoc(doc(db, "settings", "availability"), {})
        ]);
    }
};

export const AuthService = {
    login: async (email, password) => {
        if (DEMO_MODE) return { user: { email } };
        return await signInWithEmailAndPassword(auth, email, password);
    },
    logout: async () => {
        if (DEMO_MODE) return;
        return await signOut(auth);
    },
    onAuthChange: (callback) => {
        if (DEMO_MODE) {
            const isAuth = localStorage.getItem('gbc_admin_auth') === 'true';
            callback(isAuth ? { email: 'demo@gbc.local' } : null);
            return () => {};
        }
        return onAuthStateChanged(auth, callback);
    }
};