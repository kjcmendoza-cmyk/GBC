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
// SHIFT & ZONE RULES (shared by app.js and admin.js)
// =========================================
export const SHIFT_LABELS = {
    AM: 'Morning: 8 AM – 12 PM',
    PM: 'Afternoon: 1 PM – 5 PM'
};
export const FAR_ZONE_FEE = 1000;
const SHIFT_CUTOFF_MINUTES = { AM: 11 * 60 + 30, PM: 15 * 60 };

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

export function isShiftClosed(dateStr, shift, now = new Date()) {
    const manila = getManilaNow(now);
    if (!dateStr) return false;
    if (dateStr < manila.date) return true;
    return dateStr === manila.date && manila.minutes >= SHIFT_CUTOFF_MINUTES[shift];
}

export function isFarBarangay(brgy) {
    if (!brgy) return false;
    if (brgy.customQuote || /custom quote|outer davao/i.test(brgy.name || '')) return true;
    return [brgy.fee, brgy.deliveryFee, brgy.haulingSurcharge, brgy.mobilizationFee]
        .some(v => toCount(v) >= FAR_ZONE_FEE);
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
 * Decides how many trucks an order takes in each shift.
 * shift = 'AM' | 'PM' for Supply/Hauling; omit it for a full-day hold (rental hauling add-on).
 * far = true locks both shifts and is only bookable as a Morning dispatch.
 * Returns { ok, am, pm, shift, reason } where reason is 'FULL' or 'CLOSED'.
 */
export function planTruckAllocation({ day = {}, date = '', count = 1, shift = null, far = false, maxTrucks = 4, now = new Date() }) {
    const units = Math.max(1, parseInt(count, 10) || 1);
    const free = getFreeTrucks(day, maxTrucks);
    const fail = (reason, failedShift) => ({ ok: false, am: 0, pm: 0, shift: failedShift, reason });
    const done = (am, pm) => ({
        ok: true,
        am,
        pm,
        shift: far || !shift ? 'FULL' : am && pm ? 'AM+PM' : am ? 'AM' : 'PM',
        reason: ''
    });

    if (!shift) {
        return units <= Math.min(free.am, free.pm) ? done(units, units) : fail('FULL', 'FULL');
    }

    const wanted = far ? 'AM' : shift;
    if (isShiftClosed(date, wanted, now)) return fail('CLOSED', wanted);

    if (far) {
        return units <= Math.min(free.am, free.pm) ? done(units, units) : fail('FULL', 'AM');
    }
    if (wanted === 'PM') {
        return units <= free.pm ? done(0, units) : fail('FULL', 'PM');
    }

    // Morning: overflow loads roll into the Afternoon.
    const am = Math.min(units, free.am);
    const pm = units - am;
    const openPm = isShiftClosed(date, 'PM', now) ? 0 : free.pm;
    return am > 0 && pm <= openPm ? done(am, pm) : fail('FULL', 'AM');
}

// Trucks an existing order holds in each shift. Orders without shiftLoads were full-day bookings.
export function getOrderShiftLoads(order) {
    if (order?.shiftLoads) {
        return { am: toCount(order.shiftLoads.am), pm: toCount(order.shiftLoads.pm) };
    }
    const units = Math.max(1, parseInt(order?.truckUnits, 10) || 1);
    return { am: units, pm: units };
}

// Badge text for admin rows and tickets.
export function getOrderShiftLabel(order) {
    if (order?.type === 'rental' || !order?.shift || order.shift === 'FULL') return 'Full Day';
    if (order.shift === 'AM+PM') {
        const loads = getOrderShiftLoads(order);
        return `AM ×${loads.am} + PM ×${loads.pm}`;
    }
    return order.shift;
}

function getOrderSlotRequests(order) {
    if (!order || !['pending', 'confirmed'].includes(order.status) || !order.details?.date) {
        return [];
    }
    const start = order.details.date;
    const slots = [];
    const addTruck = () => {
        const loads = getOrderShiftLoads(order);
        slots.push({ date: start, resource: 'truck', am: loads.am, pm: loads.pm });
    };

    if (order.type === 'supply') {
        addTruck();
    } else if (order.type === 'hauling') {
        addTruck();
        if (order.details.hasBackhoe) {
            slots.push({ date: start, resource: 'backhoe', count: 1 });
        }
    } else if (order.type === 'rental') {
        const days = Math.max(1, parseInt(order.details.days || 1, 10));
        for (let i = 0; i < days; i++) {
            slots.push({ date: addDaysToDateStr(start, i), resource: 'backhoe', count: 1 });
        }
        if (order.details.hasHaul) {
            addTruck();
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

// Checks every requested slot against fresh data, then returns the day entries to write.
function planReservation(currentAvail, orderData, slotRequests, fleetLimits) {
    const dateUpdates = {};
    let orderFields = {};

    for (const req of slotRequests) {
        const day = dateUpdates[req.date] || { ...(currentAvail[req.date] || {}) };

        if (req.resource === 'backhoe') {
            const used = toCount(day.backhoes);
            if (day.fullBlockBackhoe || used + req.count > fleetLimits.backhoes) {
                throw new Error(`SLOT_UNAVAILABLE:backhoe:${req.date}`);
            }
            day.backhoes = used + req.count;
        } else {
            const plan = planTruckAllocation({
                day,
                date: req.date,
                count: req.count,
                shift: req.shift || null,
                far: Boolean(req.far),
                maxTrucks: fleetLimits.trucks
            });
            if (!plan.ok) {
                throw new Error(plan.reason === 'CLOSED'
                    ? `SHIFT_CLOSED:${plan.shift}:${req.date}`
                    : `SLOT_UNAVAILABLE:truck:${req.date}`);
            }
            const used = getShiftUsage(day);
            setTruckUsage(day, used.am + plan.am, used.pm + plan.pm);
            orderFields = {
                shift: plan.shift,
                requestedShift: req.shift || null,
                farZone: Boolean(req.far),
                shiftLoads: { am: plan.am, pm: plan.pm },
                truckUnits: Math.max(plan.am, plan.pm)
            };
        }
        dateUpdates[req.date] = day;
    }

    // Written onto the caller's object so the ticket shows the allocation actually reserved.
    Object.assign(orderData, orderFields);
    return dateUpdates;
}

// New truck allocation after an admin edits the load count or date (admin may override capacity).
function replanEditedOrder(currentAvail, existingOrder, updatedOrder, newQty, maxTrucks) {
    if (existingOrder.type === 'rental') return {};

    const unchanged = newQty === Number(existingOrder.details?.qty)
        && updatedOrder.details.date === existingOrder.details?.date;
    if (unchanged) return {};

    const units = Math.min(newQty, maxTrucks);
    if (!existingOrder.shiftLoads) return { truckUnits: units };

    if (existingOrder.shift === 'FULL') {
        return { truckUnits: units, shiftLoads: { am: units, pm: units } };
    }

    // Free the order's own trucks before looking for room.
    const released = {
        ...currentAvail,
        ...buildUpdatedAvailabilityDates(currentAvail, getOrderSlotRequests(existingOrder), [])
    };
    const free = getFreeTrucks(released[updatedOrder.details.date] || {}, maxTrucks);
    const am = existingOrder.requestedShift === 'PM' ? 0 : Math.min(newQty, free.am);
    const pm = Math.min(newQty - am, maxTrucks);

    return {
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

            const oldSlots = getOrderSlotRequests(existingOrder);
            const newSlots = getOrderSlotRequests(updatedOrder);
            const dateUpdates = buildUpdatedAvailabilityDates(currentAvail, oldSlots, newSlots);

            const bookingUpdates = {
                [`details.${qtyField}`]: newQty,
                "details.total": newTotal,
                totalAmount,
                ...allocation
            };
            if (newMaterial !== null) bookingUpdates["details.material"] = newMaterial;
            if (newDate) bookingUpdates["details.date"] = newDate;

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
        const q = query(collection(db, "bookings"), orderBy("createdAt", "desc"), limit(maxResults));
        return onSnapshot(
            q,
            (snapshot) => {
                const orders = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
                callback(orders);
            },
            (err) => {
                if (onError) onError(err);
            }
        );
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