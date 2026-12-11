const path = require("path");
const express = require("express");

const { loadProjectEnv } = require("./utils/env");
const { DISASTER_PROFILES, FACTOR_RULES } = require("./config/riskRules");
const { getAiRiskAssessment } = require("./services/aiRiskService");
const { generateRecommendations } = require("./services/recommendationEngine");
const { analyzeRisk } = require("./services/riskEngine");
const { simulateIntervention, INTERVENTIONS } = require("./services/interventionSimulator");
const { clearHazardCache, getHazardContext } = require("./services/hazardDataService");
const { getNewsContext } = require("./services/newsService");
const { getWeatherByCoordinates } = require("./services/weatherService");
const { getApiKeyStatus, isTrustedLocalRequest, updateApiKeys } = require("./utils/apiKeySettings");
const { createDailySearchLimit } = require("./utils/dailySearchLimit");
const { normalizeRiskInput, validateCoordinates } = require("./utils/validation");

loadProjectEnv();

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS || 0);

if (!Number.isInteger(TRUST_PROXY_HOPS) || TRUST_PROXY_HOPS < 0) {
    throw new Error("TRUST_PROXY_HOPS must be a non-negative integer.");
}

const dailySearchLimit = createDailySearchLimit({
    filePath: process.env.DAILY_LIMIT_STORAGE_PATH
        || path.join(__dirname, "..", ".data", "daily-search-limits.json"),
    limit: 15
});

app.set("trust proxy", TRUST_PROXY_HOPS);
app.use(express.json({ limit: "1mb" }));
app.use(addCorsHeaders);
app.use(express.static(path.join(__dirname, "..", "frontend")));

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        service: "CASCADE-NET Risk Intelligence Backend",
        owner: "Rudra",
        status: "running",
        timestamp: new Date().toISOString()
    });
});

app.get("/api/risk/rules", (req, res) => {
    res.json({
        success: true,
        data: {
            ruleVersion: "CASCADE-NET-RUDRA-PROTOTYPE-v2",
            disasterProfiles: DISASTER_PROFILES,
            factorRules: FACTOR_RULES,
            interventions: INTERVENTIONS
        }
    });
});

app.get("/api/usage/daily-searches", (req, res, next) => {
    try {
        const status = dailySearchLimit.getStatus(req.ip);
        setDailySearchHeaders(res, status);
        res.set("Cache-Control", "no-store");
        res.json({ success: true, data: status });
    } catch (error) {
        next(error);
    }
});

app.get("/api/settings/api-keys", (req, res) => {
    if (!isTrustedLocalRequest(req)) {
        return res.status(403).json({ success: false, message: "API key settings are available only from this app on localhost." });
    }

    res.set("Cache-Control", "no-store");
    res.json({ success: true, data: getApiKeyStatus() });
});

