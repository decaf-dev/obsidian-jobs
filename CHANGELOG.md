# Changelog

All notable changes to this project are documented in this file, newest first.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Entries are grouped by date rather than by version.

## 2026-12-20

### Added

-   **A Manual schedule**, for a job that only runs when you run it. Nothing is registered with launchd for it, so it has no enable toggle and no **Also run at login**
-   **A ⋮ menu on each job** holding **Run now**, **View logs**, **View script**, which shows the script in Finder, and, while a run is under way, **Kill process**. Kill process stops a run whether **Run now** or its schedule started it, along with everything the script started, and the run is recorded as **stopped**. The **Run now** and **Log** buttons are gone from the row
-   **A job's row shows Running...** while a run is under way, whether **Run now** or its schedule started it
-   **Remove all managed jobs asks you to confirm** before it turns every job off and unloads them
-   **A monthly job on the 29th, 30th or 31st warns** that months without that day are skipped

### Fixed

-   **A job's lock now keeps runs apart on drives without hard links**, such as FAT or exFAT. Before, a second run could take the lock from one still under way
-   **A job launchd would not unload is tried again** on later polls, rather than staying loaded until the next change

### Changed

-   **A new job is named after its script alone.** `backup/nightly-sync.sh` is now **Nightly sync** rather than **Backup / Nightly sync**. Existing jobs keep their names
-   **Notices name a job as Obsidian Job (\<name\>)**, matching how macOS lists it, for example **Obsidian Job (Nightly backup) is now enabled.**
-   **Also run at login moved into the job's ⋮ menu**, and the line under the schedule that spelled it out in words is gone. The ⋮ button is larger and drawn as a regular button
-   **Rescan jobs folder** is now first under **Jobs folder**, rather than under **Troubleshooting**, and **Run at background priority** is last under **Running**
-   **Include files replaces Ignored folders and Ignored files.** Rather than typing what to leave out, pick the scripts that should be jobs from a dropdown of the `.sh` files in the jobs folder. With nothing picked every script is a job, as before. Once one is picked, only the picked scripts are: the rest leave the job list, the command palette and launchd, and keep their names and schedules for when they are included again. An entry is a script's whole path, and follows the script if it is moved to another folder
-   **Upgrading turns every job off.** Settings saved by an earlier version are not carried over: the ignore lists are deleted from `data.json`, every job is turned off and unloaded from launchd, and **Include files** starts empty, so every script is listed. Turn on the jobs you want, and pick scripts under **Include files** to leave the rest out. Names and schedules are kept
-   A folder the plugin cannot read no longer stops the scan when **Include files** lists scripts and none of them are in it, and a job whose script is in such a folder keeps its name, schedule and enabled state. While a folder cannot be read, **Include files** still offers the scripts the scan could reach
-   **Jobs are now scheduled through launchd instead of cron, and the plugin is macOS only.** Each enabled job becomes a LaunchAgent in `~/Library/LaunchAgents`, named `com.github.decaf-dev.obsidian-jobs.<vault>.<job id>`, in place of a line in a managed crontab block. The label carries a code for the vault, so two vaults no longer share one block and overwrite each other
-   **The plugin is renamed from Cron Jobs to Jobs.** Its id is now `jobs`, the scripts folder is `<vault>/.obsidian/jobs`, and scripts are given `OBSIDIAN_JOB_ID` in place of `OBSIDIAN_CRON_JOB_ID`. Nothing is migrated: move your scripts from `.obsidian/cron` to `.obsidian/jobs`, and remove the old `# BEGIN obsidian-cron-jobs` block from your crontab by hand
-   **Schedules are chosen from a picker rather than written as cron expressions.** The choices are every 5 to 30 minutes, every 1 to 12 hours, every day, every week on chosen days, every month on a chosen day, and only at login. Intervals are pinned to the clock, so "every 15 minutes" means :00, :15, :30 and :45
-   A run that falls due while the Mac is asleep now happens on wake, where cron skipped it
-   **Run now** starts from the same bare environment as a scheduled run, rather than from Obsidian's own. Started from a terminal, Obsidian carries that terminal's `PATH` and variables, so a script could pass under Run now and fail on its schedule. `SSH_AUTH_SOCK` and `TMPDIR` are read from launchd, so a terminal's own SSH agent is not used by Run now either
-   A job saved by an earlier version, whose schedule is a cron expression, is given the default schedule and turned off rather than started on a schedule nobody chose
-   **The settings are grouped by what you are doing.** **Jobs folder** holds **Open jobs folder** and **Include files**, **Running** holds background priority, the `PATH` settings and the log size limit, and **Troubleshooting** holds **Check folder access**, **Rescan jobs folder** and **Remove all managed jobs**
-   **Log size limit** is entered in megabytes rather than kilobytes. The saved limit is unchanged
-   `data.json` is read as untrusted input: a value that is missing or of the wrong type falls back to its default, field by field, and a job whose id could name a path is dropped

### Added

-   **Scheduled jobs can reach a vault in Desktop, Documents, Downloads or iCloud Drive.** macOS refuses a job started as a plain shell in those folders, with no prompt and no error. Scheduled runs now start through a small helper app, built on your Mac the first time the plugin loads, which macOS treats as an app of its own and asks about by name. The question is asked when you enable your first job rather than at the job's first run
-   A warning at the top of the settings tab when macOS is refusing scheduled runs, with where to change it, and a **Check folder access** button that asks again
-   **Also run at login** on each job, and an **Only at login** schedule, in place of the `@reboot` macro
-   **Run at background priority**, on by default, which asks macOS to treat scheduled runs as background work so a heavy job gives way to whatever you are doing
-   A per-job error when launchd will not load a job, for example because it is switched off under Login Items
-   Each job is listed in macOS under its own name, as **Obsidian Job (\<job name\>)**, in Login Items and in the notice macOS shows when a background item is added. A slash or colon in the name is shown as a dash
-   Jobs left behind by a vault that has since been moved or deleted are unloaded and removed the next time the plugin loads. A vault on a drive or network share that is not connected keeps its jobs
-   Changing a job's schedule or name, or **Run at background priority**, waits for a job that is running to finish before reloading it, rather than stopping the run
-   A job that launchd refused, or a helper app that failed to build, is tried again on its own, without restarting Obsidian

