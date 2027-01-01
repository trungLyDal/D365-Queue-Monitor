// ==UserScript==
// @name         D365 Queue Monitor
// @namespace    junly
// @version      3.13
// @description  D365 queue monitor: new case, transfer, status and SLA alerts, waiting-too-long reminder, optional Teams messages, custom work hours, Canadian statutory holidays, configurable queues/statuses
// @homepageURL  https://github.com/trungLyDal/D365-Queue-Monitor
// @supportURL   https://github.com/trungLyDal/D365-Queue-Monitor/issues
// @updateURL    https://raw.githubusercontent.com/trungLyDal/D365-Queue-Monitor/main/d365-queue-monitor.user.js
// @downloadURL  https://raw.githubusercontent.com/trungLyDal/D365-Queue-Monitor/main/d365-queue-monitor.user.js
// @match        https://*.dynamics.com/main.aspx*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @grant        GM_openInTab
// @grant        GM_xmlhttpRequest
// @grant        window.focus
// @connect      api.powerplatform.com
// @connect      logic.azure.com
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
    const ALERT_MS = 10 * 1000;         // alert auto-dismiss
    const ALERT_LINES = 6;              // max cases listed in one alert
    const PAGE_SIZE = 5000;             // queue items per API page
    const MAX_PAGES = 10;               // safety cap (50,000 items)
    const AWAY_MS = 5 * 60 * 1000;      // no mouse/keyboard in D365 = away
    const TEAMS_LINES = 10;             // max cases listed in one Teams message
    const TEAMS_KEEP_MS = 2 * 60 * 60 * 1000;   // stop retrying after this
    const GONE_MS = 30 * 24 * 60 * 60 * 1000;   // remember cases that left this long
    const RECENT_MAX = 20;              // recent alerts kept in the panel
    const STALE_MS = 3 * 60 * 1000;     // no good check for this long = STALE (or 3 missed checks)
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
        wfdStatuses: ['waiting for detail'],
        teamsMode: 'off',    // 'off' | 'away' | 'always'
        teamsUrl: '',        // Teams workflow link - treat it like a password
        teamsMention: '',    // work email to @mention on alerts (blank = nobody)
        pingMode: 'all',     // 'all' | 'pick': which alerts use the @mention
        pingFor: ['high', 'sla', 'mine'],   // used when pingMode = 'pick'
        teamsStatus: false,  // also send status changes
        teamsTitles: false,  // include case titles (off = case number only)
        teamsMoves: true,    // also send transfers between watched queues
        daily: true,         // one "still running" message per workday
        holdLabel: 'HOLD',
        holdStatuses: ['on hold'],
        highPriorities: ['high', 'critical', 'urgent'],
        slaMins: 60,         // warn this long before an SLA is due (0 = off)
        waitDays: 7,         // remind when waiting/on hold this long (0 = off)
        waitWho: 'mine',     // 'mine' | 'all': whose waiting cases to list
        onlyHours: true,     // only alert during the hours below
        days: [1, 2, 3, 4, 5],   // 0 = Sunday ... 6 = Saturday
        hoursStart: '08:00',
        hoursEnd: '16:00',   // earlier than the start = overnight shift
        tz: '',              // '' = this computer's time zone
        holidays: '',        // province code, e.g. 'ON' ('' = none)
        daysOff: [],         // extra days off, 'YYYY-MM-DD'
        quietPopups: true,   // the hours also apply to desktop pop-ups
        autoCollapse: true,  // collapse the panel while a case is open
        gridSecs: 0,         // also reload the D365 grid this often (0 = only on a change)
        checkSecs: 60        // check for alerts this often
    };

    // Log case tables to the browser console (off by default: keeps
    // customer data out of the console and avoids memory growth)
    const DEBUG = false;

    // Settings + alert history are kept per D365 org (prod, sandbox...)
    const ORG = location.host.toLowerCase();
    const STORAGE = {
        hidden: 'd365_monitor_hidden',
        width: 'd365_monitor_width_v38',     // new keys: new layout
        height: 'd365_monitor_height_v38',
        tab: 'd365_monitor_tab',
        theme: 'd365_monitor_theme',         // 'dark' | 'light'
        settings: 'd365_monitor_settings::' + ORG,
        seen: 'd365_monitor_seen_v5::' + ORG,
        gone: 'd365_monitor_gone::' + ORG,       // cases that left the queues
        collapsed: 'd365_monitor_collapsed',
        active: 'd365_monitor_last_active',
        recent: 'd365_monitor_recent::' + ORG,
        outbox: 'd365_monitor_teams_outbox::' + ORG,
        failSent: 'd365_monitor_teams_fail::' + ORG,
        held: 'd365_monitor_held::' + ORG,       // waiting for work hours
        shift: 'd365_monitor_shift::' + ORG,     // last workday started
        sla: 'd365_monitor_sla_warned::' + ORG,
        waitTold: 'd365_monitor_wait_told::' + ORG   // last reminder pop-up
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
    const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
    const cleanBool = (v, fallback) => typeof v === 'boolean' ? v : fallback;
    const cleanTime = (v, fallback) => TIME.test(v) ? v : fallback;
    function cleanDays(v) {
        const out = Array.isArray(v)
            ? [...new Set(v)].filter(d => Number.isInteger(d) && d >= 0 && d <= 6) : [];
        return out.length ? out.sort() : DEFAULTS.days.slice();
    }
    function cleanZone(v) {
        if (!v || typeof v !== 'string') return '';
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: v });
            return v;
        } catch (e) {
            return '';
        }
    }

    // ==========================================================
    // STATUTORY HOLIDAYS (worked out from each holiday's rule, so
    // there are no yearly dates to update). Lists follow each
    // province's employment standards law.
    // ==========================================================
    const pad2 = n => String(n).padStart(2, '0');
    const ymd = (y, m, d) => y + '-' + pad2(m) + '-' + pad2(d);
    // Weekday of a calendar date, 0 = Sunday
    const weekdayOf = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const nthMonday = (y, m, n) =>
        ymd(y, m, 1 + (8 - weekdayOf(y, m, 1)) % 7 + (n - 1) * 7);
    function goodFriday(y) {
        // Easter Sunday (Gregorian calendar), minus two days
        const a = y % 19, b = Math.floor(y / 100), c = y % 100;
        const h = (19 * a + b - Math.floor(b / 4) -
            Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
        const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7;
        const m = Math.floor((a + 11 * h + 22 * l) / 451);
        const n = h + l - 7 * m + 114;
        return new Date(Date.UTC(y, Math.floor(n / 31) - 1, n % 31 + 1 - 2))
            .toISOString().slice(0, 10);
    }
    const HOLIDAYS = {
        newYear: ["New Year's Day", y => ymd(y, 1, 1)],
        family: ['Family Day', y => nthMonday(y, 2, 3)],
        goodFriday: ['Good Friday', goodFriday],
        // The Monday before May 25
        victoria: ['Victoria Day', y => ymd(y, 5, 24 - (weekdayOf(y, 5, 24) + 6) % 7)],
        indigenous: ['National Indigenous Peoples Day', y => ymd(y, 6, 21)],
        stJean: ['National Holiday (Saint-Jean-Baptiste)', y => ymd(y, 6, 24)],
        canada: ['Canada Day', y => ymd(y, 7, 1)],
        nunavut: ['Nunavut Day', y => ymd(y, 7, 9)],
        august: ['Civic Holiday', y => nthMonday(y, 8, 1)],
        discovery: ['Discovery Day', y => nthMonday(y, 8, 3)],
        labour: ['Labour Day', y => nthMonday(y, 9, 1)],
        truth: ['National Day for Truth and Reconciliation', y => ymd(y, 9, 30)],
        thanksgiving: ['Thanksgiving', y => nthMonday(y, 10, 2)],
        remembrance: ['Remembrance Day', y => ymd(y, 11, 11)],
        christmas: ['Christmas Day', y => ymd(y, 12, 25)],
        boxing: ['Boxing Day', y => ymd(y, 12, 26)]
    };
    // code: [name, holidays besides the five every list has, local names]
    const EVERYWHERE = ['newYear', 'goodFriday', 'canada', 'labour', 'christmas'];
    const REGIONS = {
        AB: ['Alberta', ['family', 'victoria', 'thanksgiving', 'remembrance']],
        BC: ['British Columbia', ['family', 'victoria', 'august', 'truth',
            'thanksgiving', 'remembrance'], { august: 'B.C. Day' }],
        MB: ['Manitoba', ['family', 'victoria', 'truth', 'thanksgiving'],
            { family: 'Louis Riel Day', truth: 'Orange Shirt Day' }],
        NB: ['New Brunswick', ['family', 'august', 'remembrance'],
            { august: 'New Brunswick Day' }],
        NL: ['Newfoundland and Labrador', ['remembrance'], { canada: 'Memorial Day' }],
        NT: ['Northwest Territories', ['victoria', 'indigenous', 'august', 'truth',
            'thanksgiving', 'remembrance']],
        NS: ['Nova Scotia', ['family'], { family: 'Heritage Day' }],
        NU: ['Nunavut', ['victoria', 'nunavut', 'august', 'truth',
            'thanksgiving', 'remembrance']],
        ON: ['Ontario', ['family', 'victoria', 'thanksgiving', 'boxing']],
        PE: ['Prince Edward Island', ['family', 'truth', 'remembrance'],
            { family: 'Islander Day' }],
        QC: ['Quebec', ['victoria', 'stJean', 'thanksgiving'],
            { victoria: "National Patriots' Day" }],
        SK: ['Saskatchewan', ['family', 'victoria', 'august', 'thanksgiving',
            'remembrance'], { august: 'Saskatchewan Day' }],
        YT: ['Yukon', ['victoria', 'indigenous', 'discovery', 'truth',
            'thanksgiving', 'remembrance']],
        CA: ['Federally regulated workplaces', ['victoria', 'truth',
            'thanksgiving', 'remembrance', 'boxing']]
    };
    const cleanRegion = v =>
        typeof v === 'string' && Object.hasOwn(REGIONS, v) ? v : '';
    // [{ date: 'YYYY-MM-DD', name }] for one year, in date order
    function holidaysIn(region, year) {
        if (!region) return [];
        const [, more, names = {}] = REGIONS[region];
        return [...EVERYWHERE, ...more]
            .map(k => ({ date: HOLIDAYS[k][1](year), name: names[k] || HOLIDAYS[k][0] }))
            .sort((a, b) => a.date < b.date ? -1 : 1);
    }
    function isDate(v) {
        const m = /^(20\d\d)-(\d\d)-(\d\d)$/.exec(v);
        if (!m) return false;
        const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
        return d.toISOString().slice(0, 10) === v;
    }
    const cleanDates = v => Array.isArray(v)
        ? [...new Set(v)].filter(isDate).sort().slice(0, 100) : [];

    // Only Microsoft workflow addresses are accepted
    function cleanTeamsUrl(v) {
        try {
            const u = new URL(String(v || '').trim());
            const ok = u.protocol === 'https:' && !u.username &&
                /\.(api\.powerplatform\.com|logic\.azure\.com)$/i.test(u.hostname);
            return ok ? u.href : '';
        } catch (e) {
            return '';
        }
    }
    // Sign-in address of the person to @mention
    function cleanEmail(v) {
        const s = String(v || '').trim();
        return s.length <= 200 && /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[^\s@<>"'&]+$/.test(s) ? s : '';
    }
    // Alerts that can use the @mention
    const PINGS = ['high', 'sla', 'mine', 'new', 'wait'];
    const cleanPings = v => Array.isArray(v)
        ? PINGS.filter(k => v.includes(k)) : DEFAULTS.pingFor.slice();
    const WAIT_DAYS = [0, 2, 3, 5, 7, 10, 14, 30];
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
            wfdStatuses: cleanList(raw.wfdStatuses, DEFAULTS.wfdStatuses),
            teamsMode: ['off', 'away', 'always'].includes(raw.teamsMode)
                ? raw.teamsMode : DEFAULTS.teamsMode,
            teamsUrl: cleanTeamsUrl(raw.teamsUrl),
            teamsMention: cleanEmail(raw.teamsMention),
            pingMode: raw.pingMode === 'pick' ? 'pick' : 'all',
            pingFor: cleanPings(raw.pingFor),
            teamsStatus: raw.teamsStatus === true,
            teamsTitles: raw.teamsTitles === true,
            teamsMoves: cleanBool(raw.teamsMoves, DEFAULTS.teamsMoves),
            daily: cleanBool(raw.daily, DEFAULTS.daily),
            holdLabel: cleanLabel(raw.holdLabel, DEFAULTS.holdLabel),
            holdStatuses: cleanList(raw.holdStatuses, DEFAULTS.holdStatuses),
            highPriorities: cleanList(raw.highPriorities, DEFAULTS.highPriorities),
            slaMins: [0, 15, 30, 60, 120, 240].includes(raw.slaMins)
                ? raw.slaMins : DEFAULTS.slaMins,
            waitDays: WAIT_DAYS.includes(raw.waitDays) ? raw.waitDays : DEFAULTS.waitDays,
            waitWho: raw.waitWho === 'all' ? 'all' : 'mine',
            onlyHours: cleanBool(raw.onlyHours, DEFAULTS.onlyHours),
            days: cleanDays(raw.days),
            hoursStart: cleanTime(raw.hoursStart, DEFAULTS.hoursStart),
            hoursEnd: cleanTime(raw.hoursEnd, DEFAULTS.hoursEnd),
            tz: cleanZone(raw.tz),
            holidays: cleanRegion(raw.holidays),
            daysOff: cleanDates(raw.daysOff),
            quietPopups: cleanBool(raw.quietPopups, DEFAULTS.quietPopups),
            autoCollapse: cleanBool(raw.autoCollapse, DEFAULTS.autoCollapse),
            gridSecs: [0, 30, 60, 120, 300, 600].includes(raw.gridSecs)
                ? raw.gridSecs : DEFAULTS.gridSecs,
            checkSecs: [30, 60, 120, 300].includes(raw.checkSecs)
                ? raw.checkSecs : DEFAULTS.checkSecs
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
    let next = Date.now() + settings.gridSecs * 1000;
    let failing = false;
    let checking = false;
    let lastRun = 0;
    let latest = null;
    let today = '?';
    let active = '?';
    let inProgress = '?';
    let waiting = '?';
    let onHold = '?';
    let highCount = '?';
    let lastCheck = 'Waiting...';
    let statusCounts = new Map();   // status -> count (for Settings hint)
    let generation = 0;             // bumps when the watched scope changes
    let recheck = false;            // run again after an in-flight check
    let failures = 0;               // failed checks in a row
    let lastOk = 0;                 // time of the last good check
    let truncated = false;          // hit MAX_PAGES: counts are incomplete
    let teamsError = '';
    let slaError = '';
    let failTold = false;           // this outage has been reported
    let titles = new Map();         // incidentid -> title (memory only)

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
        /* DARK (default) */
        :host {
            color-scheme: dark;
            --bg: #151a23; --surface: #242b38; --raised: #333c4d; --line: #3a4456;
            --edge: #77849c; --thumb: #8592ab;
            --text: #ffffff; --soft: #e1e6ef; --muted: #bcc5d4;
            --ip: #74b6ff; --wfd: #f7c04f; --hold: #c2aeff; --rest: #77849c;
            --good: #5fe394; --bad: #ffa0a0; --late: #ff9f5a; --moved: #45dfa8;
            --link: #8cc3ff; --ip-text: #8cc3ff; --wfd-text: #f7c04f; --hold-text: #cdbcff;
            --warn-text: #ffe3a8; --btn: #74b6ff; --on-btn: #0b1728; --on-late: #1f1204;
            --good-bg: #1c3a2e; --bad-bg: #49303a; --wait-bg: #40392c;
            --shadow: 0 1px 2px rgba(0,0,0,.3), 0 14px 40px rgba(10,14,25,.38);
        }
        /* LIGHT */
        :host(.light) {
            color-scheme: light;
            --bg: #ffffff; --surface: #f1f4f8; --raised: #dfe5ee; --line: #d3dae4;
            --edge: #7c889b; --thumb: #7c889b;
            --text: #161b24; --soft: #333c4b; --muted: #515c6e;
            --ip: #2b7cd3; --wfd: #d99400; --hold: #8560dc; --rest: #8b96a8;
            --good: #0b6b35; --bad: #b3182a; --late: #b84a00; --moved: #0f8a62;
            --link: #125aa3; --ip-text: #125aa3; --wfd-text: #845400; --hold-text: #6540bd;
            --warn-text: #6b4300; --btn: #125aa3; --on-btn: #ffffff; --on-late: #ffffff;
            --good-bg: #dcf3e5; --bad-bg: #fbe1e4; --wait-bg: #fdefcf;
            --shadow: 0 1px 2px rgba(20,30,50,.12), 0 12px 32px rgba(20,30,50,.2);
        }
        [hidden] { display: none !important; }
        button, input, select, textarea { font: inherit; color: inherit; }
        button { cursor: pointer; }
        :focus-visible { outline: 2px solid var(--ip); outline-offset: 1px; }
        svg { display: block; width: 16px; height: 16px; fill: none; stroke: currentColor;
            stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

        .panel, .restore-tab {
            font-family: "Segoe UI Variable Text", "Segoe UI", -apple-system,
                BlinkMacSystemFont, sans-serif;
            font-size: 13px; line-height: 1.4; letter-spacing: normal;
            text-align: left; color: var(--text); background: var(--bg);
            border: 1px solid var(--line);
            box-shadow: var(--shadow);
        }
        .panel {
            position: relative; display: flex; flex-direction: column;
            width: 360px; height: 600px;
            min-width: 300px; max-width: min(620px, calc(100vw - 48px));
            min-height: 340px; max-height: calc(100vh - 48px);
            border-radius: 14px; overflow: hidden;
        }

        /* RESIZE: the panel sits bottom-right, so it grows from top-left */
        .grip {
            position: absolute; top: 0; left: 0; width: 18px; height: 18px;
            z-index: 2; cursor: nwse-resize; touch-action: none;
        }
        .grip::before {
            content: ''; position: absolute; top: 5px; left: 5px; width: 7px; height: 7px;
            border-top: 2px solid var(--edge); border-left: 2px solid var(--edge);
            border-top-left-radius: 5px;
        }
        .grip:hover::before { border-color: var(--ip); }

        /* HEADER */
        .header {
            display: flex; align-items: center; gap: 2px; flex-shrink: 0;
            padding: 11px 8px 10px 18px; user-select: none;
        }
        .brand { flex: 1; min-width: 0; }
        .heading { font-size: 15px; font-weight: 650; line-height: 1.25; }
        .subtitle, .row-text, .foot-text div {
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .subtitle { font-size: 12px; color: var(--muted); }
        .live {
            display: inline-flex; align-items: center; gap: 5px; margin-right: 4px;
            padding: 2px 8px; border-radius: 20px; font-size: 11px; font-weight: 650;
            letter-spacing: .3px; color: var(--good); background: var(--good-bg);
        }
        .live::before {
            content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor;
        }
        .live.bad { color: var(--bad); background: var(--bad-bg); }
        .live.wait { color: var(--wfd-text); background: var(--wait-bg); }
        .icon-btn {
            display: grid; place-items: center; width: 28px; height: 28px; padding: 0;
            border: none; border-radius: 7px; background: transparent; color: var(--muted);
        }
        .icon-btn:hover, .editing #gear { background: var(--raised); color: var(--text); }
        .plus, .collapsed .minus, .play, .paused .bars, .moon, :host(.light) .sun { display: none; }
        .collapsed .plus, .paused .play, :host(.light) .moon { display: block; }

        /* Time until the next grid refresh */
        .progress-track { flex-shrink: 0; height: 2px; background: var(--line); }
        .progress-fill {
            height: 100%; background: var(--ip); transform: scaleX(0); transform-origin: left;
        }

        /* BODY */
        .body {
            flex: 1; min-height: 0; display: flex; flex-direction: column;
            padding: 12px 14px 0; overflow-y: auto; overscroll-behavior: contain;
        }
        .note {
            flex-shrink: 0; margin-bottom: 10px; padding: 7px 10px; border-radius: 8px;
            font-size: 12px; color: var(--soft); background: var(--surface);
            border-left: 3px solid var(--ip);
        }
        .note.warn { border-left-color: var(--wfd); color: var(--warn-text); }
        .note:empty { display: none; }

        /* OVERVIEW: total, how it splits, then the three groups */
        .total { display: flex; align-items: baseline; gap: 7px; flex-shrink: 0; }
        .main-number {
            font-size: 34px; font-weight: 650; line-height: 1; letter-spacing: -1px;
            font-variant-numeric: tabular-nums;
        }
        .total-label { font-size: 13px; color: var(--soft); }
        .bar {
            display: flex; gap: 2px; flex-shrink: 0; height: 8px; margin: 10px 0 8px;
            border-radius: 5px; overflow: hidden; background: var(--raised);
        }
        .bar span { flex: 0 0 0; min-width: 0; transition: flex-grow .3s; }
        .bar .ip { background: var(--ip); }
        .bar .wfd { background: var(--wfd); }
        .bar .hold { background: var(--hold); }
        .bar .rest { background: var(--rest); }
        .groups, .facts {
            display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); flex-shrink: 0;
        }
        .groups { gap: 6px; }
        .group { padding: 7px 10px 8px; border-radius: 9px; background: var(--surface); }
        .stat-value {
            font-weight: 650; font-variant-numeric: tabular-nums;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .group .stat-value { font-size: 21px; line-height: 1.25; }
        .stat-name { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted); }
        .group .stat-name::before {
            content: ''; width: 7px; height: 7px; border-radius: 2px; background: currentColor;
        }
        .group.ip .stat-name::before { background: var(--ip); }
        .group.wfd .stat-name::before { background: var(--wfd); }
        .group.hold .stat-name::before { background: var(--hold); }
        .facts { padding: 10px 10px 11px; gap: 6px; }
        .facts > div { min-width: 0; }
        .facts .stat-value { font-size: 14px; }
        .stat-value.high.some { color: var(--bad); }

        /* TABS + LISTS */
        .tabs {
            display: flex; gap: 2px; flex-shrink: 0; padding: 3px;
            border-radius: 9px; background: var(--surface);
        }
        .tab {
            flex: 1; display: flex; justify-content: center; align-items: center; gap: 6px;
            padding: 5px 8px; border: none; border-radius: 7px; background: transparent;
            color: var(--muted); font-weight: 600;
        }
        .tab:hover { color: var(--text); }
        .tab[aria-selected="true"] { background: var(--raised); color: var(--text); }
        .badge {
            min-width: 18px; padding: 0 5px; border-radius: 9px; font-size: 12px;
            line-height: 17px; text-align: center; font-variant-numeric: tabular-nums;
            color: var(--on-late); background: var(--late);
        }
        .badge.zero { color: var(--muted); background: var(--line); }
        .pane { flex: 1; min-height: 150px; display: flex; flex-direction: column; }
        .pane-head {
            display: flex; justify-content: space-between; align-items: center; gap: 8px;
            flex-shrink: 0; padding: 8px 2px 5px; font-size: 12px; color: var(--muted);
        }
        #late { flex: 1; min-height: 0; display: flex; flex-direction: column; }
        .recent-list {
            flex: 1; min-height: 0; overflow-y: auto; margin-right: -11px; padding: 0 2px 8px 0;
            scrollbar-gutter: stable;
        }
        .recent-item {
            display: block; padding: 6px 10px 7px; margin-bottom: 4px; border-radius: 8px;
            border-left: 3px solid var(--wfd); background: var(--surface);
            color: var(--soft); text-decoration: none;
        }
        .recent-item:hover { background: var(--raised); }
        .recent-item.new { border-left-color: var(--ip); }
        .recent-item.back { border-left-color: var(--hold); }
        .recent-item.moved { border-left-color: var(--moved); }
        .recent-item.sla { border-left-color: var(--bad); }
        .recent-item.late { border-left-color: var(--late); }
        .row-top { display: flex; align-items: center; gap: 6px; }
        .row-num { font-weight: 650; color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .row-when { margin-left: auto; flex-shrink: 0; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
        .late .row-when { color: var(--late); font-weight: 600; }
        .row-high {
            flex-shrink: 0; padding: 0 6px; border-radius: 9px; font-size: 11px;
            font-weight: 650; color: var(--bad); background: var(--bad-bg);
        }
        .row-text { font-size: 12.5px; color: var(--muted); }
        .row-title { color: var(--text); }
        .recent-empty { padding: 14px 4px; color: var(--muted); text-align: center; }

        /* Short panel: scroll everything together, not a list inside it */
        .body { container-type: size; }
        @container (max-height: 400px) {
            .pane, #late, .recent-list { flex: none; min-height: 0; }
            .recent-list { overflow: visible; margin-right: 0; padding-right: 0; }
            .tabs { position: sticky; top: 0; z-index: 1; box-shadow: 0 0 0 4px var(--bg); }
        }

        /* FOOTER */
        .footer {
            display: flex; align-items: center; gap: 6px; flex-shrink: 0;
            padding: 7px 10px 8px 16px; border-top: 1px solid var(--line);
        }
        .foot-text { flex: 1; min-width: 0; font-size: 12px; color: var(--muted); }
        .footer .icon-btn { background: var(--surface); color: var(--soft); }
        .footer .icon-btn:hover { background: var(--raised); color: var(--text); }

        /* Always-visible scroll bars (browsers may hide the normal ones) */
        .body::-webkit-scrollbar, .recent-list::-webkit-scrollbar,
        .s-scroll::-webkit-scrollbar, .s-queue-list::-webkit-scrollbar { width: 9px; }
        .body::-webkit-scrollbar-track, .recent-list::-webkit-scrollbar-track,
        .s-scroll::-webkit-scrollbar-track, .s-queue-list::-webkit-scrollbar-track {
            background: var(--surface); border-radius: 5px;
        }
        .body::-webkit-scrollbar-thumb, .recent-list::-webkit-scrollbar-thumb,
        .s-scroll::-webkit-scrollbar-thumb, .s-queue-list::-webkit-scrollbar-thumb {
            background: var(--thumb); border: 2px solid var(--surface); border-radius: 5px;
            min-height: 30px;
        }

        /* SETTINGS */
        .settings { display: none; flex: 1; min-height: 0; flex-direction: column; }
        .editing .settings { display: flex; }
        .editing .body, .editing .footer, .editing .mini, .editing .progress-track { display: none; }
        .s-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 12px 8px 14px; overscroll-behavior: contain; }
        .s-head { display: flex; justify-content: space-between; align-items: center; padding-bottom: 8px; }
        .s-title { font-size: 13px; font-weight: 650; }
        .s-sec { margin-bottom: 6px; border-radius: 10px; background: var(--surface); }
        .s-sec summary {
            display: flex; align-items: center; gap: 8px; padding: 10px 12px;
            border-radius: 10px; font-weight: 600; list-style: none; cursor: pointer;
        }
        .s-sec summary::-webkit-details-marker { display: none; }
        .s-sec summary::after {
            content: ''; flex-shrink: 0; width: 6px; height: 6px; margin-top: -3px;
            border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted);
            transform: rotate(45deg);
        }
        .s-sec[open] summary::after { margin-top: 3px; transform: rotate(-135deg); }
        .s-sec summary:hover { background: var(--raised); }
        .s-sum {
            flex: 1; min-width: 0; text-align: right; font-size: 12px; font-weight: 400;
            color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .s-in { padding: 0 12px 13px; }
        .s-label { display: block; margin: 12px 0 4px; font-size: 12.5px; font-weight: 600; color: var(--soft); }
        .s-in > .s-label:first-child { margin-top: 2px; }
        .s-input {
            width: 100%; padding: 6px 8px; border: 1px solid var(--edge); border-radius: 7px;
            background: var(--bg); color: var(--text); font-size: 13px;
        }
        .s-input:focus { outline: 2px solid var(--ip); outline-offset: -1px; }
        textarea.s-input { resize: vertical; min-height: 48px; }
        .s-row { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 6px; align-items: start; }
        .s-days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 4px; }
        .s-day { padding: 5px 0 4px; border-radius: 7px; background: var(--bg); text-align: center; font-size: 12px; cursor: pointer; }
        .s-day input { display: block; margin: 0 auto 3px; }
        .settings input[type="checkbox"] { accent-color: var(--ip); width: 14px; height: 14px; flex-shrink: 0; }
        .s-times { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-top: 6px; }
        .s-check { display: flex; align-items: center; gap: 8px; margin-top: 8px; cursor: pointer; }
        .s-single { margin-top: 0; padding: 10px 12px; font-weight: 600; }
        .s-queue-box { margin-top: 6px; }
        .s-queue-list {
            max-height: 160px; overflow: auto; margin-top: 6px; padding: 4px;
            border: 1px solid var(--edge); border-radius: 7px; background: var(--bg);
        }
        .s-queue { display: flex; align-items: center; gap: 8px; padding: 4px 5px; border-radius: 5px; cursor: pointer; }
        .s-queue:hover { background: var(--raised); }
        .s-hint { margin-top: 5px; font-size: 12px; line-height: 1.45; color: var(--muted); }
        .s-status {
            display: inline-block; margin: 3px 4px 0 0; padding: 1px 8px;
            border-radius: 10px; background: var(--raised); color: var(--soft);
        }
        .s-link {
            padding: 0; border: none; background: none; color: var(--link);
            font-size: 12px; font-weight: 600; white-space: nowrap;
        }
        .s-link:hover { text-decoration: underline; }
        #s-teams-test { margin-top: 10px; }
        .s-foot { flex-shrink: 0; padding: 10px 14px 12px; border-top: 1px solid var(--line); }
        .s-error { margin-bottom: 8px; color: var(--bad); }
        .s-error:empty { display: none; }
        .controls { display: flex; gap: 8px; }
        .control-btn {
            flex: 1; padding: 8px 6px; border: 1px solid transparent; border-radius: 8px;
            background: var(--btn); color: var(--on-btn); font-weight: 650;
        }
        .control-btn:hover { filter: brightness(1.1); }
        .control-btn.secondary { background: var(--raised); color: var(--text); }

        /* COLLAPSED: header plus one row of numbers */
        .panel.collapsed { height: auto !important; min-height: 0; }
        .collapsed .body, .collapsed .footer, .collapsed .settings, .collapsed .grip { display: none; }
        .mini { display: none; grid-template-columns: repeat(6, minmax(0, 1fr)); padding: 8px 10px 10px; }
        .collapsed .mini { display: grid; }
        .chip { min-width: 0; text-align: center; }
        .chip-value, .chip-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .chip-value { font-size: 15px; font-weight: 650; font-variant-numeric: tabular-nums; }
        .chip-name { font-size: 11px; color: var(--muted); }
        .chip.ip .chip-value, .tab-stats .ip { color: var(--ip-text); }
        .chip.wfd .chip-value, .tab-stats .wfd { color: var(--wfd-text); }
        .chip.hold .chip-value, .tab-stats .hold { color: var(--hold-text); }

        /* HIDDEN: small tab */
        .restore-tab {
            display: none; align-items: center; gap: 10px; padding: 9px 14px;
            border-radius: 20px; font-weight: 600; white-space: nowrap;
        }
        .restore-tab:hover { background: var(--raised); }
        .restore-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--good); }
        .restore-tab.bad .restore-dot { background: var(--bad); }
        .restore-tab.wait .restore-dot { background: var(--wfd); }
        .tab-stats { display: flex; gap: 9px; color: var(--soft); font-variant-numeric: tabular-nums; }
        :host(.hidden) .panel { display: none; }
        :host(.hidden) .restore-tab { display: flex; }

        @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
    </style>

    <div class="panel" id="panel" role="region" aria-label="D365 Queue Monitor">
        <div class="grip" id="grip" title="Drag to resize. Double-click for the normal size."></div>
        <div class="header">
            <div class="brand">
                <div class="heading">Queue Monitor</div>
                <div class="subtitle" id="subtitle">Dynamics 365</div>
            </div>
            <span class="live wait" id="live">STARTING</span>
            <button type="button" class="icon-btn" id="gear" title="Settings" aria-label="Settings">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.8 1.17V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-2.9-1.1l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0-1.17-2.8H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.1-2.9l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 2.8 1.17l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            </button>
            <button type="button" class="icon-btn" id="collapse" title="Collapse" aria-label="Collapse">
                <svg class="minus" viewBox="0 0 24 24"><path d="M6 12h12"/></svg>
                <svg class="plus" viewBox="0 0 24 24"><path d="M6 12h12M12 6v12"/></svg>
            </button>
            <button type="button" class="icon-btn" id="hide" title="Hide" aria-label="Hide">
                <svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>
            </button>
        </div>
        <div class="progress-track"><div class="progress-fill" id="progress"></div></div>

        <div class="mini">
            <div class="chip" title="Unique active cases">
                <div class="chip-value" id="m-active">?</div>
                <div class="chip-name">Active</div>
            </div>
            <div class="chip ip" id="c-ip">
                <div class="chip-value" id="m-ip">?</div>
                <div class="chip-name" id="l-ip-chip">IP</div>
            </div>
            <div class="chip wfd" id="c-wfd">
                <div class="chip-value" id="m-wfd">?</div>
                <div class="chip-name" id="l-wfd-chip">WFD</div>
            </div>
            <div class="chip hold" id="c-hold">
                <div class="chip-value" id="m-hold">?</div>
                <div class="chip-name" id="l-hold-chip">HOLD</div>
            </div>
            <div class="chip" title="Active cases that entered a watched queue today">
                <div class="chip-value" id="m-today">?</div>
                <div class="chip-name">Today</div>
            </div>
            <div class="chip" title="Time since the newest active case entered a watched queue">
                <div class="chip-value" id="m-latest">?</div>
                <div class="chip-name">Latest</div>
            </div>
        </div>

        <div class="body">
            <div class="note" id="hours"></div>
            <div class="note warn" id="warn"></div>

            <div class="total" title="Unique active cases in the watched queues">
                <span class="main-number" id="active">?</span>
                <span class="total-label">active cases</span>
            </div>
            <div class="bar" aria-hidden="true">
                <span class="ip" id="b-ip"></span>
                <span class="wfd" id="b-wfd"></span>
                <span class="hold" id="b-hold"></span>
                <span class="rest" id="b-rest" title="Other statuses"></span>
            </div>
            <div class="groups">
                <div class="group ip" id="t-ip-main">
                    <div class="stat-value" id="inprogress">?</div>
                    <div class="stat-name" id="l-ip-main">IP</div>
                </div>
                <div class="group wfd" id="t-wfd">
                    <div class="stat-value" id="waiting">?</div>
                    <div class="stat-name" id="l-wfd-main">WFD</div>
                </div>
                <div class="group hold" id="t-hold">
                    <div class="stat-value" id="onhold">?</div>
                    <div class="stat-name" id="l-hold-main">HOLD</div>
                </div>
            </div>
            <div class="facts">
                <div id="t-high">
                    <div class="stat-value high" id="high">?</div>
                    <div class="stat-name">High priority</div>
                </div>
                <div title="Active cases that entered a watched queue today">
                    <div class="stat-value" id="today">?</div>
                    <div class="stat-name">Today</div>
                </div>
                <div title="Time since the newest active case entered a watched queue">
                    <div class="stat-value" id="latest">?</div>
                    <div class="stat-name">Latest case</div>
                </div>
            </div>

            <div class="tabs" id="tabs" role="tablist">
                <button type="button" class="tab" role="tab" id="tab-alerts" aria-controls="pane-alerts">Alerts</button>
                <button type="button" class="tab" role="tab" id="tab-late" aria-controls="pane-late">
                    Waiting <span class="badge" id="late-count">0</span>
                </button>
            </div>

            <div class="pane" id="pane-alerts" role="tabpanel" aria-labelledby="tab-alerts">
                <div class="pane-head">
                    <span>Recent alerts</span>
                    <button type="button" class="s-link" id="recent-clear">Clear</button>
                </div>
                <div class="recent-list" id="recent-list" tabindex="0" aria-label="Recent alerts"></div>
            </div>
            <div class="pane" id="pane-late" role="tabpanel" aria-labelledby="tab-late" hidden>
                <div id="late" hidden>
                    <div class="pane-head">
                        <span id="late-title"></span>
                        <button type="button" class="s-link" id="late-who"></button>
                    </div>
                    <div class="recent-list" id="late-list" tabindex="0" aria-labelledby="late-title"></div>
                </div>
                <div class="recent-empty" id="late-none"></div>
            </div>
        </div>

        <div class="footer">
            <div class="foot-text">
                <div id="countdown">Starting...</div>
                <div id="check">Last check: Waiting...</div>
            </div>
            <button type="button" class="icon-btn" id="theme">
                <svg class="sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.5 1.5M16.9 16.9l1.5 1.5M5.6 18.4l1.5-1.5M16.9 7.1l1.5-1.5"/></svg>
                <svg class="moon" viewBox="0 0 24 24"><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/></svg>
            </button>
            <button type="button" class="icon-btn" id="pause">
                <svg class="bars" viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></svg>
                <svg class="play" viewBox="0 0 24 24"><path d="M8 5.5v13l10-6.5z"/></svg>
            </button>
            <button type="button" class="icon-btn" id="refresh" title="Refresh the grid and check cases now" aria-label="Refresh now">
                <svg viewBox="0 0 24 24"><path d="M19 12a7 7 0 1 1-2.2-5.1M19 4v4h-4"/></svg>
            </button>
        </div>

        <form class="settings" id="settings" autocomplete="off">
            <div class="s-scroll">
            <div class="s-head">
                <div class="s-title">Settings</div>
                <button type="button" class="s-link" id="s-reset">Reset to defaults</button>
            </div>

            <details class="s-sec" id="sec-queues">
                <summary>Queues<span class="s-sum" id="sum-queues"></span></summary>
                <div class="s-in">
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

            </div></details>

            <details class="s-sec" id="sec-groups">
                <summary>Status groups and priority<span class="s-sum" id="sum-groups"></span></summary>
                <div class="s-in">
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

            <label class="s-label">Group 3 (purple) - label / statuses</label>
            <div class="s-row">
                <input class="s-input" id="s-hold-label" maxlength="8">
                <textarea class="s-input" id="s-hold-statuses" rows="2"></textarea>
            </div>
            <div class="s-hint">
                One status per line (or comma-separated). Not case-sensitive,
                and matches the start of the status, e.g. "waiting" matches
                "Waiting for Details".
            </div>

            <label class="s-label">Statuses in your current scope</label>
            <div class="s-hint" id="s-seen-statuses">No data yet.</div>

            <label class="s-label" for="s-high">High-priority names</label>
            <input class="s-input" id="s-high">
            <div class="s-hint">Comma-separated, as shown in your Priority field.</div>

            </div></details>

            <details class="s-sec" id="sec-remind">
                <summary>Reminders<span class="s-sum" id="sum-remind"></span></summary>
                <div class="s-in">
            <label class="s-label" for="s-sla">SLA warning</label>
            <select class="s-input" id="s-sla">
                <option value="0">Off</option>
                <option value="15">15 minutes before it's due</option>
                <option value="30">30 minutes before it's due</option>
                <option value="60">1 hour before it's due</option>
                <option value="120">2 hours before it's due</option>
                <option value="240">4 hours before it's due</option>
            </select>

            <label class="s-label" for="s-wait">Waiting too long</label>
            <select class="s-input" id="s-wait">
                <option value="0">Off</option>
                <option value="2">After 2 days</option>
                <option value="3">After 3 days</option>
                <option value="5">After 5 days</option>
                <option value="7">After 7 days</option>
                <option value="10">After 10 days</option>
                <option value="14">After 14 days</option>
                <option value="30">After 30 days</option>
            </select>
            <select class="s-input" id="s-wait-who" aria-label="Whose waiting cases" style="margin-top:6px">
                <option value="mine">Only my cases</option>
                <option value="all">My cases and everyone else's</option>
            </select>
            <div class="s-hint">
                Only my cases = you own the case, or you're in Worked By on its
                queue item. Once per workday, lists cases that have been in the same Group 2
                or Group 3 status this long. Counts every day, including weekends.
            </div>
            </div></details>

            <details class="s-sec" id="sec-hours">
                <summary>Work hours and holidays<span class="s-sum" id="sum-hours"></span></summary>
                <div class="s-in">
            <label class="s-label">Work hours</label>
            <div class="s-days">
                <label class="s-day"><input type="checkbox" id="s-day-1">Mon</label>
                <label class="s-day"><input type="checkbox" id="s-day-2">Tue</label>
                <label class="s-day"><input type="checkbox" id="s-day-3">Wed</label>
                <label class="s-day"><input type="checkbox" id="s-day-4">Thu</label>
                <label class="s-day"><input type="checkbox" id="s-day-5">Fri</label>
                <label class="s-day"><input type="checkbox" id="s-day-6">Sat</label>
                <label class="s-day"><input type="checkbox" id="s-day-0">Sun</label>
            </div>
            <div class="s-times">
                <input class="s-input" type="time" id="s-start" aria-label="Start time">
                <input class="s-input" type="time" id="s-end" aria-label="End time">
            </div>
            <select class="s-input" id="s-tz" aria-label="Time zone" style="margin-top:6px"></select>
            <label class="s-label" for="s-holidays">Statutory holidays off</label>
            <select class="s-input" id="s-holidays"></select>
            <div class="s-hint" id="s-holidays-next"></div>
            <label class="s-label" for="s-days-off">Other days off (optional)</label>
            <textarea class="s-input" id="s-days-off" rows="2" placeholder="2027-12-27"></textarea>
            <div class="s-hint">
                One date per line, as YYYY-MM-DD. Use this for vacation, company
                days, or the day you get when a holiday lands on a weekend.
            </div>
            <label class="s-check">
                <input type="checkbox" id="s-only-hours"> Only alert me during these hours
            </label>
            <label class="s-check">
                <input type="checkbox" id="s-quiet-popups"> Apply to desktop pop-ups too
            </label>
            <div class="s-hint">
                Anything that arrives outside these hours or on a day off is saved and sent as
                one summary when your next workday starts. For a night shift,
                set an end time earlier than the start. Same start and end = all day.
            </div>

            </div></details>

            <details class="s-sec" id="sec-teams">
                <summary>Teams messages<span class="s-sum" id="sum-teams"></span></summary>
                <div class="s-in">
            <label class="s-label" for="s-teams-mode">When to send</label>
            <select class="s-input" id="s-teams-mode">
                <option value="off">Off</option>
                <option value="away">Only when I'm away from D365</option>
                <option value="always">Always</option>
            </select>
            <div id="s-teams-box">
                <label class="s-label" for="s-teams-url">Teams workflow link</label>
                <input class="s-input" id="s-teams-url" type="password"
                    autocomplete="off" placeholder="https://...">
                <div class="s-hint">
                    In Teams, open Workflows and use "Send webhook alerts to a
                    chat", then paste its link here. To message only yourself,
                    edit the workflow's "Post card" step: Post in = "Chat with
                    Flow bot", Recipient = you.
                </div>
                <label class="s-label" for="s-teams-mention">@mention me (optional)</label>
                <input class="s-input" id="s-teams-mention" type="email"
                    autocomplete="off" placeholder="your work email">
                <div class="s-hint">
                    Puts your @name at the start of an alert so Teams pings you.
                    Leave blank for no ping.
                </div>
                <label class="s-label" for="s-ping">What pings me</label>
                <select class="s-input" id="s-ping">
                    <option value="all">Every alert</option>
                    <option value="pick">Only what I pick</option>
                </select>
                <div id="s-ping-box">
                    <label class="s-check">
                        <input type="checkbox" id="s-ping-high"> High-priority cases
                    </label>
                    <label class="s-check">
                        <input type="checkbox" id="s-ping-sla"> SLA warnings
                    </label>
                    <label class="s-check">
                        <input type="checkbox" id="s-ping-mine"> Cases assigned to me
                    </label>
                    <label class="s-check">
                        <input type="checkbox" id="s-ping-new"> New and returning cases
                    </label>
                    <label class="s-check">
                        <input type="checkbox" id="s-ping-wait"> Waiting too long
                    </label>
                    <div class="s-hint">
                        Everything else is still sent, without your @name. To silence
                        those, mute the Workflows chat in Teams: a muted chat only
                        notifies you about @mentions. If the monitor stops working,
                        it always pings you.
                    </div>
                </div>
                <label class="s-label">What to include</label>
                <label class="s-check">
                    <input type="checkbox" id="s-daily"> Start-of-day "still running" message
                </label>
                <label class="s-check">
                    <input type="checkbox" id="s-teams-moves"> Also send queue transfers
                </label>
                <label class="s-check">
                    <input type="checkbox" id="s-teams-status"> Also send status changes
                </label>
                <label class="s-check">
                    <input type="checkbox" id="s-teams-titles"> Include case titles
                </label>
                <div class="s-hint">
                    "Away" means no mouse or keyboard use in D365 for 5 minutes.
                    Treat the link like a password: anyone who has it can post
                    to your chat.
                </div>
                <button type="button" class="s-link" id="s-teams-test">Send a test message</button>
                <div class="s-hint" id="s-teams-result" aria-live="polite"></div>
            </div>
            </div></details>

            <details class="s-sec" id="sec-timing">
                <summary>Refresh timing<span class="s-sum" id="sum-timing"></span></summary>
                <div class="s-in">
            <label class="s-label" for="s-check-secs">Check for alerts</label>
            <select class="s-input" id="s-check-secs">
                <option value="30">Every 30 seconds</option>
                <option value="60">Every minute</option>
                <option value="120">Every 2 minutes</option>
                <option value="300">Every 5 minutes</option>
            </select>
            <label class="s-label" for="s-grid-secs">Refresh the D365 list</label>
            <select class="s-input" id="s-grid-secs">
                <option value="0">When something changes</option>
                <option value="30">On changes, and every 30 seconds</option>
                <option value="60">On changes, and every minute</option>
                <option value="120">On changes, and every 2 minutes</option>
                <option value="300">On changes, and every 5 minutes</option>
                <option value="600">On changes, and every 10 minutes</option>
            </select>
            <div class="s-hint">
                When a check finds a case that arrived, left or changed, the
                list refreshes right away. If your list shows queues you don't
                watch here, pick a time as well.
            </div>
            </div></details>

            <label class="s-sec s-check s-single">
                <input type="checkbox" id="s-auto-collapse"> Collapse the panel when I open a case
            </label>
            </div>
            <div class="s-foot">
                <div class="s-error" id="s-error" aria-live="polite"></div>
                <div class="controls">
                    <button type="submit" class="control-btn">Save</button>
                    <button type="button" class="control-btn secondary" id="s-cancel">Cancel</button>
                </div>
            </div>
        </form>
    </div>

    <button type="button" class="restore-tab" id="restore" title="Show Queue Monitor">
        <span class="restore-dot"></span>
        <span>Queue Monitor</span>
        <span class="tab-stats" id="tabstats"></span>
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
        $('l-ip-chip').textContent = settings.ipLabel;
        $('l-wfd-chip').textContent = settings.wfdLabel;
        $('l-ip-main').textContent = settings.ipLabel;
        const holdTip = 'Statuses: ' + settings.holdStatuses.join(', ');
        $('l-wfd-main').textContent = settings.wfdLabel;
        $('l-hold-main').textContent = settings.holdLabel;
        $('l-hold-chip').textContent = settings.holdLabel;
        $('c-hold').title = holdTip;
        $('t-hold').title = holdTip;
        $('t-wfd').title = wfdTip;
        $('t-high').title = 'Priorities: ' + settings.highPriorities.join(', ');
        $('c-ip').title = ipTip;
        $('c-wfd').title = wfdTip;
        $('t-ip-main').title = ipTip;
        $('subtitle').textContent = scopeText();
        $('subtitle').title = settings.scope === 'selected'
            ? settings.queues.map(q => q.name).join('\n')
            : scopeText();
    }
    applySettingsToUI();

    // LIGHT / DARK (remembered; other tabs follow on their next check)
    function showTheme() {
        const light = GM_getValue(STORAGE.theme, 'dark') === 'light';
        host.classList.toggle('light', light);
        $('theme').title = $('theme').ariaLabel =
            light ? 'Switch to dark mode' : 'Switch to light mode';
    }
    $('theme').onclick = () => {
        GM_setValue(STORAGE.theme, host.classList.contains('light') ? 'dark' : 'light');
        showTheme();
    };
    showTheme();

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
    if (savedHeight) $('panel').style.height = savedHeight + 'px';

    // RESIZE from the top-left corner (CSS keeps it within limits)
    $('grip').addEventListener('pointerdown', e => {
        const panel = $('panel');
        const start = { x: e.clientX, y: e.clientY, w: panel.offsetWidth, h: panel.offsetHeight };
        const move = m => {
            panel.style.width = start.w + start.x - m.clientX + 'px';
            panel.style.height = start.h + start.y - m.clientY + 'px';
        };
        const stop = () => {
            $('grip').removeEventListener('pointermove', move);
            // Keep the size it really ended up with
            panel.style.width = panel.offsetWidth + 'px';
            panel.style.height = panel.offsetHeight + 'px';
            GM_setValue(STORAGE.width, panel.offsetWidth);
            GM_setValue(STORAGE.height, panel.offsetHeight);
        };
        e.preventDefault();
        $('grip').setPointerCapture(e.pointerId);
        $('grip').addEventListener('pointermove', move);
        $('grip').addEventListener('lostpointercapture', stop, { once: true });
    });
    $('grip').addEventListener('dblclick', () => {
        $('panel').style.width = $('panel').style.height = '';
        GM_setValue(STORAGE.width, null);
        GM_setValue(STORAGE.height, null);
    });

    // COLLAPSE / EXPAND
    function setCollapsed(collapsed) {
        $('panel').classList.toggle('collapsed', collapsed);
        $('collapse').title = $('collapse').ariaLabel = collapsed ? 'Expand' : 'Collapse';
    }
    $('collapse').onclick = () => {
        const collapsed = !$('panel').classList.contains('collapsed');
        setCollapsed(collapsed);
        // While a case is open this is only for that case
        if (!(settings.autoCollapse && openCase())) GM_setValue(STORAGE.collapsed, collapsed);
    };
    if (GM_getValue(STORAGE.collapsed, false)) setCollapsed(true);

    // AUTO-COLLAPSE while a case is open, then back to how you left it
    function openCase() {
        const p = new URLSearchParams(location.search);
        return p.get('pagetype') === 'entityrecord' && p.get('etn') === 'incident'
            ? p.get('id') || 'new' : '';
    }
    let shownCase = '';
    function followCase() {
        const id = openCase();
        if (id === shownCase) return;
        shownCase = id;
        // Never close Settings while you're editing
        if (!settings.autoCollapse || $('panel').classList.contains('editing')) return;
        setCollapsed(id ? true : GM_getValue(STORAGE.collapsed, false));
    }

    // TABS (the last one you used is remembered)
    function showTab(name) {
        const waiting = name === 'late' && settings.waitDays > 0;
        $('tab-late').hidden = !settings.waitDays;
        $('pane-late').hidden = !waiting;
        $('pane-alerts').hidden = waiting;
        $('tab-late').ariaSelected = String(waiting);
        $('tab-alerts').ariaSelected = String(!waiting);
    }
    ['alerts', 'late'].forEach(name => {
        $('tab-' + name).onclick = () => {
            GM_setValue(STORAGE.tab, name);
            showTab(name);
        };
    });
    // Arrow keys move between the tabs
    $('tabs').addEventListener('keydown', e => {
        if (!settings.waitDays || !/^Arrow(Left|Right)$/.test(e.key)) return;
        const other = $($('pane-late').hidden ? 'tab-late' : 'tab-alerts');
        other.click();
        other.focus();
    });
    showTab(GM_getValue(STORAGE.tab, 'alerts'));

    // PAUSE / RESUME
    $('pause').onclick = () => {
        paused = !paused;
        next = Date.now() + settings.gridSecs * 1000;
        update();
    };

    // MANUAL REFRESH (grid + queue check)
    $('refresh').onclick = () => {
        doRefresh();
        check(true);
        timing = '';        // start the countdown again
        applyTiming();
        update();
    };

    // QUEUE PAGE DETECTION
    function onQueuePage() {
        const p = new URLSearchParams(location.search);
        return p.get('pagetype') === 'entitylist' &&
            REFRESH_ENTITIES.includes(p.get('etn'));
    }

    // GRID REFRESH: when a check finds a change, and on a timer if chosen
    let listDue = false;            // a change isn't in the grid yet
    let listWas = null;             // the watched cases at the last check
    function noteChanges(items, sig) {
        const now = JSON.stringify([sig, items.map(i => [
            i['c.incidentid'], i._queueid_value, statusOf(i), i['c.prioritycode' + FV],
            i._workerid_value, i['c.ownerid'], i.title
        ].join('|')).sort()]);
        // The first check for these queues is only the starting point
        if (listWas && listWas.sig === sig && listWas.now !== now) listDue = true;
        listWas = { sig, now };
    }
    function doRefresh() {
        next = Date.now() + settings.gridSecs * 1000;
        if (!onQueuePage()) {
            last = 'Not on queue page';
            return;
        }
        const refreshButton =
            document.querySelector('button[aria-label="Refresh"]') ||
            document.querySelector('button[aria-label^="Refresh"]');
        if (refreshButton) {
            refreshButton.click();
            listDue = false;
            count++;
            last = new Date().toLocaleTimeString();
        } else {
            last = 'Button not found';
        }
    }

    // DASHBOARD UPDATE
    // One continuous animation per countdown, so the bar glides
    let bar = null;
    function showProgress(running) {
        if (!running) {
            if (bar) bar.cancel();
            bar = null;
            return;
        }
        const total = (settings.gridSecs || settings.checkSecs) * 1000;
        const end = settings.gridSecs ? next : nextCheck;
        const at = Math.max(0, Math.min(total, total - (end - Date.now())));
        if (!bar) {
            bar = $('progress').animate(
                [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
                { duration: total, fill: 'both' });
            bar.currentTime = at;
        } else if (Math.abs(bar.currentTime - at) > 500) {
            bar.currentTime = at;       // new countdown, or the PC was asleep
        }
    }

    // Use the chosen times (again only when they change)
    let checkTimer, nextCheck = 0, timing = '';
    function applyTiming() {
        const now = settings.gridSecs + '/' + settings.checkSecs;
        if (now === timing) return;
        timing = now;
        showProgress(false);
        next = Date.now() + settings.gridSecs * 1000;
        clearInterval(checkTimer);
        nextCheck = Date.now() + settings.checkSecs * 1000;
        checkTimer = setInterval(() => {
            nextCheck = Date.now() + settings.checkSecs * 1000;
            return check();
        }, settings.checkSecs * 1000);
    }

    function update() {
        followCase();
        const onQueue = onQueuePage();
        const timed = settings.gridSecs > 0;
        if (!paused && onQueue && (listDue || (timed && Date.now() >= next))) doRefresh();

        const secs = Math.max(0, Math.ceil(((timed ? next : nextCheck) - Date.now()) / 1000));
        const left = secs > 60 ? Math.floor(secs / 60) + 'm ' + secs % 60 + 's' : secs + 's';
        $('countdown').textContent = paused ? 'Grid refresh paused'
            : onQueue && last === 'Button not found' ? 'Grid refresh: button not found'
                : !timed ? 'Next check in ' + left
                    : !onQueue ? 'Grid refresh: open a queue view'
                        : 'Grid refreshes in ' + left;
        $('countdown').title = 'Refreshed ' + count + ' times. Last: ' + last;
        showProgress(!paused && (onQueue || !timed));

        $('active').textContent = active;
        $('inprogress').textContent = inProgress;
        $('waiting').textContent = waiting;
        $('onhold').textContent = onHold;
        $('high').textContent = highCount;
        $('today').textContent = today;
        $('latest').textContent = ago(latest);
        $('latest').title = latest ? latest.toLocaleString() : '';
        $('high').className = 'stat-value high' + (highCount > 0 ? ' some' : '');

        // How the total splits (a case can match more than one group)
        const parts = [inProgress, waiting, onHold].map(n => Number(n) || 0);
        const rest = Math.max(0, (Number(active) || 0) - parts[0] - parts[1] - parts[2]);
        ['b-ip', 'b-wfd', 'b-hold', 'b-rest'].forEach((id, k) => {
            const n = [...parts, rest][k];
            $(id).style.flexGrow = n;
            $(id).hidden = !n;
        });

        // MINIMIZED VIEW
        $('m-ip').textContent = inProgress;
        $('m-wfd').textContent = waiting;
        $('m-hold').textContent = onHold;
        $('m-active').textContent = active;
        $('m-today').textContent = today;
        $('m-latest').textContent = ago(latest);

        // HIDDEN VIEW (restore tab)
        $('tabstats').innerHTML =
            '<span>' + esc(active) + ' active</span>' +
            '<span class="ip">' + esc(inProgress) + ' ' + esc(settings.ipLabel) + '</span>' +
            '<span class="wfd">' + esc(waiting) + ' ' + esc(settings.wfdLabel) + '</span>' +
            '<span class="hold">' + esc(onHold) + ' ' + esc(settings.holdLabel) + '</span>';

        // Health of the queue check (separate from the grid refresh)
        const stale = lastOk && Date.now() - lastOk > Math.max(STALE_MS, settings.checkSecs * 3000);
        $('live').textContent = failing ? 'ERROR'
            : stale ? 'STALE' : lastOk ? 'LIVE' : 'STARTING';
        $('live').className = 'live' +
            (failing ? ' bad' : stale || !lastOk ? ' wait' : '');
        $('restore').className = 'restore-tab' +
            (failing ? ' bad' : stale || !lastOk ? ' wait' : '');
        $('warn').textContent = [
            truncated ? 'Too many queue items: counts are incomplete. ' +
                'Pick specific queues in Settings.' : '',
            teamsError ? 'Teams message not sent: ' + teamsError : '',
            slaError ? 'SLA warnings unavailable: ' + slaError : '',
            meError && (minePings() || (settings.waitDays && settings.waitWho === 'mine'))
                ? "Can't tell which cases are yours, so " + [
                    minePings() ? 'every alert pings you' : '',
                    settings.waitDays && settings.waitWho === 'mine'
                        ? "everyone's waiting cases are shown" : ''
                ].filter(Boolean).join(' and ') + ': ' + meError : ''
        ].filter(Boolean).join(' ');
        $('hours').textContent = alertsOn() ? ''
            : (dayOffName(zoneParts(Date.now()).date) || 'Outside work hours') +
                ': alerts are being saved for your next workday.';

        $('panel').classList.toggle('paused', paused);
        $('pause').title = $('pause').ariaLabel = paused ? 'Resume the grid refresh'
            : 'Pause the grid refresh. Counts and alerts keep running.';
    }

    // ==========================================================
    // WORK HOURS (in the chosen time zone, daylight saving included)
    // ==========================================================
    const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    let zoneFormat = null;
    let zoneFormatFor = null;
    function zoneParts(ms) {
        if (!zoneFormat || zoneFormatFor !== settings.tz) {
            zoneFormat = new Intl.DateTimeFormat('en-US', {
                timeZone: settings.tz || undefined, hourCycle: 'h23',
                weekday: 'short', year: 'numeric', month: '2-digit',
                day: '2-digit', hour: '2-digit', minute: '2-digit'
            });
            zoneFormatFor = settings.tz;
        }
        const p = {};
        zoneFormat.formatToParts(ms).forEach(x => { p[x.type] = x.value; });
        return {
            day: DAY_NAMES.indexOf(p.weekday),
            mins: Number(p.hour) * 60 + Number(p.minute),
            date: p.year + '-' + p.month + '-' + p.day
        };
    }
    const toMins = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

    // Name of the holiday or day off on a date, or ''
    function dayOffName(date) {
        const holiday = holidaysIn(settings.holidays, Number(date.slice(0, 4)))
            .find(h => h.date === date);
        return holiday ? holiday.name : settings.daysOff.includes(date) ? 'Day off' : '';
    }
    const worksOn = p => settings.days.includes(p.day) && !dayOffName(p.date);

    // The date the current shift started, or '' outside work hours
    function shiftKey(ms = Date.now()) {
        const p = zoneParts(ms);
        const start = toMins(settings.hoursStart);
        const end = toMins(settings.hoursEnd);
        const worksToday = worksOn(p);
        if (start === end) return worksToday ? p.date : '';
        if (start < end) {
            return worksToday && p.mins >= start && p.mins < end ? p.date : '';
        }
        // Overnight shift: after midnight it still belongs to yesterday
        if (p.mins >= start) return worksToday ? p.date : '';
        if (p.mins < end) {
            const yesterday = zoneParts(ms - (p.mins + 180) * 60000);
            if (worksOn(yesterday)) return yesterday.date;
        }
        return '';
    }
    const alertsOn = () => !settings.onlyHours || !!shiftKey();
    // Set until this workday's first summary has been dealt with
    function startPending() {
        const key = shiftKey();
        return key && GM_getValue(STORAGE.shift, '') !== key ? key : '';
    }
    const clock = ms => new Date(ms).toLocaleTimeString([], {
        hour: 'numeric', minute: '2-digit', timeZone: settings.tz || undefined
    });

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

    const notify = (title, text, url = '') => {
        beep();
        GM_notification({
            title,
            text,
            silent: false,
            timeout: ALERT_MS,
            tag: 'd365-queue-monitor',
            onclick: () => {
                if (url) GM_openInTab(url, { active: true });
                else window.focus();
            }
        });
    };

    // LINK TO A CASE
    function caseUrl(id) {
        const p = new URLSearchParams({ pagetype: 'entityrecord', etn: 'incident', id });
        const app = new URLSearchParams(location.search).get('appid');
        if (app) p.set('appid', app);
        return location.origin + '/main.aspx?' + p;
    }

    // RECENT ALERTS (case titles are looked up live, never stored)
    function getList(key) {
        const v = GM_getValue(key, null);
        return Array.isArray(v) ? v : [];
    }
    const changeText = (a, high = true) =>
        (a.kind === 'new' ? 'New [' + a.to + ']'
            : a.kind === 'back' ? 'Back in queue [' + a.to + ']'
                : a.kind === 'moved' ? 'Moved: ' + a.from + ' → ' + a.to
                    : a.kind === 'sla' ? 'SLA due ' + clock(a.due) + ': ' + a.from
                        : a.from + ' → ' + a.to) +
        (high && a.high ? ' · HIGH' : '');

    const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    function summarize(list) {
        const n = kind => list.filter(a => a.kind === kind).length;
        const high = kind => {
            const h = list.filter(a => a.kind === kind && a.high).length;
            return h ? ' (' + h + ' high priority)' : '';
        };
        return [
            n('sla') && n('sla') + ' SLA due soon',
            n('new') && plural(n('new'), 'new case', 'new cases') + high('new'),
            n('back') && plural(n('back'), 'case back', 'cases back') + high('back'),
            n('moved') && plural(n('moved'), 'transfer', 'transfers'),
            n('status') && plural(n('status'), 'status change', 'status changes'),
            n('error') && 'monitor stopped'
        ].filter(Boolean).join(' · ');
    }
    // One case in a list: number, priority and time, then what happened
    function caseRow(kind, a, when, text) {
        const add = (parent, tag, cls, value) => {
            const el = document.createElement(tag);
            el.className = cls;
            if (value) el.textContent = value;
            parent.appendChild(el);
            return el;
        };
        const title = titles.get(a.id);
        const row = document.createElement('a');
        row.className = 'recent-item ' + kind;
        row.href = caseUrl(a.id);
        row.target = '_blank';
        row.rel = 'noopener';
        row.title = [text, title, a.queue].filter(Boolean).join('\n');
        const top = add(row, 'div', 'row-top');
        add(top, 'span', 'row-num', a.num);
        if (a.high) add(top, 'span', 'row-high', 'High');
        add(top, 'span', 'row-when', when);
        const line = add(row, 'div', 'row-text');
        add(line, 'span', '', text);
        if (title) add(line, 'span', 'row-title', ' · ' + title);
        return row;
    }
    function renderRecent() {
        const box = $('recent-list');
        box.textContent = '';
        const list = getList(STORAGE.recent);
        if (!list.length) {
            const empty = document.createElement('div');
            empty.className = 'recent-empty';
            empty.textContent = 'Nothing yet.';
            box.appendChild(empty);
            return;
        }
        list.forEach(a => {
            const when = new Date(a.t);
            box.appendChild(caseRow(a.kind, a,
                (isToday(when) ? '' : when.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ') +
                when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
                changeText(a, false)));
        });
    }
    // Switch between my cases and everyone's (same as the setting)
    $('late-who').onclick = () => {
        settings = { ...settings, waitWho: settings.waitWho === 'mine' ? 'all' : 'mine' };
        GM_setValue(STORAGE.settings, settings);
        $('late-list').scrollTop = 0;
        renderLate();
    };
    $('recent-clear').onclick = () => {
        GM_setValue(STORAGE.recent, []);
        renderRecent();
    };

    // ==========================================================
    // TEAMS MESSAGES
    // ==========================================================
    // Last real mouse/keyboard use in any D365 tab
    let activeSaved = 0;
    let pointer = '';
    function markActive(e) {
        if (e && !e.isTrusted) return;
        if (e && e.type === 'pointermove') {
            // Ignore "moves" caused by the page redrawing under a still mouse
            const at = e.screenX + ',' + e.screenY;
            if (at === pointer) return;
            const first = !pointer;
            pointer = at;
            if (first) return;
        }
        if (Date.now() - activeSaved < 15000) return;
        activeSaved = Date.now();
        GM_setValue(STORAGE.active, activeSaved);
    }
    ['pointermove', 'pointerdown', 'keydown', 'wheel'].forEach(type =>
        document.addEventListener(type, markActive, { capture: true, passive: true }));
    if (!GM_getValue(STORAGE.active, 0)) markActive();

    // Keep names from being read as formatting or links in the Teams card
    const mdSafe = v => String(v).replace(/\[/g, '(').replace(/\]/g, ')')
        .replace(/[*`~<>\\]/g, '').replace(/\s+/g, ' ');

    // "jane.doe@contoso.com" -> "Jane Doe"
    const mentionName = email => mdSafe(email.split('@')[0].split(/[._-]+/)
        .filter(Boolean).map(p => p[0].toUpperCase() + p.slice(1)).join(' ')) || 'You';

    function teamsCard(title, lines, url, mention) {
        // Teams needs the same <at> text in the title and in the entity
        const at = mention ? '<at>' + mentionName(mention) + '</at>' : '';
        const card = {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            body: [
                { type: 'TextBlock', text: (at ? at + ' ' : '') + title, weight: 'Bolder', size: 'Medium', wrap: true },
                ...lines.map(text => ({ type: 'TextBlock', text, wrap: true, spacing: 'Small' }))
            ]
        };
        if (at) {
            card.msteams = {
                entities: [{
                    type: 'mention',
                    text: at,
                    mentioned: { id: mention, name: mentionName(mention) }
                }]
            };
        }
        if (url) card.actions = [{ type: 'Action.OpenUrl', title: 'Open case', url }];
        return {
            type: 'message',
            attachments: [{
                contentType: 'application/vnd.microsoft.card.adaptive',
                contentUrl: null,
                content: card
            }]
        };
    }

    function postTeams(url, payload) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timed out')), 20000);
            const done = (fn, v) => { clearTimeout(timer); fn(v); };
            GM_xmlhttpRequest({
                method: 'POST',
                url,
                anonymous: true,    // never send cookies to the workflow
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload),
                onload: res => res.status >= 200 && res.status < 300
                    ? done(resolve)
                    : done(reject, new Error(res.status === 401 || res.status === 403
                        ? 'the workflow refused it (it must allow "Anyone")'
                        : 'workflow answered ' + res.status)),
                onerror: () => done(reject, new Error('could not reach the workflow')),
                onabort: () => done(reject, new Error('cancelled'))
            });
        });
    }

    function teamsLines(list) {
        const lines = list.slice(0, TEAMS_LINES).map(a => {
            const title = settings.teamsTitles ? titles.get(a.id) : '';
            return '[' + mdSafe(a.num) + '](' + caseUrl(a.id) + ')' +
                (title ? ' - ' + mdSafe(title.slice(0, 150)) : '') +
                ' · ' + mdSafe(changeText(a)) +
                (a.kind === 'moved' ? '' : ' · ' + mdSafe(a.queue));
        });
        if (list.length > TEAMS_LINES) lines.push('+' + (list.length - TEAMS_LINES) + ' more');
        return lines;
    }

    function queueTeams(entries) {
        if (settings.teamsMode === 'off' || !settings.teamsUrl || !entries.length) return;
        GM_setValue(STORAGE.outbox, [...getList(STORAGE.outbox), ...entries].slice(-200));
    }

    // Alerts wait here until you count as away. Anything you were
    // active after is dropped, because you were there to see it.
    async function flushTeams() {
        if (settings.teamsMode === 'off' || !settings.teamsUrl) {
            teamsError = '';
            if (getList(STORAGE.outbox).length) GM_setValue(STORAGE.outbox, []);
            return;
        }
        const now = Date.now();
        const lastActive = Number(GM_getValue(STORAGE.active, 0)) || 0;
        const waitingBefore = getList(STORAGE.outbox);
        const list = waitingBefore.filter(a =>
            now - a.t < TEAMS_KEEP_MS &&
            (settings.teamsMode === 'always' || a.t > lastActive));
        if (list.length !== waitingBefore.length) GM_setValue(STORAGE.outbox, list);
        if (!list.length) {
            // Keep the error while the start-of-day message is still waiting
            if (!startPending()) teamsError = '';
            return;
        }
        if (!alertsOn()) {
            // The workday ended first: include them in the next summary
            hold(list.filter(a => a.kind !== 'error')
                .map(a => ({ ...a, silent: false, teams: true })));
            GM_setValue(STORAGE.outbox, []);
            return;
        }
        if (settings.teamsMode === 'away' && now - lastActive < AWAY_MS) return;

        const cases = list.filter(a => a.kind !== 'error');
        const lines = [
            ...list.filter(a => a.kind === 'error')
                .map(a => '⚠ Queue check failed: ' + mdSafe(a.to)),
            ...teamsLines(cases)
        ];
        try {
            await postTeams(settings.teamsUrl, teamsCard(
                'D365 queue: ' + summarize(list), lines,
                cases.length === 1 ? caseUrl(cases[0].id) : '',
                mentionFor(list)));
            GM_setValue(STORAGE.outbox, []);
            teamsError = '';
        } catch (err) {
            teamsError = err.message;   // kept in the outbox, retried next check
        }
    }

    // ALERTS SAVED UNTIL THE NEXT WORKDAY
    function hold(entries) {
        if (!entries.length) return;
        GM_setValue(STORAGE.held, [...getList(STORAGE.held), ...entries].slice(-500));
    }

    // One line per case, using where the case is now. Cases that
    // already left the watched queues are dropped.
    function heldNow(cases) {
        const out = new Map();
        getList(STORAGE.held).forEach(a => {
            const item = cases.get(a.id);
            if (!item || (a.kind === 'sla' && a.due <= Date.now())) return;
            const key = a.id + (a.kind === 'sla' ? 'sla' : '');
            const first = out.get(key);
            const keep = first
                ? { ...first, silent: first.silent || a.silent, teams: first.teams || a.teams }
                : { ...a };
            if (first && first.kind === 'status' && a.kind !== 'status') {
                Object.assign(keep, a, { silent: keep.silent, teams: keep.teams });
            }
            if (keep.kind === 'moved') keep.to = a.kind === 'moved' ? a.to : keep.to;
            else if (keep.kind !== 'sla') keep.to = statusOf(item);
            keep.queue = queueOf(item);
            keep.high = isHigh(item);
            keep.mine = isMine(a.id);
            out.set(key, keep);
        });
        return sortAlerts([...out.values()]
            .filter(a => a.kind !== 'status' || a.from !== a.to));
    }

    // First good check of the workday: what happened while you were
    // off, plus proof that the monitor is running
    async function startOfShift(cases) {
        const key = startPending();
        if (!key) return;
        const held = heldNow(cases);
        const silent = held.filter(a => a.silent);
        const tellLate = late.length && GM_getValue(STORAGE.waitTold, '') !== key;
        if (tellLate) GM_setValue(STORAGE.waitTold, key);
        if (silent.length) {
            notify('While you were off: ' + summarize(silent),
                popupLines(silent) + (tellLate ? '\n' + waitText() : ''),
                silent.length === 1 && !tellLate ? caseUrl(silent[0].id) : '');
        } else if (tellLate) {
            const extra = late.length - ALERT_LINES;
            notify(waitText(), late.slice(0, ALERT_LINES).map(lateLine).join('\n') +
                (extra > 0 ? `\n+${extra} more` : ''),
                late.length === 1 ? caseUrl(late[0].id) : '');
        }
        const teams = held.filter(a => a.teams);
        if (settings.teamsMode !== 'off' && settings.teamsUrl &&
            (settings.daily || teams.length || late.length)) {
            const lines = [
                `Active ${active} · ${mdSafe(settings.ipLabel)} ${inProgress} · ` +
                `${mdSafe(settings.wfdLabel)} ${waiting} · ` +
                `${mdSafe(settings.holdLabel)} ${onHold} · High priority ${highCount}`
            ];
            if (teams.length) {
                lines.push('**While you were off:** ' + summarize(teams), ...teamsLines(teams));
            }
            if (late.length) {
                lines.push('**Waiting too long:** ' + waitText(),
                    ...late.slice(0, TEAMS_LINES).map(a => {
                        const title = settings.teamsTitles ? titles.get(a.id) : '';
                        return '[' + mdSafe(a.num) + '](' + caseUrl(a.id) + ')' +
                            (title ? ' - ' + mdSafe(title.slice(0, 150)) : '') +
                            ' · ' + a.days + ' days · ' + mdSafe(a.status) +
                            (a.high ? ' · HIGH' : '') + ' · ' + mdSafe(a.queue);
                    }));
                if (late.length > TEAMS_LINES) {
                    lines.push('+' + (late.length - TEAMS_LINES) + ' more in the panel');
                }
            }
            const lateNews = late.length &&
                (settings.pingMode === 'all' || settings.pingFor.includes('wait'));
            try {
                await postTeams(settings.teamsUrl,
                    // Only ping when there is something to look at
                    teamsCard('Queue Monitor is running' +
                        (late.length ? ' · ' + waitText() : ''), lines, '',
                        lateNews ? settings.teamsMention : mentionFor(teams)));
                teamsError = '';
            } catch (err) {
                // Try again at the next check, without repeating the pop-up
                teamsError = err.message;
                GM_setValue(STORAGE.held, held.map(a => ({ ...a, silent: false })));
                return;
            }
        }
        GM_setValue(STORAGE.held, []);
        GM_setValue(STORAGE.shift, key);
    }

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
            if (res.status === 401) throw new Error('Session expired - reload D365');
            if (res.status === 403) {
                throw new Error('D365 refused access - reload D365 or check your permissions');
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
    const isHold = i => matches(i, settings.holdStatuses);
    const isHigh = i => {
        const p = String(i['c.prioritycode' + FV] || '').trim().toLowerCase();
        return !!p && settings.highPriorities.some(h => p.startsWith(h));
    };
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
        const conditions = [
            '<condition attribute="statecode" operator="eq" value="0"/>',
            '<condition attribute="objecttypecode" operator="eq" value="112"/>'  // cases only
        ];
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
            '<attribute name="workerid"/>' +
            '<attribute name="enteredon"/>' +
            '<attribute name="objecttypecode"/>' +
            '<order attribute="queueitemid"/>' +
            '<filter>' + conditions.join('') + '</filter>' +
            '<link-entity name="incident" from="incidentid" to="objectid" ' +
            'link-type="inner" alias="c">' +
            // Skip resolved/cancelled cases that were never removed from a queue
            '<filter><condition attribute="statecode" operator="eq" value="0"/></filter>' +
            '<attribute name="incidentid"/>' +
            '<attribute name="statuscode"/>' +
            '<attribute name="ticketnumber"/>' +
            '<attribute name="prioritycode"/>' +
            '<attribute name="ownerid"/>' +
            '<attribute name="modifiedon"/>' +
            '</link-entity>' +
            membership +
            '</entity></fetch>';
    }

    // ALL PAGES OF QUEUE ITEMS
    async function fetchQueueItems() {
        const all = [];
        all.truncated = false;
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
        all.truncated = true;
        return all;
    }

    // WHICH CASES ARE MINE (only looked up if something needs it)
    let myId = '';
    let meError = '';
    let mineIds = new Set();
    const minePings = () => settings.teamsMode !== 'off' && !!settings.teamsMention &&
        settings.pingMode === 'pick' && settings.pingFor.includes('mine');
    const needsMe = () => settings.waitDays > 0 || minePings();
    async function findMe() {
        meError = '';
        if (myId || !needsMe()) return;
        try {
            myId = String((await getJson('WhoAmI')).UserId || '').toLowerCase();
            if (!myId) throw new Error('no user returned');
        } catch (err) {
            meError = err.message;
        }
    }
    // If D365 won't say who you are, ping rather than miss a case
    const isMine = id => needsMe() && (!myId || mineIds.has(id));

    // Should this alert use the @mention?
    const pings = a => settings.pingMode === 'all' || a.kind === 'error' ||
        settings.pingFor.some(k =>
            k === 'high' ? a.high
                : k === 'sla' ? a.kind === 'sla'
                    : k === 'mine' ? a.mine
                        : k === 'new' && (a.kind === 'new' || a.kind === 'back'));
    const mentionFor = list => list.some(pings) ? settings.teamsMention : '';

    // CASES WAITING TOO LONG (oldest first)
    let lateAll = [];       // everyone's
    let late = [];          // the ones you chose to see
    // If D365 won't say who you are, show everyone's
    const onlyMine = () => settings.waitWho === 'mine' && !!myId;
    const waitText = () => (onlyMine() ? late.length + ' of your cases'
        : plural(late.length, 'case', 'cases')) +
        ' waiting ' + settings.waitDays + '+ days';
    function findLate(cases, snapshot) {
        lateAll = !settings.waitDays ? [] : [...cases.values()]
            .filter(i => isWFD(i) || isHold(i))
            .map(i => ({
                id: i['c.incidentid'],
                num: i['c.ticketnumber'] || 'Case',
                days: Math.floor((Date.now() - snapshot[i['c.incidentid']].t) / 86400000),
                status: statusOf(i),
                queue: queueOf(i),
                high: isHigh(i),
                mine: mineIds.has(i['c.incidentid'])
            }))
            .filter(a => a.days >= settings.waitDays)
            .sort((a, b) => b.days - a.days);
        renderLate();
    }
    const lateLine = a => a.num + ' · ' + a.days + ' days · ' + a.status +
        (a.high ? ' · HIGH' : '');
    function renderLate() {
        late = onlyMine() ? lateAll.filter(a => a.mine) : lateAll;
        // Stays visible when only other people's cases are waiting, so
        // you can still switch
        $('late').hidden = !lateAll.length;
        $('late-title').textContent = lateAll.length ? waitText() : '';
        $('late-none').textContent = lateAll.length ? ''
            : 'No cases have waited ' + settings.waitDays + '+ days.';
        $('late-none').hidden = lateAll.length > 0;
        $('late-count').textContent = late.length;
        $('late-count').className = 'badge' + (late.length ? '' : ' zero');
        $('late-who').textContent = onlyMine()
            ? "Show everyone's (" + lateAll.length + ')' : 'Show only mine';
        $('late-who').hidden = !myId;
        const box = $('late-list');
        const scrolled = box.scrollTop;     // keep your place when it updates
        box.textContent = '';
        late.forEach(a => {
            box.appendChild(caseRow('late', a, a.days + ' days', a.status));
        });
        if (!late.length) {
            const empty = document.createElement('div');
            empty.className = 'recent-empty';
            empty.textContent = 'None of your cases have waited this long.';
            box.appendChild(empty);
        }
        box.scrollTop = scrolled;
    }

    // SLA TIMERS RUNNING OUT SOON
    // A problem here must never stop the queue check itself.
    async function fetchSla() {
        slaError = '';
        if (!settings.slaMins || !alertsOn()) return [];
        const now = Date.now();
        const xml = '<fetch count="500"><entity name="slakpiinstance">' +
            '<attribute name="slakpiinstanceid"/><attribute name="name"/>' +
            '<attribute name="failuretime"/><attribute name="regarding"/>' +
            '<order attribute="failuretime"/><filter>' +
            '<condition attribute="status" operator="eq" value="0"/>' +   // in progress
            '<condition attribute="failuretime" operator="ge" value="' +
            new Date(now).toISOString() + '"/>' +
            '<condition attribute="failuretime" operator="le" value="' +
            new Date(now + settings.slaMins * 60000).toISOString() + '"/>' +
            '</filter></entity></fetch>';
        try {
            const data = await getJson('slakpiinstances?fetchXml=' + encodeURIComponent(xml));
            return Array.isArray(data.value) ? data.value : [];
        } catch (err) {
            slaError = err.message;
            return [];
        }
    }

    // Each SLA deadline is reported once, or again if it moves
    function newSlaWarnings(timers, cases) {
        const now = Date.now();
        const warned = GM_getValue(STORAGE.sla, null) || {};
        const keep = {};
        Object.keys(warned).forEach(k => { if (warned[k] > now) keep[k] = warned[k]; });
        const out = [];
        timers.forEach(t => {
            const item = cases.get(t._regarding_value);
            const due = Date.parse(t.failuretime);
            const key = t.slakpiinstanceid + '|' + due;
            if (!item || !(due > now) || key in keep) return;
            keep[key] = due;
            out.push({ kind: 'sla', item, from: t.name || 'SLA', to: '', due });
        });
        GM_setValue(STORAGE.sla, keep);
        return out;
    }

    // High priority first, then SLA, new, back, transfers, status changes
    const KIND_ORDER = ['sla', 'new', 'back', 'moved', 'status'];
    const sortAlerts = list => list.sort((a, b) =>
        Number(b.high) - Number(a.high) ||
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));

    function popupLines(list) {
        const extra = list.length - ALERT_LINES;
        return list.slice(0, ALERT_LINES).map(a => {
            const title = titles.get(a.id);
            return a.num + (title ? ' - ' + title : '') + ' · ' + changeText(a);
        }).join('\n') + (extra > 0 ? `\n+${extra} more` : '');
    }

    // ONE COMBINED ALERT: now, or saved for the next workday
    function raiseAlerts(events) {
        if (!events.length) return;
        const now = Date.now();
        const entries = sortAlerts(events.map(e => ({
            t: now,
            kind: e.kind,
            id: e.item['c.incidentid'],
            num: e.item['c.ticketnumber'] || 'Case',
            from: e.from,
            to: e.to,
            due: e.due || 0,
            queue: queueOf(e.item),
            high: isHigh(e.item),
            mine: isMine(e.item['c.incidentid'])
        })));
        GM_setValue(STORAGE.recent,
            [...entries, ...getList(STORAGE.recent)].slice(0, RECENT_MAX));

        const quiet = !alertsOn();
        const silent = quiet && settings.quietPopups;
        if (!silent) {
            notify('Queue update: ' + summarize(entries), popupLines(entries),
                entries.length === 1 ? caseUrl(entries[0].id) : '');
        }
        const forTeams = a =>
            (a.kind !== 'status' || settings.teamsStatus) &&
            (a.kind !== 'moved' || settings.teamsMoves);
        if (quiet || startPending()) {
            hold(entries.map(a => ({ ...a, silent, teams: forTeams(a) })));
        } else {
            queueTeams(entries.filter(forTeams));
        }
    }

    // D365 tabs take turns, so a slow tab can't overwrite newer data
    // and raise false alerts. Gives up waiting after 90 seconds.
    async function takeTurn(job) {
        if (!navigator.locks) return job();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 90000);
        let started = false;
        try {
            return await navigator.locks.request(
                'd365-queue-monitor', { signal: ctrl.signal }, () => {
                    started = true;
                    clearTimeout(timer);
                    return job();
                });
        } catch (err) {
            if (started) throw err;
            return job();
        } finally {
            clearTimeout(timer);
        }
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
        try {
            await takeTurn(runCheck);
        } finally {
            checking = false;
            $('check').textContent = $('check').title = 'Last check: ' + lastCheck;
            renderRecent();
            update();
            if (recheck) {
                recheck = false;
                setTimeout(() => check(true), 0);
            }
        }
    }

    async function runCheck() {
        // Pick up settings saved in another D365 tab
        showTheme();
        const latestSettings = loadSettings();
        if (JSON.stringify(latestSettings) !== JSON.stringify(settings)) {
            if (scopeSig(latestSettings) !== scopeSig(settings)) generation++;
            settings = latestSettings;
            applySettingsToUI();
            applyTiming();
            showTab(GM_getValue(STORAGE.tab, 'alerts'));
        }
        const sig = scopeSig(settings);
        const myGeneration = generation;
        let current = null;     // incidentid -> case, once a check succeeds

        try {
            const items = await fetchQueueItems();
            const timers = await fetchSla();
            await findMe();

            // Settings changed while this check was running: discard
            if (myGeneration !== generation) {
                recheck = true;
                return;
            }

            // UNIQUE CASES ONLY (skip non-case items and
            // the same case sitting in more than one queue)
            const cases = new Map();
            const entered = new Map();
            const queuesOf = new Map();     // incidentid -> { queueid: name }
            mineIds = new Set();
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
                // Mine = I own the case, or I'm working its queue item
                if (myId && [i['c.ownerid'], i._workerid_value]
                    .some(v => String(v || '').toLowerCase() === myId)) mineIds.add(id);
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
                if (i._queueid_value) {
                    queuesOf.set(id, { ...queuesOf.get(id), [i._queueid_value]: queueOf(i) });
                }
                // Keep the most recent queue entry per case
                if (when && !isNaN(when) && (!entered.has(id) || when > entered.get(id))) {
                    entered.set(id, when);
                }
            });

            const uniqueCases = [...cases.values()];
            noteChanges(items.filter(i => i['c.incidentid']), sig);
            truncated = items.truncated;
            titles = new Map(uniqueCases.map(i => [i['c.incidentid'], i.title || '']));
            const dates = [...entered.values()];

            active = uniqueCases.length;
            inProgress = uniqueCases.filter(isIP).length;
            waiting = uniqueCases.filter(isWFD).length;
            onHold = uniqueCases.filter(isHold).length;
            highCount = uniqueCases.filter(isHigh).length;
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

            // Read, compare and save in one step so two open
            // D365 tabs don't both alert for the same change
            const stored = GM_getValue(STORAGE.seen, null);

            // STATUS SNAPSHOT (per unique case)
            const snapshot = {};
            uniqueCases.forEach(i => {
                const id = i['c.incidentid'];
                const before = stored && stored.cases && stored.cases[id];
                const s = statusOf(i);
                snapshot[id] = {
                    s,
                    q: queuesOf.get(id) || {},
                    // In this status since at least this time: when it was first
                    // seen here, or the case's last edit if that is earlier
                    t: Math.min(Date.now(),
                        before && before.s === s && before.t > 0 ? before.t : Infinity,
                        Date.parse(i['c.modifiedon']) || Infinity)
                };
            });
            findLate(cases, snapshot);
            GM_setValue(STORAGE.seen, { sig, cases: snapshot });

            // Cases that left these queues, so a return isn't called new
            const past = GM_getValue(STORAGE.gone, null);
            const gone = {};
            if (past && past.sig === sig) {
                Object.keys(past.cases || {}).forEach(id => {
                    if (Date.now() - past.cases[id] < GONE_MS) gone[id] = past.cases[id];
                });
            }

            const events = newSlaWarnings(timers, cases);

            // First run, or the watched scope changed: baseline only, no alert
            if (stored && stored.sig === sig && stored.cases) {
                const seen = stored.cases;
                // With an incomplete list, older cases can drift in and out:
                // only call a case new if it really just arrived
                const freshCases = uniqueCases.filter(i =>
                    !(i['c.incidentid'] in seen) &&
                    (!truncated || Date.now() -
                        (entered.get(i['c.incidentid']) || 0) < 30 * 60 * 1000));
                freshCases.forEach(item => events.push({
                    kind: item['c.incidentid'] in gone ? 'back' : 'new',
                    item, from: '', to: statusOf(item)
                }));
                // An incomplete list can't prove that a case left
                if (!truncated) {
                    Object.keys(seen).forEach(id => {
                        if (!(id in snapshot)) gone[id] = Date.now();
                    });
                }
                uniqueCases.forEach(item => {
                    const id = item['c.incidentid'];
                    const prev = seen[id];
                    if (!prev) return;
                    // In a watched queue it wasn't in before = transferred
                    // (v3.2 and older didn't save queues: skip those once)
                    const q = snapshot[id].q;
                    const added = prev.q && !truncated
                        ? Object.keys(q).filter(k => !(k in prev.q)) : [];
                    if (added.length) {
                        const left = Object.keys(prev.q).filter(k => !(k in q));
                        events.push({
                            kind: 'moved', item,
                            from: (left.length ? left : Object.keys(prev.q))
                                .map(k => prev.q[k]).join(', '),
                            to: added.map(k => q[k]).join(', ')
                        });
                    } else if (prev.s !== statusOf(item)) {
                        events.push({ kind: 'status', item, from: prev.s, to: statusOf(item) });
                    }
                });
            }
            Object.keys(snapshot).forEach(id => { delete gone[id]; });
            GM_setValue(STORAGE.gone, { sig, cases: gone });
            raiseAlerts(events);
            current = cases;

            if (failing) console.log('Queue check recovered');
            failing = false;
            failures = 0;
            failTold = false;
            lastOk = Date.now();
            lastCheck = new Date().toLocaleTimeString();
        } catch (err) {
            console.error('Queue check failed:', err);
            failures++;
            if (failures === 1) {
                // Could be a network blip: try again before raising an alert
                setTimeout(() => check(true), 15000);
            } else {
                failing = true;
                // Outside work hours, wait: if it's still failing when the
                // workday starts, it is reported then
                if (!failTold && alertsOn()) {
                    failTold = true;
                    notify('Queue check failed', err.message);
                    // One Teams message per outage, even with several tabs open
                    if (Date.now() - GM_getValue(STORAGE.failSent, 0) > 30 * 60 * 1000) {
                        GM_setValue(STORAGE.failSent, Date.now());
                        queueTeams([{ t: Date.now(), kind: 'error', to: err.message }]);
                    }
                }
            }
            lastCheck = 'Failed at ' + new Date().toLocaleTimeString() +
                ' (' + err.message + ')';
        }
        if (current) await startOfShift(current);
        await flushTeams();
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
        $('s-hold-label').value = s.holdLabel;
        $('s-hold-statuses').value = s.holdStatuses.join('\n');
        $('s-high').value = s.highPriorities.join(', ');
        $('s-sla').value = String(s.slaMins);
        $('s-wait').value = String(s.waitDays);
        $('s-wait-who').value = s.waitWho;
        $('s-ping').value = s.pingMode;
        PINGS.forEach(k => { $('s-ping-' + k).checked = s.pingFor.includes(k); });
        syncPingBox();
        DAY_NAMES.forEach((name, d) => { $('s-day-' + d).checked = s.days.includes(d); });
        $('s-start').value = s.hoursStart;
        $('s-end').value = s.hoursEnd;
        fillZones(s.tz);
        fillHolidays(s.holidays);
        $('s-days-off').value = s.daysOff.join('\n');
        $('s-only-hours').checked = s.onlyHours;
        $('s-quiet-popups').checked = s.quietPopups;
        $('s-auto-collapse').checked = s.autoCollapse;
        $('s-grid-secs').value = String(s.gridSecs);
        $('s-check-secs').value = String(s.checkSecs);
        $('s-daily').checked = s.daily;
        $('s-teams-moves').checked = s.teamsMoves;
        $('s-teams-mode').value = s.teamsMode;
        $('s-teams-url').value = s.teamsUrl;
        $('s-teams-mention').value = s.teamsMention;
        $('s-teams-status').checked = s.teamsStatus;
        $('s-teams-titles').checked = s.teamsTitles;
        $('s-teams-result').textContent = '';
        syncTeamsBox();
        showSummaries(s);
        $('s-queue-search').value = '';
        $('s-error').textContent = '';
        syncScopeBox();
        renderQueueList();
        renderSeenStatuses();
    }

    // Current choice beside each section heading
    function showSummaries(s) {
        const days = s.days.length === 7 ? 'Every day'
            : s.days.join() === '1,2,3,4,5' ? 'Mon to Fri'
                : s.days.map(d => DAY_NAMES[d]).join(', ');
        const put = (id, list) => {
            $('sum-' + id).textContent = list.filter(Boolean).join(' · ');
        };
        put('queues', [scopeText(s)]);
        put('groups', [s.ipLabel, s.wfdLabel, s.holdLabel]);
        put('remind', [s.slaMins ? 'SLA ' + (s.slaMins < 60 ? s.slaMins + ' min' : s.slaMins / 60 + ' h') : 'SLA off',
            s.waitDays ? s.waitDays + ' days' : 'waiting off']);
        put('hours', s.onlyHours ? [days, s.hoursStart + '–' + s.hoursEnd, s.holidays] : ['Any time']);
        const every = n => n < 60 ? n + ' sec' : n / 60 + ' min';
        put('timing', ['Alerts ' + every(s.checkSecs), 'list ' + (s.gridSecs ? every(s.gridSecs) : 'on change')]);
        put('teams', [{ off: 'Off', away: 'When away', always: 'Always' }[s.teamsMode]]);
    }

    function syncScopeBox() {
        $('s-queue-box').style.display =
            $('s-scope').value === 'selected' ? 'block' : 'none';
    }

    function fillZones(selected) {
        const box = $('s-tz');
        const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const all = typeof Intl.supportedValuesOf === 'function'
            ? Intl.supportedValuesOf('timeZone') : [];
        if (selected && !all.includes(selected)) all.unshift(selected);
        box.textContent = '';
        ['', ...all].forEach(zone => {
            const option = document.createElement('option');
            option.value = zone;
            option.textContent = zone || "This computer's time zone (" + mine + ')';
            box.appendChild(option);
        });
        box.value = selected;
    }

    function fillHolidays(selected) {
        const box = $('s-holidays');
        box.textContent = '';
        ['', ...Object.keys(REGIONS)].forEach(code => {
            const option = document.createElement('option');
            option.value = code;
            option.textContent = code ? REGIONS[code][0] : 'None';
            box.appendChild(option);
        });
        box.value = selected;
        showNextHolidays();
    }
    // Show the next few dates so the choice is easy to check
    function showNextHolidays() {
        const region = cleanRegion($('s-holidays').value);
        const now = zoneParts(Date.now()).date;
        const year = Number(now.slice(0, 4));
        const next = [...holidaysIn(region, year), ...holidaysIn(region, year + 1)]
            .filter(h => h.date >= now).slice(0, 3);
        $('s-holidays-next').textContent = next.length
            ? 'Next: ' + next.map(h => h.name + ' (' + h.date + ')').join(', ')
            : 'Pick a province or territory to skip alerts on its holidays.';
    }

    function syncPingBox() {
        $('s-ping-box').style.display = $('s-ping').value === 'pick' ? 'block' : 'none';
    }

    function syncTeamsBox() {
        $('s-teams-box').style.display =
            $('s-teams-mode').value === 'off' ? 'none' : 'block';
    }

    async function testTeams() {
        const out = $('s-teams-result');
        const url = cleanTeamsUrl($('s-teams-url').value);
        if (!url) {
            out.textContent = 'Paste the full workflow link from Teams first.';
            return;
        }
        const mention = cleanEmail($('s-teams-mention').value);
        if ($('s-teams-mention').value.trim() && !mention) {
            out.textContent = 'Check the email address under "@mention me".';
            return;
        }
        out.textContent = 'Sending...';
        try {
            await postTeams(url, teamsCard('D365 Queue Monitor test',
                ['If you can read this, Teams messages are working.'], '', mention));
            out.textContent = 'Accepted by the workflow. If it shows up in Teams, ' +
                'press Save. If not, open the workflow\'s run history to see why.';
        } catch (err) {
            out.textContent = 'Not sent: ' + err.message;
        }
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

    const SECTIONS = ['queues', 'groups', 'remind', 'hours', 'teams', 'timing'];
    // Show what needs fixing and open the section it's in
    function formError(section, text) {
        $('sec-' + section).open = true;
        $('s-error').textContent = text;
    }

    function openSettings() {
        setHidden(false);
        setCollapsed(false);
        $('panel').classList.add('editing');
        SECTIONS.forEach(id => { $('sec-' + id).open = false; });
        fillForm(settings);
        if (!queueList) loadQueueList();
    }

    function closeSettings() {
        $('panel').classList.remove('editing');
        setCollapsed(GM_getValue(STORAGE.collapsed, false) || (settings.autoCollapse && !!openCase()));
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
    $('s-teams-mode').addEventListener('change', syncTeamsBox);
    $('s-holidays').addEventListener('change', showNextHolidays);
    $('s-ping').addEventListener('change', syncPingBox);
    $('s-teams-test').addEventListener('click', testTeams);
    $('s-queue-search').addEventListener('input', renderQueueList);
    $('s-cancel').addEventListener('click', closeSettings);
    $('s-reset').addEventListener('click', () => {
        // Keep the Teams link and email so they don't have to be set up again
        fillForm({
            ...DEFAULTS,
            teamsUrl: settings.teamsUrl,
            teamsMention: settings.teamsMention
        });
        $('s-error').textContent = 'Defaults loaded - press Save to apply.';
    });

    $('settings').addEventListener('submit', e => {
        e.preventDefault();
        const scope = $('s-scope').value;
        const ipStatuses = parseStatuses($('s-ip-statuses').value);
        const wfdStatuses = parseStatuses($('s-wfd-statuses').value);
        const holdStatuses = parseStatuses($('s-hold-statuses').value);
        const days = DAY_NAMES.map((name, d) => d).filter(d => $('s-day-' + d).checked);
        const hoursStart = $('s-start').value.slice(0, 5);
        const hoursEnd = $('s-end').value.slice(0, 5);

        if (scope === 'selected' && !picked.size) {
            formError('queues', 'Pick at least one queue.');
            return;
        }
        if (scope === 'selected' && picked.size > 200) {
            formError('queues', 'Pick 200 queues or fewer, or use "All queues I can see".');
            return;
        }
        if (!days.length || !TIME.test(hoursStart) || !TIME.test(hoursEnd)) {
            formError('hours', 'Pick at least one workday and a start and end time.');
            return;
        }
        if (!ipStatuses.length || !wfdStatuses.length || !holdStatuses.length) {
            formError('groups', 'Each group needs at least one status.');
            return;
        }

        const datesTyped = $('s-days-off').value.split(/[\s,]+/).filter(Boolean);
        const badDate = datesTyped.find(d => !isDate(d));
        if (badDate) {
            formError('hours', 'Check this day off: "' + badDate.slice(0, 20) +
                '". Use YYYY-MM-DD, e.g. 2027-12-27.');
            return;
        }
        if (new Set(datesTyped).size > 100) {
            formError('hours', 'Enter 100 days off or fewer.');
            return;
        }

        const teamsMode = $('s-teams-mode').value;
        const teamsUrl = cleanTeamsUrl($('s-teams-url').value);
        if (teamsMode !== 'off' && !teamsUrl) {
            formError('teams', 'Paste the full Teams workflow link, or set Teams messages to Off.');
            return;
        }

        const teamsMention = cleanEmail($('s-teams-mention').value);
        if (teamsMode !== 'off' && $('s-teams-mention').value.trim() && !teamsMention) {
            formError('teams', 'Check the email address under "@mention me".');
            return;
        }

        const pingMode = $('s-ping').value;
        const pingFor = PINGS.filter(k => $('s-ping-' + k).checked);
        if (teamsMode !== 'off' && teamsMention && pingMode === 'pick' && !pingFor.length) {
            formError('teams', 'Pick at least one alert that should ping you, ' +
                'or clear the "@mention me" email.');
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
            wfdStatuses,
            teamsMode,
            teamsUrl,
            teamsMention,
            pingMode,
            pingFor,
            teamsStatus: $('s-teams-status').checked,
            teamsTitles: $('s-teams-titles').checked,
            teamsMoves: $('s-teams-moves').checked,
            daily: $('s-daily').checked,
            holdLabel: cleanLabel($('s-hold-label').value, DEFAULTS.holdLabel),
            holdStatuses,
            highPriorities: parseStatuses($('s-high').value),
            slaMins: Number($('s-sla').value),
            waitDays: Number($('s-wait').value),
            waitWho: $('s-wait-who').value,
            onlyHours: $('s-only-hours').checked,
            days,
            hoursStart,
            hoursEnd,
            tz: $('s-tz').value,
            holidays: $('s-holidays').value,
            daysOff: datesTyped,
            quietPopups: $('s-quiet-popups').checked,
            autoCollapse: $('s-auto-collapse').checked,
            gridSecs: Number($('s-grid-secs').value),
            checkSecs: Number($('s-check-secs').value)
        };
        GM_setValue(STORAGE.settings, saved);
        const scopeChanged = scopeSig(loadSettings()) !== scopeSig(settings);
        settings = loadSettings();
        applySettingsToUI();
        applyTiming();
        renderLate();
        showTab(GM_getValue(STORAGE.tab, 'alerts'));
        closeSettings();

        if (scopeChanged) {
            generation++;
            // New scope = new baseline (no flood of "new case" alerts)
            active = inProgress = waiting = onHold = highCount = today = '?';
            latest = null;
            statusCounts = new Map();
            lateAll = [];
            renderLate();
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
    applyTiming();
    renderRecent();
    renderLate();
    update();
    setInterval(update, 1000);
    check();
})();