app.post("/api/settings/api-keys", (req, res) => {
    if (!isTrustedLocalRequest(req)) {
        return res.status(403).json({ success: false, message: "API key settings are available only from this app on localhost." });
    }

    try {
        updateApiKeys(req.body);
        clearHazardCache();
        res.set("Cache-Control", "no-store");
        res.json({ success: true, data: getApiKeyStatus() });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

app.get("/api/weather", async (req, res, next) => {
    try {
        const validation = validateCoordinates(req.query.latitude, req.query.longitude);

        if (!validation.valid) {
            return res.status(400).json({
                success: false,
                message: validation.message
            });
        }

        const weather = await getWeatherByCoordinates(validation.latitude, validation.longitude);

        res.json({
            success: true,
            data: {
                location: {
                    latitude: validation.latitude,
                    longitude: validation.longitude
                },
                weather
            }
        });
    } catch (error) {
        next(error);
    }
});

app.get("/api/hazards", async (req, res, next) => {
    try {
        const validation = validateCoordinates(req.query.latitude, req.query.longitude);

        if (!validation.valid) {
            return res.status(400).json({
                success: false,
                message: validation.message
            });
        }

        const disasterType = String(req.query.disasterType || "flood").toLowerCase();
        const hazardContext = await getHazardContext(validation.latitude, validation.longitude, disasterType);

        res.json({
            success: true,
            data: {
                location: {
                    latitude: validation.latitude,
                    longitude: validation.longitude
                },
                hazardContext
            }
        });
    } catch (error) {
        next(error);
    }
});

app.post("/api/risk/analyze", enforceDailySearchLimit, async (req, res, next) => {
    try {
        const input = normalizeRiskInput(req.body);
        let weather = input.weather;
        let hazardContext = input.hazardContext;

        if (!weather && input.location) {
            const validation = validateCoordinates(input.location.latitude, input.location.longitude);

            if (!validation.valid) {
                return res.status(400).json({
                    success: false,
                    message: validation.message
                });
            }

            try {
                weather = await getWeatherByCoordinates(validation.latitude, validation.longitude);
            } catch (error) {
                if (error.statusCode !== 429) {
                    throw error;
                }

                weather = createUnavailableWeather(validation.latitude, validation.longitude, error.message);
            }
            hazardContext = await getHazardContext(validation.latitude, validation.longitude, input.disasterType);
        }

        if (!weather) {
            return res.status(400).json({
                success: false,
                message: "Provide either weather data or valid location coordinates."
            });
        }

        const normalizedInput = {
            ...input,
            weather,
            hazardContext
        };
        const risk = analyzeRisk(normalizedInput);
        const recommendations = generateRecommendations(risk);
        const newsContext = input.location
            ? await getNewsContext({
                latitude: input.location.latitude,
                longitude: input.location.longitude,
                disasterType: input.disasterType,
                locationName: input.newsQuery
            })
            : await getNewsContext({
                disasterType: input.disasterType,
                locationName: input.newsQuery
            });
        const aiAssessment = await getAiRiskAssessment({
            input: normalizedInput,
            weather,
            hazardContext,
            risk,
            recommendations,
            newsContext
        });

        res.json({
            success: true,
            data: {
                location: input.location,
                weather,
                hazardContext,
                newsContext,
                inputFactors: {
                    disasterType: normalizedInput.disasterType,
                    newsQuery: normalizedInput.newsQuery,
                    fieldReports: normalizedInput.fieldReports,
                    terrain: normalizedInput.terrain,
                    operations: normalizedInput.operations,
                    sensor: normalizedInput.sensor,
                    historical: normalizedInput.historical
                },
                risk,
                recommendations,
                aiAssessment,
                generatedAt: new Date().toISOString()
            }
        });
    } catch (error) {
        next(error);
    }
});

app.post("/api/risk/simulate", (req, res) => {
    const risk = req.body && req.body.risk;
    const scenario = req.body && req.body.scenario;

    if (!risk || !Array.isArray(risk.factors) || typeof risk.score !== "number") {
        return res.status(400).json({
            success: false,
            message: "Provide a valid risk object from /api/risk/analyze."
        });
    }

    res.json({
        success: true,
        data: simulateIntervention(risk, scenario)
    });
});

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Endpoint not found."
    });
});

app.use((error, req, res, next) => {
    const statusCode = error.statusCode || 500;

    if (statusCode === 429) {
        res.set("Retry-After", String(error.retryAfterSeconds || 300));
    }

    res.status(statusCode).json({
        success: false,
        message: error.message || "Internal server error."
    });
});

app.listen(PORT, HOST, () => {
    console.log(`CASCADE-NET Risk Intelligence backend running at http://${HOST}:${PORT}`);
});

function addCorsHeaders(req, res, next) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Expose-Headers", "X-Daily-Search-Limit, X-Daily-Search-Used, X-Daily-Search-Remaining, X-Daily-Search-Reset");

    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }

    next();
}

function enforceDailySearchLimit(req, res, next) {
    try {
        const status = dailySearchLimit.consume(req.ip);
        setDailySearchHeaders(res, status);

        if (!status.allowed) {
            const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(status.resetAt) - Date.now()) / 1000));
            res.set("Retry-After", String(retryAfterSeconds));
            return res.status(429).json({
                success: false,
                message: `Daily search limit reached (${status.limit} searches per IP per UTC day). Resets at ${status.resetAt}.`,
                data: status
            });
        }

        next();
    } catch (error) {
        next(error);
    }
}

function setDailySearchHeaders(res, status) {
    res.set("X-Daily-Search-Limit", String(status.limit));
    res.set("X-Daily-Search-Used", String(status.used));
    res.set("X-Daily-Search-Remaining", String(status.remaining));
    res.set("X-Daily-Search-Reset", String(Math.floor(Date.parse(status.resetAt) / 1000)));
}

function createUnavailableWeather(latitude, longitude, message) {
    return {
        status: "unavailable",
        cacheStatus: "unavailable",
        temperature: null,
        humidity: null,
        precipitation: null,
        rain: null,
        windSpeed: null,
        windGusts: null,
        weatherCode: null,
        updateTime: null,
        timezone: null,
        forecast: {
            todayPrecipitation: null,
            dailyPrecipitation: null,
            maxTemperature: null,
            maxWindSpeed: null,
            maxWindGusts: null,
            maxUvIndex: null,
            evapotranspiration: null,
            weatherCode: null,
            days: []
        },
        coordinates: { latitude, longitude },
        source: "Open-Meteo Forecast API",
        sourceUrl: "https://open-meteo.com/",
        message
    };
}
