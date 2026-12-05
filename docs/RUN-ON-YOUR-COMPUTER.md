# Moving the paper bot to your computer

Simulated money only. Nothing here connects to a broker or places a real order.

On Netlify the bot checks prices every 15 minutes. On your computer it watches crypto prices second by second and checks every minute, so quick trades get in and out faster. Claude will walk you through this live; this page is the reference.

## What you need
- Your computer turned on, plugged in, and connected to the internet.
- About 15 minutes.

## Step 1: Install Node (one time)
1. Open https://nodejs.org in your browser.
2. Click the big button that says **LTS** (version 22 or newer).
3. Open the file it downloads and click **Continue / Next** until it says **Installed**.

## Step 2: Get the bot onto your computer (one time)
1. Open https://github.com/abenitez3692/arbic-paper-bot
2. Click the green **Code** button, then **Download ZIP**.
3. Open your Downloads folder and double-click the ZIP. You get a folder called **arbic-paper-bot-main**.
4. Move that folder to your Documents folder.

## Step 3: Start it
On a Mac:
1. Press **Command + Space**, type **Terminal**, press **Enter**.
2. Copy and paste this line, then press **Enter**:
```
cd ~/Documents/arbic-paper-bot-main && npm install && BAR_MINUTES=1 node --experimental-strip-types src/server.ts
```
On Windows:
1. Press the **Windows key**, type **PowerShell**, press **Enter**.
2. Copy and paste this line, then press **Enter**:
```
cd $HOME\Documents\arbic-paper-bot-main; npm install; $env:BAR_MINUTES=1; node --experimental-strip-types src/server.ts
```
3. When you see **Paper bot running**, it's working. Leave that window open.

## Step 4: Open your dashboard
1. In your browser, go to http://localhost:8080
2. The first time, it asks you to choose a password. Pick one with 10 or more characters.
3. Only your own computer can open this page.

## Step 5: Keep it awake
- Mac: System Settings > Battery (or Energy) > turn on **Prevent automatic sleeping when the display is off**.
- Windows: Settings > System > Power > set **Sleep** to **Never** when plugged in.
- If the computer sleeps or restarts, the bot pauses. When you start it again (Step 3, line 2), it catches up on what it missed in the last 3 days.

## 1-minute checks
The start line above includes `BAR_MINUTES=1`, which makes the quick accounts check every minute. Free 1-minute stock prices only go back 7 days, so the stock accounts' practice tests cover a week instead of 30 days. To go back to 5-minute checks, leave that part out of the start line.

## Stopping it
Click the Terminal or PowerShell window and press **Control + C**.

## Netlify vs your computer
Both keep their own paper accounts. Claude will switch the Netlify one off (or keep it as a backup) once your computer version is running, so they don't both use your Netlify credits.
