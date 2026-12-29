import axios from 'axios';

export interface GeoPoint {
  type: 'Point';
  coordinates: [number, number]; // [lng, lat]
}

export interface GeocodeResult {
  lat: number;
  lng: number;
  postcode: string;
}

function isGeocodingEnabled(): boolean {
  return process.env.POSTCODES_IO_ENABLED !== 'false';
}

const UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;

/** Tidies a postcode, city or area. Only UK postcodes are upper-cased. */
export function normalizeArea(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return UK_POSTCODE.test(text) ? text.toUpperCase() : text;
}

/** Valid latitude/longitude from a request body or query string, else null. */
export function parseCoordinates(
  latitude: unknown,
  longitude: unknown
): { lat: number; lng: number } | null {
  const parse = (value: unknown) =>
    typeof value === 'number' || (typeof value === 'string' && value.trim())
      ? Number(value)
      : NaN;
  const lat = parse(latitude);
  const lng = parse(longitude);
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) return null;
  return { lat, lng };
}

/**
 * Resolve a place anywhere in the world. The app geocodes on the phone and sends
 * coordinates; the lookup here only covers UK postcodes, for older app versions.
 */
export async function resolveLocation(input: {
  postcode?: string;
  latitude?: unknown;
  longitude?: unknown;
}): Promise<GeocodeResult | null> {
  const postcode = normalizeArea(input.postcode ?? '');
  const coords = parseCoordinates(input.latitude, input.longitude);
  if (coords) return { ...coords, postcode };
  return UK_POSTCODE.test(postcode) ? geocodeUkPostcode(postcode) : null;
}

async function geocodeUkPostcode(postcode: string): Promise<GeocodeResult | null> {
  const normalized = postcode.replace(/\s+/g, ' ').trim().toUpperCase();
  if (!normalized) return null;

  if (!isGeocodingEnabled()) {
    return null;
  }

  try {
    const encoded = encodeURIComponent(normalized);
    const { data } = await axios.get<{
      status: number;
      result?: { latitude: number; longitude: number; postcode: string };
    }>(`https://api.postcodes.io/postcodes/${encoded}`, { timeout: 8000 });

    if (data.status !== 200 || !data.result) return null;

    return {
      lat: data.result.latitude,
      lng: data.result.longitude,
      postcode: data.result.postcode,
    };
  } catch {
    return null;
  }
}

export function toGeoPoint(lat: number, lng: number): GeoPoint {
  return { type: 'Point', coordinates: [lng, lat] };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
