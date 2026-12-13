// davao-data.js
import { DbService, DEMO_MODE } from './firebase-config.js';

export const DefaultData = {
    hqCoords: { lat: 7.1438, lng: 125.5892, label: "Waan HQ" },
    barangays: [
        {
            name: "0 – 10 km from Waan HQ (Free)",
            district: "Zone 1",
            maxKm: 10,
            fee: 0,
            deliveryFee: 0,
            haulingSurcharge: 0,
            mobilizationFee: 0
        },
        {
            name: "10.1 – 20 km from Waan HQ (+₱500)",
            district: "Zone 2",
            maxKm: 20,
            fee: 500,
            deliveryFee: 500,
            haulingSurcharge: 500,
            mobilizationFee: 500
        },
        {
            name: "20.1 – 30 km from Waan HQ (+₱1,000)",
            district: "Zone 3",
            maxKm: 30,
            fee: 1000,
            deliveryFee: 1000,
            haulingSurcharge: 1000,
            mobilizationFee: 1000
        },
        {
            name: "Over 30 km / Outer Davao (Custom Quote)",
            district: "Zone 4",
            maxKm: Infinity,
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
    // Only use remote list if it has already been migrated to distance tiers (has maxKm)
    const hasDistanceTiers = Array.isArray(remoteList) && remoteList.some(b => typeof b.maxKm === 'number');
    if (!hasDistanceTiers) {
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
            maxKm: item.customQuote ? Infinity : Number(item.maxKm ?? base.maxKm ?? Infinity),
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