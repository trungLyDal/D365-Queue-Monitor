# D365 Queue Monitor

A Tampermonkey userscript for **Dynamics 365 Customer Service** that watches your queues for you. It shows a small floating dashboard and alerts you to new and returning cases, transfers, status changes and SLAs that are about to run out, so you don't have to keep refreshing the queue view. It can also message you in **Microsoft Teams** when you're away from your desk.

It works for **any queue and any D365 org**. It uses your own D365 sign-in, so each person only sees the queues and cases they already have access to. Everything can be adjusted from the panel's **⚙ Settings** screen, with no code editing needed.

<img src="images/ExampleView.png" width="660" alt="Queue Monitor panel: the Alerts tab in dark mode and the Waiting tab in light mode (sample data)">

---

## Features

- **Live counts:** Active cases, In Progress (IP), Waiting for Details (WFD), On Hold (HOLD), high priority, cases that entered your queues today, and time since the latest case.
- **One combined alert per check:** new cases, cases that came back, transfers between watched queues, status changes (e.g. `Waiting for Details → In Progress`) and SLA warnings appear in a single desktop notification with a short beep. High-priority cases are listed first. The notification closes after 10 seconds.
- **Waiting-too-long reminder:** once per workday, lists your cases stuck in Waiting for Details or On Hold, oldest first. You can include everyone's.
- **Work hours:** only get alerts on the days and hours you choose. Anything that arrives outside them is saved and sent as one summary when your next workday starts.
- **Holidays:** pick a Canadian province or territory and its statutory holidays count as days off. You can add your own days off too.
- **Teams messages (optional):** always, or only when you're away from D365. A start-of-day message confirms the monitor is running. You choose which alerts @mention you.
- **At a glance:** the total, a colour bar showing how your cases split, and two tabs: **Alerts** (the last 20) and **Waiting** (cases waiting too long). Each row opens its case.
- **Auto-refresh:** clicks the D365 grid **Refresh** button every 60 seconds while you're on a queue view.
- **Background checks:** keeps checking every minute even when you're on another D365 page.
- **Settings screen (⚙):** choose which queues to watch, whose items to count, which statuses count as IP / WFD / HOLD, your work hours, and Teams messages.
- **Minimize options:** collapse (−) to a compact row of numbers, or hide (×) to a small tab that still shows IP / WFD / HOLD / Active.
- **Light and dark mode:** click the sun or moon button at the bottom of the panel to switch.
- **Remembers settings:** panel size, light or dark mode, collapsed or hidden state and your settings are saved. Settings are kept separately for each D365 org (e.g. production and sandbox).

---

## Take a tour

The pictures in this tour use made-up cases.

<img src="images/Tour.png" width="400" alt="Queue Monitor panel with numbered labels from 1 to 10">

| | What it is |
|---|---|
| **1** | Status: shows whether the monitor is running or has a problem |
| **2** | Settings |
| **3** | Total active cases, with a bar showing how they split |
| **4** | Cases in each status group |
| **5** | High-priority cases, cases that arrived today, and time since the latest case |
| **6** | Switch between recent alerts and cases waiting too long |
| **7** | One alert. Click it to open the case. |
| **8** | Light or dark mode |
| **9** | Pause the grid refresh |
| **10** | Refresh now |

### See what changed
Each alert has a coloured edge: **red** for an SLA that's due soon, **green** for a transfer, **blue** for a new case, **purple** for a case that came back, and **yellow** for a status change.

<img src="images/Alerts.png" width="440" alt="Alerts tab with an SLA warning, a transfer, a new case, a returning case and a status change">

### Spot cases waiting too long
See only your own cases, or everyone's, with the oldest first.

<img src="images/Waiting.png" width="740" alt="Waiting tab showing only your cases, and the same tab showing everyone's">

### Take holidays off
On a statutory holiday, alerts are saved for your next workday.

<img src="images/Holiday.png" width="390" alt="Panel on New Year's Day saying alerts are being saved for the next workday">

### Get messages in Teams
Know what's happening when you're away from your desk. This picture shows what the messages say; they look a little different in Teams.

<img src="images/TeamsMessages.png" width="520" alt="Illustration of a start-of-day message, a new case alert and an SLA alert">

### Change it without code
Settings are grouped, with your current choices beside each heading.

<img src="images/SettingsMenu.png" width="360" alt="Settings screen with five sections: queues, status groups, reminders, work hours and Teams">

