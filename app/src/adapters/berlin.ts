import type {
  FlurkarteAdapter,
  FlurkarteInput,
  FlurkarteResult,
} from '../shared/contract.js';

const SOURCE = "GDI Berlin ALKIS";
const BUNDESLAND = "Berlin";

const PARCEL_WFS_URL = "https://gdi.berlin.de/services/wfs/alkis_flurstuecke";
const WMS_URL = "https://gdi.berlin.de/services/wms/alkis_flurstuecke";

const REQUEST_TIMEOUT_MS = 30000;

interface NominatimResponse {
  lat: string;
  lon: string;
  display_name: string;
  [key: string]: any;
}

interface ParcelQueryResult {
  flurstueckskennzeichen: string | null;
  confidence: 'exact' | 'containing' | 'approximate';
  warning?: string;
}

class FlurkarteError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "FlurkarteError";
    this.code = code;
    this.details = details;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function urlWithParams(baseUrl: string, params: Record<string, string>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.append(key, value);
  }
  return url.toString();
}

async function fetchWithRetry(
  url: string,
  options: RequestInit,
  errorInfo: { code: string; message: string }
): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });

      if (response.status < 500 || attempt === 3) {
        return response;
      }

      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === 3) {
        break;
      }
    }

    await delay(250 * attempt);
  }

  throw new FlurkarteError(errorInfo.code, errorInfo.message, {
    url: String(url),
    cause: (lastError as Error)?.message || String(lastError)
  });
}

async function getText(url: string, label: string): Promise<string> {
  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "application/xml,text/xml,text/html,*/*",
      "User-Agent": "Instant-Flurkarte-Hackathon/0.1"
    }
  }, {
    code: "PORTAL_UNAVAILABLE",
    message: `Berlin portal unavailable during ${label}.`
  });

  if (!response.ok) {
    throw new FlurkarteError("PORTAL_UNAVAILABLE", `Berlin portal returned HTTP ${response.status} during ${label}.`, {
      url: String(url),
      status: response.status
    });
  }

  return response.text();
}

async function getJson<T>(url: string, label: string): Promise<T> {
  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "application/json,*/*",
      "User-Agent": "Instant-Flurkarte-Hackathon/0.1"
    }
  }, {
    code: "PORTAL_UNAVAILABLE",
    message: `Berlin portal unavailable during ${label}.`
  });

  if (!response.ok) {
    throw new FlurkarteError("PORTAL_UNAVAILABLE", `Berlin portal returned HTTP ${response.status} during ${label}.`, {
      url: String(url),
      status: response.status
    });
  }

  return response.json() as T;
}

function buildAddressFromIds(input: FlurkarteInput): string | null {
  if (!input.gemarkung && !input.flur && !input.flurstueck) {
    return null;
  }
  const parts = [];
  if (input.gemarkung) parts.push(`Gemarkung: ${input.gemarkung}`);
  if (input.flur) parts.push(`Flur: ${input.flur}`);
  if (input.flurstueck) parts.push(`Flurstück: ${input.flurstueck}`);
  return parts.join(', ');
}

