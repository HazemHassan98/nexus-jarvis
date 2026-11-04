# Start here

**Windows: double-click `Start JARVIS.cmd`.** That's the only step.

The first start takes a few minutes. Later starts take seconds. Your browser then opens JARVIS at http://127.0.0.1:3000/jarvis.html.

## What happens automatically

| Step | What it does |
|---|---|
| Node.js | Installed with `winget` (built into Windows 10/11) if you don't have Node.js 20.12+ |
| Visual C++ runtime | Installed with `winget` if missing. The built-in database needs it. |
| App dependencies | Downloaded once with npm, including a built-in PostgreSQL. **No database to install.** |
| Database | Created on first start in `%LOCALAPPDATA%\NEXUS`. Your data survives updates and re-downloads of this folder. |
| Your model runtime | If Ollama or LM Studio is installed but not running, its local API is started for you. |
| Your model | JARVIS picks one of **your installed models**: one already loaded, else one that supports tool calling, else the most recent. **Nothing is downloaded.** |
| Self-test | JARVIS checks the model with a few short questions. It picks the tool-calling mode that works, and confirms that answers stream and cite your records. Results are under ⚙ Settings → Status. |
| Voice | Hold **Space** (or the 🎙 button) to talk. This uses Windows' built-in offline speech recognition, and replies are spoken with Windows voices. Nothing to install. |

## What Windows may ask you (one time)

- **"Windows protected your PC" / "Open file – security warning"** for a script downloaded from the internet: click **More info → Run anyway**, or **Run**.
- **"Do you want to allow this app to make changes?"** only if Node.js or the Visual C++ runtime has to be installed: click **Yes**.
- **"Allow microphone?"** in the browser the first time you hold Space: click **Allow**.

## If something isn't right

- **No model connected:** start Ollama or LM Studio, and JARVIS connects within a minute without a restart. You can also click ⚙ Settings → **Pick my model automatically**.
- **Settings → Status** shows what was set up and why, and has **Run self-test**.
- More detail: `JARVIS_SETUP_WINDOWS.md` → Troubleshooting.

**To remove NEXUS completely:** delete this folder and `%LOCALAPPDATA%\NEXUS` (your data). Nothing else is installed except Node.js and the Visual C++ runtime, if the launcher added them.

**Other systems (macOS/Linux):** `npm install && npm start` does the same, except the Windows-only parts (winget, Windows speech).
