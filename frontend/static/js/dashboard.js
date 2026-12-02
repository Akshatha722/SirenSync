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

function parseEventTimestamp(dateTimeStr) {
    if (!dateTimeStr || typeof dateTimeStr !== "string") return null;
    const normalized = dateTimeStr.trim().replace(" ", "T");
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
}

function formatDurationSeconds(sec) {
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "—";
    if (sec < 60) return Math.round(sec) + "s";
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return m + "m " + (s < 10 ? "0" : "") + s + "s";
}

function handleUnauthorized(response) {
    if (response.status === 401) {
        window.location.replace("/login");
        return true;
    }
    return false;
}

function syncIntersectionHashNav() {
    const liveNav = document.getElementById("nav-live-traffic");
    const intNav = document.getElementById("nav-intersection");
    if (!liveNav || !intNav) return;
    if (window.location.hash === "#intersection-management") {
        liveNav.classList.remove("active");
        intNav.classList.add("active");
    } else if (document.body?.dataset?.page === "live-traffic") {
        liveNav.classList.add("active");
        intNav.classList.remove("active");
    }
}

window.addEventListener("hashchange", syncIntersectionHashNav);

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
        const notifDropdown = document.getElementById("notificationDropdown");
        const notifTrigger = document.getElementById("notificationBellBtn");
        if (notifDropdown) notifDropdown.classList.remove("open");
        if (notifTrigger) notifTrigger.setAttribute("aria-expanded", "false");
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

