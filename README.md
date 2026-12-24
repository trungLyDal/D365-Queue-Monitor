# D365 Queue Monitor

A Tampermonkey userscript for **Dynamics 365 Customer Service** that watches your queues for you. It shows a small floating dashboard and alerts you to new cases and status changes, so you don't have to keep refreshing the queue view.

It works for **any queue and any D365 org**. It uses your own D365 sign-in, so each person only sees the queues and cases they already have access to. Everything can be adjusted from the panel's **⚙ Settings** screen, with no code editing needed.

![Queue Monitor panel on the In Progress queue view](images/ExampleView.png)

---

## Features

- **Live counts:** Active cases, In Progress (IP), Waiting for Details (WFD), cases that entered your queues today, and time since the latest case.
- **One combined alert per check:** new cases and status changes (e.g. `Waiting for Details → In Progress`) appear in a single desktop notification with a short beep. The notification closes after 10 seconds.
- **Auto-refresh:** clicks the D365 grid **Refresh** button every 60 seconds while you're on a queue view.
- **Background checks:** keeps checking every minute even when you're on another D365 page.
- **Settings screen (⚙):** choose which queues to watch, whose items to count, and which statuses count as IP / WFD.
- **Minimize options:** collapse (−) to a compact row of numbers, or hide (×) to a small tab that still shows IP / WFD / Active.
- **Remembers settings:** panel size, hidden state and your settings are saved. Settings are kept separately for each D365 org (e.g. production and sandbox).

![Queue Monitor collapsed and hidden views](images/Tab.png)

---

## Requirements