### Shrink it
Collapse it to one row, or hide it to a small tab.

<img src="images/Tab.png" width="380" alt="Queue Monitor collapsed to a row of numbers, and hidden to a small tab">

---

## Requirements

| Requirement | Notes |
|---|---|
| Browser | Microsoft Edge or Google Chrome (desktop) |
| Extension | [Tampermonkey](https://www.tampermonkey.net/) |
| D365 | Dynamics 365 Customer Service (cases + queues) on a `*.dynamics.com` URL |
| Access | Normal user access to read queue items and cases. No admin rights or app registration needed. For the default setting, you must be a **member** of at least one queue. |
| SLA warnings | Read access to SLA KPI Instances (optional) |
| Notifications | Desktop notifications allowed for your browser in Windows/macOS |
| Teams messages | The **Workflows** app in Teams (optional) |

---

## Setup

### 1. Install Tampermonkey
Install Tampermonkey from your browser's extension store (Edge Add-ons or Chrome Web Store).

> If Tampermonkey shows a warning that user scripts can't run, open your browser's extension settings, find Tampermonkey, and turn on **Allow User Scripts** (or **Developer mode**, depending on your browser version).

### 2. Install the script
**Option A (easiest):** open `d365-queue-monitor.user.js` in this repo, click **Raw**, and Tampermonkey will offer to install it. Click **Install**.

**Option B:** in Tampermonkey, click **Create a new script**, delete the template, paste the whole contents of `d365-queue-monitor.user.js`, and save (Ctrl+S).

> Only keep **one** version of the script enabled. If you're upgrading, the new version replaces the old one and keeps your settings.

### 3. Allow notifications
- **Windows:** Settings → System → Notifications → make sure your browser is **On** and **Do not disturb** is off.
- **Browser:** if prompted, allow notifications for Tampermonkey.

### 4. Stop the tab from sleeping
Browsers put inactive tabs to sleep, which stops the script.
- **Edge:** Settings → System and performance → Performance → **Always keep these sites active** → add your D365 URL
- **Chrome:** Settings → Performance → **Always keep these sites active** → add `dynamics.com`

### 5. First run
1. Open D365 and go to a **Queue Items** view (e.g. *Queues I'm a member of*).
2. **Click anywhere on the page once.** Browsers only allow the alert beep after you interact with the page.
3. The first check only records a starting point and doesn't alert. Alerts start from the next check, about a minute later, if you're within your work hours.
4. Click **⚙** on the panel to adjust the settings if the defaults don't fit your queues or work hours.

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
| Status = Active, Type = Case | Built in. The monitor only counts active cases with an active queue item. |
| Queue → Users → Equals current user | **Queues to watch:** *Queues I'm a member of* |
| Case Status Reason = In Progress / Reopened / Troubleshooting | **Group 1 (IP) statuses** |

So the **IP** number on the panel matches the rows in this view. The difference is that a case sitting in two of your queues is counted once. **Active** counts every active case in those queues, whatever its status.

### Recreating the view
1. In D365, go to **Service → Queues** and pick the *Queues I'm a member of* filter.
2. Click **Edit filters** and add the filters from the table above.
3. Save it as a new personal view (e.g. **In Progress**).

---

## Settings (⚙ on the panel)

Click **⚙** in the panel header, or open the Tampermonkey menu and choose **⚙ Queue Monitor settings**. Settings are grouped into sections, with your current choice beside most headings. Click a heading to open it. Click **Save** to apply. The panel runs a new check straight away.

| Setting | Default | What it does |
|---|---|---|
| **Queues to watch** | Queues I'm a member of | *Queues I'm a member of*, *All queues I can see*, or *Only the queues I pick* (a searchable checkbox list) |
| **Queue items worked by** | Anyone | *Anyone*, *Me* (Worked By = you), or *Nobody* (unassigned) |
| **Group 1 (blue)** | `IP`: in progress, reopened, troubleshooting | Short label and the Status Reasons counted in the blue number |
| **Group 2 (yellow)** | `WFD`: waiting for detail | Short label and the Status Reasons counted in the yellow number |
| **Group 3 (purple)** | `HOLD`: on hold | Short label and the Status Reasons counted in the purple number |
| **High-priority names** | high, critical, urgent | Priority labels treated as high priority |
| **SLA warning** | 1 hour before it's due | Off, or 15 minutes to 4 hours before an SLA is due |
| **Waiting too long** | After 7 days | Off, or 2 to 30 days in the same Group 2 or Group 3 status |
| **Whose waiting cases** | Only my cases | *Only my cases*, or *My cases and everyone else's* in the watched queues |
| **Work hours** | Mon to Fri, 08:00 to 16:00, this computer's time zone | Days, start and end time, and time zone |
| **Statutory holidays off** | None | Pick a province or territory (or federally regulated workplaces) to treat its statutory holidays as days off |
| **Other days off** | Blank | Extra dates, one per line, as `YYYY-MM-DD` |
| **Only alert me during these hours** | On | Turn off to get alerts at any time, including holidays and days off |
| **Apply to desktop pop-ups too** | On | Turn off to keep pop-ups outside work hours and only hold Teams messages |
| **Teams messages: When to send** | Off | *Off*, *Only when I'm away from D365* (no mouse or keyboard use there for 5 minutes), or *Always* |
| **@mention me** | Blank | Your work email. Puts your @name at the start of a Teams alert so you get pinged. |
| **What pings me** | Every alert | *Every alert*, or *Only what I pick*: high-priority cases, SLA warnings, cases assigned to you, new and returning cases, waiting too long |
| **Reset to defaults** | | Loads the defaults into the form and keeps your Teams link and email. Click Save to apply them. |

Settings are saved per browser and per D365 org. If you have D365 open in more than one tab, the other tabs pick up your changes on their next check.

> Changing **which queues** are watched starts a new baseline: the next check records the cases and doesn't alert. Alerts continue from the check after that.

### Waiting too long
Once per workday, at your first check after work starts, you get a list of cases that have been in the same **Group 2** (WFD) or **Group 3** (HOLD) status for the number of days you choose. It's one desktop notification, plus a section in the start-of-day Teams message if Teams is on. The full list is always in the panel's **Waiting** tab.

- By default you only see **your** cases: ones you own, or ones where you're in *Worked By* on the queue item. To include everyone's, click **Show everyone's** on the list or change it in ⚙ Settings → **Reminders**. The choice also applies to the notification and the Teams message.
- Days are calendar days, so weekends and holidays count.
- The count starts when the monitor first saw the case in that status, or at the case's last edit if that's earlier. For the first while after installing, a case may have been waiting **longer** than shown.
- Changing the status starts the count again. Other edits don't, once the monitor has seen the case.

### Work hours
- For a night shift, set an end time **earlier** than the start. The same start and end time means all day.
- Outside your hours, alerts still appear in the panel's **Alerts** tab.
- On a holiday or day off, alerts are saved the same way and sent when your next workday starts. A night shift belongs to the day it starts.
- The summary at the start of your workday only lists cases that are still in your watched queues.

### Holidays
Under **Statutory holidays off**, pick your province or territory. The next three dates appear below the list so you can check it. The dates are worked out from each holiday's rule, so they don't need updating every year.

<img src="images/Settings.png" width="300" alt="Work hours, statutory holidays and other days off in Settings">

| Choice | Holidays, besides New Year's Day, Good Friday, Canada Day, Labour Day and Christmas Day |
|---|---|
| Alberta | Family Day, Victoria Day, Thanksgiving, Remembrance Day |
| British Columbia | Family Day, Victoria Day, B.C. Day, Truth and Reconciliation, Thanksgiving, Remembrance Day |
| Manitoba | Louis Riel Day, Victoria Day, Orange Shirt Day, Thanksgiving |
| New Brunswick | Family Day, New Brunswick Day, Remembrance Day |
| Newfoundland and Labrador | Remembrance Day |
| Northwest Territories | Victoria Day, National Indigenous Peoples Day, Civic Holiday, Truth and Reconciliation, Thanksgiving, Remembrance Day |
| Nova Scotia | Heritage Day |
| Nunavut | Victoria Day, Nunavut Day, Civic Holiday, Truth and Reconciliation, Thanksgiving, Remembrance Day |
| Ontario | Family Day, Victoria Day, Thanksgiving, Boxing Day |
| Prince Edward Island | Islander Day, Truth and Reconciliation, Remembrance Day |
| Quebec | National Patriots' Day, National Holiday (June 24), Thanksgiving |
| Saskatchewan | Family Day, Victoria Day, Saskatchewan Day, Thanksgiving, Remembrance Day |
| Yukon | Victoria Day, National Indigenous Peoples Day, Discovery Day, Truth and Reconciliation, Thanksgiving, Remembrance Day |
| Federally regulated workplaces | Victoria Day, Truth and Reconciliation, Thanksgiving, Remembrance Day, Boxing Day |

Add these yourself under **Other days off** if they apply to you:
- The replacement day when a holiday lands on a weekend.
- Days your employer gives that aren't statutory, such as the August Civic Holiday in Ontario.
- Remembrance Day in Nova Scotia, which has its own law and isn't on the province's paid holiday list.
- Easter Monday in Quebec, if your employer gives it instead of Good Friday.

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
| `AWAY_MS` | `5 * 60 * 1000` | How long without mouse or keyboard use in D365 counts as away |
| `TEAMS_LINES` | `10` | Max cases listed in one Teams message before "+N more" |
| `RECENT_MAX` | `20` | How many recent alerts are kept in the panel |
| `GONE_MS` | 30 days | How long a case that left is remembered, so its return isn't called new |
| `PAGE_SIZE` / `MAX_PAGES` | `5000` / `10` | Paging for large scopes (up to 50,000 cases in queues) |
| `DEBUG` | `false` | Set to `true` to print a table of every case to the browser console (F12) |

### Limiting it to one D365 environment
By default it runs on every `*.dynamics.com` model-driven app. To limit it, change the `@match` line at the top, for example:

```
// @match https://yourorg.crm.dynamics.com/main.aspx*
```

---

## Teams messages (optional)

These steps send alerts to you only.

1. In Teams, open **Workflows** and choose **Send webhook alerts to a chat**. Don't use the "specific people" or "people in an org" versions, because the script can't sign in to them.
2. Pick any chat, save, and copy the webhook link.
3. Open the workflow in [Power Automate](https://make.powerautomate.com) and click **Edit**.
4. Open **Attachments is null → False → For each → Post card in a chat or channel** and set:
   - **Post as:** Flow bot
   - **Post in:** Chat with Flow bot
   - **Recipient:** your own work account
   - **Adaptive Card:** leave it as it is
5. Save the workflow.
6. In the monitor, open **⚙ → Teams messages**, choose when to send, and paste the link. To get pinged, also enter your work email under **@mention me**.
7. Click **Send a test message**. When it arrives in Teams, click **Save**.

To alert a group instead, pick the group chat in step 2 and skip steps 3 to 5.

By default, messages show the case number, status, priority and queue, with a link to the case. You can choose whether to include case titles, transfers, status changes and the start-of-day message.

### Choosing what pings you
If you set **@mention me**, every alert pings you. The start-of-day message only pings you if something came in while you were off or cases are waiting too long.

To be pinged less, set **What pings me** to *Only what I pick*:

<img src="images/Pings.png" width="300" alt="What pings me options in Settings">

- Everything else is still sent, just without your @name. To silence those messages, **mute the Workflows chat** in Teams. Microsoft says a muted chat only notifies you about @mentions. Send a test message afterwards to check that it still reaches your phone.
- If one message covers several cases, it pings you if any of them match.
- **Cases assigned to me** means you own the case, or you're in *Worked By* on its queue item.
- If the monitor stops working, it always pings you.

> **Treat the webhook link like a password.** Anyone who has it can post to your chat. Never put it in an issue, a screenshot or a commit.

---

## How the numbers work

All numbers use the same rule: **unique, active cases in the queues you're watching.**

- A case in two of your queues counts **once**.
- Non-case queue items (emails, activities) are **not counted**.
- Resolved/cancelled cases are **not counted**, even if they were never removed from the queue.

| Number | Meaning |
|---|---|
| **Active** | Unique active cases in the watched queues |
| **IP** (Group 1) | Active cases whose Status Reason matches the Group 1 statuses |
| **WFD** (Group 2) | Active cases whose Status Reason matches the Group 2 statuses |
| **HOLD** (Group 3) | Active cases whose Status Reason matches the Group 3 statuses |
| **High priority** | Active cases whose Priority matches your high-priority names |
| **Today** | Active cases that **entered a queue** today (your computer's local date), not cases *created* today |
| **Latest** | Time since the most recent active case **entered a queue** (a case routed or moved in also counts) |

### Alerts
Each check compares cases against the previous check:
- **New:** a case that wasn't in the watched queues before.
- **Back in queue:** a case that left the watched queues in the last 30 days and has returned.
- **Moved:** a case that moved into a different watched queue.
- **Status change:** a case whose Status Reason changed (including changes you make yourself).
- **SLA due:** a running SLA timer that is about to reach its deadline. Each deadline is reported once.

Everything found in one check is combined into a single notification. If the queue check fails twice in a row, you get one alert about that too.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| No panel appears | Make sure the script is enabled in Tampermonkey and the URL matches `@match`. Reload the page. |
| No beep | Click the D365 page once after loading. Check that your system volume is on. |
| No pop-up | Check Windows notification settings and Do not disturb (Setup step 3), and your **Work hours** and holidays in ⚙ Settings. |
| No alert right after installing or changing queues | Expected. The first check only records a baseline. Alerts start from the next check. |
| Panel shows **ERROR / Session expired** | Your D365 sign-in timed out. Reload the page. |
| IP, WFD or HOLD shows 0 when it shouldn't | Your Status Reason labels differ. Check **Statuses in your current scope** in ⚙ Settings. |
| "Grid refresh: button not found" | D365 changed its Refresh button label. Counts and alerts still work; only the grid auto-refresh is affected. |
| "Can't tell which cases are yours" | D365 didn't return your user ID. Until it does, everyone's waiting cases are shown. If you chose to be pinged for cases assigned to you, every alert pings you so nothing is missed. |
| "SLA warnings unavailable" | Your account may not be able to read SLA data. Everything else still works. You can turn SLA warnings off in ⚙ Settings. |
| Teams test is accepted but never arrives | Open the workflow's run history. "Call made for a thread which is not a ChatThread" means it's posting to your own "(You)" chat. Use **Chat with Flow bot** instead (see *Teams messages*, step 4). |
| Your name isn't highlighted, or no ping | Use the email you sign in to Teams with. In Teams, check **Settings → Notifications and activity** and make sure @mentions show as a banner. |
| "The workflow refused it" | The workflow's trigger must allow **Anyone**. |
| Panel is squashed or tiny | Drag its **top-left corner** to resize it. The new size is saved. Double-click the corner for the normal size. |
| Counts don't match a D365 view | D365 views apply their own filters. Compare the view's filters with your ⚙ Settings (see *My setup*). |

---

## Known limitations

- A case that left your queues more than 30 days ago, or before you installed v3.5, is alerted as **new** when it comes back.
- Resolved or removed cases drop out silently (no alert).
- If the browser was closed, the first check afterwards alerts on everything that changed since the last check, combined into one notification.
- The **pause** button only stops the grid auto-refresh. Counts and alerts keep running.
- Each open D365 tab runs its own checks. Alerts aren't duplicated between tabs.
- The script stops while the tab is asleep or closed. It only runs while D365 is open and your computer is awake. If the start-of-day Teams message doesn't arrive, check that it's running.
- Teams can fail after the workflow accepts a message. The script can't detect that.
- Holidays cover Canada only. For other countries, add dates under **Other days off**. If a law changes, the list in the script has to be updated.
- Grid auto-refresh looks for an English "Refresh" button, and the default status names are in English. You can change the status names in ⚙ Settings.

---

## Privacy and security

The script runs entirely in your browser. It only **reads** data through the D365 Web API on your own org, using your existing sign-in. It never creates, changes or deletes records.

Tampermonkey's local storage holds your settings (including the Teams webhook link and your work email, if you add them), the last seen case IDs, statuses, queues and how long each has been in its status, the IDs of cases that left your queues in the last 30 days, SLA deadlines already reported, and recent or waiting alerts with case numbers. No case titles are stored. Don't share Tampermonkey backups, because they may include the webhook link.

Nothing is sent anywhere else **unless you turn on Teams messages**. Those go to the workflow link you provide and contain the case number, status, priority, queue, SLA details, days waiting and a case link, plus your work email if you set **@mention me**. Case titles are only included if you turn that on.

The panel and desktop alerts show case numbers and titles, which can appear on a shared screen. Desktop alerts also stay in the Windows notification centre.

If you install from this repo's Raw link, Tampermonkey may auto-update the script. Only install from a source you trust, and review updates before accepting them.

Check your organization's rules before using it with work data.

---

This is an unofficial project. It is not affiliated with or endorsed by Microsoft.