function initNotificationDropdown() {
    const menu = document.getElementById("notificationMenu");
    const trigger = document.getElementById("notificationBellBtn");
    const dropdown = document.getElementById("notificationDropdown");
    if (!menu || !trigger || !dropdown) return;

    function setOpen(open) {
        menu.classList.toggle("open", open);
        dropdown.classList.toggle("open", open);
        trigger.setAttribute("aria-expanded", open ? "true" : "false");
    }

    trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        const profileDropdown = document.getElementById("profileDropdown");
        const profileMenu = document.getElementById("profileMenu");
        const profileTrigger = document.getElementById("profileTrigger");
        if (profileDropdown) profileDropdown.classList.remove("open");
        if (profileMenu) profileMenu.classList.remove("open");
        if (profileTrigger) profileTrigger.setAttribute("aria-expanded", "false");
        setOpen(!dropdown.classList.contains("open"));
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

let cachedNotificationsStatus = null;
let cachedNotificationsEvents = [];

function renderNotificationFeed() {
    const listEl = document.getElementById("notificationList");
    const countEl = document.getElementById("notificationCount");
    if (!listEl || !countEl) return;

    const items = [];
    const data = cachedNotificationsStatus;

    if (data) {
        if (data.safety_alert) {
            items.push({
                title: "Intersection Safety Hold",
                detail: data.safety_alert,
                isAlert: true
            });
        }
        if (data.emergency_active) {
            const qCount = Array.isArray(data.emergency_queue) ? data.emergency_queue.length : 1;
            items.push({
                title: "Emergency Priority Active — " + (data.current_lane || "Pending Lane"),
                detail: (qCount > 1 ? qCount + " vehicles in queue · " : "") + "Adaptive cycle paused",
                isAlert: true
            });
        }
        if (data.clearance_active) {
            items.push({
                title: "Emergency Clearance Countdown",
                detail: (data.clearance_remaining_sec ?? 0) + "s remaining before normal signal restoration",
                isAlert: false
            });
        }
    }

    const recentEvents = cachedNotificationsEvents.slice(0, 3);
    recentEvents.forEach((ev) => {
        items.push({
            title: (ev.event === "EMERGENCY_STARTED" ? "Emergency Activated" : "Signal Restored") + " · " + ev.ambulance_lane + " Lane",
            detail: (ev.date_time || "—") + " · " + formatEmergencySource(ev.trigger_source),
            isAlert: ev.event === "EMERGENCY_STARTED"
        });
    });

    const activeAlertCount = data && (data.emergency_active || data.safety_alert) ? 1 : 0;
    const badgeCount = activeAlertCount > 0
        ? (Array.isArray(data?.emergency_queue) && data.emergency_queue.length > 0 ? data.emergency_queue.length : 1)
        : recentEvents.length;

    countEl.textContent = String(badgeCount);
    countEl.className = "notification-count" + (activeAlertCount > 0 ? " has-emergency" : badgeCount === 0 ? " empty" : "");

    listEl.innerHTML = "";
    if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "notification-item";
        const strong = document.createElement("strong");
        strong.textContent = "All Approaches Normal";
        const span = document.createElement("span");
        span.textContent = "No active emergencies or recent alerts.";
        empty.appendChild(strong);
        empty.appendChild(span);
        listEl.appendChild(empty);
        return;
    }

    items.forEach((entry) => {
        const card = document.createElement("div");
        card.className = "notification-item" + (entry.isAlert ? " is-alert" : "");
        const strong = document.createElement("strong");
        strong.textContent = entry.title;
        const span = document.createElement("span");
        span.textContent = entry.detail;
        card.appendChild(strong);
        card.appendChild(span);
        listEl.appendChild(card);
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
            headers: { "Content-Type": "application/json" },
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
            headers: { "Content-Type": "application/json" },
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

/* INTERACTIVE CANVAS CHARTS WITH HOVER TOOLTIPS */

let latestChartState = {
    counts: { North: 0, South: 0, East: 0, West: 0 },
    densities: { North: "LOW", South: "LOW", East: "LOW", West: "LOW" },
    durations: { North: 30, South: 30, East: 30, West: 30 },
    hoveredLaneIdx: -1
};

let trafficChartBarsMeta = [];

function setupHiDpiCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = Math.max(260, Math.round(rect.width || canvas.width || 520));
    const cssH = Math.max(180, Math.round(rect.height || canvas.height || 240));
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
        canvas.width = cssW * dpr;
        canvas.height = cssH * dpr;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, width: cssW, height: cssH };
}

function drawTrafficChart(counts, densities, durations) {
    latestChartState.counts = counts || latestChartState.counts;
    latestChartState.densities = densities || latestChartState.densities;
    if (durations) latestChartState.durations = durations;

    const canvas = document.getElementById("trafficChartCanvas");
    if (!canvas) return;
    const setup = setupHiDpiCanvas(canvas);
    if (!setup) return;

    const { ctx, width, height } = setup;
    ctx.clearRect(0, 0, width, height);

    const laneList = ["North", "South", "East", "West"];
    const values = laneList.map((l) => latestChartState.counts[l] || 0);
    const maxVal = Math.max(10, ...values);

    const padLeft = 40;
    const padRight = 18;
    const padTop = 26;
    const padBottom = 34;
    const chartW = width - padLeft - padRight;
    const chartH = height - padTop - padBottom;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94A3B8";
    ctx.font = "11px 'JetBrains Mono', monospace";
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
    trafficChartBarsMeta = [];

    laneList.forEach((lane, idx) => {
        const val = values[idx];
        const barH = Math.max(4, (val / maxVal) * chartH);
        const x = padLeft + idx * slotW + (slotW - barW) / 2;
        const y = padTop + chartH - barH;
        const density = latestChartState.densities[lane] || "LOW";
        const duration = latestChartState.durations[lane] || 30;
        const isHovered = latestChartState.hoveredLaneIdx === idx;

        let color = "#2196F3";
        if (density === "MEDIUM") color = "#F59E0B";
        if (density === "HIGH") color = "#EF4444";

        if (isHovered) {
            ctx.fillStyle = "rgba(0, 217, 255, 0.10)";
            ctx.fillRect(x - 6, padTop, barW + 12, chartH);
        }

        ctx.fillStyle = isHovered ? "#00D9FF" : color;
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(x, y, barW, barH, [6, 6, 0, 0]);
        } else {
            ctx.rect(x, y, barW, barH);
        }
        ctx.fill();

        ctx.fillStyle = "#F8FAFC";
        ctx.font = "700 12px 'JetBrains Mono', monospace";
        ctx.textAlign = "center";
        ctx.fillText(String(val), x + barW / 2, y - 8);

        ctx.fillStyle = isHovered ? "#00D9FF" : "#94A3B8";
        ctx.font = "600 12px 'DM Sans', sans-serif";
        ctx.fillText(lane, x + barW / 2, height - 10);

        trafficChartBarsMeta.push({
            lane,
            val,
            density,
            duration,
            x: x - 6,
            w: barW + 12,
            y: padTop,
            h: chartH
        });
    });
}

let signalTimingBarsMeta = [];
let hoveredTimingIdx = -1;

