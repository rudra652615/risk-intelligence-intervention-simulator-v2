const { validateCoordinates } = require("../utils/validation");

const OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast";
const WEATHER_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_STALE_WEATHER_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_WEATHER_CACHE_ENTRIES = 250;
const DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 300;
const weatherCache = new Map();
const pendingWeatherRequests = new Map();
let weatherRateLimitUntil = 0;

async function getWeatherByCoordinates(latitude, longitude) {
    const validation = validateCoordinates(latitude, longitude);

    if (!validation.valid) {
        const error = new Error(validation.message);
        error.statusCode = 400;
        throw error;
    }

    const params = new URLSearchParams({
        latitude: validation.latitude,
        longitude: validation.longitude,
        current: [
            "temperature_2m",
            "relative_humidity_2m",
            "precipitation",
            "rain",
            "wind_speed_10m",
            "wind_gusts_10m",
            "weather_code"
        ].join(","),
        daily: [
            "temperature_2m_max",
            "precipitation_sum",
            "wind_speed_10m_max",
            "wind_gusts_10m_max",
            "weather_code",
            "uv_index_max",
            "et0_fao_evapotranspiration"
        ].join(","),
        timezone: "auto",
        forecast_days: "3",
        wind_speed_unit: "kmh",
        precipitation_unit: "mm"
    });

    const cacheKey = `${validation.latitude},${validation.longitude}`;
    const cached = weatherCache.get(cacheKey);

    if (cached && cached.expiresAt > Date.now()) {
        return { ...cached.weather, cacheStatus: "hit" };
    }

    if (cached && Date.now() - cached.fetchedAt > MAX_STALE_WEATHER_AGE_MS) {
        weatherCache.delete(cacheKey);
    }

    const pendingRequest = pendingWeatherRequests.get(cacheKey);

    if (pendingRequest) {
        try {
            const weather = await pendingRequest;
            return { ...weather, cacheStatus: "hit" };
        } catch (error) {
            const staleWeather = getStaleWeather(cached, error);
            if (staleWeather) {
                return staleWeather;
            }
            throw error;
        }
    }

    const request = fetchWeather(params);
    pendingWeatherRequests.set(cacheKey, request);

    try {
        const weather = await request;
        weatherCache.set(cacheKey, {
            weather,
            fetchedAt: Date.now(),
            expiresAt: Date.now() + WEATHER_CACHE_TTL_MS
        });
        trimWeatherCache();
        return { ...weather, cacheStatus: "miss" };
    } catch (error) {
        const staleWeather = getStaleWeather(cached, error);
        if (staleWeather) {
            return staleWeather;
        }
        throw error;
    } finally {
        pendingWeatherRequests.delete(cacheKey);
    }
}

function getStaleWeather(cached, error) {
    if (!cached || error.statusCode !== 429) {
        return null;
    }

    const staleAgeMs = Date.now() - cached.fetchedAt;
    if (staleAgeMs > MAX_STALE_WEATHER_AGE_MS) {
        return null;
    }

    return {
        ...cached.weather,
        cacheStatus: "stale",
        staleAgeSeconds: Math.floor(staleAgeMs / 1000),
        staleReason: "Open-Meteo rate limit"
    };
}

async function fetchWeather(params) {
    const remainingCooldownSeconds = Math.ceil((weatherRateLimitUntil - Date.now()) / 1000);

    if (remainingCooldownSeconds > 0) {
        throw createRateLimitError(remainingCooldownSeconds);
    }

    const response = await fetch(`${OPEN_METEO_URL}?${params.toString()}`);

    if (!response.ok) {
        const isRateLimited = response.status === 429;
        const retryAfter = response.headers && response.headers.get("retry-after");
        const retryAfterSeconds = isRateLimited
            ? getRetryAfterSeconds(retryAfter) || DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS
            : null;

        if (isRateLimited) {
            weatherRateLimitUntil = Date.now() + retryAfterSeconds * 1000;
            throw createRateLimitError(retryAfterSeconds);
        }

        const error = new Error(`Open-Meteo returned status ${response.status}.`);
        error.statusCode = 502;
        throw error;
    }

    const apiData = await response.json();
    validateWeatherResponse(apiData);

    const current = apiData.current;
    const daily = apiData.daily || {};
    const days = buildDailyForecast(daily);

    return {
        temperature: current.temperature_2m,
        humidity: current.relative_humidity_2m,
        precipitation: current.precipitation,
        rain: current.rain,
        windSpeed: current.wind_speed_10m,
        windGusts: current.wind_gusts_10m,
        weatherCode: current.weather_code,
        updateTime: current.time,
        timezone: apiData.timezone,
        forecast: {
            todayPrecipitation: getDailyValue(daily.precipitation_sum, 0),
            dailyPrecipitation: getMaxDailyValue(daily.precipitation_sum),
            maxTemperature: getMaxDailyValue(daily.temperature_2m_max),
            maxWindSpeed: getMaxDailyValue(daily.wind_speed_10m_max),
            maxWindGusts: getMaxDailyValue(daily.wind_gusts_10m_max),
            maxUvIndex: getMaxDailyValue(daily.uv_index_max),
            evapotranspiration: getMaxDailyValue(daily.et0_fao_evapotranspiration),
            weatherCode: getMaxDailyValue(daily.weather_code),
            days
        },
        coordinates: {
            latitude: apiData.latitude,
            longitude: apiData.longitude
        },
        source: "Open-Meteo Forecast API",
        sourceUrl: "https://open-meteo.com/"
    };
}

