# AdGuard Home for BUSY Bar

Shows your [AdGuard Home](https://github.com/AdguardTeam/AdGuardHome) on the BUSY Bar, and lets you pause protection from the Bar.

A shield on the left shows the protection state on every page: green with a tick when on, amber with pause bars while paused, red with a cross when off, and grey when AdGuard Home can't be reached. On the right, the pages rotate:

- **Status**: Protected / time left on a pause / Disabled / DNS stopped (AdGuard Home is up, but its DNS server is not running, so nothing is filtered)
- **DNS queries**: queries in the stats period
- **Blocked**: blocked count and share (filters, safe browsing, parental control, safe search)
- **Threats**: safe browsing hits (malware, phishing) and share
- **Adult**: parental control hits and share
- **Safe search**: searches forced to safe search, and share
- **Top blocked**: the most blocked domain
- **Avg response**: average processing time
- **Upstream**: the upstream DNS server that answered most queries, its share and its average response time
- **Top client**: the busiest client

The count pages use the stats colours of AdGuard Home's dark dashboard theme for their label and share: blocked #F67247, threats #D58500, adult #A870B2, safe search #67B279. The count itself is white.

## Controls

- **Wheel**: previous / next page (stops rotation for 30 s)
- **OK**: next page
- **START**: while protection is on, choose how long to pause it; while it is paused or off, turn it back on
- **BACK**: dismiss a message, otherwise quit

When choosing a pause, the **wheel** goes through 30 sec, 1 min, 10 min, 1 h, 24 h and *Turn off* (until START is pressed again), and **START** or **OK** confirms. **BACK**, or 10 seconds without input, cancels.

## Settings

Set **AdGuard Home URL** (e.g. http://192.168.1.2:3000), **Username** and **Password** in the app's settings. The other settings are refresh interval, seconds per page, whether START may pause protection, the default pause START opens on, and whether the stats stay on screen during a BUSY session.

**During a BUSY session** decides whether the app can cover a BUSY session. *Give way* (the default) lets a running BUSY session take the screen, and the stats come back when it ends. *Stay on screen* draws at the session's own priority, 90, and the app resends its screen every 10 seconds, so the stats stay on screen over it.

**Stats period** (24 hours by default; 7, 30 or 90 days, or AdGuard Home's own period) sends a "recent" parameter with the stats request, which needs AdGuard Home v0.107.72 or newer. The app asks once how much history AdGuard Home keeps, and counts over the shorter of that and the chosen period. The labels show the period actually counted, also for *AdGuard Home's own*. Older servers ignore the parameter, so on those the label of a chosen period can be wrong.

If the login is refused (401/403), the app shows *Login refused* and stops contacting the server. Each failed Basic-auth attempt counts toward AdGuard Home's per-IP login lockout, and requests during the lockout get 401 even with the right password. Fix the settings and start the app again.

The app uses GET /control/status, GET /control/stats, GET /control/stats/config and POST /control/protection, so it needs AdGuard Home v0.107.27 or newer to pause. Credentials go out as HTTP Basic auth, so use a LAN address. Plain HTTP is the safest choice, because the Bar may reject a self-signed HTTPS certificate.

The stats response also includes the top-100 lists, so the app reads only the numbers it needs straight from the response text and never parses the whole answer. The heap is set to 192 KiB to leave room for that text.

## License

MIT. AdGuard Home is a product of AdGuard Software Ltd.; this app is not affiliated with or endorsed by AdGuard.

Building from source: see [DEVELOPMENT.md](https://github.com/0xSoul24/adguardhome-busybar/blob/main/DEVELOPMENT.md).
