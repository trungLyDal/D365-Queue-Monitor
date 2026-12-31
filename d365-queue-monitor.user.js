// ==UserScript==
// @name         D365 Queue Monitor
// @namespace    junly
// @version      3.7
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
    const SECONDS = 60;                 // grid refresh interval
    const CHECK_MS = 60 * 1000;         // queue check interval
    const ALERT_MS = 10 * 1000;         // alert auto-dismiss
    const ALERT_LINES = 6;              // max cases listed in one alert
    const PAGE_SIZE = 5000;             // queue items per API page
    const MAX_PAGES = 10;               // safety cap (50,000 items)
    const AWAY_MS = 5 * 60 * 1000;      // no mouse/keyboard in D365 = away
    const TEAMS_LINES = 10;             // max cases listed in one Teams message
    const TEAMS_KEEP_MS = 2 * 60 * 60 * 1000;   // stop retrying after this
    const GONE_MS = 30 * 24 * 60 * 60 * 1000;   // remember cases that left this long
    const RECENT_MAX = 20;              // recent alerts kept in the panel
    const STALE_MS = 3 * 60 * 1000;     // no good check for this long = STALE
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
        quietPopups: true    // the hours also apply to desktop pop-ups
    };

    // Log case tables to the browser console (off by default: keeps
    // customer data out of the console and avoids memory growth)
    const DEBUG = false;

    // Settings + alert history are kept per D365 org (prod, sandbox...)
    const ORG = location.host.toLowerCase();
    const STORAGE = {
        hidden: 'd365_monitor_hidden',
        width: 'd365_monitor_width',
        height: 'd365_monitor_height_v33',   // new key: the panel got taller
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
            quietPopups: cleanBool(raw.quietPopups, DEFAULTS.quietPopups)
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
        .panel { overscroll-behavior: contain; }
        /* Always-visible scroll bars (browsers may hide the normal ones) */
        .panel::-webkit-scrollbar, .recent-list::-webkit-scrollbar,
        .s-queue-list::-webkit-scrollbar { width: 10px; height: 10px; }
        .panel::-webkit-scrollbar-track, .recent-list::-webkit-scrollbar-track,
        .s-queue-list::-webkit-scrollbar-track { background: #222635; border-radius: 5px; }
        .panel::-webkit-scrollbar-thumb, .recent-list::-webkit-scrollbar-thumb,
        .s-queue-list::-webkit-scrollbar-thumb {
            background: #64748b; border: 2px solid #222635; border-radius: 5px;
            min-height: 28px;
        }
        .panel::-webkit-scrollbar-thumb:hover, .recent-list::-webkit-scrollbar-thumb:hover,
        .s-queue-list::-webkit-scrollbar-thumb:hover { background: #8bbaff; }
        .panel::-webkit-scrollbar-corner { background: transparent; }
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
        .live.bad { color: #fca5a5; }
        .live.bad::before { background: #f87171; box-shadow: 0 0 8px #f8717180; }
        .live.wait { color: #fbbf24; }
        .live.wait::before { background: #fbbf24; box-shadow: 0 0 8px #fbbf2480; }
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
        .stat-value.time { font-size: 13px; line-height: 23px; letter-spacing: -.3px; }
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

        .warn { color: #fbbf24; font-size: 9px; text-align: center; margin-top: 5px; line-height: 1.5; }
        .warn:empty { display: none; }

        /* RECENT ALERTS */
        .recent { margin-top: 11px; padding-top: 9px; border-top: 1px solid #34394a; }
        .recent-head {
            display: flex; justify-content: space-between; align-items: center;
            font-size: 9px; font-weight: 700; letter-spacing: .6px; color: #aab8cf;
        }
        .recent-head .s-link { padding: 0; }
        .recent-list { max-height: 150px; overflow: auto; margin-top: 5px; }
        #late-list { max-height: 230px; padding-right: 4px; }
        .recent-item {
            display: block; padding: 5px 6px; margin-bottom: 4px;
            background: #222635; border-radius: 6px; border-left: 3px solid #fbbf24;
            color: #c9d2e3; font-size: 10px; line-height: 1.45; text-decoration: none;
        }
        .recent-item.new { border-left-color: #60a5fa; }
        .recent-item.back { border-left-color: #a78bfa; }
        .recent-item.moved { border-left-color: #34d399; }
        .recent-item.sla { border-left-color: #f87171; }
        .recent-item.late { border-left-color: #fb923c; }
        .late-box { margin-top: 11px; padding-top: 9px; border-top: 1px solid #34394a; }
        .late-box[hidden] { display: none; }
        .late-box summary {
            cursor: pointer; font-size: 9px; font-weight: 700;
            letter-spacing: .6px; color: #fdba74;
        }
        .recent-item:hover { background: #2a3142; }
        .recent-empty { color: #778197; font-size: 10px; }

        /* SETTINGS VIEW */
        .s-days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 3px; }
        .s-day { text-align: center; font-size: 9px; color: #c9d2e3; cursor: pointer; }
        .s-day input { display: block; margin: 0 auto 2px; }
        .s-times { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-top: 6px; }
        .s-times input { color-scheme: dark; }
        .s-check {
            display: flex; align-items: center; gap: 6px; margin-top: 6px;
            font-size: 11px; cursor: pointer;
        }
        .settings { display: none; padding: 11px; font-size: 10px; }
        .editing .settings { display: block; }
        .editing .body, .editing .mini { display: none !important; }
        .s-title { font-size: 11px; font-weight: 750; letter-spacing: .8px; margin-bottom: 8px; }
        .s-sec { border-top: 1px solid #34394a; }
        .s-sec summary {
            cursor: pointer; padding: 9px 2px; font-size: 11px;
            font-weight: 700; color: #e5edff;
        }
        .s-sec summary:hover { color: #8bbaff; }
        .s-sec[open] { padding-bottom: 11px; }
        .s-sec[open] summary { padding-bottom: 0; }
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
            display: none; grid-template-columns: repeat(3, minmax(0, 1fr));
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
        .chip.hold .chip-value { color: #c4b5fd; }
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
        .tab-stats .hold { color: #c4b5fd; }
        .stat-value.wfd { color: #fbbf24; }
        .stat-value.hold { color: #c4b5fd; }
        .stat-value.high { color: #fca5a5; }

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
                <span class="live wait" id="live">STARTING</span>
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
            <div class="chip hold" id="c-hold">
                <div class="chip-value" id="m-hold">?</div>
                <div class="chip-name" id="l-hold-chip">HOLD</div>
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
                <div class="stat" id="t-wfd">
                    <div class="stat-value wfd" id="waiting">?</div>
                    <div class="stat-name" id="l-wfd-main">WFD</div>
                </div>
                <div class="stat" id="t-hold">
                    <div class="stat-value hold" id="onhold">?</div>
                    <div class="stat-name" id="l-hold-main">HOLD</div>
                </div>
                <div class="stat" id="t-high">
                    <div class="stat-value high" id="high">?</div>
                    <div class="stat-name">High priority</div>
                </div>
                <div class="stat">
                    <div class="stat-icon">◷</div>
                    <div class="stat-value" id="today">?</div>
                    <div class="stat-name">Today</div>
                </div>
                <div class="stat">
                    <div class="stat-icon">◷</div>
                    <div class="stat-value time" id="latest">?</div>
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
                <button class="control-btn" id="pause" title="Only stops the grid refresh. Counts and alerts keep running.">Ⅱ Pause grid</button>
                <button class="control-btn secondary" id="refresh">↻ Refresh now</button>
            </div>

            <div class="check-info" id="check">Queue check: Waiting...</div>
            <div class="check-info" id="hours"></div>
            <div class="warn" id="warn"></div>

            <details class="late-box" id="late" hidden>
                <summary id="late-title"></summary>
                <button type="button" class="s-link" id="late-who"></button>
                <div class="recent-list" id="late-list" tabindex="0" aria-labelledby="late-title"></div>
            </details>

            <div class="recent">
                <div class="recent-head">
                    <span>RECENT ALERTS</span>
                    <button type="button" class="s-link" id="recent-clear">Clear</button>
                </div>
                <div class="recent-list" id="recent-list"></div>
            </div>
        </div>

        <form class="settings" id="settings" autocomplete="off">
            <div class="s-title">SETTINGS</div>

            <details class="s-sec" id="sec-queues"><summary>Queues</summary>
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

            </details>

            <details class="s-sec" id="sec-groups"><summary>Status groups and priority</summary>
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

            </details>

            <details class="s-sec" id="sec-remind"><summary>Reminders</summary>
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
            </details>

            <details class="s-sec" id="sec-hours"><summary>Work hours and holidays</summary>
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

            </details>

            <details class="s-sec" id="sec-teams"><summary>Teams messages</summary>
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
            </details>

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
        const holdTip = 'Statuses: ' + settings.holdStatuses.join(', ');
        $('l-wfd-main').textContent = settings.wfdLabel.toUpperCase();
        $('l-hold-main').textContent = settings.holdLabel.toUpperCase();
        $('l-hold-chip').textContent = settings.holdLabel.toUpperCase();
        $('c-hold').title = holdTip;
        $('t-hold').title = holdTip;
        $('t-wfd').title = wfdTip;
        $('t-high').title = 'Priorities: ' + settings.highPriorities.join(', ');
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
    $('collapse').onclick = () => {
        const collapsed = !$('panel').classList.contains('collapsed');
        setCollapsed(collapsed);
        GM_setValue(STORAGE.collapsed, collapsed);
    };
    if (GM_getValue(STORAGE.collapsed, false)) setCollapsed(true);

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
        if (failing) {
            status = 'ERROR';
            statusClass = ' error';
        } else if (paused) {
            status = 'PAUSED';
            statusClass = ' paused';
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
        $('waiting').textContent = waiting;
        $('onhold').textContent = onHold;
        $('high').textContent = highCount;
        $('today').textContent = today;
        $('latest').textContent = ago(latest);
        $('latest').title = latest ? latest.toLocaleString() : '';
        $('count').textContent = count;

        // MINIMIZED VIEW
        $('m-ip').textContent = inProgress;
        $('m-wfd').textContent = waiting;
        $('m-hold').textContent = onHold;
        $('m-active').textContent = active;
        $('m-today').textContent = today;
        $('m-latest').textContent = ago(latest);
        $('mini').classList.toggle('error', failing);

        // HIDDEN VIEW (restore tab)
        $('tabstats').innerHTML =
            '· <span class="ip">' + esc(settings.ipLabel) + ' ' + esc(inProgress) + '</span>' +
            ' · <span class="wfd">' + esc(settings.wfdLabel) + ' ' + esc(waiting) + '</span>' +
            ' · <span class="hold">' + esc(settings.holdLabel) + ' ' + esc(onHold) + '</span>' +
            ' · ' + esc(active) + ' active' +
            (failing ? ' · ⚠' : '');

        // Health of the queue check (separate from the grid refresh)
        const stale = lastOk && Date.now() - lastOk > STALE_MS;
        $('live').textContent = failing ? 'ERROR'
            : stale ? 'STALE' : lastOk ? 'LIVE' : 'STARTING';
        $('live').className = 'live' +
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

        $('last').textContent = 'Last refresh: ' + last;
        $('status').textContent = status;
        $('status').className = 'status' + statusClass;
        $('pause').textContent = paused ? '▶ Resume grid' : 'Ⅱ Pause grid';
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
    const changeText = a =>
        (a.kind === 'new' ? 'New [' + a.to + ']'
            : a.kind === 'back' ? 'Back in queue [' + a.to + ']'
                : a.kind === 'moved' ? 'Moved: ' + a.from + ' → ' + a.to
                    : a.kind === 'sla' ? 'SLA due ' + clock(a.due) + ': ' + a.from
                        : a.from + ' → ' + a.to) +
        (a.high ? ' · HIGH' : '');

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
            const row = document.createElement('a');
            row.className = 'recent-item ' + a.kind;
            row.href = caseUrl(a.id);
            row.target = '_blank';
            row.rel = 'noopener';
            const when = new Date(a.t);
            row.textContent =
                (isToday(when) ? '' : when.toLocaleDateString() + ' ') +
                when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) +
                ' · ' + a.num + ' · ' + changeText(a);
            row.title = [titles.get(a.id), a.queue].filter(Boolean).join('\n');
            box.appendChild(row);
        });
    }
    // Switch between my cases and everyone's (same as the setting)
    $('late-who').onclick = () => {
        settings = { ...settings, waitWho: settings.waitWho === 'mine' ? 'all' : 'mine' };
        GM_setValue(STORAGE.settings, settings);
        $('late-list').scrollTop = 0;
        renderLate();
    };
    // Opening the waiting list brings it into view
    $('late').addEventListener('toggle', () => {
        if ($('late').open) $('late').scrollIntoView({ block: 'nearest' });
    });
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
        $('late-title').textContent = lateAll.length ? waitText().toUpperCase() : '';
        $('late-who').textContent = onlyMine()
            ? "Show everyone's (" + lateAll.length + ')' : 'Show only mine';
        $('late-who').hidden = !myId;
        const box = $('late-list');
        const scrolled = box.scrollTop;     // keep your place when it updates
        box.textContent = '';
        late.forEach(a => {
            const row = document.createElement('a');
            row.className = 'recent-item late';
            row.href = caseUrl(a.id);
            row.target = '_blank';
            row.rel = 'noopener';
            row.textContent = lateLine(a);
            row.title = [titles.get(a.id), a.queue].filter(Boolean).join('\n');
            box.appendChild(row);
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
            $('check').textContent = 'Queue check: ' + lastCheck;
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
        const latestSettings = loadSettings();
        if (JSON.stringify(latestSettings) !== JSON.stringify(settings)) {
            if (scopeSig(latestSettings) !== scopeSig(settings)) generation++;
            settings = latestSettings;
            applySettingsToUI();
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
        $('s-daily').checked = s.daily;
        $('s-teams-moves').checked = s.teamsMoves;
        $('s-teams-mode').value = s.teamsMode;
        $('s-teams-url').value = s.teamsUrl;
        $('s-teams-mention').value = s.teamsMention;
        $('s-teams-status').checked = s.teamsStatus;
        $('s-teams-titles').checked = s.teamsTitles;
        $('s-teams-result').textContent = '';
        syncTeamsBox();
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

    const SECTIONS = ['queues', 'groups', 'remind', 'hours', 'teams'];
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
            quietPopups: $('s-quiet-popups').checked
        };
        GM_setValue(STORAGE.settings, saved);
        const scopeChanged = scopeSig(loadSettings()) !== scopeSig(settings);
        settings = loadSettings();
        applySettingsToUI();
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
    renderRecent();
    update();
    setInterval(update, 1000);
    check();
    setInterval(check, CHECK_MS);
})();