function drawSignalTimingChart(durations, activeLane) {
    const canvas = document.getElementById("signalTimingCanvas");
    if (!canvas) return;
    const setup = setupHiDpiCanvas(canvas);
    if (!setup) return;

    const { ctx, width, height } = setup;
    ctx.clearRect(0, 0, width, height);

    const laneList = ["North", "South", "East", "West"];
    const vals = laneList.map((l) => (durations && durations[l]) || 30);
    const maxSec = Math.max(60, ...vals);

    const padLeft = 40;
    const padRight = 18;
    const padTop = 26;
    const padBottom = 34;
    const chartW = width - padLeft - padRight;
    const chartH = height - padTop - padBottom;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94A3B8";
    ctx.font = "11px 'JetBrains Mono', monospace";
    ctx.textAlign = "right";

    for (let i = 0; i <= 4; i++) {
        const y = padTop + (chartH * i) / 4;
        const val = Math.round(maxSec * (1 - i / 4));
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillText(val + "s", padLeft - 8, y + 4);
    }

    const slotW = chartW / laneList.length;
    const barW = Math.min(54, slotW * 0.52);
    signalTimingBarsMeta = [];

    laneList.forEach((lane, idx) => {
        const sec = vals[idx];
        const barH = Math.max(6, (sec / maxSec) * chartH);
        const x = padLeft + idx * slotW + (slotW - barW) / 2;
        const y = padTop + chartH - barH;
        const isCurrent = activeLane === lane;
        const isHovered = hoveredTimingIdx === idx;

        ctx.fillStyle = isHovered ? "#00D9FF" : isCurrent ? "#22C55E" : "#2196F3";
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(x, y, barW, barH, [6, 6, 0, 0]);
        } else {
            ctx.rect(x, y, barW, barH);
        }
        ctx.fill();

        ctx.fillStyle = "#F8FAFC";
        ctx.font = "700 12px 'JetBrains Mono', monospace";
        ctx.textAlign = "center";
        ctx.fillText(sec + "s", x + barW / 2, y - 8);

        ctx.fillStyle = isHovered ? "#00D9FF" : "#94A3B8";
        ctx.font = "600 12px 'DM Sans', sans-serif";
        ctx.fillText(lane, x + barW / 2, height - 10);

        signalTimingBarsMeta.push({ lane, sec, isCurrent, x: x - 6, w: barW + 12 });
    });
}

let emergencyChartBarsMeta = [];
let hoveredEmergencyIdx = -1;
let cachedEmergencyEvents = [];

function drawEmergencyActivityChart(events) {
    if (Array.isArray(events)) {
        cachedEmergencyEvents = events;
    }
    const canvas = document.getElementById("emergencyActivityCanvas");
    if (!canvas) return;
    const setup = setupHiDpiCanvas(canvas);
    if (!setup) return;

    const { ctx, width, height } = setup;
    ctx.clearRect(0, 0, width, height);

    const lanes = ["North", "South", "East", "West"];
    const startedByLane = { North: 0, South: 0, East: 0, West: 0 };
    const clearedByLane = { North: 0, South: 0, East: 0, West: 0 };

    cachedEmergencyEvents.forEach((ev) => {
        if (lanes.includes(ev.ambulance_lane)) {
            if (ev.event === "EMERGENCY_STARTED") startedByLane[ev.ambulance_lane]++;
            if (ev.event === "EMERGENCY_STOPPED") clearedByLane[ev.ambulance_lane]++;
        }
    });

    const maxCount = Math.max(
        4,
        ...lanes.map((l) => Math.max(startedByLane[l], clearedByLane[l]))
    );

    const padLeft = 36;
    const padRight = 18;
    const padTop = 26;
    const padBottom = 34;
    const chartW = width - padLeft - padRight;
    const chartH = height - padTop - padBottom;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94A3B8";
    ctx.font = "11px 'JetBrains Mono', monospace";
    ctx.textAlign = "right";

    for (let i = 0; i <= 4; i++) {
        const y = padTop + (chartH * i) / 4;
        const val = Math.round(maxCount * (1 - i / 4));
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillText(String(val), padLeft - 8, y + 4);
    }

    const slotW = chartW / lanes.length;
    const pairW = Math.min(24, slotW * 0.25);
    emergencyChartBarsMeta = [];

    lanes.forEach((lane, idx) => {
        const sVal = startedByLane[lane];
        const cVal = clearedByLane[lane];
        const centerX = padLeft + idx * slotW + slotW / 2;
        const isHovered = hoveredEmergencyIdx === idx;

        if (isHovered) {
            ctx.fillStyle = "rgba(0, 217, 255, 0.08)";
            ctx.fillRect(centerX - pairW - 8, padTop, pairW * 2 + 16, chartH);
        }

        const sH = sVal > 0 ? Math.max(4, (sVal / maxCount) * chartH) : 2;
        const cH = cVal > 0 ? Math.max(4, (cVal / maxCount) * chartH) : 2;

        ctx.fillStyle = "#EF4444";
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(centerX - pairW - 2, padTop + chartH - sH, pairW, sH, [4, 4, 0, 0]);
        } else {
            ctx.rect(centerX - pairW - 2, padTop + chartH - sH, pairW, sH);
        }
        ctx.fill();

        ctx.fillStyle = "#22C55E";
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(centerX + 2, padTop + chartH - cH, pairW, cH, [4, 4, 0, 0]);
        } else {
            ctx.rect(centerX + 2, padTop + chartH - cH, pairW, cH);
        }
        ctx.fill();

        ctx.fillStyle = "#F8FAFC";
        ctx.font = "700 11px 'JetBrains Mono', monospace";
        ctx.textAlign = "center";
        if (sVal > 0) ctx.fillText(String(sVal), centerX - pairW / 2 - 2, padTop + chartH - sH - 6);
        if (cVal > 0) ctx.fillText(String(cVal), centerX + pairW / 2 + 2, padTop + chartH - cH - 6);

        ctx.fillStyle = isHovered ? "#00D9FF" : "#94A3B8";
        ctx.font = "600 12px 'DM Sans', sans-serif";
        ctx.fillText(lane, centerX, height - 10);

        emergencyChartBarsMeta.push({
            lane,
            started: sVal,
            cleared: cVal,
            x: centerX - pairW - 8,
            w: pairW * 2 + 16
        });
    });
}

