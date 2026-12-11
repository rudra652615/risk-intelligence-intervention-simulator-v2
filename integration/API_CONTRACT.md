# CASCADE-NET Risk Intelligence API Contract

This module is backend-first. The frontend is only a tester for Rudra's backend APIs.

## Data Sources

- Open-Meteo Forecast API for live weather and 3-day forecast values.
- Open-Meteo Global Flood API for flood river-discharge forecast values.
- USGS Earthquake Query API for recent nearby earthquake context.
- NASA FIRMS Area API for wildfire hotspots when `FIRMS_MAP_KEY` is configured.
- GNews API for recent risk-related news articles when `GNEWS_API_KEY` is configured.
- Gemini API for optional AI scoring, explanation, and user tips when `GEMINI_API_KEY` is configured.
- Operator inputs for field reports, road status, infrastructure, exposure, drainage, river level, soil moisture, terrain, and known historical local event count.

Missing external API data is not replaced with fake values. API-backed factors are marked `UNAVAILABLE` and receive `0` contribution when the external source is unavailable or not configured.

Weather responses include `cacheStatus` (`miss` for a fresh upstream result, `hit` for a fresh cached result, or `stale` when a saved result is used during an Open-Meteo HTTP 429). Fresh results are cached in process memory for 10 minutes per exact coordinate pair; a saved result can be used as a rate-limit fallback for up to 7 days and includes `staleAgeSeconds`. When no eligible saved result exists, the API returns HTTP 429 with `Retry-After` and a readable retry estimate.

If Open-Meteo returns HTTP 429 during `POST /api/risk/analyze` and no saved weather is available, the endpoint still returns a partial risk estimate. Its weather object has `cacheStatus: "unavailable"`, and weather-derived factors are marked unavailable and excluded from the score. `GET /api/weather` continues to return HTTP 429 in this case.

USGS earthquake, Open-Meteo flood, and NASA FIRMS hazard context is also cached in process memory for up to 10 minutes per exact coordinate pair and disaster type. Concurrent requests for the same hazard context share one set of upstream requests. Updating API keys clears the hazard cache.

## Daily Search Limit

- `POST /api/risk/analyze` allows at most 15 requests per client IP per UTC calendar day. Attempts count even if analysis fails after reaching the route.
- `GET /api/usage/daily-searches` reports the current caller's usage without consuming a search.
- Analysis responses include `X-Daily-Search-Limit`, `X-Daily-Search-Used`, `X-Daily-Search-Remaining`, and `X-Daily-Search-Reset` headers. The sixteenth request returns HTTP 429 and a `Retry-After` header.
- The storage file retains HMACs of IP addresses, not raw IP addresses, and only the active UTC day's counters. Local development uses `.data/daily-search-limits.json`.
- For Render, the server binds to `0.0.0.0` when Render's `RENDER` environment variable is present. Set `TRUST_PROXY_HOPS=1`, attach a persistent disk mounted at `/var/data`, and set `DAILY_LIMIT_STORAGE_PATH=/var/data/daily-search-limits.json`. Run only one service instance. Without persistent storage, redeploys or restarts can reset the quota. This file-backed limiter is not shared between multiple instances.
- Since there are no user accounts, the IP address is an approximation of a user. Users behind the same public NAT share a limit; users can use different networks to obtain different IP-based quotas.

## Local API Key Settings

The browser tester can configure optional API keys for the current server process:

- `GET /api/settings/api-keys` returns only `true`/`false` configured status for `firmsMapKey`, `gnewsApiKey`, and `geminiApiKey`.
- `POST /api/settings/api-keys` accepts any of those fields as strings and applies non-empty values to server memory. Empty or omitted fields leave their current values unchanged. An optional `clear` array can contain setting names to remove, for example `{"clear":["geminiApiKey"]}`.

These routes require a loopback connection and an origin matching the local `localhost`, `127.0.0.1`, or `[::1]` app address. Key values are never returned or written to disk and are lost when the server restarts. Use `.env` for local configuration that should survive a restart; never commit credentials.

## Analyze Risk

`POST /api/risk/analyze`

Request:

```json
{
  "disasterType": "flood",
  "location": {
    "latitude": 28.6139,
    "longitude": 77.209,
    "name": "Delhi Yamuna"
  },
  "newsQuery": "Delhi Yamuna",
  "fieldReports": {
    "cracks": true,
    "slopeMovement": false,
    "flooding": true,
    "roadBlockage": false,
    "buildingDamage": false,
    "powerOutage": false,
    "fireSmoke": false,
    "medicalStress": false,
    "waterShortage": false
  },
  "terrain": {
    "slopeRisk": "HIGH"
  },
  "operations": {
    "roadBlockage": "PARTIAL",
    "infrastructureStatus": "WATCH",
    "populationExposure": "MODERATE",
    "drainageCapacity": "POOR",
    "riverLevel": "WATCH"
  },
  "sensor": {
    "soilMoisture": 65
  },
  "historical": {
    "eventCount": 2
  }
}
```

Supported `disasterType` values:

```text
flood, landslide, storm, heatwave, wildfire, earthquake, drought
```

Response:

