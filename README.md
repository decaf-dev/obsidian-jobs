# Jobs

Run shell scripts on a schedule on your Mac, managed from inside [Obsidian](https://obsidian.md).

Put scripts in a folder in your vault and the plugin hands each one you enable to `launchd`, the scheduler built into macOS. Jobs keep running while Obsidian is closed.

---

## How it works

Put your shell scripts in the `jobs` folder inside your vault's config folder:

```
<your vault>/.obsidian/jobs/
```

The plugin picks up every `.sh` file it finds there, **including the ones in subfolders**, and lists them under **Settings > Jobs**. A newly discovered script starts out **disabled**, so nothing runs until you choose a schedule and turn it on. Enabling a job loads it into launchd; disabling it unloads it again. To make jobs of only some of the scripts, pick them under [**Include files**](#choosing-which-scripts-are-jobs).

```
<your vault>/.obsidian/jobs/
├── nightly-backup.sh          ->  "Nightly backup"
├── backup/
│   └── nightly-sync.sh        ->  "Nightly sync"
└── lib/
    └── _shared.sh             ->  "Shared"
```

A nested script is named after the script alone, not the folders it sits in, so two scripts called `backup.sh` in different folders start with the same name. The name is only a starting point — rename a job and the plugin leaves your name alone from then on.

Each job has:

-   a **name**, which is yours to change and is only used for display and for the command palette
-   a **schedule**, chosen from a picker
-   an **enable toggle**, which a **Manual** job does not have
-   a **⋮ menu** with **Run now**, **Kill process** while a run is under way, **Also run at login**, **View logs**, and **View script**, which shows the script in Finder

**Kill process** stops a run whether **Run now** or its schedule started it. The script and everything it started are sent `SIGTERM`, then `SIGKILL` five seconds later if they are still running. That includes anything they start while they are being stopped, and anything left running by a process that has already exited. The one exception is a process that deliberately detaches itself into a new session, as a daemon does. The job's lock is only released once all of it has gone, and the run is recorded as **stopped** in the log and on the job's row, even if the script handled `SIGTERM` and exited cleanly. A run is stopped only when the plugin can confirm that the process holding the job's lock is that job's run, so a lock left behind by a run that died never leads to stopping something else.

Every job also gets a **Run script: \<name\>** command in the command palette, so you can run it immediately instead of waiting for its schedule.

### Schedules

| Choice | Runs |
| --- | --- |
| Every 5, 10, 15, 20 or 30 minutes | counted from the hour: "every 15 minutes" means :00, :15, :30 and :45 |
| Every 1, 2, 3, 4, 6, 8 or 12 hours | on the hour, counted from midnight: "every 6 hours" means 00:00, 06:00, 12:00 and 18:00 |
| Every day | at a time you pick |
| Every week | on the days you pick, at a time you pick |
| Every month | on a day of the month, at a time you pick. A month that does not have that day is skipped |
| Only at login | once each time you log in to your Mac, and at no other time |
| Manual | only when you run it, from its menu or the command palette. Nothing is registered with launchd |

Any timed schedule can **also run at login**, switched on from the job's ⋮ menu.

There are no cron expressions. launchd does not have them — it takes a list of exact times — and the picker's choices are the ones that turn into a short, predictable list.

Two things differ from cron, both for the better:

-   **A run missed while the Mac was asleep happens when it wakes.** Several missed runs of the same job are folded into one. A run missed while the Mac was switched off is not made up.
-   **A job never overlaps itself.** If a run comes due while the previous one is still going, it is skipped.

Changing a job's schedule reloads it in launchd. So does renaming a job, because the name is part of how macOS lists it, and switching **Run at background priority** reloads every enabled job. Reloading would stop a run in progress, so a job that is running at the time is left alone until it finishes and reloaded within a minute after. Switching a job to **Manual** works the same way: it is taken off launchd once its run has finished. Turning a job off, or removing it, does stop a run in progress, and the run is recorded as stopped.

### Ordering the list

Jobs are listed in the order you put them in. Drag a job by the handle on the left of its card, or focus the handle and use the arrow keys, and the list stays that way — the order lives in the plugin's `data.json` and comes back the next time you open Obsidian. A newly discovered script is added at the **bottom**, so an arrangement you have already made never shifts underneath you.

The **Run script** commands are re-registered in the same order, though the command palette applies its own recency and fuzzy ranking on top of that.

### Folders

Subfolders are scanned up to eight levels deep. A few things are skipped:

-   `logs/`, `locks/` and `_runner.sh` at the **top level**, which are the plugin's own. The same names further down are yours, so `backup/logs/rotate.sh` is picked up like anything else
-   anything whose name starts with a `.`, at any depth

Symlinked folders are followed, and a link pointing back at a folder above it is recognised rather than walked in circles.

#### Choosing which scripts are jobs

Every script is a job until you say otherwise. **Include files**, under **Jobs folder** in the settings, is a dropdown of the `.sh` files the scan found. Pick one and it goes on a list shown under the setting, and from then on **only the scripts on that list are jobs**: every other script leaves the job list, the command palette and launchd, enabled or not. The **×** beside an entry takes it off again, and taking the last one off goes back to every script being a job.

| Include files | Jobs |
| --- | --- |
| nothing picked | every script in the jobs folder |
| `nightly-backup.sh` | `nightly-backup.sh` only |
| `nightly-backup.sh`, `backup/nightly-sync.sh` | those two, and not `lib/_shared.sh` |

An entry is the script's whole path inside the jobs folder, so picking `backup/nightly-sync.sh` does not include another `nightly-sync.sh` somewhere else.

A script that is left out is only hidden. Its name, schedule and enable toggle are kept, and come back as they were when you include it again — so including a script whose job was enabled puts it straight back on its schedule, and a notice says so. A script added to the folder while others are picked shows up in the dropdown, not in the job list.

If an included script is deleted, its entry stays on the list marked **Not in the jobs folder** until you take it off. If it is moved to another folder, the entry follows it, by the same rule as [the job does](#moving-a-script).

A folder the plugin cannot read stops the scan rather than being treated as empty — an unreadable folder and a folder whose scripts have all been deleted look the same from the outside, and acting on the second reading would silently unschedule your jobs. The error names the folder, and **Include files** still offers the scripts the scan could reach. Once it lists scripts and none of them are in that folder, the scan steps past it instead, and any job whose script is in that folder is kept as it is until the folder can be read again.

Upgrading from a version with **Ignored folders** and **Ignored files** does not carry those lists over. They are deleted from the settings, every job is turned off and unloaded from launchd, and **Include files** starts empty. Names and schedules are kept: turn on the jobs you want, and pick scripts to leave the rest out.

### Moving a script

Moving a script to another folder keeps its job — its name, its schedule, its enable state and its log — as long as the move is unambiguous: exactly one job lost that filename and exactly one new script turned up with it. If two scripts with the same filename move at once, or if you rename a script rather than move it, the old job is removed and the script arrives as a new, disabled job.

### Writing a script

Scripts need the executable bit set. If any are missing it, a banner at the top of the settings tab names them and offers **Grant all**, which sets the bit on every one of them at once. **Dismiss** hides the banner until you reopen the settings tab, or until the set of scripts missing the bit changes.

```bash
#!/bin/sh
echo "Backing up..."
```

Each run gets:

-   the **vault root** as its working directory
-   `OBSIDIAN_VAULT_PATH` and `OBSIDIAN_JOB_ID` in its environment
-   a log at `.obsidian/jobs/logs/<job id>.log`, trimmed once it passes the size limit in settings

### PATH and your shell

Jobs run under your **login shell**, which reads `.zprofile` (or `.bash_profile`) but **not** `.zshrc` — that file is only read by interactive shells. Homebrew's installer writes to `.zprofile`, so `/opt/homebrew/bin` is normally on the path. Tools you set up in `.zshrc` will not be.

If something is missing, either add its directory to **Extra PATH entries** in settings or use an absolute path in your script. Those entries are searched first, so one can also replace a system command with a newer copy, and a leading `~` stands for your home folder.

The settings tab shows the exact `PATH` your jobs will see under **Effective PATH**. **Run now** starts from the same bare environment as a scheduled run, so it finds the same commands.

---

## What it puts on your Mac

Four things, all outside your vault and all removable.

**One file per enabled job with a schedule in `~/Library/LaunchAgents`.** A **Manual** job has none. This is the folder launchd reads at login, which is what brings your jobs back after a restart. Each file is named after the job:

```
com.github.decaf-dev.obsidian-jobs.<vault>.<job id>.plist
```

`<vault>` is a short code derived from the vault's path, so two vaults never touch each other's jobs. Files in that folder that do not start with `com.github.decaf-dev.obsidian-jobs.` are never read, changed or removed.

**A small helper app**, at `~/Library/Application Support/Obsidian Jobs/Obsidian Jobs.app`. Every scheduled run starts through it; the next section explains why. It is built on your own Mac the first time the plugin loads, with tools that ship with macOS, and is shared by all your vaults. It has no window and does nothing when opened by hand.

**A named launcher for each enabled job with a schedule**, in `~/Library/Application Support/Obsidian Jobs/launchers/`. It is a folder called `Obsidian Job (<job name>).app` holding nothing but links to the helper app, one of them to the helper's program under the job's name. It exists so macOS lists each job by name rather than listing them all as "applet", which is what the helper's program is called. It is the helper's own code, so the folder access you give the helper covers every job. Renaming a job renames its launcher, and turning a job off removes it.

**A record of whether scheduled jobs can reach each vault**, in `~/Library/Application Support/Obsidian Jobs/access/`.

To take everything back out, use **Remove all managed jobs** in the settings, which asks you to confirm first, or disable the plugin. Either one unloads this vault's jobs and deletes their files. The helper app is left in place, since other vaults may be using it; delete the `Obsidian Jobs` folder in Application Support to remove it too.

If you move or delete a vault, its jobs are cleaned up the next time the plugin loads in any vault.

### Protected folders: Desktop, Documents, Downloads, iCloud Drive

macOS guards these folders, along with removable and network drives. It decides who is asking by which program launchd started, and a job started as a plain shell is refused **without a prompt and without an error**: the shell is part of macOS, and macOS never offers to grant its own programs access. A vault in one of these folders would simply never run its jobs.

That is why scheduled runs go through the helper app. macOS treats it as an app in its own right, so the first time a job needs a guarded folder you get the usual prompt:

> "Obsidian Jobs" would like to access files in your Desktop folder.

**Allow** it and scheduled jobs work from then on. The plugin asks this as soon as you enable your first job, rather than leaving it for the job's first run in the middle of the night.

**If you choose Don't Allow**, every scheduled run is refused before it starts. The settings tab says so at the top. To change your answer, open **System Settings > Privacy & Security > Files & Folders**, switch the folder on under **Obsidian Jobs**, then use **Check folder access** in the plugin's settings.

Know what you are granting:

-   **It is the whole folder.** macOS grants Desktop, or Documents, as a unit. There is no way to limit it to your vault or to one folder inside it.
-   **It covers anything started through the helper.** The helper runs whatever script it is pointed at, so the permission is not limited to this plugin's jobs. See [Security](#security).

**If you would rather not grant it, keep your vault somewhere macOS does not guard**, such as `~/Vaults` or `~/Notes`. Nothing needs granting there and nothing is ever asked.

**Run now** works either way, because a manual run is started by Obsidian and has Obsidian's own access. So "works when I press Run now, never runs on schedule" is almost always this, and the settings tab will be showing the reason.

The same prompt appears if a script reaches into a guarded folder that the vault itself is not in — a vault in `~/Notes` with a script that copies files to `~/Documents`, for example.

### Login Items

macOS keeps a list of things allowed to run in the background, under **System Settings > General > Login Items & Extensions**, and may notify you when a job is first enabled. Each job is listed under **App Background Activity** by its own name, as **Obsidian Job (\<job name\>)**. If a job's entry is switched off there, launchd refuses to load it. The job says so in its row; switch the entry back on and use **Rescan jobs folder**.

### Quitting versus disabling

Jobs keep running when Obsidian is closed — that is the point of handing them to launchd. Quitting the app leaves them loaded.

Disabling or uninstalling the plugin unloads every job this vault has and deletes its files from `~/Library/LaunchAgents`. Enable it again and the jobs you had turned on are loaded again.

---

## Security

Your scripts run with your full user privileges, exactly as if you had typed them into a terminal. A few things follow from that.

**New scripts never run on their own.** A script the plugin discovers is added **disabled**, and is not handed to launchd until you turn it on yourself.

**A vault that syncs is a code delivery channel.** If you use Obsidian Sync, iCloud, Dropbox or git, then whatever can write to your vault can put a script in `.obsidian/jobs` **or in any folder inside it**. It will not run until you enable it, but two cases deserve care:

-   changing the **contents** of a script that is already enabled changes what runs, with no further confirmation
-   `.obsidian/plugins/jobs/data.json` holds the enabled flags, so editing that file directly can schedule a job. On a vault shared between Macs, enabling a job on one enables it on the others once the file syncs

Treat `.obsidian/jobs` and everything under it as trusted code, the same way you would treat anything else you run on a schedule. A symlinked folder inside it extends that trust to wherever the link points, which may be outside the vault entirely.

**Folder access granted to the helper app is not limited to this plugin.** The helper runs the script it is told to run, and any program running as you can tell it to. Granting it your Desktop folder therefore means that anything already running on your Mac under your account could read that folder by going through it. That is the same exposure as granting the folder to a terminal app, and narrower than the Full Disk Access people often give `cron` — but it is real, and keeping the vault outside the guarded folders avoids it entirely.

**Include files is convenience, not a boundary.** It keeps scripts out of the job list and out of launchd. It is not a sandbox, and it does nothing about a script you run some other way.

---

## Platform support

**macOS only.** Jobs are scheduled through launchd, which does not exist on Windows or Linux. The plugin loads there, and says so.

This is a desktop plugin. It does not run on Obsidian mobile.

Requires Obsidian 1.14.0 or newer.

---

## Development

### Requirements

-   [Bun](https://bun.sh/) — installs dependencies and runs the build scripts
-   Node.js v22 — recommended

Check what you have installed:

```bash
bun --version
node --version
```

### Getting started

1. Install dependencies:

    ```bash
    bun install
    ```

2. Start a watch build. It compiles into `dist/` and rebuilds whenever you save:

    ```bash
    bun run dev
    ```

    For a one-off production build, run `bun run build`.

   Run the test suite with `bun test`. It covers the schedule model, the launchd property lists, the helper app and its launch script, the settings loader, the folder scan and the include list, job reconciliation, per-job diagnostics, and the generated runner script end to end. On macOS a few of the tests build a throwaway copy of the helper app in a temp folder; nothing is loaded into launchd.

3. Link `dist/` into your vault so Obsidian can load the plugin. The folder name must match the `id` in `manifest.json`:

    ```bash
    ln -s ~/Desktop/public-repos/obsidian-jobs/dist ~/Desktop/obsidian-development/.obsidian/plugins/jobs
    ```

4. Open Obsidian, go to **Community plugins**, and enable Jobs

### Reloading after each build

Obsidian does not pick up new plugin files on its own. If you have the official [Obsidian CLI](https://obsidian.md/help/cli) enabled, the build reloads the plugin for you.

1. Turn the CLI on in Obsidian under **Settings → General → Command line interface** (needs the 1.12.7 installer or newer), then follow the prompt to add it to your PATH. Check it with:

    ```bash
    obsidian version
    ```

2. Copy the example env file and fill in the vault you develop against:

    ```bash
    cp .env.example .env
    ```

    ```bash
    OBSIDIAN_VAULT=obsidian-development
    ```

    Run `obsidian vaults` to list the vault names Obsidian knows about.

Every successful build now reloads the plugin in that vault, whether it came from `bun run dev` or `bun run build`. To reload without rebuilding:

```bash
bun run reload
```

The plugin to reload comes from the `id` field in `manifest.json`. If the folder you linked into `.obsidian/plugins` is named something else, set `OBSIDIAN_PLUGIN_ID` in `.env` to match the folder.

Reloading is entirely optional. With no `.env`, or without the CLI installed, the build prints a short note once and carries on. Note that the CLI starts Obsidian if it is not already running.

### Checking on a real Mac

`bun run test` runs the plugin's launchd handling against a stand-in for `launchctl`. What only a real Mac can show is checked by hand before a release, in a development vault with one job enabled on **Every 5 minutes** and one on **Only at login**:

1. **Login.** Log out and back in without opening Obsidian. The login job's log gains a run; the five-minute job keeps running on the clock.
2. **Wake.** Sleep the Mac across a five-minute mark and wake it. The five-minute job runs once on wake, not once per missed slot.
3. **Edit during a run.** Give a job a `sleep 120`, start it from launchd with `launchctl kickstart gui/$(id -u)/<label>`, and change its schedule. Its run finishes; the new schedule is in its file within a minute after.
4. **Disable mid-start.** Disable the plugin while it is still loading. Nothing under this vault's label remains in `launchctl list` or `~/Library/LaunchAgents`.

### Releases

The included [workflow](.github/workflows/release.yml) builds the plugin and attaches the files to a GitHub release whenever you push a tag.

First, give the workflow permission to create releases:

1. Open the repository on GitHub
2. Go to **Settings → Actions → General**
3. Under **Workflow permissions**, select **Read and write permissions**
4. Click **Save**

Then tag a version and push it:

```bash
git tag 0.1.0
git push origin 0.1.0
```

Tags are bare version numbers, with no `v` prefix (see `.npmrc`).

---

## Credits

Built from the [Obsidian Svelte plugin starter](https://github.com/decaf-dev/obsidian-svelte-plugin-starter), an extension of the official [Obsidian sample plugin](https://github.com/obsidianmd/obsidian-sample-plugin).

## License

[MIT](LICENSE)