function attachChartHoverHandlers() {
    const trafficCanvas = document.getElementById("trafficChartCanvas");
    const trafficTooltip = document.getElementById("chartTooltip");
    if (trafficCanvas && trafficTooltip) {
        trafficCanvas.addEventListener("mousemove", (e) => {
            const rect = trafficCanvas.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            const idx = trafficChartBarsMeta.findIndex((b) => mx >= b.x && mx <= b.x + b.w);
            if (idx !== latestChartState.hoveredLaneIdx) {
                latestChartState.hoveredLaneIdx = idx;
                drawTrafficChart();
            }
            if (idx >= 0) {
                const item = trafficChartBarsMeta[idx];
                trafficTooltip.textContent =
                    item.lane + ": " + item.val + " vehicles · " + item.density + " (" + item.duration + "s green)";
                trafficTooltip.style.left = Math.min(rect.width - 180, Math.max(8, mx + 10)) + "px";
                trafficTooltip.style.top = Math.max(8, my - 34) + "px";
                trafficTooltip.classList.add("visible");
            } else {
                trafficTooltip.classList.remove("visible");
            }
        });
        trafficCanvas.addEventListener("mouseleave", () => {
            latestChartState.hoveredLaneIdx = -1;
            trafficTooltip.classList.remove("visible");
            drawTrafficChart();
        });
    }

    const timingCanvas = document.getElementById("signalTimingCanvas");
    const timingTooltip = document.getElementById("timingChartTooltip");
    if (timingCanvas && timingTooltip) {
        timingCanvas.addEventListener("mousemove", (e) => {
            const rect = timingCanvas.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            const idx = signalTimingBarsMeta.findIndex((b) => mx >= b.x && mx <= b.x + b.w);
            if (idx !== hoveredTimingIdx) {
                hoveredTimingIdx = idx;
                drawSignalTimingChart(latestChartState.durations);
            }
            if (idx >= 0) {
                const item = signalTimingBarsMeta[idx];
                timingTooltip.textContent = item.lane + " Lane: " + item.sec + "s green allocation";
                timingTooltip.style.left = Math.min(rect.width - 180, Math.max(8, mx + 10)) + "px";
                timingTooltip.style.top = Math.max(8, my - 34) + "px";
                timingTooltip.classList.add("visible");
            } else {
                timingTooltip.classList.remove("visible");
            }
        });
        timingCanvas.addEventListener("mouseleave", () => {
            hoveredTimingIdx = -1;
            timingTooltip.classList.remove("visible");
            drawSignalTimingChart(latestChartState.durations);
        });
    }

    const emCanvas = document.getElementById("emergencyActivityCanvas");
    const emTooltip = document.getElementById("emergencyChartTooltip");
    if (emCanvas && emTooltip) {
        emCanvas.addEventListener("mousemove", (e) => {
            const rect = emCanvas.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            const idx = emergencyChartBarsMeta.findIndex((b) => mx >= b.x && mx <= b.x + b.w);
            if (idx !== hoveredEmergencyIdx) {
                hoveredEmergencyIdx = idx;
                drawEmergencyActivityChart();
            }
            if (idx >= 0) {
                const item = emergencyChartBarsMeta[idx];
                emTooltip.textContent = item.lane + ": " + item.started + " activations · " + item.cleared + " clearances";
                emTooltip.style.left = Math.min(rect.width - 190, Math.max(8, mx + 10)) + "px";
                emTooltip.style.top = Math.max(8, my - 34) + "px";
                emTooltip.classList.add("visible");
            } else {
                emTooltip.classList.remove("visible");
            }
        });
        emCanvas.addEventListener("mouseleave", () => {
            hoveredEmergencyIdx = -1;
            emTooltip.classList.remove("visible");
            drawEmergencyActivityChart();
        });
    }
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

    drawTrafficChart(counts, densities, durations);
    drawSignalTimingChart(durations, data.current_lane);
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

function updateVisualIntersectionMap(data) {
    const laneSignals = data.lane_signals || {};
    const queue = Array.isArray(data.emergency_queue) ? data.emergency_queue : [];
    const activeLanes = new Set(queue.map((q) => q.lane).filter(Boolean));
    if (data.detected_ambulance_lane) {
        activeLanes.add(data.detected_ambulance_lane);
    }

    const isTransitioning = Boolean(data.signal_transition_active);
    const transFrom = data.transition_from_lane;
    const isClearanceWarning = Boolean(data.clearance_active) && !isTransitioning;

    setText(
        "junctionActiveLabel",
        isTransitioning
            ? "ALL RED"
            : data.safe_hold_active
            ? "SAFE HOLD"
            : data.current_lane || "North"
    );

    ["North", "South", "East", "West"].forEach((capLane) => {
        const lower = capLane.toLowerCase();
        const backendSig = laneSignals[capLane] || "RED";

        let visualState = "RED";
        if (isTransitioning && transFrom === capLane) {
            visualState = "YELLOW";
        } else if (isTransitioning) {
            visualState = "RED";
        } else if (backendSig === "GREEN") {
            visualState = isClearanceWarning ? "GREEN" : "GREEN";
        }

        const card = document.getElementById(lower + "MapCard");
        const head = document.getElementById(lower + "MapSignal");
        const label = document.getElementById(lower + "MapStatus");
        const ambBadge = document.getElementById(lower + "AmbBadge");
        const hasAmb = Boolean(data.emergency_active && activeLanes.has(capLane));

        if (head) head.setAttribute("data-state", visualState);
        if (label) {
            label.textContent =
                visualState === "YELLOW"
                    ? "YELLOW CLEAR"
                    : visualState === "GREEN"
                    ? "GREEN (" + (data.remaining_time ?? 0) + "s)"
                    : "RED";
        }
        if (card) {
            card.className =
                "map-signal-card" +
                (visualState === "GREEN" ? " is-green" : visualState === "YELLOW" ? " is-amber" : "") +
                (hasAmb ? " is-ambulance" : "");
        }
        if (ambBadge) {
            ambBadge.className = "map-amb-badge" + (hasAmb ? " active" : "");
        }
    });
}

async function refreshOverviewHealth() {
    const healthEl = document.getElementById("overviewSystemHealth");
    const subEl = document.getElementById("overviewHealthSub");
    if (!healthEl) return;

    try {
        const res = await fetch("/api/health", { credentials: "same-origin", cache: "no-store" });
        if (handleUnauthorized(res)) return;
        if (!res.ok) throw new Error("HTTP " + res.status);
        const h = await res.json();
        const comps = [h.server, h.database, h.yolo, h.siren].filter(Boolean);
        const failed = comps.filter((c) => c.level === "failed").length;
        const warnings = comps.filter((c) => c.level === "warning").length;

        if (failed > 0) {
            healthEl.textContent = "Critical";
            healthEl.className = "value red";
            if (subEl) subEl.textContent = failed + " core service error(s)";
        } else if (warnings > 0) {
            healthEl.textContent = "Degraded";
            healthEl.className = "value yellow";
            if (subEl) subEl.textContent = warnings + " service warning(s)";
        } else {
            healthEl.textContent = "Healthy";
            healthEl.className = "value green";
            if (subEl) subEl.textContent = "Backend, DB & AI engines online";
        }
    } catch {
        healthEl.textContent = "Offline";
        healthEl.className = "value red";
        if (subEl) subEl.textContent = "Health endpoint unreachable";
    }
}

async function updateDashboard() {
    try {
        const response = await fetch("/api/status", { credentials: "same-origin" });
        if (handleUnauthorized(response)) return;
        if (!response.ok) {
            throw new Error("Status request failed with HTTP " + response.status);
        }
        const data = await response.json();
        cachedNotificationsStatus = data;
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
        setText("overviewActiveEmergencies", String(activeCount));

        const primaryQueueItem = queue.find((q) => q.state === "ACTIVE_PRIORITY") || queue[0];
        setText(
            "ecDetectionSource",
            primaryQueueItem
                ? formatEmergencySource(primaryQueueItem.source)
                : data.emergency_active
                ? formatVerificationStatus(data.emergency_verification_status, data.clearance_remaining_sec, data)
                : "Monitoring (Vision + Audio)"
        );
        setText(
            "ecActivationTime",
            primaryQueueItem && primaryQueueItem.detectedAtIso
                ? formatIsoTimestamp(primaryQueueItem.detectedAtIso)
                : data.emergency_active
                ? "Active Override"
                : "Standby"
        );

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
        const resolvedLanes = queue.map((q) => q.lane).filter(Boolean);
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
                        "SAFE SIGNAL TRANSITION (ALL RED): " +
                        (data.transition_from_lane || "Previous") +
                        " → " +
                        (data.transition_to_lane || "Next") +
                        " (" +
                        (data.transition_remaining_sec ?? 0) +
                        "s)";
                } else if (data.safe_hold_active) {
                    emergencyAlert.textContent =
                        data.safety_alert ||
                        "SAFE HOLD (ALL RED) — SELECT APPROACHING PRIORITY LANE BELOW";
                } else if (data.clearance_active) {
                    emergencyAlert.textContent =
                        "EMERGENCY CLEARANCE COUNTDOWN: " +
                        (data.clearance_remaining_sec ?? 0) +
                        "s — HOLDING " +
                        data.current_lane +
                        " GREEN" +
                        queueSuffix;
                } else if (data.emergency_verification_status === "VISION_ONLY_ACTIVE") {
                    emergencyAlert.textContent =
                        "AMBULANCE DETECTED (VISION) — PRIORITY LANE: " +
                        data.current_lane +
                        " (GREEN)" +
                        queueSuffix;
                } else if (data.emergency_verification_status === "SIREN_ONLY_LOCALIZED") {
                    emergencyAlert.textContent =
                        "SIREN LOCALIZED (AUDIO) — PRIORITY LANE: " +
                        data.current_lane +
                        " (GREEN)" +
                        queueSuffix;
                } else {
                    emergencyAlert.textContent =
                        "EMERGENCY ACTIVE! PRIORITY LANE: " +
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
                    "Normal Traffic Restored — Resumed adaptive cycling on " +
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
                if (data.signal_transition_active && data.transition_from_lane === capitalLane) {
                    light.className = "light amber";
                    status.textContent = "YELLOW";
                } else if (signal === "GREEN") {
                    light.className = "light active";
                    status.textContent = "GREEN";
                } else {
                    light.className = "light";
                    status.textContent = "RED";
                }
            }
        });

        updateVisualIntersectionMap(data);
        renderEmergencyQueue(data);
        updateAnalyticsView(data);
        renderNotificationFeed();

        if (lastKnownEmergencyActive !== null && lastKnownEmergencyActive !== data.emergency_active) {
            loadEmergencyHistory();
        }
        lastKnownEmergencyActive = Boolean(data.emergency_active);
    } catch (error) {
        setText("system", "Offline");
        console.error("Dashboard error:", error);
    }
}