```json
{
  "success": true,
  "data": {
    "location": {
      "latitude": 28.6139,
      "longitude": 77.209
    },
    "weather": {
      "temperature": 32.1,
      "humidity": 61,
      "rain": 0.2,
      "windSpeed": 11.4,
      "windGusts": 21.8,
      "weatherCode": 2,
      "forecast": {
        "dailyPrecipitation": 8.2,
        "maxTemperature": 34.1,
        "maxWindSpeed": 18.3,
        "maxWindGusts": 32.5
      },
      "source": "Open-Meteo Forecast API"
    },
    "hazardContext": {
      "earthquakes": {
        "status": "ok",
        "source": "USGS Earthquake Query API",
        "lookbackDays": 7,
        "searchRadiusKm": 300,
        "eventCount": 0,
        "maxMagnitude": 0,
        "nearestDistanceKm": 999
      },
      "fireHotspots": {
        "status": "not_configured",
        "source": "NASA FIRMS Area API",
        "hotspotCount": 0
      },
      "floodForecast": {
        "status": "ok",
        "source": "Open-Meteo Global Flood API",
        "forecastDays": 7,
        "pressureIndex": 58,
        "currentDischarge": 760,
        "peakDischarge": 1370
      }
    },
    "newsContext": {
      "status": "ok",
      "source": "GNews API",
      "query": "\"Delhi Yamuna\" (\"flood\" OR \"waterlogging\" OR \"heavy rain\")",
      "articleCount": 2,
      "riskSignals": {
        "relevantArticleCount": 2,
        "recentArticleCount": 1,
        "highSeverityMentionCount": 1,
        "matchedSeverityTerms": ["warning"]
      },
      "articles": []
    },
    "risk": {
      "disasterType": "flood",
      "disasterLabel": "Flood / Urban Waterlogging",
      "score": 47,
      "level": "MODERATE",
      "factors": [
        {
          "key": "dailyPrecipitation",
          "label": "Forecast Daily Precipitation",
          "value": 8.2,
          "unit": "mm",
          "sourceType": "api",
          "dataStatus": "available",
          "level": "MODERATE",
          "rawScore": 42,
          "weight": 0.18,
          "contribution": 7.6,
          "reason": "Forecast rain may affect drainage and exposed routes."
        }
      ],
      "majorContributors": [],
      "explanation": "Flood / Urban Waterlogging risk is classified as MODERATE.",
      "dataQuality": [],
      "ruleVersion": "CASCADE-NET-RUDRA-PROTOTYPE-v2"
    },
    "aiAssessment": {
      "status": "ok",
      "source": "Gemini API",
      "model": "gemini-2.5-flash",
      "baselineScore": 47,
      "baselineLevel": "MODERATE",
      "aiScore": 52,
      "aiLevel": "HIGH",
      "confidence": 68,
      "scoreDelta": 5,
      "scoreRationale": "Gemini explanation based on supplied weather, hazard, operator, and news evidence.",
      "topDrivers": [],
      "tips": [],
      "actionPlan": [
        {
          "priority": "P1",
          "action": "Check low-lying road access near the selected area.",
          "reason": "Flooding reports and forecast rain can reduce passability."
        }
      ],
      "newsFindings": [],
      "disclaimer": "AI assessment is decision support only and is not an official disaster warning."
    },
    "recommendations": [],
    "generatedAt": "2026-09-01T12:00:00.000Z"
  }
}
```

If `GNEWS_API_KEY` or `GEMINI_API_KEY` is missing, `newsContext.status` or `aiAssessment.status` is `not_configured`. The baseline `risk` object is still calculated normally.

## Simulate Intervention

`POST /api/risk/simulate`

Request:

```json
{
  "risk": {},
  "scenario": "flood-response"
}
```

Use the `risk` object returned by `/api/risk/analyze`.

Supported scenario values:

```text
flood-response
slope-stabilization
storm-readiness
heat-health-plan
wildfire-containment
earthquake-rapid-assessment
drought-water-management
increased-monitoring
```

Response includes:

```json
{
  "success": true,
  "data": {
    "scenario": "Flood Response",
    "currentScore": 47,
    "currentLevel": "MODERATE",
    "simulatedScore": 39,
    "simulatedLevel": "MODERATE",
    "simulatedScoreRange": {
      "low": 31,
      "high": 47,
      "spread": 8
    },
    "estimatedReduction": 8,
    "estimatedImprovementPercent": 17,
    "confidence": {
      "score": 66,
      "level": "MEDIUM",
      "apiBackedWeightPercent": 52,
      "adjustedFactorWeightPercent": 42,
      "scenarioFit": "matched"
    },
    "responseEstimate": {
      "currentPriority": "Priority 3",
      "simulatedPriority": "Priority 3",
      "estimatedMinutesSaved": 24
    }
  }
}
```

## Browser Integration Object

The test frontend stores the latest result at:

```js
window.CASCADE_NET_RESULT
```

The object includes:

```js
{
  location,
  weather,
  hazardContext,
  newsContext,
  inputFactors,
  risk,
  recommendations,
  aiAssessment,
  simulation
}
```

All scores are explainable, weighted, rule-based estimates. They are not official disaster alerts.
