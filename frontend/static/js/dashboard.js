function setText(id, value) {
    const el = document.getElementById(id);
    if (el) {
        el.textContent = value;
    }
}

function handleUnauthorized(response) {
    if (response.status === 401) {
        window.location.href = "/login";
        return true;
    }
    return false;
}

async function loadOperatorProfile() {
    try {
        const res = await fetch("/api/auth/me", { credentials: "same-origin" });
        if (handleUnauthorized(res)) return;
        if (!res.ok) return;
        const operator = await res.json();
        setText("operatorChip", operator.name + " (" + operator.badgeId + ")");
    } catch (err) {
        console.error("Operator profile error:", err);
    }
}

async function logoutOperator() {
    try {
        await fetch("/api/auth/logout", {
            method: "POST",
            credentials: "same-origin"
        });
    } finally {
        window.location.href = "/login";
    }
}

async function startEmergency() {
    const select = document.getElementById("ambulanceLane");
    const lane = select ? select.value : "North";

    try {
        const response = await fetch("/api/emergency/start", {
            method: "POST",
            credentials: "same-origin",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ lane: lane })
        });
        if (handleUnauthorized(response)) return;

        const data = await response.json();

        setText(
            "emergencyMessage",
            (data.message || data.error || "Updated") +
                (data.priority_lane ? " - Priority Lane: " + data.priority_lane : "")
        );

        await updateDashboard();
        await loadEmergencyHistory();
    } catch (error) {
        setText("emergencyMessage", "Unable to activate emergency!");
    }
}

async function stopEmergency() {
    try {
        const response = await fetch("/api/emergency/stop", {
            method: "POST",
            credentials: "same-origin"
        });
        if (handleUnauthorized(response)) return;

        const data = await response.json();
        setText("emergencyMessage", data.message || "Normal traffic signals restored");

        await updateDashboard();
        await loadEmergencyHistory();
    } catch (error) {
        setText("emergencyMessage", "Unable to stop emergency!");
    }
}

function applyDensityBadge(id, density) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = density;
    el.className = "density-level";
    if (density === "MEDIUM") {
        el.classList.add("medium");
    } else if (density === "HIGH") {
        el.classList.add("high");
    }
}

function drawTrafficChart(counts, densities) {
    const canvas = document.getElementById("trafficChartCanvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    const laneList = ["North", "South", "East", "West"];
    const values = laneList.map((l) => counts[l] || 0);
    const maxVal = Math.max(10, ...values);

    const padLeft = 44;
    const padRight = 24;
    const padTop = 24;
    const padBottom = 38;
    const chartW = width - padLeft - padRight;
    const chartH = height - padTop - padBottom;

    // Horizontal grid lines
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94a3b8";
    ctx.font = "11px Inter, sans-serif";
    ctx.textAlign = "right";

    for (let i = 0; i <= 4; i++) {
        const y = padTop + (chartH * i) / 4;
        const val = Math.round(maxVal * (1 - i / 4));
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillText(String(val), padLeft - 8, y + 4);
    }

    const slotW = chartW / laneList.length;
    const barW = Math.min(54, slotW * 0.52);

    laneList.forEach((lane, idx) => {
        const val = values[idx];
        const barH = Math.max(4, (val / maxVal) * chartH);
        const x = padLeft + idx * slotW + (slotW - barW) / 2;
        const y = padTop + chartH - barH;

        const density = densities[lane] || "LOW";
        let color = "#38bdf8";
        if (density === "MEDIUM") color = "#facc15";
        if (density === "HIGH") color = "#ef4444";

        ctx.fillStyle = color;
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(x, y, barW, barH, [6, 6, 0, 0]);
        } else {
            ctx.rect(x, y, barW, barH);
        }
        ctx.fill();

        ctx.fillStyle = "#f1f5f9";
        ctx.font = "bold 12px Inter, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(String(val), x + barW / 2, y - 7);

        ctx.fillStyle = "#94a3b8";
        ctx.font = "600 12px Inter, sans-serif";
        ctx.fillText(lane, x + barW / 2, height - 12);
    });
}

function updateAnalyticsView(data) {
    const laneList = ["North", "South", "East", "West"];
    const counts = data.traffic_counts || {};
    const densities = data.traffic_density || {};
    const durations = data.lane_durations || { North: 30, South: 30, East: 30, West: 30 };

    const totalVehicles = laneList.reduce((sum, l) => sum + (counts[l] || 0), 0);
    const totalCycle = laneList.reduce((sum, l) => sum + (durations[l] || 30), 0);

    let peakLane = "Balanced";
    let maxCount = 0;
    laneList.forEach((l) => {
        const c = counts[l] || 0;
        if (c > maxCount) {
            maxCount = c;
            peakLane = l + " (" + c + ")";
        }
    });

    setText("analyticsTotal", String(totalVehicles));
    setText("analyticsPeakLane", peakLane);
    setText("analyticsAverage", (totalVehicles / 4).toFixed(1));
    setText("analyticsCycle", String(totalCycle));

    setText("overviewTotalVehicles", String(totalVehicles));

    laneList.forEach((capitalLane) => {
        const lower = capitalLane.toLowerCase();
        const count = counts[capitalLane] || 0;
        const density = densities[capitalLane] || "LOW";
        const pct = totalVehicles > 0 ? Math.round((count / totalVehicles) * 100) : 0;
        const duration = durations[capitalLane] || 30;

        setText(
            lower + "ShareText",
            count + " vehicles (" + pct + "%) · " + duration + "s"
        );

        const fill = document.getElementById(lower + "BarFill");
        if (fill) {
            fill.style.width = (totalVehicles > 0 ? Math.max(4, pct) : 0) + "%";
            fill.className = "chart-fill";
            if (density === "MEDIUM") fill.classList.add("medium");
            if (density === "HIGH") fill.classList.add("high");
        }
    });

    drawTrafficChart(counts, densities);
}

