# Running the paper bot on your computer

Simulated money only. Nothing here connects to a real-money broker or places a real order. It costs nothing: no Netlify, no hosting.

On your computer the bot watches crypto prices second by second and checks every minute.

## What you need
- Your computer on, plugged in, and connected to the internet.
- About 15 minutes the first time.

## Step 1: Install Node (one time)
1. Open https://nodejs.org in your browser.
2. Click the button marked **LTS**.
3. Open the file it downloads and click **Continue** (Mac) or **Next** (Windows) until it says it's installed.

## Step 2: Download the bot (one time)
1. Open https://github.com/abenitez3692/arbic-paper-bot
2. Click the green **Code** button, then **Download ZIP**.
3. In your Downloads folder, double-click the ZIP (Windows: right-click it, **Extract All**, **Extract**).
4. You now have a folder called **arbic-paper-bot-main**. Drag it to your Home folder (Finder, Go, Home). Avoid Documents or Desktop if iCloud syncs them.

## Step 3: Start it
On a Mac:
1. Press **Command + Space**, type **Terminal**, press **Enter**.
2. Type `cd` and a space. Don't press Enter yet.
3. Drag the **arbic-paper-bot-main** folder from Finder into the Terminal window, then press **Enter**.
4. Paste this and press **Enter**:
```
npm install && npm start
```

On Windows:
1. Open the **arbic-paper-bot-main** folder in File Explorer.
2. Click the address bar at the top, type `cmd`, press **Enter**. A black window opens.
3. Paste this and press **Enter**:
```
npm install && npm start
```

When you see **Paper bot running**, it's working. Leave that window open. Lines that say a price fetch failed now and then are normal; the bot retries.

## Step 4: Open your dashboard
1. In your browser, go to http://localhost:8080
2. The first time, it asks you to choose a password (10 or more characters).
3. Only your own computer can open this page.

## Step 5: Keep it awake
- Mac: the bot keeps the Mac awake by itself while it runs. Leave the lid open and the charger in (closing the lid always puts a Mac to sleep).
- Windows: Settings, System, Power, set **Sleep** to **Never** when plugged in.

## Check it from your phone (free, private)
Uses Tailscale's free personal plan: a private link between your own devices. Nothing is opened to the internet.
1. On the Mac: install **Tailscale** from the Mac App Store, open it, sign in (Apple or Google), and allow it.
2. On your iPhone: install **Tailscale** from the App Store, sign in with the same account, and turn it on.
3. Restart the bot. The window shows a line like **Phone access on (Tailscale): http://100.x.y.z:8080**.
4. On your phone, with Tailscale on, open that address in Safari and log in with your dashboard password. Add it to your Home Screen if you like.
The Mac must stay on, awake and online for the phone to see it.

## Updating to a newer version
Stop the bot (Control + C), then paste this in Terminal and press Enter. It keeps your history and your Alpaca keys:
```
cd ~ && curl -L -o bot.zip https://github.com/abenitez3692/arbic-paper-bot/archive/refs/heads/main.zip && unzip -oq bot.zip && rm bot.zip && cd ~/arbic-paper-bot-main && npm install && npm start
```

## Starting it again later
If the computer restarts or you closed the window, repeat Step 3 but paste only:
```
npm start
```
It catches up on what it missed in the last 3 days.

## Stopping it
Click the Terminal or black window and press **Control + C**.

## Optional: Alpaca practice account
1. In the **arbic-paper-bot-main** folder, double-click **alpaca-keys.txt** (the bot creates it the first time it starts).
2. Paste your Alpaca practice Key ID right after `ALPACA_PAPER_KEY_ID=` and your secret right after `ALPACA_PAPER_SECRET_KEY=`, with no spaces.
3. Save the file, then stop and start the bot.
Only practice keys (they start with PK) are accepted, and the bot only talks to Alpaca's practice address.

## Good to know
- Your paper history lives in the **data** folder inside **arbic-paper-bot-main**. Keep that folder if you ever download a newer version.
- 1-minute checks are on by default. Free 1-minute stock prices only go back 7 days, so stock practice tests cover a week.