function createRateLimitError(retryAfterSeconds) {
    const error = new Error(`Open-Meteo is temporarily rate-limited. Try again in about ${formatRetryDelay(retryAfterSeconds)}.`);
    error.statusCode = 429;
    error.retryAfterSeconds = retryAfterSeconds;
    return error;
}

function formatRetryDelay(seconds) {
    if (seconds < 60) {
        return `${seconds} seconds`;
    }

    const totalMinutes = Math.ceil(seconds / 60);
    if (totalMinutes < 60) {
        const minutes = totalMinutes;
        return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    }

    const totalHours = Math.floor(totalMinutes / 60);
    if (totalHours < 24) {
        const minutes = totalMinutes % 60;
        const hourLabel = `${totalHours} ${totalHours === 1 ? "hour" : "hours"}`;
        return minutes ? `${hourLabel}, ${minutes} min` : hourLabel;
    }

    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const dayLabel = `${days} ${days === 1 ? "day" : "days"}`;
    return hours ? `${dayLabel}, ${hours} hr` : dayLabel;
}

function getRetryAfterSeconds(value) {
    if (!value) {
        return null;
    }

    const seconds = Number(value);

    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(86400, Math.ceil(seconds));
    }

    const retryAt = new Date(value);

    if (Number.isNaN(retryAt.getTime())) {
        return null;
    }

    return Math.min(86400, Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000)));
}

function trimWeatherCache() {
    while (weatherCache.size > MAX_WEATHER_CACHE_ENTRIES) {
        weatherCache.delete(weatherCache.keys().next().value);
    }
}

function getDailyValue(values, index) {
    return Array.isArray(values) && values[index] !== undefined ? values[index] : null;
}

function getMaxDailyValue(values) {
    if (!Array.isArray(values) || values.length === 0) {
        return null;
    }

    const numericValues = values.map(Number).filter(Number.isFinite);
    return numericValues.length > 0 ? Math.max(...numericValues) : null;
}

function buildDailyForecast(daily) {
    if (!Array.isArray(daily.time)) {
        return [];
    }

    return daily.time.map((date, index) => ({
        date,
        precipitation: getDailyValue(daily.precipitation_sum, index),
        maxTemperature: getDailyValue(daily.temperature_2m_max, index),
        maxWindSpeed: getDailyValue(daily.wind_speed_10m_max, index),
        maxWindGusts: getDailyValue(daily.wind_gusts_10m_max, index),
        weatherCode: getDailyValue(daily.weather_code, index)
    }));
}

function validateWeatherResponse(data) {
    if (!data || !data.current) {
        const error = new Error("Open-Meteo returned an invalid weather response.");
        error.statusCode = 502;
        throw error;
    }

    const requiredFields = [
        "temperature_2m",
        "relative_humidity_2m",
        "precipitation",
        "rain",
        "wind_speed_10m",
        "wind_gusts_10m",
        "weather_code",
        "time"
    ];

    const missingField = requiredFields.find((field) => {
        return data.current[field] === undefined || data.current[field] === null;
    });

    if (missingField) {
        const error = new Error(`Open-Meteo response is missing ${missingField}.`);
        error.statusCode = 502;
        throw error;
    }
}

module.exports = {
    getWeatherByCoordinates
};
