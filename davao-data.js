// davao-data.js
import { DbService, DEMO_MODE } from './firebase-config.js';

export const DefaultData = {
    barangays: [
        {
            name: "Poblacion District (Flat)",
            district: "District 1 — Poblacion",
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            lat: 7.0731,
            lng: 125.6128
        },
        {
            name: "Talomo District (Flat)",
            district: "District 1 — Talomo",
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            lat: 7.0569,
            lng: 125.5486
        },
        {
            name: "Agdao District (Flat)",
            district: "District 2 — Agdao",
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            lat: 7.0886,
            lng: 125.6267
        },
        {
            name: "Buhangin District (Flat)",
            district: "District 2 — Buhangin",
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            lat: 7.1165,
            lng: 125.6152
        },
        {
            name: "Waan (HQ / Free)",
            district: "District 2 — Buhangin",
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            lat: 7.1438,
            lng: 125.5892
        },
        {
            name: "Toril (Outer)",
            district: "District 3 — Outer Areas",
            fee: 500,
            deliveryFee: 500,
            haulingSurcharge: 500,
            mobilizationFee: 500,
            lat: 7.0186,
            lng: 125.4958
        },
        {
            name: "Tugbok (Outer)",
            district: "District 3 — Outer Areas",
            fee: 500,
            deliveryFee: 500,
            haulingSurcharge: 500,
            mobilizationFee: 500,
            lat: 7.0825,
            lng: 125.4981
        },
        {
            name: "Calinan (Outer)",
            district: "District 3 — Outer Areas",
            fee: 1000,
            deliveryFee: 1000,
            haulingSurcharge: 1000,
            mobilizationFee: 1000,
            lat: 7.1872,
            lng: 125.4536
        },
        {
            name: "Other / Outer Davao Area (Custom Quote)",
            district: "Outer / Custom Quote",
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0,
            customQuote: true
        }
    ],
    materials: [
        {
            id: "sand",
            name: "Washed Sand",
            price: 1500,
            inStock: true,
            desc: "Plastering, masonry & concrete mix",
            swatch: "sand",
            image: "washed-sand.jpg"
        },
        {
            id: "gravel",
            name: "Crushed Gravel",
            price: 1800,
            inStock: true,
            desc: "3/4\" crushed stone for slabs & footings",
            swatch: "gravel",
            image: "gravel.jpg"
        },
        {
            id: "escombro",
            name: "Filling (Escombro)",
            price: 1200,
            inStock: true,
            desc: "Lot backfill, grading & road sub-base",
            swatch: "escombro",
            image: "escombro.jpg"
        }
    ],
    rates: {
        haulingBase: 1500,
        backhoeDaily: 4500,
        backhoeAddon: 1500, // loading fee for hauling
        haulingAddon: 1200  // hauling fee for rentals
    },
    fleet: {
        backhoes: 2,
        trucks: 4
    }
};

let currentData = null;

function mergeBarangays(remoteList) {
    if (!Array.isArray(remoteList) || !remoteList.length) {
        return DefaultData.barangays.map(b => ({ ...b }));
    }

    const merged = remoteList.map(item => {
        const base = DefaultData.barangays.find(
            d => d.name.toLowerCase() === String(item.name || '').trim().toLowerCase()
        ) || {};
        const fee = Number(item.fee ?? item.deliveryFee ?? base.fee ?? 0);
        return {
            ...base,
            ...item,
            fee,
            deliveryFee: Number(item.deliveryFee ?? fee),
            haulingSurcharge: Number(item.haulingSurcharge ?? fee),
            mobilizationFee: Number(item.mobilizationFee ?? fee)
        };
    });

    const hasCustom = merged.some(b => b.customQuote || /custom quote/i.test(b.name || ''));
    if (!hasCustom) {
        const customEntry = DefaultData.barangays.find(b => b.customQuote);
        if (customEntry) merged.push({ ...customEntry });
    }

    return merged;
}

function mergeMaterials(remoteList) {
    if (!Array.isArray(remoteList) || !remoteList.length) {
        return DefaultData.materials.map(m => ({ ...m }));
    }

    return remoteList.map((m, idx) => {
        const fallback = DefaultData.materials.find(
            d => d.id === m.id || d.name.toLowerCase() === String(m.name || '').toLowerCase()
        ) || DefaultData.materials[idx] || DefaultData.materials[0];

        return {
            ...fallback,
            ...m,
            id: m.id || fallback.id,
            price: Number(m.price ?? fallback.price ?? 0),
            inStock: m.inStock !== false
        };
    });
}

export async function getAppData(forceRefresh = false) {
    if (currentData && !forceRefresh) return currentData;

    const remoteData = await DbService.getSettings();
    if (remoteData) {
        currentData = {
            ...DefaultData,
            ...remoteData,
            barangays: mergeBarangays(remoteData.barangays),
            materials: mergeMaterials(remoteData.materials),
            rates: { ...DefaultData.rates, ...(remoteData.rates || {}) },
            fleet: { ...DefaultData.fleet, ...(remoteData.fleet || {}) }
        };
    } else {
        currentData = JSON.parse(JSON.stringify(DefaultData));
        if (DEMO_MODE) await DbService.saveSettings(currentData);
    }
    return currentData;
}