| Requirement | Notes |
|---|---|
| Browser | Microsoft Edge or Google Chrome (desktop) |
| Extension | [Tampermonkey](https://www.tampermonkey.net/) |
| D365 | Dynamics 365 Customer Service (cases + queues) on a `*.dynamics.com` URL |
| Access | Normal user access to read queue items and cases. No admin rights or app registration needed. For the default setting, you must be a **member** of at least one queue. |
| Notifications | Desktop notifications allowed for your browser in Windows/macOS |

---

## Setup

### 1. Install Tampermonkey
Install Tampermonkey from your browser's extension store (Edge Add-ons or Chrome Web Store).

> If Tampermonkey shows a warning that user scripts can't run, open your browser's extension settings, find Tampermonkey, and turn on **Allow User Scripts** (or **Developer mode**, depending on your browser version).

### 2. Install the script
**Option A (easiest):** open `D365_Queue_Monitor_v3.1.user.js` in this repo, click **Raw**, and Tampermonkey will offer to install it. Click **Install**.

**Option B:** in Tampermonkey, click **Create a new script**, delete the template, paste the whole contents of `D365_Queue_Monitor_v3.1.user.js`, and save (Ctrl+S).

> Only keep **one** version of the script enabled. If you're upgrading, the new version replaces the old one.

### 3. Allow notifications
- **Windows:** Settings → System → Notifications → make sure your browser is **On** and **Do not disturb** is off.
- **Browser:** if prompted, allow notifications for Tampermonkey.

### 4. Stop the tab from sleeping
Browsers put inactive tabs to sleep, which stops the script.
- **Edge:** Settings → System and performance → **Never put these sites to sleep** → add `[*.]dynamics.com`
- **Chrome:** Settings → Performance → **Always keep these sites active** → add `dynamics.com`

### 5. First run
1. Open D365 and go to a **Queue Items** view (e.g. *Queues I'm a member of*).
2. **Click anywhere on the page once.** Browsers only allow the alert beep after you interact with the page.
3. The first check only records a starting point and doesn't alert. Alerts start from the next check, about a minute later.
4. Click **⚙** on the panel to adjust the settings if the defaults don't fit your queues.

---

## My setup (example)

This is the queue view I use the monitor with. It's a personal **Queue Items** view called **In Progress**, filtered to *Queues I'm a member of*.

![Edit filters window for the In Progress Queue Items view](images/Filters.png)

| Filter | Operator | Value |
|---|---|---|
| Status | Equals | Active |
| Type | Equals | Case |
| **Object (Cases)** → Status Reason | Equals | In Progress, Reopened, Troubleshooting |
| **Queue (Queues)** → Type | Equals | Private |
| **Queue (Queues)** → **Users** → User | Equals current user | |

How this lines up with the monitor's default settings:

| View filter | Monitor setting |
|---|---|
| Status = Active, Type = Case | Built in. The monitor only counts active queue items that are cases. |
| Queue → Users → Equals current user | **Queues to watch:** *Queues I'm a member of* |
| Case Status Reason = In Progress / Reopened / Troubleshooting | **Group 1 (IP) statuses** |

So the **IP** number on the panel matches the rows in this view. The difference is that a case sitting in two of your queues is counted once. **Active** counts every active case in those queues, whatever its status.

### Recreating the view
1. In D365, go to **Service → Queues** and pick the *Queues I'm a member of* filter.
2. Click **Edit filters** and add the filters from the table above.
3. Save it as a new personal view (e.g. **In Progress**).

---

## Settings (⚙ on the panel)

Click **⚙** in the panel header, or open the Tampermonkey menu and choose **⚙ Queue Monitor settings**. Click **Save** to apply. The panel runs a new check straight away.

| Setting | Default | What it does |
|---|---|---|
| **Queues to watch** | Queues I'm a member of | *Queues I'm a member of*, *All queues I can see*, or *Only the queues I pick* (a searchable checkbox list) |
| **Queue items worked by** | Anyone | *Anyone*, *Me* (Worked By = you), or *Nobody* (unassigned) |
| **Group 1 (blue)** | `IP`: in progress, reopened, troubleshooting | Short label and the Status Reasons counted in the blue number |
| **Group 2 (yellow)** | `WFD`: waiting for detail | Short label and the Status Reasons counted in the yellow number |
| **Reset to defaults** | | Loads the defaults into the form. Click Save to apply them. |

Settings are saved per browser and per D365 org. If you have D365 open in more than one tab, the other tabs pick up your changes on their next check.

> Changing **which queues** are watched starts a new baseline: the next check records the cases and doesn't alert. Alerts continue from the check after that.

### Matching your org's status labels
Status Reason labels differ between organizations. Statuses are **not case-sensitive** and are matched on how the label **starts**, so `troubleshooting` also matches "Troubleshooting Started". Enter one per line, or separate them with commas.

To see your exact labels, open **⚙ Settings** and look at **Statuses in your current scope**. It lists every Status Reason found in the last check, with a count for each.

### Advanced (code settings)
These are at the top of the script and rarely need changing:

| Setting | Default | What it does |
|---|---|---|
| `SECONDS` | `60` | How often the queue grid is refreshed (on queue views) |
| `CHECK_MS` | `60 * 1000` | How often counts and alerts are checked |
| `ALERT_MS` | `10 * 1000` | How long an alert stays on screen |
| `ALERT_LINES` | `6` | Max cases listed in one alert before "+N more" |
| `REFRESH_ENTITIES` | `['queueitem']` | Which list pages get the auto Refresh click |
| `PAGE_SIZE` / `MAX_PAGES` | `5000` / `10` | Paging for large scopes (up to 50,000 queue items) |
| `DEBUG` | `false` | Set to `true` to print a table of every case to the browser console (F12) |

### Limiting it to one D365 environment
By default it runs on every `*.dynamics.com` model-driven app. To limit it, change the `@match` line at the top, for example:

```
// @match https://yourorg.crm.dynamics.com/main.aspx*
```

---

## How the numbers work

All numbers use the same rule: **unique, active cases in the queues you're watching.**

- A case in two of your queues counts **once**.
- Non-case queue items (emails, activities) are **not counted**.
- Resolved/cancelled cases drop out once their queue item is deactivated.

| Number | Meaning |
|---|---|
| **Active** | Unique active cases in the watched queues |
| **IP** (Group 1) | Active cases whose Status Reason matches the Group 1 statuses |
| **WFD** (Group 2) | Active cases whose Status Reason matches the Group 2 statuses |
| **Today** | Active cases that **entered a queue** today (your computer's local date), not cases *created* today |
| **Latest** | Time since the most recent active case **entered a queue** (a case routed or moved in also counts) |

### Alerts
Each check compares case statuses against the previous check:
- **New:** a case that wasn't in the watched queues before.
- **Status change:** a case whose Status Reason changed (including changes you make yourself).

Everything found in one check is combined into a single notification.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| No panel appears | Make sure the script is enabled in Tampermonkey and the URL matches `@match`. Reload the page. |
| No beep | Click the D365 page once after loading. Check that your system volume is on. |
| No pop-up | Check Windows notification settings and Do not disturb (Setup step 3). |
| No alert right after installing or changing queues | Expected. The first check only records a baseline. Alerts start from the next check. |
| Panel shows **ERROR / Session expired** | Your D365 sign-in timed out. Reload the page. |
| IP or WFD shows 0 when it shouldn't | Your Status Reason labels differ. Check **Statuses in your current scope** in ⚙ Settings. |
| "Last refresh: Button not found" | D365 changed its Refresh button label. Counts and alerts still work; only the grid auto-refresh is affected. |
| Panel is squashed or tiny | Drag the grey corner to resize it. The new size is saved. |
| Counts don't match a D365 view | D365 views apply their own filters. Compare the view's filters with your ⚙ Settings (see *My setup*). |

---

## Known limitations

- A case that leaves your queues and comes back is alerted as **new**, not as a status change.
- Resolved or removed cases drop out silently (no alert).
- If the browser was closed, the first check afterwards alerts on everything that changed since the last check, combined into one notification.
- **Pause** only stops the grid auto-refresh. Counts and alerts keep running.
- Each open D365 tab runs its own checks. Alerts aren't duplicated between tabs.
- The script stops while the tab is asleep or closed. It only runs while D365 is open.

---

## Privacy and security

The script runs entirely in your browser. It only **reads** data through the D365 Web API on your own org, using your existing sign-in. It never creates, changes or deletes records. Tampermonkey's local storage only holds panel settings, your queue choices, and the last seen case IDs and statuses. No case titles are stored, and nothing is sent anywhere else.

Alerts show case numbers and titles, which can appear on a shared screen and stay in the Windows notification centre.

If you install from this repo's Raw link, Tampermonkey may auto-update the script. Only install from a source you trust, and review updates before accepting them.
