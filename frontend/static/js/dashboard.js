function setText(id, value) {
    const el = document.getElementById(id);
    if (el) {
        el.textContent = value;
    }
}

function getInitials(name) {
    if (!name || typeof name !== "string") return "OP";
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return "OP";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatIsoTimestamp(isoValue) {
    if (!isoValue) return "—";
    const d = new Date(isoValue);
    if (Number.isNaN(d.getTime())) return isoValue;
    return d.toLocaleString([], {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function handleUnauthorized(response) {
    if (response.status === 401) {
        window.location.replace("/login");
        return true;
    }
    return false;
}

function initProfileDropdown() {
    const menu = document.getElementById("profileMenu");
    const trigger = document.getElementById("profileTrigger");
    const dropdown = document.getElementById("profileDropdown");
    if (!menu || !trigger || !dropdown) return;

    function setOpen(open) {
        menu.classList.toggle("open", open);
        dropdown.classList.toggle("open", open);
        trigger.setAttribute("aria-expanded", open ? "true" : "false");
    }

    trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        setOpen(!dropdown.classList.contains("open"));
    });

    dropdown.addEventListener("click", (e) => {
        if (e.target && e.target.closest("a")) {
            setOpen(false);
        }
    });

    document.addEventListener("click", (e) => {
        if (!menu.contains(e.target)) {
            setOpen(false);
        }
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            setOpen(false);
        }
    });
}

async function loadOperatorProfile() {
    try {
        const res = await fetch("/api/auth/me", {
            credentials: "same-origin",
            cache: "no-store"
        });
        if (handleUnauthorized(res)) return false;
        if (!res.ok) return false;

        const operator = await res.json();
        const initials = getInitials(operator.name);

        setText("operatorChip", operator.name + " (" + operator.badgeId + ")");
        setText("operatorAvatar", initials);
        setText("dropdownOperatorName", operator.name);
        setText("dropdownOperatorEmail", operator.email);

        // Populate My Profile & Account Information page fields when present
        setText("profileAvatarLg", initials);
        setText("profileHeroName", operator.name);
        setText("profileHeroRole", operator.role || "Traffic Operator");
        setText("profileFullName", operator.name);
        setText("profileEmail", operator.email);
        setText("profileUserId", operator.id);
        setText("profileRole", operator.role || "Traffic Operator");
        setText("profileRegisteredAt", formatIsoTimestamp(operator.createdAt));
        setText("accountBadgeId", operator.badgeId || "OP-STD");
        setText("accountSessionExpiry", formatIsoTimestamp(operator.sessionExpiresAt));

        return true;
    } catch (err) {
        console.error("Operator profile error:", err);
        return false;
    }
}

async function logoutOperator() {
    try {
        await fetch("/api/auth/logout", {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store"
        });
    } finally {
        window.location.replace("/login");
    }
}

window.addEventListener("pageshow", async (event) => {
    if (event.persisted) {
        document.body.style.visibility = "hidden";
        const ok = await loadOperatorProfile();
        if (ok) {
            document.body.style.visibility = "";
        }
    }
});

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

async function selectEmergencyLane(lane) {
    try {
        const response = await fetch("/api/emergency/select-lane", {
            method: "POST",
            credentials: "same-origin",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ lane: lane })
        });
        if (handleUnauthorized(response)) return;

        const data = await response.json();
        setText("emergencyMessage", data.message || ("Priority Lane assigned: " + lane));

        await updateDashboard();
        await loadEmergencyHistory();
    } catch (error) {
        setText("emergencyMessage", "Unable to assign emergency lane!");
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

let lastKnownEmergencyActive = null;

function formatVerificationStatus(status, clearanceRemainingSec, data) {
    switch (status) {
        case "DUAL_CONFIRMED_ACTIVE":
            return "Dual Confirmed — Priority Active";
        case "VISION_ONLY_ACTIVE":
            return "Camera Confirmed — Priority Active";
        case "SIREN_ONLY_LOCALIZED":
            return "Siren Localized — Priority Active";
        case "SIREN_AWAITING_LANE":
            return "Safe Hold (ALL RED) — Operator Lane Required";
        case "SAFE_HOLD":
            return "Safe Hold (ALL RED) — Uncertain Direction";
        case "SAFE_TRANSITION":
            return (
                "All-Red Transition" +
                (data && data.transition_to_lane ? " → " + data.transition_to_lane : "")
            );
        case "CLEARING":
            return "Clearing (" + (clearanceRemainingSec ?? 0) + "s)";
        default:
            return "Idle (Monitoring)";
    }
}

function formatEmergencySource(source) {
    switch (source) {
        case "DUAL_AI_DETECTION":
            return "Camera + Siren";
        case "VISION_ONLY":
            return "Camera Vision";
        case "SIREN_ONLY":
            return "Siren Audio";
        case "MANUAL_OVERRIDE":
            return "Manual Override";
        default:
            return source || "AI Detection";
    }
}

function renderEmergencyQueue(data) {
    const listEl = document.getElementById("emergencyQueueList");
    const reasonEl = document.getElementById("priorityDecisionReason");
    const countBadge = document.getElementById("queueCountBadge");

    const queue = Array.isArray(data.emergency_queue) ? data.emergency_queue : [];
    const activeCount = typeof data.active_emergency_count === "number"
        ? data.active_emergency_count
        : queue.length;

    if (countBadge) {
        countBadge.textContent = activeCount + (activeCount === 1 ? " EMERGENCY" : " EMERGENCIES");
    }

    if (reasonEl) {
        if (data.signal_transition_active) {
            reasonEl.textContent =
                "ALL-RED SAFETY TRANSITION (" +
                (data.transition_remaining_sec ?? 0) +
                "s): Clearing " +
                (data.transition_from_lane || "previous") +
                " Lane before serving " +
                (data.transition_to_lane || "next") +
                " Lane.";
        } else if (data.safety_alert) {
            reasonEl.textContent = data.safety_alert;
        } else if (data.priority_decision_reason) {
            reasonEl.textContent = data.priority_decision_reason;
        } else {
            reasonEl.textContent = "Monitoring intersection priority queue.";
        }
    }

    if (!listEl) return;
    listEl.innerHTML = "";

    if (queue.length === 0) {
        const emptyBox = document.createElement("div");
        emptyBox.className = "queue-empty";
        emptyBox.textContent = "No active or queued emergency vehicles. Adaptive traffic scheduling is running normally.";
        listEl.appendChild(emptyBox);
        return;
    }

    queue.forEach((item, index) => {
        const card = document.createElement("div");
        const stateClass =
            item.state === "ACTIVE_PRIORITY"
                ? "state-active"
                : item.state === "CLEARING"
                ? "state-clearing"
                : "state-queued";
        card.className = "queue-card " + stateClass;

        const topRow = document.createElement("div");
        topRow.className = "queue-card-top";

        const titleWrap = document.createElement("div");
        titleWrap.className = "queue-title-wrap";

        const rankSpan = document.createElement("span");
        rankSpan.className = "queue-rank";
        rankSpan.textContent = "#" + (item.queuePosition || index + 1);

        const laneHeading = document.createElement("strong");
        laneHeading.textContent = item.lane ? item.lane + " Lane" : "Uncertain Direction";

        titleWrap.appendChild(rankSpan);
        titleWrap.appendChild(laneHeading);

        const badge = document.createElement("span");
        badge.className = "queue-state-badge " + stateClass;
        if (item.state === "ACTIVE_PRIORITY") {
            badge.textContent = "ACTIVE PRIORITY · GREEN";
        } else if (item.state === "CLEARING") {
            badge.textContent = "CLEARING · " + (item.clearanceRemainingSec ?? 0) + "s";
        } else {
            badge.textContent = "QUEUED · RED";
        }

        topRow.appendChild(titleWrap);
        topRow.appendChild(badge);
        card.appendChild(topRow);

        const metaGrid = document.createElement("div");
        metaGrid.className = "queue-card-meta";

        const etaItem = document.createElement("div");
        const etaLabel = document.createElement("span");
        etaLabel.textContent = "Estimated Arrival";
        const etaVal = document.createElement("strong");
        etaVal.textContent =
            typeof item.estimatedArrivalSec === "number"
                ? item.estimatedArrivalSec.toFixed(1) + "s"
                : "N/A (Tie-Breaker)";
        etaItem.appendChild(etaLabel);
        etaItem.appendChild(etaVal);

        const srcItem = document.createElement("div");
        const srcLabel = document.createElement("span");
        srcLabel.textContent = "Source";
        const srcVal = document.createElement("strong");
        srcVal.textContent = formatEmergencySource(item.source);
        srcItem.appendChild(srcLabel);
        srcItem.appendChild(srcVal);

        const confItem = document.createElement("div");
        const confLabel = document.createElement("span");
        confLabel.textContent = "Confidence";
        const confVal = document.createElement("strong");
        confVal.textContent = Math.round((item.confidence || 0) * 100) + "%";
        confItem.appendChild(confLabel);
        confItem.appendChild(confVal);

        const timeItem = document.createElement("div");
        const timeLabel = document.createElement("span");
        timeLabel.textContent = "Detected At";
        const timeVal = document.createElement("strong");
        timeVal.textContent = item.detectedAtIso || "—";
        timeItem.appendChild(timeLabel);
        timeItem.appendChild(timeVal);

        metaGrid.appendChild(etaItem);
        metaGrid.appendChild(srcItem);
        metaGrid.appendChild(confItem);
        metaGrid.appendChild(timeItem);
        card.appendChild(metaGrid);

        if (item.uncertaintyReason) {
            const warnNote = document.createElement("div");
            warnNote.className = "queue-uncertainty-note";
            warnNote.textContent = item.uncertaintyReason;
            card.appendChild(warnNote);
        }

        listEl.appendChild(card);
    });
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
        const queue = Array.isArray(data.emergency_queue) ? data.emergency_queue : [];
        const activeCount = typeof data.active_emergency_count === "number"
            ? data.active_emergency_count
            : queue.length;
        const displayLane = data.current_lane
            ? data.current_lane
            : data.safe_hold_active
            ? "ALL RED (SAFE)"
            : "North";

        setText("system", data.system || "Online");
        setText("ambulance", data.ambulance_detected ? "Detected" : "Not Detected");

        // Live Sensor & Clearance Indicators
        const camEl = document.getElementById("sensorCameraStatus");
        if (camEl) {
            camEl.textContent = data.camera_connected ? "Connected" : "Disconnected";
            camEl.className = data.camera_connected ? "sensor-val online" : "sensor-val offline";
        }
        const micEl = document.getElementById("sensorMicStatus");
        if (micEl) {
            micEl.textContent = data.microphone_connected ? "Connected" : "Disconnected";
            micEl.className = data.microphone_connected ? "sensor-val online" : "sensor-val offline";
        }
        const ambEl = document.getElementById("sensorAmbulanceStatus");
        if (ambEl) {
            ambEl.textContent = data.ambulance_detected ? "Detected" : "Not Detected";
            ambEl.className = data.ambulance_detected ? "sensor-val alert" : "sensor-val";
        }
        const sirenEl = document.getElementById("sensorSirenStatus");
        if (sirenEl) {
            sirenEl.textContent = data.siren_detected ? "Detected" : "Not Detected";
            sirenEl.className = data.siren_detected ? "sensor-val alert" : "sensor-val";
        }
        const emActiveEl = document.getElementById("sensorEmergencyActive");
        if (emActiveEl) {
            emActiveEl.textContent = data.emergency_active
                ? activeCount > 1
                    ? "Active (" + activeCount + " Queued)"
                    : "Emergency Active"
                : "Inactive";
            emActiveEl.className = data.emergency_active ? "sensor-val alert" : "sensor-val online";
        }
        const clearEl = document.getElementById("sensorClearanceCountdown");
        if (clearEl) {
            if (data.clearance_active) {
                clearEl.textContent = (data.clearance_remaining_sec ?? 0) + "s";
                clearEl.className = "sensor-val alert";
            } else if (data.signal_transition_active) {
                clearEl.textContent = "Transition " + (data.transition_remaining_sec ?? 0) + "s";
                clearEl.className = "sensor-val alert";
            } else {
                clearEl.textContent = "Standby";
                clearEl.className = "sensor-val offline";
            }
        }
        const resolvedLanes = queue
            .map((q) => q.lane)
            .filter(Boolean);
        setText(
            "sensorAmbulanceLane",
            resolvedLanes.length > 1
                ? resolvedLanes.join(", ")
                : data.detected_ambulance_lane
                ? data.detected_ambulance_lane
                : data.awaiting_operator_lane
                ? "Awaiting Operator"
                : "None"
        );
        setText(
            "sensorVerificationStatus",
            formatVerificationStatus(data.emergency_verification_status, data.clearance_remaining_sec, data)
        );
        setText("sensorGreenLane", displayLane);

        const operatorPrompt = document.getElementById("operatorLanePrompt");
        if (operatorPrompt) {
            operatorPrompt.style.display =
                data.emergency_active && data.awaiting_operator_lane ? "flex" : "none";
        }

        const queueSuffix =
            activeCount > 1 ? " · " + (activeCount - 1) + " waiting in queue" : "";

        const emergencyAlert = document.getElementById("emergencyAlert");
        if (emergencyAlert) {
            if (data.emergency_active) {
                emergencyAlert.style.display = "block";
                if (data.signal_transition_active) {
                    emergencyAlert.textContent =
                        "⚠️ SAFE SIGNAL TRANSITION (ALL RED): " +
                        (data.transition_from_lane || "Previous") +
                        " → " +
                        (data.transition_to_lane || "Next") +
                        " (" +
                        (data.transition_remaining_sec ?? 0) +
                        "s)";
                } else if (data.safe_hold_active) {
                    emergencyAlert.textContent =
                        "⚠️ " +
                        (data.safety_alert ||
                            "SAFE HOLD (ALL RED) — SELECT APPROACHING PRIORITY LANE BELOW");
                } else if (data.clearance_active) {
                    emergencyAlert.textContent =
                        "⏳ EMERGENCY CLEARANCE COUNTDOWN: " +
                        (data.clearance_remaining_sec ?? 0) +
                        "s — HOLDING " +
                        data.current_lane +
                        " GREEN" +
                        queueSuffix;
                } else if (data.emergency_verification_status === "VISION_ONLY_ACTIVE") {
                    emergencyAlert.textContent =
                        "🚑 AMBULANCE DETECTED (VISION) — PRIORITY LANE: " +
                        data.current_lane +
                        " (GREEN)" +
                        queueSuffix;
                } else if (data.emergency_verification_status === "SIREN_ONLY_LOCALIZED") {
                    emergencyAlert.textContent =
                        "🔊 SIREN LOCALIZED (AUDIO) — PRIORITY LANE: " +
                        data.current_lane +
                        " (GREEN)" +
                        queueSuffix;
                } else {
                    emergencyAlert.textContent =
                        "🚨 EMERGENCY ACTIVE! PRIORITY LANE: " +
                        data.current_lane +
                        " (GREEN)" +
                        queueSuffix;
                }
            } else {
                emergencyAlert.style.display = "none";
            }
        }

        const restorationBanner = document.getElementById("restorationBanner");
        if (restorationBanner) {
            if (!data.emergency_active && data.normal_traffic_restored) {
                restorationBanner.className = "status-banner success";
                restorationBanner.textContent =
                    "✅ Normal Traffic Restored — Resumed adaptive cycling on " +
                    (data.last_restored_lane || displayLane) +
                    " Lane (" +
                    (data.last_restored_at || "just now") +
                    ").";
            } else {
                restorationBanner.className = "status-banner";
                restorationBanner.textContent = "";
            }
        }

        setText(
            "traffic",
            data.traffic_signal === "ALL_RED" ? "ALL RED" : data.traffic_signal || "GREEN"
        );
        setText("lane", displayLane);
        setText("time", String(data.remaining_time ?? 0));
        setText(
            "emergency",
            data.emergency_active
                ? activeCount > 1
                    ? "Active (" + activeCount + ")"
                    : "Active"
                : "Inactive"
        );

        const summaryText = document.getElementById("overviewSummaryText");
        if (summaryText) {
            if (data.signal_transition_active) {
                summaryText.textContent =
                    "Executing safe ALL-RED intergreen transition from " +
                    (data.transition_from_lane || "previous") +
                    " Lane to " +
                    (data.transition_to_lane || "next") +
                    " Lane (" +
                    (data.transition_remaining_sec ?? 0) +
                    "s remaining).";
            } else if (data.emergency_active && data.safe_hold_active) {
                summaryText.textContent =
                    data.safety_alert ||
                    "Emergency detected without confident directional lock. Intersection held in ALL-RED safe state pending lane selection.";
            } else if (data.emergency_active) {
                summaryText.textContent =
                    "Emergency priority is currently active for " +
                    data.current_lane +
                    " Lane. All opposing approaches are held at RED" +
                    (activeCount > 1
                        ? " with " + (activeCount - 1) + " additional emergency vehicle(s) waiting in queue."
                        : " until emergency clearance.");
            } else {
                summaryText.textContent =
                    "Normal adaptive cycling is active. " +
                    displayLane +
                    " Lane holds GREEN with " +
                    data.remaining_time +
                    "s remaining in the current phase.";
            }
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

        renderEmergencyQueue(data);
        updateAnalyticsView(data);

        if (lastKnownEmergencyActive !== null && lastKnownEmergencyActive !== data.emergency_active) {
            loadEmergencyHistory();
        }
        lastKnownEmergencyActive = Boolean(data.emergency_active);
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

initProfileDropdown();
loadOperatorProfile();
if (document.body?.dataset?.page !== "profile") {
    initTrafficCountForm();
    updateDashboard();
    loadEmergencyHistory();
    setInterval(updateDashboard, 1000);
}