/* EMERGENCY HISTORY ENRICHMENT, FILTERING & DETAIL MODAL */

let enrichedHistoryRecords = [];

function buildEnrichedHistoryRecords(events) {
    // events comes newest-first from backend; compute paired durations chronologically
    const chronological = [...events].reverse();
    const openStarts = new Map();
    const durationsByChronoIdx = new Array(chronological.length).fill(null);

    chronological.forEach((ev, idx) => {
        const ms = parseEventTimestamp(ev.date_time);
        if (ev.event === "EMERGENCY_STARTED") {
            openStarts.set(ev.ambulance_lane || "DEFAULT", ms);
        } else if (ev.event === "EMERGENCY_STOPPED") {
            const key = ev.ambulance_lane || "DEFAULT";
            const startMs = openStarts.has(key) ? openStarts.get(key) : null;
            if (startMs !== null && ms !== null && ms >= startMs) {
                durationsByChronoIdx[idx] = Math.round((ms - startMs) / 1000);
                openStarts.delete(key);
            }
        }
    });

    const total = events.length;
    return events.map((ev, reverseIdx) => {
        const chronoIdx = total - 1 - reverseIdx;
        const seqNum = chronoIdx + 1;
        const eventId = "EVT-" + String(seqNum).padStart(4, "0");
        const isStart = ev.event === "EMERGENCY_STARTED";
        const pairedDurationSec = durationsByChronoIdx[chronoIdx];

        return {
            eventId,
            rawEvent: ev.event,
            statusLabel: isStart ? "Activated" : "Cleared / Restored",
            isActivation: isStart,
            dateTime: ev.date_time || "—",
            dateIso: (ev.date_time || "").slice(0, 10),
            lane: ev.ambulance_lane || "Pending",
            previousLane: ev.previous_signal_lane || "—",
            triggerSourceRaw: ev.trigger_source || "MANUAL_OVERRIDE",
            triggerSourceLabel: formatEmergencySource(ev.trigger_source || "MANUAL_OVERRIDE"),
            signalPriorityDetails: isStart
                ? (ev.ambulance_lane || "Selected") + " GREEN · Prev: " + (ev.previous_signal_lane || "—")
                : "Restored normal phase · " + (ev.ambulance_lane || "Lane") + " cleared",
            durationSec: pairedDurationSec,
            durationLabel: isStart
                ? "Priority Start"
                : pairedDurationSec !== null
                ? formatDurationSeconds(pairedDurationSec)
                : "Completed"
        };
    });
}

