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
    increment,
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

let db, auth, storage;

if (!DEMO_MODE) {
    const app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    auth = getAuth(app);
    storage = getStorage(app);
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
            for (const req of slotRequests) {
                const day = avail[req.date] || { trucks: 0, backhoes: 0 };
                const max = req.resource === 'backhoe' ? fleetLimits.backhoes : fleetLimits.trucks;
                const used = req.resource === 'backhoe' ? (day.backhoes || 0) : (day.trucks || 0);
                const fullBlock = req.resource === 'backhoe' ? day.fullBlockBackhoe : day.fullBlockTruck;
                if (fullBlock || used + req.count > max) {
                    throw new Error(`SLOT_UNAVAILABLE:${req.resource}:${req.date}`);
                }
            }
            for (const req of slotRequests) {
                if (!avail[req.date]) avail[req.date] = { trucks: 0, backhoes: 0 };
                const key = req.resource === 'backhoe' ? 'backhoes' : 'trucks';
                avail[req.date][key] = (avail[req.date][key] || 0) + req.count;
            }
            localStorage.setItem('gbc_availability', JSON.stringify(avail));
            return await this.saveOrder(orderData);
        }

        const availRef = doc(db, "settings", "availability");
        const newBookingRef = doc(collection(db, "bookings"));

        await runTransaction(db, async (tx) => {
            const snap = await tx.get(availRef);
            const currentAvail = snap.exists() ? snap.data() : {};

            for (const req of slotRequests) {
                const day = currentAvail[req.date] || {};
                const max = req.resource === 'backhoe' ? fleetLimits.backhoes : fleetLimits.trucks;
                const used = req.resource === 'backhoe' ? (day.backhoes || 0) : (day.trucks || 0);
                const fullBlock = req.resource === 'backhoe' ? day.fullBlockBackhoe : day.fullBlockTruck;

                if (fullBlock || used + req.count > max) {
                    throw new Error(`SLOT_UNAVAILABLE:${req.resource}:${req.date}`);
                }
            }

            const nestedUpdates = {};
            for (const req of slotRequests) {
                if (!nestedUpdates[req.date]) nestedUpdates[req.date] = {};
                const field = req.resource === 'backhoe' ? 'backhoes' : 'trucks';
                nestedUpdates[req.date][field] = increment(req.count);
            }

            tx.set(availRef, nestedUpdates, { merge: true });
            tx.set(newBookingRef, {
                ...orderData,
                createdAt: new Date()
            });
        });

        return newBookingRef.id;
    },
async updateOrderDetails(id, newQty, newTotal, newMaterial = null, newDate = null) {
        if (DEMO_MODE) {
            const orders = JSON.parse(localStorage.getItem('gbc_orders') || '[]');
            const idx = orders.findIndex(o => o.id === id);
            if (idx > -1 && orders[idx].details) {
                orders[idx].details.qty = newQty;
                orders[idx].details.total = newTotal;
                if (newMaterial !== null) orders[idx].details.material = newMaterial;
                if (newDate) orders[idx].details.date = newDate;
            }
            localStorage.setItem('gbc_orders', JSON.stringify(orders));
            return;
        }
        const updates = {
            "details.qty": newQty,
            "details.total": newTotal
        };
        if (newMaterial !== null) updates["details.material"] = newMaterial;
        if (newDate) updates["details.date"] = newDate;
        await updateDoc(doc(db, "bookings", id), updates);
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

    async saveAvailability(availabilityMap) {
        if (DEMO_MODE) {
            localStorage.setItem('gbc_availability', JSON.stringify(availabilityMap));
            return;
        }
        await setDoc(doc(db, "settings", "availability"), availabilityMap);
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
            const idx = orders.findIndex(o => o.id === id);
            if (idx > -1) orders[idx].status = newStatus;
            localStorage.setItem('gbc_orders', JSON.stringify(orders));
            return;
        }
        await updateDoc(doc(db, "bookings", id), { status: newStatus });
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
        if (DEMO_MODE) {
            const list = JSON.parse(localStorage.getItem('gbc_blocked_dates') || '[]');
            const item = { id: 'blk_' + Date.now(), ...blockData };
            list.push(item);
            localStorage.setItem('gbc_blocked_dates', JSON.stringify(list));
            return item.id;
        }
        const docRef = await addDoc(collection(db, "blocked_dates"), {
            ...blockData,
            createdAt: new Date()
        });
        return docRef.id;
    },

    async deleteBlockedDate(id) {
        if (DEMO_MODE) {
            const list = JSON.parse(localStorage.getItem('gbc_blocked_dates') || '[]')
                .filter(item => item.id !== id);
            localStorage.setItem('gbc_blocked_dates', JSON.stringify(list));
            return;
        }
        await deleteDoc(doc(db, "blocked_dates", id));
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