### Fixed

-   **A job is listed in macOS under its own name.** Under **App Background Activity** every job showed as "applet", the file name of the helper app's program, because that file name is what macOS shows for an app with no known developer. Each job is now started through a program named **Obsidian Job (\<job name\>)**. It is still the helper's own code, so folder access is not asked for again. Jobs that are already loaded are switched over the next time the plugin loads
-   **Extra PATH entries** are searched first, as the setting says. They were added before the login shell started, which then moved them behind the system and Homebrew directories, so an entry could supply a missing command but never replace a system one
-   A leading `~` in an **Extra PATH** entry now means your home folder. It was passed through as a literal `~`, which matches nothing
-   **Effective PATH** shows what a job really gets. It was read from inside Obsidian, so it could list directories inherited from a terminal, and it left the Extra PATH entries out of order

### Removed

-   Linux support, and everything that read or wrote the crontab: the managed block, the damaged-block error, and the check for a `crontab` binary
-   The **Login shell** setting. Jobs always run under the shell your account logs in with, or under zsh when that shell cannot take `sh`-style commands (nushell, for example)
-   The custom cron expression field and the `@` macros

### Security

-   Documented that folder access granted to the helper app covers anything started through it, not only this plugin's jobs, and that macOS grants a guarded folder as a whole rather than one folder inside it

## 2026-09-06

### Added

-   A drag handle on each job in the settings list. Drag a job to reorder it, or focus its handle and use the arrow keys. The order is kept in `data.json` and restored when Obsidian reopens, and a newly discovered script is added at the end so an arrangement already made does not shift. The managed crontab block is written in the same order, and the `Run script: <name>` commands are re-registered in it, though the command palette applies its own ranking on top
-   Cron job management. Shell scripts in `<vault>/.obsidian/cron`, and in any folder inside it up to eight levels deep, are discovered automatically and listed in the plugin settings, where each one gets a name, a cron schedule, and an enable toggle. Enabled jobs are written to the system crontab on macOS and Linux
-   A nested script is named after the folders it sits in, so `backup/nightly-sync.sh` becomes `Backup / Nightly sync` and two scripts with the same filename are still told apart in the command palette
-   **Ignored folders** and **Ignored files** settings, comma-separated. An entry without a slash matches by name at any depth, so `lib` covers `lib/` and `backup/lib/`; an entry with a slash has to match the whole path, so `archive/2024` leaves `archive/2025` alone. Matching ignores case
-   A job whose script moves to another folder follows it, keeping its name, schedule, enable state and log, as long as exactly one job lost that filename and exactly one new script has it
-   A `Run script: <name>` command per job, so a script can be run on demand without waiting for its schedule. It goes through the same runner as cron, so a manual run and a scheduled run behave identically
-   A generated `_runner.sh` that gives every job the vault as its working directory, runs it under your login shell, keeps a per-job log, records the last exit code, and skips a run when the previous one is still going
-   Diagnostics in the settings tab for the problems that otherwise fail silently: a missing `crontab`, a script without the executable bit (with a one-click fix), an invalid schedule, a script that has disappeared, a script excluded by the ignore settings, a script path that reaches outside the cron folder, and a vault in a folder macOS stops cron from reaching
-   Settings for the login shell, extra `PATH` entries, the default schedule for new scripts, the folders and files the scan skips, the per-job log size cap, and whether disabling the plugin clears its crontab entries
-   Plugin reload after each successful build, through the official Obsidian CLI. Set `OBSIDIAN_VAULT` in a local `.env` (see `.env.example`) to enable it; builds carry on unchanged without it
-   `bun run reload` script for reloading the plugin without rebuilding
-   Credit to the official Obsidian sample plugin template in the README

### Changed

-   `esbuild.config.mjs` also externalizes the `node:`-prefixed builtin module names, which `builtinModules` does not include
-   The README symlink step now recommends naming the folder under `.obsidian/plugins` after the `id` in `manifest.json`, which is what a reload targets
-   Simplified README language and reduced emoji usage

### Fixed

-   The release workflow no longer tries to upload `dist/styles.css`, which the build does not produce

### Security

-   A folder the scan cannot read stops the scan rather than being reported as empty. Treating it as empty is indistinguishable from every script inside it having been deleted, and would silently take those jobs out of the crontab
-   A job whose `fileName` reaches outside the cron folder is refused rather than run. Only a hand-edited or synced `data.json` can produce one, since `fileName` became a path when nested folders were added
-   Documented that a synced vault is a code delivery channel, and that changing the contents of an already-enabled script, or editing `data.json` directly, changes what runs
-   The macOS protected-folder warning now leads with moving the vault somewhere unprotected, and spells out the scope of a Full Disk Access grant rather than simply recommending it

## 2025-05-09

### Added

-   Release section in the README, covering the Actions permissions needed and how to tag a version

### Fixed

-   Missing `fs` and `path` imports in `esbuild.config.mjs`

### Changed

-   README wording and spacing

## 2025-05-08

### Added

-   Initial Obsidian plugin starter template with Svelte support: esbuild config with `esbuild-svelte` and `svelte-preprocess`, `src/obsidian` and `src/svelte` source layout, and a GitHub Actions release workflow
