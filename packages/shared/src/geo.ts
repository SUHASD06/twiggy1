import { TRAVEL_SPEED_KMH } from "./constants.js";

const EARTH_RADIUS_KM = 6371;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

export function estimateTravelMinutes(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  speedKmh: number = TRAVEL_SPEED_KMH,
): number {
  const distKm = haversineKm(lat1, lng1, lat2, lng2);
  return Math.ceil((distKm / speedKmh) * 60);
}

export function estimateEtaMinutes(
  maxPrepMinutes: number,
  distanceKm: number,
  speedKmh: number = TRAVEL_SPEED_KMH,
): number {
  const travelMinutes = Math.ceil((distanceKm / speedKmh) * 60);
  return Math.max(0, maxPrepMinutes) + travelMinutes;
}

