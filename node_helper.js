const NodeHelper = require("node_helper");

module.exports = NodeHelper.create({
    start: function () {
        this.config = null;
        this.isFetching = false; // Lock für parallele Abfragen
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification === "CONFIG") {
            this.config = payload;
        } else if (notification === "GET_STATUS") {
            this.fetchStatus();
        }
    },

    fetchStatus: async function () {
        if (!this.config?.shellyDevice) return;

        // Verhindere parallele Ausführungen
        if (this.isFetching) {
            console.log("FilterMonitor: Fetch already in progress, skipping...");
            return;
        }

        this.isFetching = true;

        try {
            let retryCount = 0;
            const maxRetries = 4;

            while (retryCount <= maxRetries) {
                try {
                    console.log(
                        `FilterMonitor: Fetching status for ${
                            this.config.shellyDevice.name ||
                            this.config.shellyDevice.id
                        }...`
                    );

                    const { id, serverUri, authKey } = this.config.shellyDevice;
                    const [device] = await this.requestShellyStates(
                        serverUri,
                        authKey,
                        [id]
                    );

                    if (!device) {
                        throw new Error(`Device ${id} not found in Shelly Cloud`);
                    }
                    if (!device.online) {
                        throw new Error(`Device ${id} is offline`);
                    }

                    const power = this.parsePower(device.status);

                    console.log(
                        `FilterMonitor: ✓ Successfully fetched ${
                            this.config.shellyDevice.name ||
                            this.config.shellyDevice.id
                        }: ${
                            power !== null ? power + "W" : "No power data"
                        }`
                    );

                    this.sendUpdate(power);
                    break; // Erfolg

                } catch (error) {
                    if (error.rateLimit && retryCount < maxRetries) {
                        // Zufällige Wartezeit, damit Module mit demselben Key
                        // nicht immer wieder gleichzeitig anfragen
                        const wait =
                            (2000 + Math.random() * 3000) * (retryCount + 1);
                        console.log(
                            `FilterMonitor: Rate limit hit, retry ${retryCount + 1}/${maxRetries} in ${(wait / 1000).toFixed(1)} seconds...`
                        );
                        await new Promise(r => setTimeout(r, wait));
                        retryCount++;
                        continue;
                    }

                    if (error.rateLimit) {
                        // Kein Update senden: die Anzeige behält den letzten Wert
                        console.error(
                            "FilterMonitor: ✗ Rate limit hit - no more retries, keeping previous value"
                        );
                        break;
                    } else {
                        console.error(
                            "FilterMonitor: ✗ Fetch error:",
                            error.message || error
                        );
                    }

                    this.sendUpdate(null);
                    break;
                }
            }

        } catch (error) {
            console.error("FilterMonitor: Unexpected error:", error);
            this.sendUpdate(null);
        } finally {
            this.isFetching = false; // Lock immer freigeben
        }
    },

    // Shelly Cloud Control API v2: liest den Status von bis zu 10 Geräten
    // https://shelly-api-docs.shelly.cloud/cloud-control-api/communication-v2
    requestShellyStates: async function (serverUri, authKey, ids) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);

        try {
            const response = await fetch(
                `${serverUri.replace(/\/+$/, "")}/v2/devices/api/get?auth_key=${encodeURIComponent(authKey)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        ids,
                        select: ["status"],
                        pick: {
                            status: ["relays", "meters", "lights", "switch:0", "pm1:0"]
                        }
                    }),
                    signal: controller.signal
                }
            );

            const text = await response.text();

            if (!response.ok) {
                const error = new Error(
                    `HTTP error ${response.status}: ${text.slice(0, 200)}`
                );
                // Shelly meldet zu viele Anfragen als 429 oder als 401 "max_req"
                error.rateLimit =
                    response.status === 429 || text.includes("max_req");
                throw error;
            }

            const devices = JSON.parse(text);
            if (!Array.isArray(devices)) {
                throw new Error("Unexpected response from Shelly Cloud");
            }
            return devices;
        } catch (error) {
            if (error.name === "AbortError") {
                throw new Error("Request timed out");
            }
            throw error;
        } finally {
            clearTimeout(timeout);
        }
    },

    parsePower: function (status) {
        if (!status) return null;

        // Unterstützt alle Shelly-Gerätetypen
        if (status.relays) {
            const channel = this.config.shellyDevice.channel || 0;
            return status.meters?.[channel]?.power || null;
        }
        if (status["pm1:0"]) return status["pm1:0"].apower;
        if (status["switch:0"]) return status["switch:0"].apower;
        if (status.lights) return status.meters?.[0]?.power || null;

        return null;
    },

    sendUpdate: function (power) {
        this.sendSocketNotification("STATUS_UPDATE", {
            power: power,
            status: power !== null ? "on" : "off"
        });
    }
});
