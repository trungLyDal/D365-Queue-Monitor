// ==UserScript==
// @name D365 Queue Monitor
// @namespace junly
// @version 2.8
// @description D365 queue monitor with auto-refresh, new-case and status-change alerts, minimized stats and hide/show
// @match https://mhs.crm3.dynamics.com/*
// @grant GM_getValue
// @grant GM_setValue
// @grant GM_notification
// @run-at document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // SETTINGS
    const SECONDS = 60;
    const CHECK_MS = 60 * 1000;

    // Case statuses that count toward the IP number (lowercase, prefix match)
    const IP_STATUSES = ['in progress', 'reopened', 'troubleshooting'];

    // Case statuses that count toward the WFD number
    const WFD_STATUSES = ['waiting for detail'];

    // ALERTS
    const ALERT_MS = 10 * 1000;   // auto-dismiss after 10 seconds
    const ALERT_LINES = 6;        // max cases listed in one alert

    const STORAGE = {
        hidden: 'd365_monitor_hidden',
        width: 'd365_monitor_width',
        height: 'd365_monitor_height',
        seen: 'seen-my-cases-v3'
    };

    let paused = false;
    let count = 0;
    let last = 'Never';
    let next = Date.now() + SECONDS * 1000;
    let failing = false;
    let checking = false;
    let lastRun = 0;

    let latest = null;
    let today = '?';
    let active = '?';
    let inProgress = '?';
    let waiting = '?';
    let lastCheck = 'Waiting...';

    // PREVENT DUPLICATE PANELS
    if (document.getElementById('d365-queue-monitor')) return;

    // DASHBOARD CONTAINER
    const host = document.createElement('div');
    host.id = 'd365-queue-monitor';

    host.style.cssText = `
        position:fixed;
        right:24px;
        bottom:24px;
        z-index:999999;
    `;

    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
    <style>
        * {
            box-sizing: border-box;
        }

        .panel {
            width: 270px;
            min-width: 230px;
            max-width: 500px;
            min-height: 56px;
            max-height: 85vh;
            resize: both;
            overflow: auto;
            background: #171923;
            color: #f1f3f9;
            border: 1px solid #34394a;
            border-radius: 14px;
            font-family: -apple-system, BlinkMacSystemFont,
                "Segoe UI", sans-serif;
            box-shadow: 0 12px 40px rgba(0,0,0,.4);
        }

        .panel::-webkit-resizer {
            background: #64748b;
        }

        .header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 11px;
            background: #202433;
            border-bottom: 1px solid #34394a;
            user-select: none;
        }

        .brand {
            display: flex;
            align-items: center;
            gap: 9px;
            min-width: 0;
        }

        .logo {
            width: 32px;
            height: 32px;
            flex-shrink: 0;
            border-radius: 9px;
            display: grid;
            place-items: center;
            background: #293b59;
            color: #8bbaff;
            font-size: 17px;
        }

        .heading {
            font-size: 12px;
            font-weight: 750;
            letter-spacing: .8px;
        }

        .subtitle {
            font-size: 10px;
            color: #929bad;
            margin-top: 2px;
        }

        .header-right {
            display: flex;
            align-items: center;
            gap: 6px;
        }

        .live {
            color: #6ee7a5;
            font-size: 9px;
            font-weight: 700;
            letter-spacing: .5px;
            white-space: nowrap;
        }

        .live::before {
            content: '';
            display: inline-block;
            width: 6px;
            height: 6px;
            background: #4ade80;
            border-radius: 50%;
            margin-right: 4px;
            box-shadow: 0 0 8px #4ade8080;
        }

        .icon-btn {
            border: none;
            background: transparent;
            color: #9ca6ba;
            cursor: pointer;
            font-size: 17px;
            padding: 3px 6px;
            border-radius: 5px;
        }

        .icon-btn:hover {
            background: #34394a;
            color: white;
        }

        .hide-btn:hover {
            background: #572d35;
            color: #fda4af;
        }

        .body {
            padding: 11px;
        }

        .main-stat {
            background: linear-gradient(135deg, #263650, #222a3a);
            border: 1px solid #394d6d;
            border-radius: 10px;
            padding: 11px;
            margin-bottom: 9px;
        }

        .stat-label {
            color: #aab8cf;
            font-size: 9px;
            font-weight: 700;
            letter-spacing: .9px;
        }

        .main-number {
            font-size: 32px;
            font-weight: 750;
            line-height: 1.3;
            margin-top: 2px;
            letter-spacing: -1px;
            font-variant-numeric: tabular-nums;
        }

        .main-grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
        }

        .main-number.ip {
            color: #8bbaff;
        }

        .main-description {
            color: #9caac0;
            font-size: 10px;
        }

        .stats {
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 6px;
            margin-bottom: 13px;
        }

        .stat {
            background: #222635;
            border: 1px solid #303546;
            padding: 8px 7px;
            border-radius: 8px;
            min-width: 0;
        }

        .stat-icon {
            font-size: 13px;
            margin-bottom: 5px;
        }

        .stat-value {
            font-size: 17px;
            font-weight: 700;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .stat-name {
            color: #929bad;
            font-size: 9px;
            margin-top: 3px;
        }

        .progress-heading {
            display: flex;
            justify-content: space-between;
            margin-bottom: 6px;
            font-size: 10px;
        }

        .muted {
            color: #929bad;
        }

        .progress-track {
            height: 4px;
            background: #34394a;
            border-radius: 10px;
            overflow: hidden;
        }

        .progress-fill {
            height: 100%;
            width: 0%;
            background: linear-gradient(90deg, #60a5fa, #818cf8);
            border-radius: 10px;
            transition: width .4s linear;
        }

        .footer {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-top: 13px;
            padding-top: 10px;
            border-top: 1px solid #34394a;
            gap: 5px;
        }

        .last-refresh {
            font-size: 9px;
            color: #929bad;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .status {
            flex-shrink: 0;
            font-size: 9px;
            font-weight: 700;
            padding: 4px 8px;
            border-radius: 20px;
            background: #173b2b;
            color: #6ee7a5;
        }

        .status.paused {
            background: #44351e;
            color: #fbbf24;
        }

        .status.waiting {
            background: #2a3142;
            color: #aab8cf;
        }

        .status.error {
            background: #482626;
            color: #fca5a5;
        }

        .controls {
            display: flex;
            gap: 6px;
            margin-top: 11px;
        }

        .control-btn {
            flex: 1;
            min-width: 0;
            border: 1px solid #3c465b;
            border-radius: 7px;
            background: #293b59;
            color: #e5edff;
            padding: 9px 5px;
            font-size: 10px;
            font-weight: 650;
            cursor: pointer;
        }

        .control-btn:hover {
            background: #354c70;
        }

        .control-btn.secondary {
            background: #252a38;
            border-color: #3a4050;
            color: #b5bfd0;
        }

        .control-btn.secondary:hover {
            background: #34394a;
        }

        .check-info {
            margin-top: 9px;
            font-size: 9px;
            color: #778197;
            text-align: center;
        }

        .panel.collapsed {
            height: auto !important;
            min-height: 0;
            resize: none;
            overflow: hidden;
        }

        .collapsed .body {
            display: none;
        }

        /* MINIMIZED STATS ROW (only visible when collapsed) */
        .mini {
            display: none;
            grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 5px;
            padding: 9px 11px 11px;
        }

        .collapsed .mini {
            display: grid;
        }

        .chip {
            background: #222635;
            border: 1px solid #303546;
            border-radius: 7px;
            padding: 5px 2px;
            text-align: center;
            min-width: 0;
        }

        .chip-value {
            font-size: 14px;
            font-weight: 750;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .chip-name {
            font-size: 8px;
            font-weight: 700;
            letter-spacing: .5px;
            color: #929bad;
            margin-top: 1px;
        }

        .chip.ip .chip-value {
            color: #8bbaff;
        }

        .chip.wfd .chip-value {
            color: #fbbf24;
        }

        .mini.error .chip {
            border-color: #7f3b3b;
        }

        .restore-tab {
            display: none;
            align-items: center;
            gap: 8px;
            border: 1px solid #46516a;
            border-radius: 9px;
            background: #202433;
            color: #e5edff;
            padding: 10px 13px;
            font-family: -apple-system, BlinkMacSystemFont,
                "Segoe UI", sans-serif;
            font-size: 11px;
            font-weight: 700;
            cursor: pointer;
            box-shadow: 0 6px 24px rgba(0,0,0,.4);
            white-space: nowrap;
        }

        .restore-tab:hover {
            background: #293b59;
            border-color: #6484b4;
        }

        .restore-icon {
            color: #8bbaff;
            font-size: 15px;
        }

        .tab-stats {
            color: #aab8cf;
            font-weight: 650;
            font-variant-numeric: tabular-nums;
        }

        .tab-stats .ip {
            color: #8bbaff;
        }

        .tab-stats .wfd {
            color: #fbbf24;
        }

        /* Host class must be matched with :host() inside shadow DOM */
        :host(.hidden) .panel {
            display: none;
        }

        :host(.hidden) .restore-tab {
            display: flex;
        }
    </style>

    <div class="panel" id="panel">
        <div class="header">
            <div class="brand">
                <div class="logo">▤</div>
                <div>
                    <div class="heading">QUEUE MONITOR</div>
                    <div class="subtitle">Dynamics 365 · Platform Support</div>
                </div>
            </div>

            <div class="header-right">
                <span class="live">LIVE</span>
                <button class="icon-btn" id="collapse"
                    title="Collapse dashboard">−</button>
                <button class="icon-btn hide-btn" id="hide"
                    title="Hide dashboard">×</button>
            </div>
        </div>

        <div class="mini" id="mini">
            <div class="chip ip" title="In Progress + Reopened + Troubleshooting">
                <div class="chip-value" id="m-ip">?</div>
                <div class="chip-name">IP</div>
            </div>
            <div class="chip wfd" title="Waiting for Details">
                <div class="chip-value" id="m-wfd">?</div>
                <div class="chip-name">WFD</div>
            </div>
            <div class="chip" title="Unique active cases">
                <div class="chip-value" id="m-active">?</div>
                <div class="chip-name">ACTIVE</div>
            </div>
            <div class="chip" title="Active cases that entered the queue today">
                <div class="chip-value" id="m-today">?</div>
                <div class="chip-name">TODAY</div>
            </div>
            <div class="chip" title="Time since the newest active case entered the queue">
                <div class="chip-value" id="m-latest">?</div>
                <div class="chip-name">LATEST</div>
            </div>
        </div>

        <div class="body">
            <div class="main-stat">
                <div class="main-grid">
                    <div title="Unique active cases">
                        <div class="stat-label">ACTIVE CASES</div>
                        <div class="main-number" id="active">?</div>
                    </div>
                    <div title="In Progress + Reopened + Troubleshooting">
                        <div class="stat-label">IN PROGRESS</div>
                        <div class="main-number ip" id="inprogress">?</div>
                    </div>
                </div>
                <div class="main-description">Across your member queues</div>
            </div>

            <div class="stats">
                <div class="stat">
                    <div class="stat-icon">◷</div>
                    <div class="stat-value" id="today">?</div>
                    <div class="stat-name">Today</div>
                </div>

                <div class="stat">
                    <div class="stat-icon">◷</div>
                    <div class="stat-value" id="latest">?</div>
                    <div class="stat-name">Latest case</div>
                </div>

                <div class="stat">
                    <div class="stat-icon">↻</div>
                    <div class="stat-value" id="count">0</div>
                    <div class="stat-name">Refreshes</div>
                </div>
            </div>

            <div class="progress-heading">
                <span class="muted">Next refresh</span>
                <strong id="countdown">60 seconds</strong>
            </div>

            <div class="progress-track">
                <div class="progress-fill" id="progress"></div>
            </div>

            <div class="footer">
                <div class="last-refresh" id="last">
                    Last refresh: Never
                </div>
                <div class="status" id="status">RUNNING</div>
            </div>

            <div class="controls">
                <button class="control-btn" id="pause">
                    Ⅱ Pause refresh
                </button>
                <button class="control-btn secondary" id="refresh">
                    ↻ Refresh now
                </button>
            </div>

            <div class="check-info" id="check">
                Queue check: Waiting...
            </div>
        </div>
    </div>

    <button class="restore-tab" id="restore">
        <span class="restore-icon">▤</span>
        Queue Monitor
        <span class="tab-stats" id="tabstats"></span>
        <span>＋</span>
    </button>
    `;

    const $ = id => shadow.getElementById(id);

    // HIDE / RESTORE
    function setHidden(hidden) {
        host.classList.toggle('hidden', hidden);
        GM_setValue(STORAGE.hidden, hidden);
    }

    $('hide').onclick = () => setHidden(true);
    $('restore').onclick = () => setHidden(false);

    if (GM_getValue(STORAGE.hidden, false)) {
        host.classList.add('hidden');
    }

    // RESTORE SAVED SIZE
    const savedWidth = GM_getValue(STORAGE.width, null);
    const savedHeight = GM_getValue(STORAGE.height, null);

    if (savedWidth) {
        $('panel').style.width = savedWidth + 'px';
    }

    if (savedHeight && savedHeight >= 150) {
        $('panel').style.height = savedHeight + 'px';
    }

    // SAVE SIZE WHEN RESIZED (skip while collapsed or hidden)
    let resizeTimer;

    const canSaveSize = panel =>
        panel &&
        !panel.classList.contains('collapsed') &&
        !host.classList.contains('hidden') &&
        panel.offsetWidth > 0 &&
        panel.offsetHeight > 0;

    const resizeObserver = new ResizeObserver(() => {
        const panel = $('panel');

        if (!canSaveSize(panel)) return;

        clearTimeout(resizeTimer);

        resizeTimer = setTimeout(() => {
            if (!canSaveSize(panel)) return;

            GM_setValue(STORAGE.width, Math.round(panel.offsetWidth));
            GM_setValue(STORAGE.height, Math.round(panel.offsetHeight));
        }, 300);
    });

    resizeObserver.observe($('panel'));

    // COLLAPSE / EXPAND
    $('collapse').onclick = () => {
        clearTimeout(resizeTimer);

        const collapsed = $('panel').classList.toggle('collapsed');

        $('collapse').textContent = collapsed ? '+' : '−';
        $('collapse').title = collapsed
            ? 'Expand dashboard'
            : 'Collapse dashboard';
    };

    // PAUSE / RESUME
    $('pause').onclick = () => {
        paused = !paused;
        next = Date.now() + SECONDS * 1000;
        update();
    };

    // MANUAL REFRESH (grid + queue check)
    $('refresh').onclick = () => {
        doRefresh();
        check(true);
        update();
    };

    // QUEUE PAGE DETECTION
    function onQueuePage() {
        const p = new URLSearchParams(location.search);

        return p.get('pagetype') === 'entitylist' &&
            p.get('etn') === 'queueitem';
    }

    // REFRESH LOGIC (grid refresh + queue check together)
    function doRefresh() {
        if (!onQueuePage()) {
            last = 'Not on queue page';
            return;
        }

        // Prefer the exact command-bar button, fall back to prefix match
        const refreshButton =
            document.querySelector('button[aria-label="Refresh"]') ||
            document.querySelector('button[aria-label^="Refresh"]');

        if (refreshButton) {
            refreshButton.click();
            check();
            count++;
            last = new Date().toLocaleTimeString();
        } else {
            last = 'Button not found';
        }

        next = Date.now() + SECONDS * 1000;
    }

    // DASHBOARD UPDATE
    function update() {
        const onQueue = onQueuePage();

        let status = 'RUNNING';
        let statusClass = '';

        if (paused) {
            status = 'PAUSED';
            statusClass = ' paused';
        } else if (failing) {
            status = 'ERROR';
            statusClass = ' error';
        } else if (!onQueue) {
            status = 'WAITING';
            statusClass = ' waiting';
        }

        if (!paused && onQueue && Date.now() >= next) {
            doRefresh();
        }

        const remaining =
            paused || !onQueue
                ? SECONDS
                : Math.max(
                    0,
                    Math.ceil((next - Date.now()) / 1000)
                );

        const elapsed =
            paused || !onQueue
                ? 0
                : Math.max(
                    0,
                    Math.min(
                        100,
                        ((SECONDS * 1000 - (next - Date.now())) /
                        (SECONDS * 1000)) * 100
                    )
                );

        $('countdown').textContent = paused
            ? 'Paused'
            : !onQueue
                ? 'Waiting for queue'
                : remaining + ' seconds';

        $('progress').style.width = elapsed + '%';

        $('active').textContent = active;
        $('inprogress').textContent = inProgress;
        $('today').textContent = today;
        $('latest').textContent = ago(latest);
        $('count').textContent = count;

        // MINIMIZED VIEW (collapsed panel)
        $('m-ip').textContent = inProgress;
        $('m-wfd').textContent = waiting;
        $('m-active').textContent = active;
        $('m-today').textContent = today;
        $('m-latest').textContent = ago(latest);
        $('mini').classList.toggle('error', failing);

        // HIDDEN VIEW (restore tab)
        $('tabstats').innerHTML =
            '· <span class="ip">IP ' + inProgress + '</span>' +
            ' · <span class="wfd">WFD ' + waiting + '</span>' +
            ' · ' + active + ' active' +
            (failing ? ' · ⚠' : '');

        $('last').textContent = 'Last refresh: ' + last;

        $('status').textContent = status;
        $('status').className = 'status' + statusClass;

        $('pause').textContent = paused
            ? '▶ Resume refresh'
            : 'Ⅱ Pause refresh';
    }

    // TIME SINCE LATEST CASE
    function ago(date) {
        if (!date) return 'N/A';

        const mins = Math.max(
            0,
            Math.floor((Date.now() - date) / 60000)
        );

        if (mins < 60) return mins + 'm';

        if (mins < 1440) {
            return Math.floor(mins / 60) + 'h ' +
                (mins % 60) + 'm';
        }

        return Math.floor(mins / 1440) + 'd';
    }

    // NOTIFICATIONS + SOUND
    let audioCtx = null;

    // Browsers only allow sound after you've clicked the page once
    const unlockAudio = () => {
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (audioCtx.state === 'suspended') audioCtx.resume();
    };

    document.addEventListener('pointerdown', unlockAudio, true);
    document.addEventListener('keydown', unlockAudio, true);

    function beep(times = 2) {
        if (!audioCtx || audioCtx.state !== 'running') return;

        for (let n = 0; n < times; n++) {
            const start = audioCtx.currentTime + n * 0.25;
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();

            osc.type = 'sine';
            osc.frequency.value = 880;

            gain.gain.setValueAtTime(0.0001, start);
            gain.gain.exponentialRampToValueAtTime(0.3, start + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.18);

            osc.connect(gain).connect(audioCtx.destination);
            osc.start(start);
            osc.stop(start + 0.2);
        }
    }

    const notify = (title, text) => {
        beep();

        GM_notification({
            title,
            text,
            silent: false,
            timeout: ALERT_MS,
            tag: 'd365-queue-monitor',
            onclick: () => window.focus()
        });
    };

    // D365 API (no cache + 20s timeout so a stuck call can't block checks)
    async function get(query) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);

        try {
            const res = await fetch(
                location.origin + '/api/data/v9.2/' + query,
                {
                    cache: 'no-store',
                    signal: ctrl.signal,
                    headers: {
                        Accept: 'application/json',
                        'Cache-Control': 'no-cache',
                        Prefer: 'odata.include-annotations=' +
                            '"OData.Community.Display.V1.FormattedValue"'
                    }
                }
            );

            if (res.status === 401 || res.status === 403) {
                throw new Error('Session expired - reload D365');
            }

            if (!res.ok) {
                throw new Error('HTTP ' + res.status);
            }

            // A login redirect returns HTML instead of JSON
            const type = res.headers.get('content-type') || '';
            if (!type.includes('json')) {
                throw new Error('Session expired - reload D365');
            }

            const data = await res.json();
            return Array.isArray(data.value) ? data.value : [];

        } catch (err) {
            if (err.name === 'AbortError') {
                throw new Error('Request timed out');
            }
            throw err;

        } finally {
            clearTimeout(timer);
        }
    }

    // STATUS HELPERS (case status reason, e.g. "In Progress")
    const FV = '@OData.Community.Display.V1.FormattedValue';

    const statusOf = i =>
        i['c.statuscode' + FV] ||
        (i['c.statuscode'] != null ? String(i['c.statuscode']) : 'Unknown');

    const statusKey = i => statusOf(i).trim().toLowerCase();

    const matches = (i, list) =>
        list.some(s => statusKey(i).startsWith(s));

    const isIP = i => matches(i, IP_STATUSES);
    const isWFD = i => matches(i, WFD_STATUSES);

    const queueOf = i => i['_queueid_value' + FV] || '?';

    const labelOf = i =>
        (i['c.ticketnumber'] ? i['c.ticketnumber'] + ' - ' : '') +
        (i.title || 'Untitled');

    // LOCAL "TODAY" CHECK
    const isToday = d => {
        const n = new Date();
        return d.getFullYear() === n.getFullYear() &&
            d.getMonth() === n.getMonth() &&
            d.getDate() === n.getDate();
    };

    // BUILD ONE COMBINED ALERT
    function alertChanges(fresh, changed, seen) {
        const lines = [
            ...fresh.map(i =>
                `New: ${labelOf(i)} [${statusOf(i)}]`),
            ...changed.map(i =>
                `${labelOf(i)}: ${seen[i['c.incidentid']].s} → ${statusOf(i)}`)
        ];

        if (!lines.length) return;

        const parts = [];
        if (fresh.length) parts.push(`${fresh.length} new`);
        if (changed.length) {
            parts.push(`${changed.length} status change` +
                (changed.length > 1 ? 's' : ''));
        }

        const extra = lines.length - ALERT_LINES;

        notify(
            'Queue update: ' + parts.join(' · '),
            lines.slice(0, ALERT_LINES).join('\n') +
                (extra > 0 ? `\n+${extra} more` : '')
        );
    }

    // QUEUE CHECK (counts + alerts, unique cases only)
    async function check(force = false) {
        if (checking) return;
        if (!force && Date.now() - lastRun < 10000) return;

        lastRun = Date.now();
        checking = true;

        try {
            const fetchXml =
                '<fetch><entity name="queueitem">' +
                '<attribute name="queueitemid"/>' +
                '<attribute name="title"/>' +
                '<attribute name="queueid"/>' +
                '<attribute name="enteredon"/>' +
                '<attribute name="objecttypecode"/>' +
                '<filter><condition attribute="statecode" ' +
                'operator="eq" value="0"/></filter>' +
                '<link-entity name="incident" from="incidentid" ' +
                'to="objectid" link-type="outer" alias="c">' +
                '<attribute name="incidentid"/>' +
                '<attribute name="statuscode"/>' +
                '<attribute name="ticketnumber"/>' +
                '</link-entity>' +
                '<link-entity name="queuemembership" ' +
                'from="queueid" to="queueid">' +
                '<filter><condition attribute="systemuserid" ' +
                'operator="eq-userid"/></filter>' +
                '</link-entity></entity></fetch>';

            const items = await get(
                'queueitems?fetchXml=' +
                encodeURIComponent(fetchXml)
            );

            // UNIQUE CASES ONLY (skip non-case items and
            // the same case sitting in more than one queue)
            const cases = new Map();
            const entered = new Map();
            const extras = [];

            items.forEach(i => {
                const id = i['c.incidentid'];
                const when = i.enteredon ? new Date(i.enteredon) : null;

                if (!id) {
                    extras.push({
                        reason: 'Not a case',
                        type: i['objecttypecode' + FV] || '?',
                        title: i.title || 'Untitled',
                        queue: queueOf(i)
                    });
                    return;
                }

                if (cases.has(id)) {
                    extras.push({
                        reason: 'Duplicate (in another queue)',
                        type: 'Case',
                        title: labelOf(i),
                        queue: queueOf(i)
                    });
                } else {
                    cases.set(id, i);
                }

                // Keep the most recent queue entry per case
                if (when && (!entered.has(id) || when > entered.get(id))) {
                    entered.set(id, when);
                }
            });

            const uniqueCases = [...cases.values()];
            const dates = [...entered.values()];

            active = uniqueCases.length;
            inProgress = uniqueCases.filter(isIP).length;
            waiting = uniqueCases.filter(isWFD).length;
            today = dates.filter(isToday).length;
            latest = dates.length
                ? new Date(Math.max(...dates))
                : null;

            console.log(
                `Queue items: ${items.length} | ` +
                `Unique cases: ${active} | ` +
                `IP: ${inProgress} | WFD: ${waiting} | ` +
                `Today: ${today} | Not counted: ${extras.length}`
            );

            if (extras.length) {
                console.table(extras);
            }

            console.table(uniqueCases.map(i => ({
                case: labelOf(i),
                status: statusOf(i),
                countedAsIP: isIP(i),
                countedAsWFD: isWFD(i),
                queue: queueOf(i)
            })));

            // STATUS SNAPSHOT (per unique case)
            const snapshot = {};
            uniqueCases.forEach(i => {
                snapshot[i['c.incidentid']] = { s: statusOf(i) };
            });

            // Read, compare and save in one step so two open
            // D365 tabs don't both alert for the same change
            const seen = GM_getValue(STORAGE.seen, null);
            GM_setValue(STORAGE.seen, snapshot);

            // First run (or after an update): baseline only, no alert
            if (seen !== null) {
                const fresh = uniqueCases.filter(
                    i => !(i['c.incidentid'] in seen)
                );

                const changed = uniqueCases.filter(i => {
                    const prev = seen[i['c.incidentid']];
                    return prev && prev.s !== statusOf(i);
                });

                alertChanges(fresh, changed, seen);
            }

            if (failing) {
                console.log('Queue check recovered');
            }

            failing = false;
            lastCheck = new Date().toLocaleTimeString();

        } catch (err) {
            console.error('Queue check failed:', err);

            if (!failing) {
                notify('Queue check failed', err.message);
            }

            failing = true;
            lastCheck = 'Failed at ' + new Date().toLocaleTimeString() +
                ' (' + err.message + ')';

        } finally {
            checking = false;

            $('check').textContent =
                'Queue check: ' + lastCheck;

            update();
        }
    }

    // START
    update();

    setInterval(update, 1000);
    check();
    setInterval(check, CHECK_MS);

})();
