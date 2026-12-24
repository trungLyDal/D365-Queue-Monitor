// ==UserScript==
// @name         D365 Queue Monitor
// @namespace    junly
// @version      3.1
// @description  D365 queue monitor with auto-refresh, new-case and status-change alerts, configurable queues/statuses, minimized stats and hide/show
// @match        https://*.dynamics.com/main.aspx*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // Only run inside model-driven D365 apps
    if (!/\/main\.aspx$/i.test(location.pathname)) return;

    // PREVENT DUPLICATE PANELS
    if (document.getElementById('d365-queue-monitor')) return;

    // ==========================================================
    // FIXED SETTINGS (edit here if needed)
    // ==========================================================
    const SECONDS = 60;                 // grid refresh interval
    const CHECK_MS = 60 * 1000;         // queue check interval
    const ALERT_MS = 10 * 1000;         // alert auto-dismiss
    const ALERT_LINES = 6;              // max cases listed in one alert
    const PAGE_SIZE = 5000;             // queue items per API page
    const MAX_PAGES = 10;               // safety cap (50,000 items)
    // Grid pages where the Refresh button is clicked automatically
    // (D365 list pages for these tables: queueitem = Queues view)
    const REFRESH_ENTITIES = ['queueitem'];

    // ==========================================================
    // DEFAULT USER SETTINGS (each user can change these in the
    // panel's ⚙ Settings screen - saved per browser)
    // ==========================================================
    const DEFAULTS = {
        scope: 'member',     // 'member' | 'all' | 'selected'
        queues: [],          // [{ id, name }] used when scope = 'selected'
        worker: 'any',       // 'any' | 'me' | 'unassigned'
        ipLabel: 'IP',
        ipStatuses: ['in progress', 'reopened', 'troubleshooting'],
        wfdLabel: 'WFD',
        wfdStatuses: ['waiting for detail']
    };

    // Log case tables to the browser console (off by default: keeps
    // customer data out of the console and avoids memory growth)
    const DEBUG = false;

    // Settings + alert history are kept per D365 org (prod, sandbox...)
    const ORG = location.host.toLowerCase();
    const STORAGE = {
        hidden: 'd365_monitor_hidden',
        width: 'd365_monitor_width',
        height: 'd365_monitor_height',
        settings: 'd365_monitor_settings::' + ORG,
        seen: 'd365_monitor_seen_v5::' + ORG
    };

    const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // LOAD + VALIDATE SETTINGS
    function cleanList(v, fallback) {
        if (!Array.isArray(v)) return fallback.slice();
        const out = v.map(s => String(s).trim().toLowerCase()).filter(Boolean);
        return out.length ? out : fallback.slice();
    }
    function cleanLabel(v, fallback) {
        const s = typeof v === 'string' ? v.trim().slice(0, 8) : '';
        return s || fallback;
    }
    function loadSettings() {
        const raw = GM_getValue(STORAGE.settings, null) || {};
        const scope = ['member', 'all', 'selected'].includes(raw.scope)
            ? raw.scope : DEFAULTS.scope;
        const queues = Array.isArray(raw.queues)
            ? raw.queues.filter(q => q && GUID.test(q.id))
                .map(q => ({ id: q.id.toLowerCase(), name: String(q.name || q.id) }))
            : [];
        return {
            // "selected" with nothing picked falls back to member queues
            scope: scope === 'selected' && !queues.length ? 'member' : scope,
            queues,
            worker: ['any', 'me', 'unassigned'].includes(raw.worker)
                ? raw.worker : DEFAULTS.worker,
            ipLabel: cleanLabel(raw.ipLabel, DEFAULTS.ipLabel),
            ipStatuses: cleanList(raw.ipStatuses, DEFAULTS.ipStatuses),
            wfdLabel: cleanLabel(raw.wfdLabel, DEFAULTS.wfdLabel),
            wfdStatuses: cleanList(raw.wfdStatuses, DEFAULTS.wfdStatuses)
        };
    }
    // Anything that changes WHICH cases are watched
    const scopeSig = s => JSON.stringify({
        scope: s.scope,
        worker: s.worker,
        queues: s.scope === 'selected' ? s.queues.map(q => q.id).sort() : []
    });

    let settings = loadSettings();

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
    let statusCounts = new Map();   // status -> count (for Settings hint)
    let generation = 0;             // bumps when the watched scope changes
    let recheck = false;            // run again after an in-flight check

    const esc = s => String(s).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));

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
        * { box-sizing: border-box; }
        .panel {
            width: 270px; min-width: 230px; max-width: 500px;
            min-height: 56px; max-height: 85vh;
            resize: both; overflow: auto;
            background: #171923; color: #f1f3f9;
            border: 1px solid #34394a; border-radius: 14px;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            box-shadow: 0 12px 40px rgba(0,0,0,.4);
        }
        .panel::-webkit-resizer { background: #64748b; }
        .header {
            display: flex; align-items: center; justify-content: space-between;
            padding: 11px; background: #202433;
            border-bottom: 1px solid #34394a; user-select: none;
        }
        .brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
        .logo {
            width: 32px; height: 32px; flex-shrink: 0; border-radius: 9px;
            display: grid; place-items: center;
            background: #293b59; color: #8bbaff; font-size: 17px;
        }
        .heading { font-size: 12px; font-weight: 750; letter-spacing: .8px; }
        .subtitle {
            font-size: 10px; color: #929bad; margin-top: 2px;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            max-width: 130px;
        }
        .header-right { display: flex; align-items: center; gap: 4px; }
        .live {
            color: #6ee7a5; font-size: 9px; font-weight: 700;
            letter-spacing: .5px; white-space: nowrap;
        }
        .live::before {
            content: ''; display: inline-block; width: 6px; height: 6px;
            background: #4ade80; border-radius: 50%; margin-right: 4px;
            box-shadow: 0 0 8px #4ade8080;
        }
        .icon-btn {
            border: none; background: transparent; color: #9ca6ba;
            cursor: pointer; font-size: 17px; padding: 3px 6px; border-radius: 5px;
        }
        .icon-btn.small { font-size: 14px; }
        .icon-btn:hover { background: #34394a; color: white; }
        .hide-btn:hover { background: #572d35; color: #fda4af; }
        .body { padding: 11px; }
        .main-stat {
            background: linear-gradient(135deg, #263650, #222a3a);
            border: 1px solid #394d6d; border-radius: 10px;
            padding: 11px; margin-bottom: 9px;
        }
        .stat-label { color: #aab8cf; font-size: 9px; font-weight: 700; letter-spacing: .9px; }
        .main-number {
            font-size: 32px; font-weight: 750; line-height: 1.3; margin-top: 2px;
            letter-spacing: -1px; font-variant-numeric: tabular-nums;
        }
        .main-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
        .main-number.ip { color: #8bbaff; }
        .main-description {
            color: #9caac0; font-size: 10px;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .stats {
            display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 6px; margin-bottom: 13px;
        }
        .stat {
            background: #222635; border: 1px solid #303546;
            padding: 8px 7px; border-radius: 8px; min-width: 0;
        }
        .stat-icon { font-size: 13px; margin-bottom: 5px; }
        .stat-value {
            font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .stat-name { color: #929bad; font-size: 9px; margin-top: 3px; }
        .progress-heading {
            display: flex; justify-content: space-between;
            margin-bottom: 6px; font-size: 10px;
        }
        .muted { color: #929bad; }
        .progress-track { height: 4px; background: #34394a; border-radius: 10px; overflow: hidden; }
        .progress-fill {
            height: 100%; width: 0%;
            background: linear-gradient(90deg, #60a5fa, #818cf8);
            border-radius: 10px; transition: width .4s linear;
        }
        .footer {
            display: flex; justify-content: space-between; align-items: center;
            margin-top: 13px; padding-top: 10px;
            border-top: 1px solid #34394a; gap: 5px;
        }
        .last-refresh { font-size: 9px; color: #929bad; overflow: hidden; text-overflow: ellipsis; }
        .status {
            flex-shrink: 0; font-size: 9px; font-weight: 700;
            padding: 4px 8px; border-radius: 20px;
            background: #173b2b; color: #6ee7a5;
        }
        .status.paused { background: #44351e; color: #fbbf24; }
        .status.waiting { background: #2a3142; color: #aab8cf; }
        .status.error { background: #482626; color: #fca5a5; }
        .controls { display: flex; gap: 6px; margin-top: 11px; }
        .control-btn {
            flex: 1; min-width: 0;
            border: 1px solid #3c465b; border-radius: 7px;
            background: #293b59; color: #e5edff;
            padding: 9px 5px; font-size: 10px; font-weight: 650; cursor: pointer;
        }
        .control-btn:hover { background: #354c70; }
        .control-btn.secondary { background: #252a38; border-color: #3a4050; color: #b5bfd0; }
        .control-btn.secondary:hover { background: #34394a; }
        .check-info { margin-top: 9px; font-size: 9px; color: #778197; text-align: center; }

        /* SETTINGS VIEW */
        .settings { display: none; padding: 11px; font-size: 10px; }
        .editing .settings { display: block; }
        .editing .body, .editing .mini { display: none !important; }
        .s-title { font-size: 11px; font-weight: 750; letter-spacing: .8px; margin-bottom: 8px; }
        .s-label {
            display: block; color: #aab8cf; font-size: 9px; font-weight: 700;
            letter-spacing: .6px; margin: 9px 0 4px; text-transform: uppercase;
        }
        .s-input {
            width: 100%; background: #222635; color: #f1f3f9;
            border: 1px solid #3a4050; border-radius: 6px;
            padding: 6px 7px; font: inherit; font-size: 11px;
        }
        .s-input:focus { outline: 1px solid #60a5fa; }
        textarea.s-input { resize: vertical; min-height: 44px; }
        .s-row { display: grid; grid-template-columns: 70px minmax(0, 1fr); gap: 6px; }
        .s-queue-box { margin-top: 6px; }
        .s-queue-list {
            max-height: 150px; overflow: auto; margin-top: 5px;
            background: #1d2130; border: 1px solid #303546; border-radius: 6px; padding: 4px;
        }
        .s-queue {
            display: flex; align-items: center; gap: 6px; padding: 3px 4px;
            font-size: 11px; cursor: pointer; border-radius: 4px;
        }
        .s-queue:hover { background: #2a3142; }
        .s-hint { color: #8a93a6; font-size: 9px; margin-top: 4px; line-height: 1.5; }
        .s-status {
            display: inline-block; background: #222635; border: 1px solid #303546;
            border-radius: 10px; padding: 1px 7px; margin: 2px 3px 0 0; color: #c9d2e3;
        }
        .s-error { color: #fca5a5; font-size: 10px; margin-top: 8px; min-height: 12px; }
        .s-link {
            background: none; border: none; color: #8bbaff; cursor: pointer;
            font-size: 9px; padding: 6px 0 0; text-decoration: underline;
        }

        .panel.collapsed {
            height: auto !important; min-height: 0; resize: none; overflow: hidden;
        }
        .collapsed .body, .collapsed .settings { display: none !important; }

        /* MINIMIZED STATS ROW (only visible when collapsed) */
        .mini {
            display: none; grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 5px; padding: 9px 11px 11px;
        }
        .collapsed .mini { display: grid; }
        .chip {
            background: #222635; border: 1px solid #303546; border-radius: 7px;
            padding: 5px 2px; text-align: center; min-width: 0;
        }
        .chip-value {
            font-size: 14px; font-weight: 750; font-variant-numeric: tabular-nums;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .chip-name {
            font-size: 8px; font-weight: 700; letter-spacing: .5px;
            color: #929bad; margin-top: 1px;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .chip.ip .chip-value { color: #8bbaff; }
        .chip.wfd .chip-value { color: #fbbf24; }
        .mini.error .chip { border-color: #7f3b3b; }

        .restore-tab {
            display: none; align-items: center; gap: 8px;
            border: 1px solid #46516a; border-radius: 9px;
            background: #202433; color: #e5edff; padding: 10px 13px;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            font-size: 11px; font-weight: 700; cursor: pointer;
            box-shadow: 0 6px 24px rgba(0,0,0,.4); white-space: nowrap;
        }
        .restore-tab:hover { background: #293b59; border-color: #6484b4; }
        .restore-icon { color: #8bbaff; font-size: 15px; }
        .tab-stats { color: #aab8cf; font-weight: 650; font-variant-numeric: tabular-nums; }
        .tab-stats .ip { color: #8bbaff; }
        .tab-stats .wfd { color: #fbbf24; }

        :host(.hidden) .panel { display: none; }
        :host(.hidden) .restore-tab { display: flex; }
    </style>

    <div class="panel" id="panel">
        <div class="header">
            <div class="brand">
                <div class="logo">▤</div>
                <div>
                    <div class="heading">QUEUE MONITOR</div>
                    <div class="subtitle" id="subtitle">Dynamics 365</div>
                </div>
            </div>
            <div class="header-right">
                <span class="live">LIVE</span>
                <button class="icon-btn small" id="gear" title="Settings">⚙</button>
                <button class="icon-btn" id="collapse" title="Collapse dashboard">−</button>
                <button class="icon-btn hide-btn" id="hide" title="Hide dashboard">×</button>
            </div>
        </div>

        <div class="mini" id="mini">
            <div class="chip ip" id="c-ip">
                <div class="chip-value" id="m-ip">?</div>
                <div class="chip-name" id="l-ip-chip">IP</div>
            </div>
            <div class="chip wfd" id="c-wfd">
                <div class="chip-value" id="m-wfd">?</div>
                <div class="chip-name" id="l-wfd-chip">WFD</div>
            </div>
            <div class="chip" title="Unique active cases">
                <div class="chip-value" id="m-active">?</div>
                <div class="chip-name">ACTIVE</div>
            </div>
            <div class="chip" title="Active cases that entered a watched queue today">
                <div class="chip-value" id="m-today">?</div>
                <div class="chip-name">TODAY</div>
            </div>
            <div class="chip" title="Time since the newest active case entered a watched queue">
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
                    <div id="t-ip-main">
                        <div class="stat-label" id="l-ip-main">IP</div>
                        <div class="main-number ip" id="inprogress">?</div>
                    </div>
                </div>
                <div class="main-description" id="scope-desc">Across your member queues</div>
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
                <div class="last-refresh" id="last">Last refresh: Never</div>
                <div class="status" id="status">RUNNING</div>
            </div>

            <div class="controls">
                <button class="control-btn" id="pause">Ⅱ Pause refresh</button>
                <button class="control-btn secondary" id="refresh">↻ Refresh now</button>
            </div>

            <div class="check-info" id="check">Queue check: Waiting...</div>
        </div>

        <form class="settings" id="settings" autocomplete="off">
            <div class="s-title">SETTINGS</div>

            <label class="s-label" for="s-scope">Queues to watch</label>
            <select class="s-input" id="s-scope">
                <option value="member">Queues I'm a member of</option>
                <option value="all">All queues I can see</option>
                <option value="selected">Only the queues I pick</option>
            </select>

            <div class="s-queue-box" id="s-queue-box">
                <input class="s-input" id="s-queue-search" placeholder="Filter queues...">
                <div class="s-queue-list" id="s-queue-list">Loading queues...</div>
                <div class="s-hint" id="s-queue-count"></div>
            </div>

            <label class="s-label" for="s-worker">Queue items worked by</label>
            <select class="s-input" id="s-worker">
                <option value="any">Anyone</option>
                <option value="me">Me</option>
                <option value="unassigned">Nobody (unassigned)</option>
            </select>

            <label class="s-label">Group 1 (blue) - label / statuses</label>
            <div class="s-row">
                <input class="s-input" id="s-ip-label" maxlength="8">
                <textarea class="s-input" id="s-ip-statuses" rows="3"></textarea>
            </div>

            <label class="s-label">Group 2 (yellow) - label / statuses</label>
            <div class="s-row">
                <input class="s-input" id="s-wfd-label" maxlength="8">
                <textarea class="s-input" id="s-wfd-statuses" rows="2"></textarea>
            </div>
            <div class="s-hint">
                One status per line (or comma-separated). Not case-sensitive,
                and matches the start of the status, e.g. "waiting" matches
                "Waiting for Details".
            </div>

            <label class="s-label">Statuses in your current scope</label>
            <div class="s-hint" id="s-seen-statuses">No data yet.</div>

            <div class="s-error" id="s-error" aria-live="polite"></div>

            <div class="controls">
                <button type="submit" class="control-btn">Save</button>
                <button type="button" class="control-btn secondary" id="s-cancel">Cancel</button>
            </div>
            <button type="button" class="s-link" id="s-reset">Reset to defaults</button>
        </form>
    </div>

    <button class="restore-tab" id="restore">
        <span class="restore-icon">▤</span>
        Queue Monitor
        <span class="tab-stats" id="tabstats"></span>
        <span>＋</span>
    </button>
    `;

    const $ = id => shadow.getElementById(id);

    // SCOPE TEXT
    function scopeText(s = settings) {
        let t = s.scope === 'all'
            ? 'All visible queues'
            : s.scope === 'selected'
                ? (s.queues.length === 1
                    ? s.queues[0].name
                    : s.queues.length + ' selected queues')
                : 'Your member queues';
        if (s.worker === 'me') t += ' · worked by me';
        if (s.worker === 'unassigned') t += ' · unassigned';
        return t;
    }

    // APPLY LABELS / TOOLTIPS FROM SETTINGS
    function applySettingsToUI() {
        const ipTip = 'Statuses: ' + settings.ipStatuses.join(', ');
        const wfdTip = 'Statuses: ' + settings.wfdStatuses.join(', ');
        $('l-ip-chip').textContent = settings.ipLabel.toUpperCase();
        $('l-wfd-chip').textContent = settings.wfdLabel.toUpperCase();
        $('l-ip-main').textContent = settings.ipLabel.toUpperCase();
        $('c-ip').title = ipTip;
        $('c-wfd').title = wfdTip;
        $('t-ip-main').title = ipTip;
        $('scope-desc').textContent = 'Across: ' + scopeText();
        $('subtitle').textContent = scopeText();
        $('subtitle').title = settings.scope === 'selected'
            ? settings.queues.map(q => q.name).join('\n')
            : scopeText();
    }
    applySettingsToUI();

    // HIDE / RESTORE
    function setHidden(hidden) {
        host.classList.toggle('hidden', hidden);
        GM_setValue(STORAGE.hidden, hidden);
    }
    $('hide').onclick = () => setHidden(true);
    $('restore').onclick = () => setHidden(false);
    if (GM_getValue(STORAGE.hidden, false)) host.classList.add('hidden');

    // RESTORE SAVED SIZE
    const savedWidth = GM_getValue(STORAGE.width, null);
    const savedHeight = GM_getValue(STORAGE.height, null);
    if (savedWidth) $('panel').style.width = savedWidth + 'px';
    if (savedHeight && savedHeight >= 150) $('panel').style.height = savedHeight + 'px';

    // SAVE SIZE WHEN RESIZED (skip while collapsed, hidden or in settings)
    let resizeTimer;
    const canSaveSize = panel =>
        panel &&
        !panel.classList.contains('collapsed') &&
        !panel.classList.contains('editing') &&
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
    function setCollapsed(collapsed) {
        clearTimeout(resizeTimer);
        $('panel').classList.toggle('collapsed', collapsed);
        $('collapse').textContent = collapsed ? '+' : '−';
        $('collapse').title = collapsed ? 'Expand dashboard' : 'Collapse dashboard';
    }
    $('collapse').onclick = () =>
        setCollapsed(!$('panel').classList.contains('collapsed'));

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
            REFRESH_ENTITIES.includes(p.get('etn'));
    }

    // GRID REFRESH (queue check runs on its own 1-minute timer)
    function doRefresh() {
        next = Date.now() + SECONDS * 1000;
        if (!onQueuePage()) {
            last = 'Not on queue page';
            return;
        }
        const refreshButton =
            document.querySelector('button[aria-label="Refresh"]') ||
            document.querySelector('button[aria-label^="Refresh"]');
        if (refreshButton) {
            refreshButton.click();
            count++;
            last = new Date().toLocaleTimeString();
        } else {
            last = 'Button not found';
        }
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

        if (!paused && onQueue && Date.now() >= next) doRefresh();

        const remaining = paused || !onQueue
            ? SECONDS
            : Math.max(0, Math.ceil((next - Date.now()) / 1000));
        const elapsed = paused || !onQueue
            ? 0
            : Math.max(0, Math.min(100,
                ((SECONDS * 1000 - (next - Date.now())) / (SECONDS * 1000)) * 100));

        $('countdown').textContent = paused
            ? 'Paused'
            : !onQueue ? 'Waiting for queue' : remaining + ' seconds';
        $('progress').style.width = elapsed + '%';

        $('active').textContent = active;
        $('inprogress').textContent = inProgress;
        $('today').textContent = today;
        $('latest').textContent = ago(latest);
        $('count').textContent = count;

        // MINIMIZED VIEW
        $('m-ip').textContent = inProgress;
        $('m-wfd').textContent = waiting;
        $('m-active').textContent = active;
        $('m-today').textContent = today;
        $('m-latest').textContent = ago(latest);
        $('mini').classList.toggle('error', failing);

        // HIDDEN VIEW (restore tab)
        $('tabstats').innerHTML =
            '· <span class="ip">' + esc(settings.ipLabel) + ' ' + esc(inProgress) + '</span>' +
            ' · <span class="wfd">' + esc(settings.wfdLabel) + ' ' + esc(waiting) + '</span>' +
            ' · ' + esc(active) + ' active' +
            (failing ? ' · ⚠' : '');

        $('last').textContent = 'Last refresh: ' + last;
        $('status').textContent = status;
        $('status').className = 'status' + statusClass;
        $('pause').textContent = paused ? '▶ Resume refresh' : 'Ⅱ Pause refresh';
    }

    // TIME SINCE LATEST CASE
    function ago(date) {
        if (!date) return 'N/A';
        const mins = Math.max(0, Math.floor((Date.now() - date) / 60000));
        if (mins < 60) return mins + 'm';
        if (mins < 1440) return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
        return Math.floor(mins / 1440) + 'd';
    }

    // NOTIFICATIONS + SOUND
    let audioCtx = null;
    // Browsers only allow sound after you've clicked the page once
    const unlockAudio = () => {
        try {
            if (!audioCtx) {
                audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            }
            if (audioCtx.state === 'suspended') audioCtx.resume();
        } catch (e) { /* audio not available */ }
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
    async function getJson(query) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        try {
            const res = await fetch(location.origin + '/api/data/v9.2/' + query, {
                cache: 'no-store',
                signal: ctrl.signal,
                headers: {
                    Accept: 'application/json',
                    'Cache-Control': 'no-cache',
                    Prefer: 'odata.include-annotations="*"'
                }
            });
            if (res.status === 401 || res.status === 403) {
                throw new Error('Session expired - reload D365');
            }
            if (!res.ok) throw new Error('HTTP ' + res.status);
            // A login redirect returns HTML instead of JSON
            const type = res.headers.get('content-type') || '';
            if (!type.includes('json')) throw new Error('Session expired - reload D365');
            return await res.json();
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('Request timed out');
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
    const matches = (i, list) => list.some(s => statusKey(i).startsWith(s));
    const isIP = i => matches(i, settings.ipStatuses);
    const isWFD = i => matches(i, settings.wfdStatuses);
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

    // FETCHXML FOR THE CURRENT SCOPE
    function buildFetch(page) {
        const conditions = ['<condition attribute="statecode" operator="eq" value="0"/>'];
        if (settings.scope === 'selected') {
            conditions.push(
                '<condition attribute="queueid" operator="in">' +
                settings.queues.map(q => '<value>' + q.id + '</value>').join('') +
                '</condition>'
            );
        }
        if (settings.worker === 'me') {
            conditions.push('<condition attribute="workerid" operator="eq-userid"/>');
        } else if (settings.worker === 'unassigned') {
            conditions.push('<condition attribute="workerid" operator="null"/>');
        }
        const membership = settings.scope === 'member'
            ? '<link-entity name="queuemembership" from="queueid" to="queueid">' +
              '<filter><condition attribute="systemuserid" operator="eq-userid"/></filter>' +
              '</link-entity>'
            : '';
        return '<fetch page="' + page + '" count="' + PAGE_SIZE + '">' +
            '<entity name="queueitem">' +
            '<attribute name="queueitemid"/>' +
            '<attribute name="title"/>' +
            '<attribute name="queueid"/>' +
            '<attribute name="enteredon"/>' +
            '<attribute name="objecttypecode"/>' +
            '<order attribute="queueitemid"/>' +
            '<filter>' + conditions.join('') + '</filter>' +
            '<link-entity name="incident" from="incidentid" to="objectid" ' +
            'link-type="outer" alias="c">' +
            '<attribute name="incidentid"/>' +
            '<attribute name="statuscode"/>' +
            '<attribute name="ticketnumber"/>' +
            '</link-entity>' +
            membership +
            '</entity></fetch>';
    }

    // ALL PAGES OF QUEUE ITEMS
    async function fetchQueueItems() {
        const all = [];
        for (let page = 1; page <= MAX_PAGES; page++) {
            const data = await getJson('queueitems?fetchXml=' +
                encodeURIComponent(buildFetch(page)));
            const rows = Array.isArray(data.value) ? data.value : [];
            all.push(...rows);
            if (!data['@Microsoft.Dynamics.CRM.morerecords'] || !rows.length) {
                return all;
            }
        }
        console.warn('Queue Monitor: stopped after ' + MAX_PAGES +
            ' pages - counts may be incomplete. Narrow the queue scope in Settings.');
        return all;
    }

    // BUILD ONE COMBINED ALERT
    function alertChanges(fresh, changed, seen) {
        const lines = [
            ...fresh.map(i => `New: ${labelOf(i)} [${statusOf(i)}]`),
            ...changed.map(i =>
                `${labelOf(i)}: ${seen[i['c.incidentid']].s} → ${statusOf(i)}`)
        ];
        if (!lines.length) return;
        const parts = [];
        if (fresh.length) parts.push(`${fresh.length} new`);
        if (changed.length) {
            parts.push(`${changed.length} status change` + (changed.length > 1 ? 's' : ''));
        }
        const extra = lines.length - ALERT_LINES;
        notify(
            'Queue update: ' + parts.join(' · '),
            lines.slice(0, ALERT_LINES).join('\n') + (extra > 0 ? `\n+${extra} more` : '')
        );
    }

    // QUEUE CHECK (counts + alerts, unique cases only)
    async function check(force = false) {
        if (checking) {
            if (force) recheck = true;
            return;
        }
        if (!force && Date.now() - lastRun < 10000) return;
        lastRun = Date.now();
        checking = true;

        // Pick up settings saved in another D365 tab
        const latestSettings = loadSettings();
        if (JSON.stringify(latestSettings) !== JSON.stringify(settings)) {
            if (scopeSig(latestSettings) !== scopeSig(settings)) generation++;
            settings = latestSettings;
            applySettingsToUI();
        }
        const sig = scopeSig(settings);
        const myGeneration = generation;

        try {
            const items = await fetchQueueItems();

            // Settings changed while this check was running: discard
            if (myGeneration !== generation) {
                recheck = true;
                return;
            }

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
                if (when && !isNaN(when) && (!entered.has(id) || when > entered.get(id))) {
                    entered.set(id, when);
                }
            });

            const uniqueCases = [...cases.values()];
            const dates = [...entered.values()];

            active = uniqueCases.length;
            inProgress = uniqueCases.filter(isIP).length;
            waiting = uniqueCases.filter(isWFD).length;
            today = dates.filter(isToday).length;
            latest = dates.reduce((a, d) => (!a || d > a ? d : a), null);

            statusCounts = new Map();
            uniqueCases.forEach(i => {
                const s = statusOf(i);
                statusCounts.set(s, (statusCounts.get(s) || 0) + 1);
            });
            if ($('panel').classList.contains('editing')) renderSeenStatuses();

            if (DEBUG) console.log(
                `Queue Monitor [${scopeText()}] | Queue items: ${items.length} | ` +
                `Unique cases: ${active} | ${settings.ipLabel}: ${inProgress} | ` +
                `${settings.wfdLabel}: ${waiting} | Today: ${today} | ` +
                `Not counted: ${extras.length}`
            );
            if (DEBUG && extras.length) console.table(extras);
            if (DEBUG) console.table(uniqueCases.map(i => ({
                case: labelOf(i),
                status: statusOf(i),
                ['counted as ' + settings.ipLabel]: isIP(i),
                ['counted as ' + settings.wfdLabel]: isWFD(i),
                queue: queueOf(i)
            })));

            // STATUS SNAPSHOT (per unique case)
            const snapshot = {};
            uniqueCases.forEach(i => {
                snapshot[i['c.incidentid']] = { s: statusOf(i) };
            });

            // Read, compare and save in one step so two open
            // D365 tabs don't both alert for the same change
            const stored = GM_getValue(STORAGE.seen, null);
            GM_setValue(STORAGE.seen, { sig, cases: snapshot });

            // First run, or the watched scope changed: baseline only, no alert
            if (stored && stored.sig === sig && stored.cases) {
                const seen = stored.cases;
                const freshCases = uniqueCases.filter(i => !(i['c.incidentid'] in seen));
                const changed = uniqueCases.filter(i => {
                    const prev = seen[i['c.incidentid']];
                    return prev && prev.s !== statusOf(i);
                });
                alertChanges(freshCases, changed, seen);
            }

            if (failing) console.log('Queue check recovered');
            failing = false;
            lastCheck = new Date().toLocaleTimeString();
        } catch (err) {
            console.error('Queue check failed:', err);
            if (!failing) notify('Queue check failed', err.message);
            failing = true;
            lastCheck = 'Failed at ' + new Date().toLocaleTimeString() +
                ' (' + err.message + ')';
        } finally {
            checking = false;
            $('check').textContent = 'Queue check: ' + lastCheck;
            update();
            if (recheck) {
                recheck = false;
                setTimeout(() => check(true), 0);
            }
        }
    }

    // ==========================================================
    // SETTINGS SCREEN
    // ==========================================================
    let picked = new Map();       // queueid -> name (while editing)
    let queueList = null;         // [{ id, name }] loaded from D365
    let queueLoadError = '';

    function fillForm(s) {
        $('s-scope').value = s.scope;
        $('s-worker').value = s.worker;
        $('s-ip-label').value = s.ipLabel;
        $('s-ip-statuses').value = s.ipStatuses.join('\n');
        $('s-wfd-label').value = s.wfdLabel;
        $('s-wfd-statuses').value = s.wfdStatuses.join('\n');
        picked = new Map(s.queues.map(q => [q.id, q.name]));
        $('s-queue-search').value = '';
        $('s-error').textContent = '';
        syncScopeBox();
        renderQueueList();
        renderSeenStatuses();
    }

    function syncScopeBox() {
        $('s-queue-box').style.display =
            $('s-scope').value === 'selected' ? 'block' : 'none';
    }

    function renderSeenStatuses() {
        const box = $('s-seen-statuses');
        box.textContent = '';
        if (!statusCounts.size) {
            box.textContent = 'No data yet - save, then reopen after the next check.';
            return;
        }
        [...statusCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .forEach(([s, n]) => {
                const tag = document.createElement('span');
                tag.className = 's-status';
                tag.textContent = s + ' (' + n + ')';
                box.appendChild(tag);
            });
    }

    function renderQueueList() {
        const list = $('s-queue-list');
        list.textContent = '';
        if (queueLoadError) {
            list.textContent = 'Could not load queues: ' + queueLoadError;
        } else if (!queueList) {
            list.textContent = 'Loading queues...';
        } else {
            const term = $('s-queue-search').value.trim().toLowerCase();
            // Keep saved queues visible even if they are no longer listed
            const known = new Set(queueList.map(q => q.id));
            const rows = [
                ...[...picked].filter(([id]) => !known.has(id))
                    .map(([id, name]) => ({ id, name })),
                ...queueList
            ].filter(q => !term || q.name.toLowerCase().includes(term));

            if (!rows.length) list.textContent = 'No matching queues.';
            rows.forEach(q => {
                const row = document.createElement('label');
                row.className = 's-queue';
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = picked.has(q.id);
                box.addEventListener('change', () => {
                    if (box.checked) picked.set(q.id, q.name);
                    else picked.delete(q.id);
                    updateQueueCount();
                });
                const name = document.createElement('span');
                name.textContent = q.name;
                row.append(box, name);
                list.appendChild(row);
            });
        }
        updateQueueCount();
    }

    function updateQueueCount() {
        $('s-queue-count').textContent = picked.size + ' queue' +
            (picked.size === 1 ? '' : 's') + ' selected';
    }

    async function loadQueueList() {
        queueLoadError = '';
        try {
            const rows = [];
            let url = 'queues?$select=name,queueid' +
                '&$filter=' + encodeURIComponent('statecode eq 0') + '&$orderby=name';
            for (let n = 0; url && n < 10; n++) {
                const data = await getJson(url);
                (data.value || []).forEach(q => {
                    if (GUID.test(q.queueid)) {
                        rows.push({ id: q.queueid.toLowerCase(), name: q.name || q.queueid });
                    }
                });
                const nextLink = data['@odata.nextLink'];
                url = null;
                if (nextLink) {
                    const u = new URL(nextLink, location.origin);
                    const base = '/api/data/v9.2/';
                    if (u.origin === location.origin && u.pathname.startsWith(base)) {
                        url = u.pathname.slice(base.length) + u.search;
                    }
                }
            }
            queueList = rows;
        } catch (err) {
            queueLoadError = err.message;
        }
        renderQueueList();
    }

    function openSettings() {
        setHidden(false);
        setCollapsed(false);
        $('panel').classList.add('editing');
        fillForm(settings);
        if (!queueList) loadQueueList();
    }

    function closeSettings() {
        $('panel').classList.remove('editing');
    }

    const parseStatuses = v =>
        v.split(/[\n,]/).map(s => s.trim().toLowerCase()).filter(Boolean);

    $('gear').onclick = () => {
        if ($('panel').classList.contains('editing')) closeSettings();
        else openSettings();
    };
    // Stop Enter in a text box from saving, and keep keystrokes in the
    // settings form from triggering D365 keyboard shortcuts
    $('settings').addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault();
    });
    $('s-scope').addEventListener('change', syncScopeBox);
    $('s-queue-search').addEventListener('input', renderQueueList);
    $('s-cancel').addEventListener('click', closeSettings);
    $('s-reset').addEventListener('click', () => {
        fillForm(DEFAULTS);
        $('s-error').textContent = 'Defaults loaded - press Save to apply.';
    });

    $('settings').addEventListener('submit', e => {
        e.preventDefault();
        const scope = $('s-scope').value;
        const ipStatuses = parseStatuses($('s-ip-statuses').value);
        const wfdStatuses = parseStatuses($('s-wfd-statuses').value);

        if (scope === 'selected' && !picked.size) {
            $('s-error').textContent = 'Pick at least one queue.';
            return;
        }
        if (scope === 'selected' && picked.size > 200) {
            $('s-error').textContent =
                'Pick 200 queues or fewer, or use "All queues I can see".';
            return;
        }
        if (!ipStatuses.length || !wfdStatuses.length) {
            $('s-error').textContent = 'Each group needs at least one status.';
            return;
        }

        const saved = {
            scope,
            queues: [...picked].map(([id, name]) => ({ id, name }))
                .sort((a, b) => a.name.localeCompare(b.name)),
            worker: $('s-worker').value,
            ipLabel: cleanLabel($('s-ip-label').value, DEFAULTS.ipLabel),
            ipStatuses,
            wfdLabel: cleanLabel($('s-wfd-label').value, DEFAULTS.wfdLabel),
            wfdStatuses
        };
        GM_setValue(STORAGE.settings, saved);
        const scopeChanged = scopeSig(loadSettings()) !== scopeSig(settings);
        settings = loadSettings();
        applySettingsToUI();
        closeSettings();

        if (scopeChanged) {
            generation++;
            // New scope = new baseline (no flood of "new case" alerts)
            active = inProgress = waiting = today = '?';
            latest = null;
            statusCounts = new Map();
        }
        check(true);
        update();
    });

    // TAMPERMONKEY MENU
    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('⚙ Queue Monitor settings', openSettings);
        GM_registerMenuCommand('Show / hide Queue Monitor', () =>
            setHidden(!host.classList.contains('hidden')));
    }

    // START
    update();
    setInterval(update, 1000);
    check();
    setInterval(check, CHECK_MS);
})();