async function updateDashboard() {
    try {
        const response = await fetch("/api/status", { credentials: "same-origin" });
        if (handleUnauthorized(response)) return;
        if (!response.ok) {
            throw new Error("Status request failed with HTTP " + response.status);
        }
        const data = await response.json();
        const trafficCounts = data.traffic_counts || {};
        const trafficDensity = data.traffic_density || {};
        const laneSignals = data.lane_signals || {};

        setText("system", data.system || "Online");
        setText("ambulance", data.ambulance_detected ? "Detected" : "Not Detected");

        const emergencyAlert = document.getElementById("emergencyAlert");
        if (emergencyAlert) {
            if (data.emergency_active) {
                emergencyAlert.style.display = "block";
                emergencyAlert.textContent =
                    "🚨 AMBULANCE DETECTED! PRIORITY LANE: " + data.current_lane;
            } else {
                emergencyAlert.style.display = "none";
            }
        }

        setText("traffic", data.traffic_signal || "GREEN");
        setText("lane", data.current_lane || "North");
        setText("time", String(data.remaining_time ?? 0));
        setText("emergency", data.emergency_active ? "Active" : "Inactive");

        const summaryText = document.getElementById("overviewSummaryText");
        if (summaryText) {
            summaryText.textContent = data.emergency_active
                ? "Emergency priority is currently active for " +
                  data.current_lane +
                  " Lane. All opposing approaches are held at RED until emergency clearance."
                : "Normal adaptive cycling is active. " +
                  data.current_lane +
                  " Lane holds GREEN with " +
                  data.remaining_time +
                  "s remaining in the current phase.";
        }

        const signalLanes = ["north", "south", "east", "west"];
        signalLanes.forEach((lane) => {
            const capitalLane = lane.charAt(0).toUpperCase() + lane.slice(1);
            setText(lane + "Count", String(trafficCounts[capitalLane] ?? 0));
            applyDensityBadge(lane + "Density", trafficDensity[capitalLane] || "LOW");

            const signal = laneSignals[capitalLane] || "RED";
            const light = document.getElementById(lane);
            const status = document.getElementById(lane + "Status");

            if (light && status) {
                light.className = "light";
                if (signal === "GREEN") {
                    light.classList.add("active");
                    status.textContent = "GREEN";
                } else {
                    status.textContent = "RED";
                }
            }
        });

        updateAnalyticsView(data);
    } catch (error) {
        setText("system", "Offline");
        console.error("Dashboard error:", error);
    }
}

async function loadEmergencyHistory() {
    const table = document.getElementById("historyTable");
    const countEl = document.getElementById("overviewEventCount");
    if (!table && !countEl) return;

    try {
        const response = await fetch("/api/emergency/history", {
            credentials: "same-origin"
        });
        if (handleUnauthorized(response)) return;
        if (!response.ok) return;
        const data = await response.json();
        const events = Array.isArray(data.events) ? data.events : [];

        setText("overviewEventCount", String(events.length));

        if (!table) return;
        table.innerHTML = "";

        if (events.length === 0) {
            const emptyRow = document.createElement("tr");
            const emptyCell = document.createElement("td");
            emptyCell.colSpan = 4;
            emptyCell.textContent = "No emergency records found.";
            emptyRow.appendChild(emptyCell);
            table.appendChild(emptyRow);
            return;
        }

        events.forEach((event) => {
            const row = document.createElement("tr");

            [
                event.event,
                event.date_time,
                event.ambulance_lane,
                event.previous_signal_lane
            ].forEach((value) => {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.appendChild(cell);
            });

            table.appendChild(row);
        });
    } catch (error) {
        console.error("History loading error:", error);
    }
}

async function downloadEmergencyReport() {
    const banner = document.getElementById("historyBanner");
    if (banner) {
        banner.className = "status-banner";
        banner.textContent = "";
    }

    try {
        const res = await fetch("/api/emergency/download", {
            credentials: "same-origin"
        });
        if (handleUnauthorized(res)) return;

        if (!res.ok) {
            const info = await res.json().catch(() => ({}));
            if (banner) {
                banner.className = "status-banner info";
                banner.textContent = info.message || "No emergency records available to download.";
            }
            return;
        }

        const blob = await res.blob();
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "SirenSync_Emergency_Report.csv";
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.URL.revokeObjectURL(url);
    } catch (err) {
        if (banner) {
            banner.className = "status-banner error";
            banner.textContent = "Unable to download emergency report.";
        }
    }
}

function initTrafficCountForm() {
    const form = document.getElementById("trafficCountForm");
    if (!form) return;

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const laneSelect = document.getElementById("countLaneSelect");
        const countInput = document.getElementById("countValueInput");
        const lane = laneSelect ? laneSelect.value : "North";
        const count = Number(countInput ? countInput.value : 0);

        try {
            const res = await fetch("/api/traffic/count", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ lane: lane, count: count })
            });
            if (handleUnauthorized(res)) return;
            const data = await res.json();
            if (!res.ok || data.error) {
                setText("trafficUpdateMessage", data.error || "Unable to update vehicle count.");
                return;
            }
            setText(
                "trafficUpdateMessage",
                data.lane +
                    " Lane updated: " +
                    data.vehicle_count +
                    " vehicles (" +
                    data.traffic_density +
                    " density, " +
                    data.green_duration +
                    "s green phase)."
            );
            await updateDashboard();
        } catch (err) {
            setText("trafficUpdateMessage", "Error updating vehicle count.");
        }
    });
}

loadOperatorProfile();
initTrafficCountForm();
updateDashboard();
loadEmergencyHistory();
setInterval(updateDashboard, 2000);
