import { createServer } from "node:http";

const PORT = process.env.PORT || 3000;
const DEFAULT_SAMPLES = 32;
const DEFAULT_CLEARANCE_METERS = 7;
const DEFAULT_Z_MODE = "relative-to-ground";
const elevationCache = new Map();

const OPENAPI_SPEC = {
  openapi: "3.0.3",
  info: {
    title: "Line of Sight Service API",
    version: "1.0.0",
    description: "Evaluates whether line of sight between observer and target is clear or blocked.",
  },
  servers: [
    { url: "http://localhost:3000" },
  ],
  paths: {
    "/health": {
      get: {
        summary: "Health check",
        responses: {
          200: {
            description: "Service health",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/api/line-of-sight": {
      post: {
        summary: "Evaluate line of sight",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["observer", "target"],
                properties: {
                  observer: { $ref: "#/components/schemas/PointInput" },
                  target: { $ref: "#/components/schemas/PointInput" },
                  samples: {
                    type: "integer",
                    minimum: 8,
                    maximum: 200,
                    default: 32,
                  },
                  clearanceMeters: {
                    type: "number",
                    default: 7,
                  },
                  zMode: {
                    type: "string",
                    enum: ["relative-to-ground", "absolute"],
                    default: "relative-to-ground",
                  },
                },
              },
              example: {
                observer: {
                  latitude: 42.3521,
                  longitude: -71.0564,
                  z: 109,
                },
                target: {
                  latitude: 42.3492,
                  longitude: -71.0529,
                  z: 0,
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Line-of-sight result",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/LineOfSightResponse",
                },
              },
            },
          },
          400: {
            description: "Invalid request",
          },
          500: {
            description: "Evaluation failure",
          },
        },
      },
    },
  },
  components: {
    schemas: {
      PointInput: {
        type: "object",
        required: ["latitude", "longitude", "z"],
        properties: {
          latitude: { type: "number", minimum: -90, maximum: 90 },
          longitude: { type: "number", minimum: -180, maximum: 180 },
          z: { type: "number", description: "Height in meters" },
        },
      },
      LineOfSightResponse: {
        type: "object",
        properties: {
          clear: { type: "boolean" },
          blocked: { type: "boolean" },
          blockedAt: {
            oneOf: [
              { type: "null" },
              {
                type: "object",
                properties: {
                  latitude: { type: "number" },
                  longitude: { type: "number" },
                  terrainZ: { type: "number" },
                  lineZ: { type: "number" },
                  t: { type: "number" },
                },
              },
            ],
          },
        },
      },
    },
  },
};

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(html);
}

function getSwaggerUiHtml() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>LOS API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
    <style>
      html, body { margin: 0; padding: 0; }
      #swagger-ui { min-height: 100vh; }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>
      SwaggerUIBundle({
        url: "/openapi.json",
        dom_id: "#swagger-ui",
      });
    </script>
  </body>
</html>`;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(payload));
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function validatePoint(point, label) {
  if (!point || typeof point !== "object") {
    return `${label} is required.`;
  }

  if (!isFiniteNumber(point.latitude) || point.latitude < -90 || point.latitude > 90) {
    return `${label}.latitude must be a number between -90 and 90.`;
  }

  if (!isFiniteNumber(point.longitude) || point.longitude < -180 || point.longitude > 180) {
    return `${label}.longitude must be a number between -180 and 180.`;
  }

  if (!isFiniteNumber(point.z)) {
    return `${label}.z must be a number in meters.`;
  }

  return null;
}

function makeSamplePoints(observer, target, samples) {
  const points = [];

  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    points.push({
      latitude: observer.latitude + (target.latitude - observer.latitude) * t,
      longitude: observer.longitude + (target.longitude - observer.longitude) * t,
      t,
    });
  }

  return points;
}

async function fetchElevations(points) {
  const locations = points.map((p) => `${p.latitude},${p.longitude}`).join("|");
  if (elevationCache.has(locations)) {
    return elevationCache.get(locations);
  }

  const url = `https://api.opentopodata.org/v1/aster30m?locations=${encodeURIComponent(locations)}`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Elevation service failed with ${response.status}.`);
  }

  const data = await response.json();
  if (data.status !== "OK" || !Array.isArray(data.results) || data.results.length !== points.length) {
    throw new Error("Elevation service returned an unexpected response.");
  }

  const elevations = data.results.map((result) => result.elevation);
  elevationCache.set(locations, elevations);
  return elevations;
}