function openEventDetailModal(record) {
    const modal = document.getElementById("eventDetailModal");
    if (!modal || !record) return;

    setText("modalEventId", record.eventId);
    setText("modalDateTime", record.dateTime);
    setText("modalSource", record.triggerSourceLabel);
    setText("modalDirection", record.lane + " Lane");
    setText("modalStatus", record.statusLabel);
    setText("modalPrevLane", record.previousLane + " Lane");
    setText("modalPriorityDetails", record.signalPriorityDetails);
    setText("modalDuration", record.durationLabel);

    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
}

function closeEventDetailModal() {
    const modal = document.getElementById("eventDetailModal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
}

function renderFilteredHistoryTable() {
    const table = document.getElementById("historyTable");
    if (!table) return;

    const searchVal = (document.getElementById("historySearch")?.value || "").trim().toLowerCase();
    const dateFrom = document.getElementById("historyDateFrom")?.value || "";
    const dateTo = document.getElementById("historyDateTo")?.value || "";
    const laneFilter = document.getElementById("historyLaneFilter")?.value || "";
    const sourceFilter = document.getElementById("historySourceFilter")?.value || "";

    const filtered = enrichedHistoryRecords.filter((rec) => {
        if (laneFilter && rec.lane !== laneFilter) return false;
        if (sourceFilter && rec.triggerSourceRaw !== sourceFilter) return false;
        if (dateFrom && rec.dateIso && rec.dateIso < dateFrom) return false;
        if (dateTo && rec.dateIso && rec.dateIso > dateTo) return false;
        if (searchVal) {
            const haystack = (
                rec.eventId + " " +
                rec.dateTime + " " +
                rec.triggerSourceLabel + " " +
                rec.lane + " " +
                rec.statusLabel + " " +
                rec.signalPriorityDetails
            ).toLowerCase();
            if (!haystack.includes(searchVal)) return false;
        }
        return true;
    });

    setText("historyFilteredCount", filtered.length + " OF " + enrichedHistoryRecords.length + " RECORDS");

    table.innerHTML = "";
    if (filtered.length === 0) {
        const emptyRow = document.createElement("tr");
        const emptyCell = document.createElement("td");
        emptyCell.colSpan = 8;
        emptyCell.textContent = enrichedHistoryRecords.length === 0
            ? "No emergency records found."
            : "No records match the current search or filter criteria.";
        emptyRow.appendChild(emptyCell);
        table.appendChild(emptyRow);
        return;
    }

    filtered.forEach((rec) => {
        const row = document.createElement("tr");

        const idCell = document.createElement("td");
        idCell.textContent = rec.eventId;
        row.appendChild(idCell);

        const dtCell = document.createElement("td");
        dtCell.textContent = rec.dateTime;
        row.appendChild(dtCell);

        const srcCell = document.createElement("td");
        const srcBadge = document.createElement("span");
        srcBadge.className = "table-badge source";
        srcBadge.textContent = rec.triggerSourceLabel;
        srcCell.appendChild(srcBadge);
        row.appendChild(srcCell);

        const dirCell = document.createElement("td");
        dirCell.textContent = rec.lane;
        row.appendChild(dirCell);

        const statusCell = document.createElement("td");
        const stBadge = document.createElement("span");
        stBadge.className = "table-badge " + (rec.isActivation ? "active" : "cleared");
        stBadge.textContent = rec.statusLabel;
        statusCell.appendChild(stBadge);
        row.appendChild(statusCell);

        const detailsCell = document.createElement("td");
        detailsCell.textContent = rec.signalPriorityDetails;
        row.appendChild(detailsCell);

        const durCell = document.createElement("td");
        durCell.textContent = rec.durationLabel;
        row.appendChild(durCell);

        const actionCell = document.createElement("td");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "table-detail-btn";
        btn.textContent = "View Details";
        btn.addEventListener("click", () => openEventDetailModal(rec));
        actionCell.appendChild(btn);
        row.appendChild(actionCell);

        table.appendChild(row);
    });
}

function renderOverviewRecentEvents(records) {
    const tbody = document.getElementById("overviewRecentEventsTable");
    if (!tbody) return;

    tbody.innerHTML = "";
    const recent = records.slice(0, 5);
    if (recent.length === 0) {
        const row = document.createElement("tr");
        const cell = document.createElement("td");
        cell.colSpan = 5;
        cell.textContent = "No emergency events logged yet.";
        row.appendChild(cell);
        tbody.appendChild(row);
        return;
    }

    recent.forEach((rec) => {
        const row = document.createElement("tr");

        const idCell = document.createElement("td");
        idCell.textContent = rec.eventId;
        row.appendChild(idCell);

        const timeCell = document.createElement("td");
        timeCell.textContent = rec.dateTime;
        row.appendChild(timeCell);

        const dirCell = document.createElement("td");
        dirCell.textContent = rec.lane + " Lane";
        row.appendChild(dirCell);

        const srcCell = document.createElement("td");
        srcCell.textContent = rec.triggerSourceLabel;
        row.appendChild(srcCell);

        const stCell = document.createElement("td");
        const badge = document.createElement("span");
        badge.className = "table-badge " + (rec.isActivation ? "active" : "cleared");
        badge.textContent = rec.statusLabel;
        stCell.appendChild(badge);
        row.appendChild(stCell);

        tbody.appendChild(row);
    });
}

function updateAnalyticsEmergencyStats(records, events) {
    const totalActivations = events.filter((e) => e.event === "EMERGENCY_STARTED").length;
    setText("analyticsTotalEmergencies", String(totalActivations));

    const durations = records
        .map((r) => r.durationSec)
        .filter((d) => typeof d === "number" && Number.isFinite(d));
    if (durations.length > 0) {
        const avg = durations.reduce((a, b) => a + b, 0) / durations.length;
        setText("analyticsAvgClearance", formatDurationSeconds(avg));
    } else {
        setText("analyticsAvgClearance", "—");
    }

    drawEmergencyActivityChart(events);
}

function initHistoryFiltersAndModal() {
    ["historySearch", "historyDateFrom", "historyDateTo", "historyLaneFilter", "historySourceFilter"].forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener("input", renderFilteredHistoryTable);
        el.addEventListener("change", renderFilteredHistoryTable);
    });

    const clearBtn = document.getElementById("btnClearHistoryFilters");
    if (clearBtn) {
        clearBtn.addEventListener("click", () => {
            ["historySearch", "historyDateFrom", "historyDateTo", "historyLaneFilter", "historySourceFilter"].forEach((id) => {
                const el = document.getElementById(id);
                if (el) el.value = "";
            });
            renderFilteredHistoryTable();
        });
    }

    const modal = document.getElementById("eventDetailModal");
    const closeBtn = document.getElementById("closeEventModalBtn");
    if (closeBtn) closeBtn.addEventListener("click", closeEventDetailModal);
    if (modal) {
        modal.addEventListener("click", (e) => {
            if (e.target === modal) closeEventDetailModal();
        });
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape") closeEventDetailModal();
        });
    }
}

