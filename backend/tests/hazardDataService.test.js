const assert = require("assert");

const { clearHazardCache, getHazardContext } = require("../services/hazardDataService");

function createResponse(data) {
    return {
        ok: true,
        status: 200,
        json: async () => data
    };
}

function responseForUrl(url) {
    if (url.hostname === "earthquake.usgs.gov") {
        return createResponse({ features: [] });
    }

    if (url.hostname === "flood-api.open-meteo.com") {
        return createResponse({
            latitude: 12.345,
            longitude: 45.678,
            daily: {
                time: ["2026-12-11"],
                river_discharge: [10],
                river_discharge_mean: [8],
                river_discharge_max: [12],
                river_discharge_p25: [6],
                river_discharge_p75: [9]
            }
        });
    }

    throw new Error(`Unexpected upstream URL: ${url.hostname}`);
}

async function run() {
    const originalFetch = global.fetch;
    let requestCount = 0;

    try {
        clearHazardCache();
        global.fetch = async (sourceUrl) => {
            requestCount += 1;
            return responseForUrl(new URL(sourceUrl));
        };

        const first = await getHazardContext(12.345, 45.678, "flood");
        const repeated = await getHazardContext(12.345, 45.678, "flood");

        assert.strictEqual(first.floodForecast.status, "ok");
        assert.strictEqual(repeated, first, "repeated hazard lookups should reuse the cached context");
        assert.strictEqual(requestCount, 2, "one USGS and one flood request should serve repeated lookups");

        global.fetch = async (sourceUrl) => {
            requestCount += 1;
            await new Promise((resolve) => setTimeout(resolve, 10));
            return responseForUrl(new URL(sourceUrl));
        };

        const concurrentResults = await Promise.all([
            getHazardContext(23.456, 56.789, "flood"),
            getHazardContext(23.456, 56.789, "flood")
        ]);
        assert.strictEqual(requestCount, 4, "concurrent lookups should share each upstream request");
        assert.strictEqual(concurrentResults[0], concurrentResults[1]);

        clearHazardCache();
        await getHazardContext(12.345, 45.678, "flood");
        assert.strictEqual(requestCount, 6, "clearing cache should fetch fresh provider data");
    } finally {
        clearHazardCache();
        global.fetch = originalFetch;
    }

    console.log("hazardDataService.test.js passed");
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
