import { DEFAULT_MAX_PDF_BYTES, SI2PEM_ENDPOINTS, SI2PEM_WFS_FEATURE_TYPES } from "./constants.ts";
import { si2pemDateToISO } from "./dates.ts";
import { SI2PEMError, SI2PEM_ERROR_CODES } from "./errors.ts";
import { createHttpClient } from "./http.ts";
import type { BinaryResponse } from "./http.ts";
import type {
  GeoJsonFeatureCollection,
  GeoJsonGeometry,
  GeoJsonPoint,
  SI2PEMClientOptions,
  SI2PEMEndpoints,
  SI2PEMFeaturePropertiesMap,
  SI2PEMInstallation,
  SI2PEMLaboratoryReport,
  SI2PEMLaboratoryReportData,
  SI2PEMMeasureProperties,
  SI2PEMPaginatedResponse,
  SI2PEMPlannedMeasurement,
} from "./types.ts";
import { escapeCqlLiteral, normalizeSI2PEMReportUrl } from "./url.ts";
import { type WfsGetFeatureRequest, buildWfsGetFeatureUrl } from "./wfs.ts";
import { type WmsFeatureInfoRequest, type WmsMapRequest, buildWmsFeatureInfoUrl, buildWmsMapUrl } from "./wms.ts";

const DEFAULT_MAX_JSON_BYTES = 8 * 1024 * 1024;

export type ListInstallationsRequest = {
  baseStation: string;
  entity?: string;
  venueCity?: string;
  street?: string;
  voivodeship?: string;
  county?: string;
  page?: number;
  pageSize?: number;
};

export type ListPlannedMeasurementsRequest = {
  page?: number;
  pageSize?: number;
  operator?: string;
  status?: string;
  baseStation?: string;
  voivodeship?: string;
};

export type GetFeaturesOptions = {
  maxJsonBytes?: number;
};

export type GetWmsMapOptions = {
  maxBytes?: number;
};

export type FindLaboratoryReportsRequest = {
  stationIdentity: string;
  laboratoryName?: string;
  count?: number;
  bbox: [number, number, number, number];
};

function isValidBbox([minLng, minLat, maxLng, maxLat]: FindLaboratoryReportsRequest["bbox"]): boolean {
  return [minLng, minLat, maxLng, maxLat].every(Number.isFinite) && minLng <= maxLng && minLat <= maxLat;
}

function isMeasureInBbox(
  { longitude, latitude }: Pick<SI2PEMMeasureProperties, "longitude" | "latitude">,
  [minLng, minLat, maxLng, maxLat]: FindLaboratoryReportsRequest["bbox"],
): boolean {
  if (typeof longitude !== "number" || typeof latitude !== "number") return false;
  return longitude >= minLng && longitude <= maxLng && latitude >= minLat && latitude <= maxLat;
}