async function loadEmergencyHistory() {
    try {
        const response = await fetch("/api/emergency/history", {
            credentials: "same-origin"
        });
        if (handleUnauthorized(response)) return;
        if (!response.ok) return;
        const data = await response.json();
        const events = Array.isArray(data.events) ? data.events : [];

        cachedNotificationsEvents = events;
        enrichedHistoryRecords = buildEnrichedHistoryRecords(events);

        setText("overviewEventCount", String(events.length));
        renderFilteredHistoryTable();
        renderOverviewRecentEvents(enrichedHistoryRecords);
        updateAnalyticsEmergencyStats(enrichedHistoryRecords, events);
        renderNotificationFeed();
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
initNotificationDropdown();
initHistoryFiltersAndModal();
attachChartHoverHandlers();
syncIntersectionHashNav();
loadOperatorProfile();
refreshOverviewHealth();

if (document.body?.dataset?.page !== "profile") {
    initTrafficCountForm();
    updateDashboard();
    loadEmergencyHistory();
    setInterval(updateDashboard, 1000);
    if (document.getElementById("overviewSystemHealth")) {
        setInterval(refreshOverviewHealth, 5000);
    }
} else {
    loadEmergencyHistory();
}

window.addEventListener("resize", () => {
    drawTrafficChart();
    drawSignalTimingChart(latestChartState.durations);
    drawEmergencyActivityChart();
});