function evaluateLineOfSight(observerZ, targetZ, elevations, points, clearanceMeters) {
  let blockedAt = null;
  let minClearanceMeters = Number.POSITIVE_INFINITY;
  let minClearanceAt = null;

  for (let i = 1; i < points.length - 1; i += 1) {
    const t = points[i].t;
    const lineZ = observerZ + (targetZ - observerZ) * t;
    const terrainZ = elevations[i];
    const terrainClearance = lineZ - terrainZ;

    if (terrainClearance < minClearanceMeters) {
      minClearanceMeters = terrainClearance;
      minClearanceAt = {
        latitude: points[i].latitude,
        longitude: points[i].longitude,
        terrainZ,
        lineZ,
        t,
      };
    }

    if (!blockedAt && terrainZ + clearanceMeters > lineZ) {
      blockedAt = {
        latitude: points[i].latitude,
        longitude: points[i].longitude,
        terrainZ,
        lineZ,
        t,
      };
    }
  }

  return {
    clear: !blockedAt,
    blocked: Boolean(blockedAt),
    blockedAt,
    minClearanceMeters,
    minClearanceAt,
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    sendJson(res, 204, {});
    return;
  }

  if (req.method === "GET" && pathname === "/openapi.json") {
    sendJson(res, 200, OPENAPI_SPEC);
    return;
  }

  if (req.method === "GET" && (pathname === "/docs" || pathname === "/docs/")) {
    sendHtml(res, 200, getSwaggerUiHtml());
    return;
  }

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && pathname === "/api/line-of-sight") {
    try {
      const body = await readJsonBody(req);
      const observerError = validatePoint(body.observer, "observer");
      const targetError = validatePoint(body.target, "target");

      if (observerError || targetError) {
        sendJson(res, 400, {
          error: observerError || targetError,
        });
        return;
      }

      const samples = Number.isInteger(body.samples) && body.samples >= 8 && body.samples <= 200
        ? body.samples
        : DEFAULT_SAMPLES;

      const clearanceMeters = isFiniteNumber(body.clearanceMeters)
        ? body.clearanceMeters
        : DEFAULT_CLEARANCE_METERS;
      const zMode = body.zMode === "absolute" ? "absolute" : DEFAULT_Z_MODE;

      const points = makeSamplePoints(body.observer, body.target, samples);
      const elevations = await fetchElevations(points);
      const observerTerrainZ = elevations[0];
      const targetTerrainZ = elevations[elevations.length - 1];
      const observerZ = zMode === "absolute"
        ? body.observer.z
        : observerTerrainZ + body.observer.z;
      const targetZ = zMode === "absolute"
        ? body.target.z
        : targetTerrainZ + body.target.z;
      const result = evaluateLineOfSight(
        observerZ,
        targetZ,
        elevations,
        points,
        clearanceMeters,
      );

      sendJson(res, 200, {
        observer: body.observer,
        target: body.target,
        zMode,
        resolvedZ: {
          observer: observerZ,
          target: targetZ,
          observerTerrainZ,
          targetTerrainZ,
        },
        samples,
        clearanceMeters,
        ...result,
      });
    } catch (error) {
      sendJson(res, 500, {
        error: "Failed to evaluate line of sight.",
        details: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  sendJson(res, 404, {
    error: "Not found",
  });
});

server.listen(PORT, () => {
  console.log(`Line-of-sight service listening on http://localhost:${PORT}`);
});