function buildRestUrl(endpoint: string, params: Record<string, string | number | undefined>): URL {
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

function isPdf(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && new TextDecoder("ascii").decode(bytes.subarray(0, 5)) === "%PDF-";
}

type ReportDownloader = {
  downloadReport(url: string): Promise<Uint8Array>;
};

class LaboratoryReport implements SI2PEMLaboratoryReport {
  readonly url: string;
  readonly publishedAt: string | null;
  readonly laboratoryName: string | null;
  readonly number: string | null;
  readonly identityNames: string;
  readonly year: number | null;
  readonly #downloader: ReportDownloader;
  readonly #expectedStationIdentity: string;

  constructor(data: SI2PEMLaboratoryReportData, expectedStationIdentity: string, downloader: ReportDownloader) {
    this.url = data.url;
    this.publishedAt = data.publishedAt;
    this.laboratoryName = data.laboratoryName;
    this.number = data.number;
    this.identityNames = data.identityNames;
    this.year = data.year;
    this.#expectedStationIdentity = expectedStationIdentity;
    this.#downloader = downloader;
  }

  async readAntennas(): Promise<import("./reports/antennaParser.ts").SI2PEMAntenna[]> {
    const pdf = await this.#downloader.downloadReport(this.url);
    const { parseAntennaReport } = await import("./reports/antennaReport.ts");
    const parsed = await parseAntennaReport(pdf, {
      report: this,
      expectedStationIdentity: this.#expectedStationIdentity,
    });
    return parsed.antennas;
  }
}

export class SI2PEMClient {
  readonly endpoints: SI2PEMEndpoints;
  private readonly http: ReturnType<typeof createHttpClient>;
  private readonly maxJsonBytes: number;
  private readonly maxPdfBytes: number;

  constructor(options: SI2PEMClientOptions = {}) {
    this.endpoints = { ...SI2PEM_ENDPOINTS, ...options.endpoints };
    this.maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
    this.maxPdfBytes = options.maxPdfBytes ?? DEFAULT_MAX_PDF_BYTES;
    const headers = new Headers(options.headers);
    if (!headers.has("origin")) headers.set("origin", this.endpoints.origin);
    this.http = createHttpClient({
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      headers,
      timeoutMs: options.timeoutMs,
    });
  }

  async getFeatures<TypeName extends keyof SI2PEMFeaturePropertiesMap>(
    request: WfsGetFeatureRequest<TypeName>,
    options: GetFeaturesOptions = {},
  ): Promise<GeoJsonFeatureCollection<SI2PEMFeaturePropertiesMap[TypeName], GeoJsonPoint | null>> {
    return this.http.getJson<GeoJsonFeatureCollection<SI2PEMFeaturePropertiesMap[TypeName], GeoJsonPoint | null>>(
      buildWfsGetFeatureUrl(this.endpoints.wfs, request),
      options.maxJsonBytes ?? this.maxJsonBytes,
      { headers: { Accept: "application/json" } },
    );
  }

  async getWmsFeatureInfo<Properties, Geometry extends GeoJsonGeometry | null = GeoJsonGeometry | null>(
    request: WmsFeatureInfoRequest,
  ): Promise<GeoJsonFeatureCollection<Properties, Geometry>> {
    return this.http.getJson<GeoJsonFeatureCollection<Properties, Geometry>>(buildWmsFeatureInfoUrl(this.endpoints.wms, request), this.maxJsonBytes, {
      headers: { Accept: "application/json" },
    });
  }

  async getWmsMap(request: WmsMapRequest, options: GetWmsMapOptions = {}): Promise<BinaryResponse> {
    return this.http.getBytes(buildWmsMapUrl(this.endpoints.wms, request), options.maxBytes ?? this.maxJsonBytes, {
      headers: { Accept: request.format ?? "image/png" },
    });
  }

  async listInstallations(request: ListInstallationsRequest): Promise<SI2PEMPaginatedResponse<SI2PEMInstallation>> {
    const url = buildRestUrl(this.endpoints.installations, {
      base_station: request.baseStation,
      entity: request.entity,
      venue_city: request.venueCity ?? "",
      street: request.street ?? "",
      voivodeship: request.voivodeship ?? "",
      county: request.county ?? "",
      page: request.page ?? 1,
      page_size: request.pageSize ?? 25,
    });
    return this.http.getJson(url, this.maxJsonBytes, { headers: { Accept: "application/json" } });
  }

  async listPlannedMeasurements(request: ListPlannedMeasurementsRequest = {}): Promise<SI2PEMPaginatedResponse<SI2PEMPlannedMeasurement>> {
    const url = buildRestUrl(this.endpoints.plannedMeasurements, {
      page: request.page ?? 1,
      page_size: request.pageSize ?? 25,
      operator: request.operator,
      status: request.status,
      base_station: request.baseStation,
      voivodeship: request.voivodeship,
    });
    return this.http.getJson(url, this.maxJsonBytes, { headers: { Accept: "application/json" } });
  }

  async findLaboratoryReports(request: FindLaboratoryReportsRequest): Promise<SI2PEMLaboratoryReport[]> {
    return this.loadLaboratoryReports(request);
  }

  private async loadLaboratoryReports(request: FindLaboratoryReportsRequest, onlyLatest = false): Promise<SI2PEMLaboratoryReport[]> {
    if (!isValidBbox(request.bbox)) throw new RangeError("bbox must be four finite numbers in [west, south, east, north] order");
    const stationIdentity = escapeCqlLiteral(request.stationIdentity);
    const count = request.count ?? 100;
    const reports: SI2PEMLaboratoryReport[] = [];
    let startIndex = 0;
    let shouldLoadNextPage = true;
    while (shouldLoadNextPage) {
      // oxlint-disable-next-line no-await-in-loop
      const page = await this.getFeatures({
        typeName: SI2PEM_WFS_FEATURE_TYPES.allMeasures,
        count,
        startIndex,
        sortBy: "year D,date D",
        // A BBOX filter on this layer can take SI2PEM's GeoServer longer than the default request timeout, so the bbox is applied client-side.
        cqlFilter: `identity_names='${stationIdentity}' AND url IS NOT NULL AND measure_type='lab'`,
      });
      for (const { properties } of page.features) {
        const url = properties.url;
        if (!url) continue;
        if (!isMeasureInBbox(properties, request.bbox)) continue;
        if (request.laboratoryName && properties.source !== request.laboratoryName) continue;
        const report: SI2PEMLaboratoryReportData = {
          url,
          publishedAt: si2pemDateToISO(properties.date),
          laboratoryName: properties.source ?? null,
          number: properties.number ?? null,
          identityNames: properties.identity_names ?? "",
          year: properties.year ?? null,
        };
        reports.push(new LaboratoryReport(report, request.stationIdentity, this));
      }
      const returned = page.features.length;
      startIndex += returned;
      const total = page.numberMatched ?? Number(page.totalFeatures);
      const reachedEnd = Number.isFinite(total) ? startIndex >= total : returned < count;
      shouldLoadNextPage = returned > 0 && !reachedEnd && (!onlyLatest || reports.length === 0);
    }

    const seen = new Set<string>();
    const uniqueReports: SI2PEMLaboratoryReport[] = [];
    for (const report of reports.toSorted((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))) {
      if (seen.has(report.url)) continue;
      seen.add(report.url);
      uniqueReports.push(report);
    }
    return uniqueReports;
  }

  async getLatestLaboratoryReport(request: FindLaboratoryReportsRequest): Promise<SI2PEMLaboratoryReport | null> {
    return (await this.loadLaboratoryReports({ ...request, count: request.count ?? 10 }, true))[0] ?? null;
  }

  async downloadReport(url: string): Promise<Uint8Array> {
    const validateUrl = (value: URL) => normalizeSI2PEMReportUrl(value, this.endpoints.origin);
    const response = await this.http.getBytes(validateUrl(new URL(url, this.endpoints.origin)), this.maxPdfBytes, {
      headers: { Accept: "application/pdf" },
      validateUrl,
    });
    if (!isPdf(response.bytes)) throw new SI2PEMError(SI2PEM_ERROR_CODES.invalidResponse, "SI2PEM report is not a PDF document");
    return response.bytes;
  }
}
