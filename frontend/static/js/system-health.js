(function () {
    const AUTO_CHECK_INTERVAL_MS = 5000;
    const REQUEST_TIMEOUT_MS = 3500;

    let refreshTimer = null;
    let checkInProgress = false;
    let lastSuccessfulCheckText = "Never";

    function setElText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function getInitials(name) {
        if (!name || typeof name !== "string") return "OP";
        const parts = name.trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0) return "OP";
        if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
        return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }

    function handleUnauthorized(res) {
        if (res.status === 401) {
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
                cache: "no-store",
            });
            if (handleUnauthorized(res)) return false;
            if (!res.ok) return false;
            const operator = await res.json();
            setElText("operatorChip", operator.name + " (" + operator.badgeId + ")");
            setElText("operatorAvatar", getInitials(operator.name));
            setElText("dropdownOperatorName", operator.name);
            setElText("dropdownOperatorEmail", operator.email);
            return true;
        } catch {
            return false;
        }
    }

    window.logoutOperator = async function logoutOperator() {
        try {
            await fetch("/api/auth/logout", {
                method: "POST",
                credentials: "same-origin",
                cache: "no-store",
            });
        } finally {
            window.location.replace("/login");
        }
    };

    window.addEventListener("pageshow", async (event) => {
        if (event.persisted) {
            document.body.style.visibility = "hidden";
            const ok = await loadOperatorProfile();
            if (ok) {
                document.body.style.visibility = "";
            }
        }
    });

    function formatDisplayTime(isoOrDate) {
        const d = isoOrDate ? new Date(isoOrDate) : new Date();
        if (Number.isNaN(d.getTime())) return "Just now";
        return d.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });
    }

    async function queryBrowserPermission(name) {
        if (!navigator.permissions || !navigator.permissions.query) {
            return "unknown";
        }
        try {
            const status = await navigator.permissions.query({ name: name });
            return status.state;
        } catch {
            return "unknown";
        }
    }

    async function probeMediaDevice(kind, triggerLiveProbe, backendTelemetry) {
        const nowIso = new Date().toISOString();
        const isCamera = kind === "camera";
        const deviceKind = isCamera ? "videoinput" : "audioinput";
        const displayName = isCamera ? "Camera" : "Microphone";
        const permissionName = isCamera ? "camera" : "microphone";

        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
            return {
                id: isCamera ? "camera" : "microphone",
                name: displayName,
                status: "Not Available",
                level: "warning",
                lastChecked: nowIso,
                error: "Browser MediaDevices API is unavailable in this context (requires HTTPS or localhost).",
            };
        }

        let matchingDevices = [];
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            matchingDevices = devices.filter((d) => d.kind === deviceKind);
        } catch (err) {
            return {
                id: isCamera ? "camera" : "microphone",
                name: displayName,
                status: "Disconnected",
                level: "failed",
                lastChecked: nowIso,
                error: err && err.message ? err.message : "Unable to enumerate media devices.",
            };
        }

        if (matchingDevices.length === 0) {
            return {
                id: isCamera ? "camera" : "microphone",
                name: displayName,
                status: "Not Available",
                level: "warning",
                lastChecked: nowIso,
                error: isCamera
                    ? "No camera device found on this system."
                    : "No microphone device found on this system.",
            };
        }

        const permState = await queryBrowserPermission(permissionName);
        if (permState === "denied") {
            return {
                id: isCamera ? "camera" : "microphone",
                name: displayName,
                status: "Disconnected",
                level: "failed",
                lastChecked: nowIso,
                error: isCamera
                    ? "Camera permission denied. Allow webcam access in browser settings."
                    : "Microphone permission denied. Allow microphone access in browser settings.",
            };
        }

        // If device was just reported live by active capture or permission is granted or manual probe requested,
        // verify with an actual getUserMedia hardware check.
        const backendSaysConnected = isCamera
            ? Boolean(backendTelemetry && backendTelemetry.camera_connected)
            : Boolean(backendTelemetry && backendTelemetry.microphone_connected);

        if (permState === "granted" || triggerLiveProbe || backendSaysConnected) {
            if (!navigator.mediaDevices.getUserMedia) {
                return {
                    id: isCamera ? "camera" : "microphone",
                    name: displayName,
                    status: "Not Available",
                    level: "warning",
                    lastChecked: nowIso,
                    error: "getUserMedia is not supported in this browser.",
                };
            }

            let stream = null;
            try {
                stream = await navigator.mediaDevices.getUserMedia(
                    isCamera ? { video: true, audio: false } : { audio: true, video: false }
                );
                const tracks = isCamera ? stream.getVideoTracks() : stream.getAudioTracks();
                const liveTrack = tracks.find((t) => t.readyState === "live") || tracks[0];
                if (!liveTrack) {
                    return {
                        id: isCamera ? "camera" : "microphone",
                        name: displayName,
                        status: "Disconnected",
                        level: "failed",
                        lastChecked: nowIso,
                        error: displayName + " stream opened without an active hardware track.",
                    };
                }
                const label = liveTrack.label ? liveTrack.label : displayName + " Hardware";
                return {
                    id: isCamera ? "camera" : "microphone",
                    name: displayName,
                    status: "Connected",
                    level: "healthy",
                    lastChecked: nowIso,
                    error: null,
                    details: label + " (" + matchingDevices.length + " detected)",
                };
            } catch (err) {
                const name = err && err.name ? err.name : "";
                if (name === "NotAllowedError" || name === "PermissionDeniedError") {
                    return {
                        id: isCamera ? "camera" : "microphone",
                        name: displayName,
                        status: "Disconnected",
                        level: "failed",
                        lastChecked: nowIso,
                        error: isCamera
                            ? "Camera permission denied by user or browser policy."
                            : "Microphone permission denied by user or browser policy.",
                    };
                }
                if (name === "NotFoundError" || name === "DevicesNotFoundError") {
                    return {
                        id: isCamera ? "camera" : "microphone",
                        name: displayName,
                        status: "Not Available",
                        level: "warning",
                        lastChecked: nowIso,
                        error: isCamera
                            ? "Camera hardware unavailable or disconnected."
                            : "Microphone hardware unavailable or disconnected.",
                    };
                }
                if (name === "NotReadableError" || name === "TrackStartError") {
                    return {
                        id: isCamera ? "camera" : "microphone",
                        name: displayName,
                        status: "Disconnected",
                        level: "warning",
                        lastChecked: nowIso,
                        error: displayName + " is busy or locked by another application.",
                    };
                }
                return {
                    id: isCamera ? "camera" : "microphone",
                    name: displayName,
                    status: "Disconnected",
                    level: "failed",
                    lastChecked: nowIso,
                    error:
                        err && err.message
                            ? err.message
                            : displayName + " accessibility check failed.",
                };
            } finally {
                if (stream) {
                    stream.getTracks().forEach((t) => t.stop());
                }
            }
        }

        // Permission not granted yet on background poll -> never falsely show Connected/Green
        return {
            id: isCamera ? "camera" : "microphone",
            name: displayName,
            status: "Not Connected",
            level: "warning",
            lastChecked: nowIso,
            error:
                displayName +
                " permission has not been verified yet. Click Refresh Status to verify device access.",
        };
    }

    async function fetchBackendHealth() {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const res = await fetch("/api/health", {
                credentials: "same-origin",
                cache: "no-store",
                signal: controller.signal,
            });
            clearTimeout(timeoutId);
            if (handleUnauthorized(res)) {
                return { unauthorized: true };
            }
            if (!res.ok) {
                throw new Error("Health endpoint returned HTTP " + res.status);
            }
            const data = await res.json();
            return { ok: true, data };
        } catch (err) {
            clearTimeout(timeoutId);
            const reason =
                err && err.name === "AbortError"
                    ? "Backend health check timed out after " + REQUEST_TIMEOUT_MS / 1000 + "s."
                    : err && err.message
                    ? "Backend server unreachable (" + err.message + ")."
                    : "Backend server is offline or stopped responding.";
            return { ok: false, error: reason };
        }
    }

    function renderSummary(components, backendOk) {
        const total = components.length;
        const healthy = components.filter((c) => c.level === "healthy").length;
        const warnings = components.filter((c) => c.level === "warning").length;
        const failed = components.filter((c) => c.level === "failed").length;

        setElText("summaryTotal", String(total));
        setElText("summaryHealthy", String(healthy));
        setElText("summaryWarnings", String(warnings));
        setElText("summaryFailed", String(failed));

        const overallEl = document.getElementById("summaryOverall");
        if (overallEl) {
            if (failed > 0) {
                overallEl.textContent = "Critical";
                overallEl.className = "value red";
            } else if (warnings > 0) {
                overallEl.textContent = "Warning";
                overallEl.className = "value yellow";
            } else {
                overallEl.textContent = "Healthy";
                overallEl.className = "value green";
            }
        }

        const banner = document.getElementById("healthAlertBanner");
        if (banner) {
            if (!backendOk) {
                banner.className = "status-banner error";
                banner.textContent =
                    "Backend server stopped responding. Server-dependent diagnostics are marked failed/unavailable until connection resumes.";
            } else if (failed > 0) {
                banner.className = "status-banner error";
                banner.textContent =
                    failed +
                    " critical component check(s) failed. Inspect the affected cards below.";
            } else if (warnings > 0) {
                banner.className = "status-banner info";
                banner.textContent =
                    warnings +
                    " component(s) reported warnings or unverified hardware availability.";
            } else {
                banner.className = "status-banner";
                banner.textContent = "";
            }
        }

        setElText("lastSuccessfulCheck", lastSuccessfulCheckText);

        // Update topbar and sidebar indicators accurately
        const badge = document.getElementById("topbarServerBadge");
        const dot = document.getElementById("topbarServerDot");
        const text = document.getElementById("topbarServerText");
        if (badge && dot && text) {
            if (backendOk) {
                badge.className = "connection-status";
                dot.className = "status-dot";
                text.textContent = "BACKEND ONLINE";
            } else {
                badge.className = "connection-status offline-badge";
                dot.className = "status-dot failed";
                text.textContent = "BACKEND OFFLINE";
            }
        }

        const sidebarDot = document.getElementById("sidebarHealthDot");
        if (sidebarDot) {
            sidebarDot.className =
                failed > 0
                    ? "status-dot failed"
                    : warnings > 0
                    ? "status-dot warning"
                    : "status-dot";
        }
        setElText("sidebarHealthTitle", backendOk ? "System Online" : "Server Offline");
        setElText(
            "sidebarHealthSub",
            healthy + "/" + total + " healthy · " + failed + " failed"
        );
    }

    function createComponentCard(comp) {
        const card = document.createElement("article");
        card.className = "health-card level-" + comp.level;

        const header = document.createElement("div");
        header.className = "health-card-header";

        const titleWrap = document.createElement("div");
        titleWrap.className = "health-title-wrap";

        const dot = document.createElement("span");
        dot.className = "health-indicator " + comp.level;

        const nameEl = document.createElement("h3");
        nameEl.textContent = comp.name;

        titleWrap.appendChild(dot);
        titleWrap.appendChild(nameEl);

        const pill = document.createElement("span");
        pill.className = "health-status-badge " + comp.level;
        pill.textContent = comp.status;

        header.appendChild(titleWrap);
        header.appendChild(pill);
        card.appendChild(header);

        const meta = document.createElement("div");
        meta.className = "health-card-meta";

        const checkedRow = document.createElement("div");
        checkedRow.className = "health-meta-row";
        const checkedLabel = document.createElement("span");
        checkedLabel.textContent = "Last Checked";
        const checkedVal = document.createElement("strong");
        checkedVal.textContent = formatDisplayTime(comp.lastChecked);
        checkedRow.appendChild(checkedLabel);
        checkedRow.appendChild(checkedVal);
        meta.appendChild(checkedRow);

        if (typeof comp.ready === "boolean") {
            const readyRow = document.createElement("div");
            readyRow.className = "health-meta-row";
            const readyLabel = document.createElement("span");
            readyLabel.textContent = "AI Engine Ready";
            const readyVal = document.createElement("strong");
            readyVal.textContent = comp.ready ? "Ready" : "Not Ready";
            readyVal.className = comp.ready ? "ready-yes" : "ready-no";
            readyRow.appendChild(readyLabel);
            readyRow.appendChild(readyVal);
            meta.appendChild(readyRow);
        }

        if (comp.details) {
            const detailRow = document.createElement("div");
            detailRow.className = "health-meta-row";
            const detailLabel = document.createElement("span");
            detailLabel.textContent = "Diagnostic";
            const detailVal = document.createElement("strong");
            detailVal.textContent = comp.details;
            detailRow.appendChild(detailLabel);
            detailRow.appendChild(detailVal);
            meta.appendChild(detailRow);
        }

        card.appendChild(meta);

        const errBox = document.createElement("div");
        errBox.className = comp.error ? "health-error-box has-error" : "health-error-box";
        errBox.textContent = comp.error ? comp.error : "No errors detected.";
        card.appendChild(errBox);

        return card;
    }

    function renderCards(components) {
        const grid = document.getElementById("healthCardsGrid");
        if (!grid) return;
        grid.innerHTML = "";
        components.forEach((comp) => {
            grid.appendChild(createComponentCard(comp));
        });
    }

    async function refreshSystemHealth(options = {}) {
        if (checkInProgress) return;
        checkInProgress = true;
        const triggerLiveProbe = Boolean(options.triggerLiveProbe);
        const btn = document.getElementById("btnRefreshHealth");
        if (btn) btn.disabled = true;

        try {
            const nowIso = new Date().toISOString();
            const backendResult = await fetchBackendHealth();
            if (backendResult.unauthorized) return;

            const telemetry = backendResult.ok ? backendResult.data.sensor_telemetry : null;
            const [cameraHealth, micHealth] = await Promise.all([
                probeMediaDevice("camera", triggerLiveProbe, telemetry),
                probeMediaDevice("microphone", triggerLiveProbe, telemetry),
            ]);

            let backendComp;
            let dbComp;
            let yoloComp;
            let sirenComp;

            if (backendResult.ok && backendResult.data) {
                lastSuccessfulCheckText = formatDisplayTime(backendResult.data.checked_at || nowIso);
                backendComp = backendResult.data.server;
                dbComp = backendResult.data.database;
                yoloComp = backendResult.data.yolo;
                sirenComp = backendResult.data.siren;
            } else {
                backendComp = {
                    id: "backend",
                    name: "Backend Server",
                    status: "Offline",
                    level: "failed",
                    lastChecked: nowIso,
                    error: backendResult.error || "Backend server stopped responding.",
                };
                dbComp = {
                    id: "database",
                    name: "Database",
                    status: "Disconnected",
                    level: "failed",
                    lastChecked: nowIso,
                    error: "Cannot verify database connection while backend server is offline.",
                };
                yoloComp = {
                    id: "yolo",
                    name: "YOLO Ambulance Detection",
                    status: "Error",
                    level: "failed",
                    ready: false,
                    lastChecked: nowIso,
                    error: "Backend inference API unreachable; YOLO detection service offline.",
                };
                sirenComp = {
                    id: "siren",
                    name: "Siren Detection",
                    status: "Error",
                    level: "failed",
                    ready: false,
                    lastChecked: nowIso,
                    error: "Backend audio service unreachable; siren detection service offline.",
                };
            }

            const components = [
                cameraHealth,
                micHealth,
                yoloComp,
                sirenComp,
                backendComp,
                dbComp,
            ];

            renderSummary(components, Boolean(backendResult.ok));
            renderCards(components);
        } finally {
            checkInProgress = false;
            if (btn) btn.disabled = false;
        }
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
            if (profileDropdown) profileDropdown.classList.remove("open");
            if (profileMenu) profileMenu.classList.remove("open");
            setOpen(!dropdown.classList.contains("open"));
        });

        document.addEventListener("click", (e) => {
            if (!menu.contains(e.target)) setOpen(false);
        });

        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape") setOpen(false);
        });
    }

    async function refreshNotifications() {
        const listEl = document.getElementById("notificationList");
        const countEl = document.getElementById("notificationCount");
        if (!listEl || !countEl) return;

        try {
            const [statusRes, histRes] = await Promise.all([
                fetch("/api/status", { credentials: "same-origin", cache: "no-store" }),
                fetch("/api/emergency/history", { credentials: "same-origin", cache: "no-store" }),
            ]);
            const status = statusRes.ok ? await statusRes.json() : null;
            const hist = histRes.ok ? await histRes.json() : { events: [] };
            const events = Array.isArray(hist.events) ? hist.events : [];

            const items = [];
            if (status && status.safety_alert) {
                items.push({ title: "Intersection Safety Hold", detail: status.safety_alert, isAlert: true });
            }
            if (status && status.emergency_active) {
                items.push({
                    title: "Emergency Priority Active — " + (status.current_lane || "Pending Lane"),
                    detail: "Adaptive cycle paused",
                    isAlert: true,
                });
            }
            events.slice(0, 3).forEach((ev) => {
                items.push({
                    title: (ev.event === "EMERGENCY_STARTED" ? "Emergency Activated" : "Signal Restored") + " · " + ev.ambulance_lane + " Lane",
                    detail: ev.date_time || "—",
                    isAlert: ev.event === "EMERGENCY_STARTED",
                });
            });

            const activeAlert = status && (status.emergency_active || status.safety_alert);
            countEl.textContent = String(activeAlert ? 1 : Math.min(3, events.length));
            countEl.className = "notification-count" + (activeAlert ? " has-emergency" : items.length === 0 ? " empty" : "");

            listEl.innerHTML = "";
            if (items.length === 0) {
                const empty = document.createElement("div");
                empty.className = "notification-item";
                const s = document.createElement("strong");
                s.textContent = "All Approaches Normal";
                const p = document.createElement("span");
                p.textContent = "No active emergencies or recent alerts.";
                empty.appendChild(s);
                empty.appendChild(p);
                listEl.appendChild(empty);
                return;
            }
            items.forEach((entry) => {
                const card = document.createElement("div");
                card.className = "notification-item" + (entry.isAlert ? " is-alert" : "");
                const s = document.createElement("strong");
                s.textContent = entry.title;
                const p = document.createElement("span");
                p.textContent = entry.detail;
                card.appendChild(s);
                card.appendChild(p);
                listEl.appendChild(card);
            });
        } catch {
            // Ignore transient notification fetch failures during offline checks
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        initProfileDropdown();
        initNotificationDropdown();
        loadOperatorProfile();
        refreshSystemHealth({ triggerLiveProbe: true });
        refreshNotifications();
        document
            .getElementById("btnRefreshHealth")
            ?.addEventListener("click", () => {
                refreshSystemHealth({ triggerLiveProbe: true });
                refreshNotifications();
            });
        refreshTimer = setInterval(() => {
            refreshSystemHealth({ triggerLiveProbe: false });
            refreshNotifications();
        }, AUTO_CHECK_INTERVAL_MS);
    });
})();