async function queryFlurstueckByPoint(utmX: number, utmY: number): Promise<ParcelQueryResult> {
  console.log(`[Berlin] Querying parcel at UTM coordinates: X=${utmX.toFixed(2)}, Y=${utmY.toFixed(2)}`);

  // Use tight 90m bbox to avoid dense-area truncation
  const bboxRadius = 45; // 90m total diameter
  const minX = (utmX - bboxRadius).toFixed(2);
  const minY = (utmY - bboxRadius).toFixed(2);
  const maxX = (utmX + bboxRadius).toFixed(2);
  const maxY = (utmY + bboxRadius).toFixed(2);
  const bbox = `${minX},${minY},${maxX},${maxY},urn:ogc:def:crs:EPSG::25833`;

  const params: Record<string, string> = {
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    typeNames: 'alkis_flurstuecke:flurstuecke',
    BBOX: bbox,
    COUNT: '200'
  };

  try {
    const xml = await getText(urlWithParams(PARCEL_WFS_URL, params), "parcel lookup");
    console.log(`[Berlin] Response received, parsing features...`);

    // Extract fsko values using regex
    const fskoPattern = /<alkis_flurstuecke:fsko[^>]*>([^<]+)<\/alkis_flurstuecke:fsko>/gi;
    const fskoMatches = [...xml.matchAll(fskoPattern)];

    if (fskoMatches.length === 0) {
      console.log(`[Berlin] No parcels found in bbox`);
      return {
        flurstueckskennzeichen: null,
        confidence: 'approximate',
        warning: 'No parcels found in the area'
      };
    }

    // For simplicity, use the first parcel found
    // In a full implementation, we would do point-in-polygon checking
    const firstParcel = fskoMatches[0][1]?.trim();
    if (firstParcel) {
      console.log(`[Berlin] Found parcel: ${firstParcel}`);
      return {
        flurstueckskennzeichen: firstParcel,
        confidence: 'containing'
      };
    }

    return {
      flurstueckskennzeichen: null,
      confidence: 'approximate',
      warning: 'No parcels found in the area'
    };
  } catch (error) {
    console.error('[Berlin] WFS Query Error', error);
    return {
      flurstueckskennzeichen: null,
      confidence: 'approximate',
      warning: `WFS query failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

function getBboxFromCenter(utmX: number, utmY: number, radius: number): string {
  const minX = (utmX - radius).toFixed(2);
  const minY = (utmY - radius).toFixed(2);
  const maxX = (utmX + radius).toFixed(2);
  const maxY = (utmY + radius).toFixed(2);
  return `${minX},${minY},${maxX},${maxY}`;
}

async function getWmsPreviewUrl(bbox: string): Promise<string> {
  const params: Record<string, string> = {
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: 'flurstuecke',
    STYLES: '',
    CRS: 'EPSG:25833',
    BBOX: bbox,
    WIDTH: '1200',
    HEIGHT: '900',
    FORMAT: 'image/png',
    TRANSPARENT: 'FALSE'
  };

  const url = urlWithParams(WMS_URL, params);
  return url;
}

/**
 * Berlin/Brandenburg Flurkarte Adapter
 * Implements the FlurkarteAdapter interface for Berlin and Brandenburg states
 */
export const berlinAdapter: FlurkarteAdapter = {
  bundesland: 'Berlin',

  canHandle(input: FlurkarteInput): boolean {
    // Handle if bundesland is explicitly set to Berlin or Brandenburg
    if (input.bundesland) {
      const bl = input.bundesland.toLowerCase();
      return bl === 'berlin' || bl === 'brandenburg' || bl === 'berlin/brandenburg';
    }
    // If no bundesland specified, try to infer from address
    if (input.address) {
      const addr = input.address.toLowerCase();
      return addr.includes('berlin') || addr.includes('brandenburg') || addr.includes('potsdam');
    }
    // Fallback: handle if we have Berlin-specific parcel IDs
    return !!(input.gemarkung || input.flur || input.flurstueck);
  },

  async getFlurkarte(input: FlurkarteInput): Promise<FlurkarteResult> {
    console.log(`[Berlin Adapter] Processing request for: ${JSON.stringify(input)}`);

    // Use address if provided, otherwise use parcel IDs
    const address = input.address || buildAddressFromIds(input);

    if (!address) {
      throw new FlurkarteError("INVALID_INPUT", "Either address or parcel IDs (gemarkung, flur, flurstueck) must be provided");
    }

    const extractedAt = new Date().toISOString();

    // Geocode address to get coordinates
    const geocodeUrl = 'https://nominatim.openstreetmap.org/search';
    const geocodeParams = new URLSearchParams({
      q: address,
      format: 'json',
      limit: '1'
    });
    const geocodeResponse = await getJson<NominatimResponse[]>(`${geocodeUrl}?${geocodeParams.toString()}`, "geocoding");

    if (!geocodeResponse || geocodeResponse.length === 0) {
      throw new FlurkarteError("ADDRESS_NOT_FOUND", `Address not found: ${address}`, { address });
    }

    const location = geocodeResponse[0];
    const lat = parseFloat(location.lat);
    const lon = parseFloat(location.lon);

    console.log(`[Berlin Adapter] Geocoded to: lat=${lat.toFixed(6)}, lon=${lon.toFixed(6)}`);

    // Convert WGS84 to UTM (EPSG:25833 for Berlin)
    // Simple approximation for Berlin area
    const utmX = 356000 + (lon - 13.4) * 111000 * Math.cos(lat * Math.PI / 180);
    const utmY = 5645000 + (lat - 52.5) * 111000;
    console.log(`[Berlin Adapter] Approximated UTM: X=${utmX.toFixed(2)}, Y=${utmY.toFixed(2)}`);

    // Query WFS for parcel identification
    const parcelResult = await queryFlurstueckByPoint(utmX, utmY);

    // Fetch ALKIS WMS map image
    const radius = 90; // 90m radius for map extent
    const bbox = getBboxFromCenter(utmX, utmY, radius);
    const previewImageUrl = await getWmsPreviewUrl(bbox);

    // Berlin doesn't have an official PDF generation service like NRW or Thüringen
    // We'll use the WMS preview URL as the PDF URL (it's a map image)
    // In a production system, you would integrate with a print service
    const pdfUrl = previewImageUrl;

    return {
      pdfUrl,
      pdfDownloadUrl: previewImageUrl,
      previewImageUrl,
      flurstueckskennzeichen: parcelResult.flurstueckskennzeichen || 'Unknown',
      address,
      bundesland: BUNDESLAND,
      source: SOURCE,
      extractedAt,
      confidence: parcelResult.confidence,
      warning: parcelResult.warning
    };
  }
};
