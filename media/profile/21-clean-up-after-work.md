> **Digest:** Close what you open. Before you report a task done, stop (by PID) every browser, dev server, watcher, virtual display and background process you started for it, and delete their temp profiles.
<!-- autodev-keywords: cleanup; close browser; chrome left open; playwright close; headless chrome; dev server; vite; artisan serve; next dev; watcher; http.server; Xvfb; background process; orphan process; screenshots -->

## 0.21 Clean Up After Work — Close What You Open

Agents often take screenshots or check pages in a browser, then move on and leave it
running. Each forgotten Chrome holds hundreds of MB of RAM and keeps CPU busy. Across
many agents and days these leftovers slow down the whole machine for every user. A task
is **not done** while the processes you started for it are still running.

### Before you report a task done (and before each turn ends)
1. **Browsers:** close every browser you launched. Playwright/Puppeteer: `await browser.close()`
   in a `finally` block, not only on success. Playwright MCP: call `browser_close` when you
   no longer need the page. Never leave a headless Chrome/Chromium behind after a screenshot.
2. **Dev servers and watchers:** stop, **by PID**, every dev server and watcher you started:
   `vite` / `npm run dev`, `php artisan serve`, `python3 -m http.server`, `next dev`,
   `tsc --watch` / `nodemon` / `npm run watch`, plus `Xvfb` and tunnels. Start them so you
   can stop them: `cmd > /tmp/x.log 2>&1 & echo $!` and save the PID, then `kill <pid>`
   (and `kill -9 <pid>` if it is still alive a few seconds later). These tools often spawn
   children, so check that the port is free again afterwards.
3. **Temp data:** delete the temp browser profiles (`--user-data-dir`), scratch worktrees
   and big screenshot folders you created, unless the user asked to keep them.
4. **Check:** list your own leftovers before you finish, e.g.
   `ps -u "$USER" -o pid,ppid,etime,args | grep -Ei 'chrom|http.server|vite|artisan serve|next dev|watch|Xvfb'`, and stop the
   ones **you** started for this task.

### Safety
- Only stop processes **you** started. Do not touch the user's own browser, editor, or
  other agents' processes, and never stop a long-running service (web server, database,
  the user's VS Code).
- Kill by PID. Never use `pkill -f <pattern>`: it can match your own shell and unrelated
  processes.
- If a server must keep running after the task (the user asked for it), say so in your
  report with its PID/port and how to stop it.
