# Rook Score! - Digital Score Keeper for Rook

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**Rook Score!** is a modern, feature-packed web application designed to make score-keeping for the card game Rook effortless and enjoyable. Built with HTML, Tailwind CSS, and vanilla JavaScript, it leverages Firebase for cloud synchronization and offers a Progressive Web App (PWA) experience.

## ✨ Features

*   **Effortless Scoring:** Intuitive interface for selecting bidding teams, bid amounts (preset or custom), and entering points.
*   **Voice Score Entry:** Enable Experimental Features to complete the microphone-permission onboarding and show the large bottom-right microphone button, then hold it while speaking and release it to process the voice action. The mic stays available over open panels, confirmation dialogs, and the game-over screen, so you can answer "yes", close a panel, or start a rematch by voice.
*   **Real-time Score Updates:** Team scores and round numbers update instantly.
*   **Live Game Timer:** Times the game automatically, including hands played with the phone locked or the app closed. Any stretch of more than 30 minutes with no one using the app counts as a break and is left out, so saved game lengths reflect actual play.
*   **Detailed Game History:** View a log of all rounds, including bids and running totals.
*   **Undo/Redo Functionality:** Easily correct mistakes in score entry.
*   **Game Management:**
    *   **New Game:** Start fresh with optional custom team names.
    *   **Save & Load Games:** Completed games are automatically saved.
    *   **Game Library:** Browse completed games with search and sort functionality.
    *   **View Game Details:** Review full round-by-round history, duration, and winner for saved games.
    *   **Freezer Games:** Pause an ongoing game to "freeze" it and resume later.
    *   **Resume Paper Games:** Jump into an in-progress paper score sheet by entering current scores and player names. With Experimental Features enabled, take or choose a photo of an `Us | Bid | Dem` sheet to fill the current scores from its bottom completed row.
*   **Play with Friends** — Choose **Play Rook → Play with friends**. Share one phone offline or invite friends to join online with a link, QR code, or six-character table code. Players can share a phone at an online table too. Add bots for any open seats. Each phone with a player at the finish saves the result to its Game Library. Games count toward stats if the same four people play from start to finish. The library labels games with replacements “substitution” and games involving bots “vs bots.”
*   **Play against bots** — Choose **Play Rook → Play against bots** to team up with a bot against two bot opponents. The Game Library saves these games with the “vs bots” badge. They don’t affect stats, team records, or win odds.
*   **Cloud Synchronization (Firebase):**
    *   Sign in with Google to securely back up your game data (active game, saved games, freezer games, settings) to the cloud.
    *   Access your data across multiple devices.
    *   Anonymous sign-in is supported for local play, with an option to upgrade to a Google account and merge data.
*   **Team & Player Management:**
    *   Use default "Us" & "Dem" or set custom team names, with optional player names for each side.
    *   Track both **team** and **individual player** statistics: wins, losses, games played, average bid, bid success percentage, 360s, sets forced, comebacks, streaks, and a rating that accounts for the opposition faced (see Statistics below).
*   **Customization:**
    *   **Always-On Dark Theme:** Optimized visuals for low-light environments.
    *   **Customizable Team Colors:** Personalize the "Us" and "Dem" team colors.
    *   **Editable Bid Presets:** Customize the quick bid buttons to your common bid values.
*   **Advanced Gameplay Features:**
    *   **Dealer Tracking:** Enter a four-player dealing order, auto-set teams by pairing with the dealer across the table, and see a dealer badge during play.
    *   **Misdeal Handling:** Optional setting adds a Misdeal button to move to the next dealer without affecting the score.
    *   **Voice Scoring:** Understands spoken score phrases, infers team, bid, points, made/set status, misdeal, undo, and "fix the last hand" corrections, and asks for confirmation when the phrase is incomplete.
    *   **Voice Answers:** Ask about the game ("What's the score?", "Who deals next?", "How many do we need?") and hear the answer. Replies are read aloud unless Spoken voice replies is turned off.
    *   **Voice Follow-ups:** Remembers the original voice request and the LLM's clarification question or answer so short follow-ups ("Carol", "and theirs?") can complete the same request.
    *   **Optional Improvement Sharing:** With Experimental Features enabled, users can separately opt in to share redacted command text, sanitized structured action targets, limited game context, and outcomes for future model improvement. Rook Score omits raw audio and replaces known names before saving a sample. Other details spoken in a command can remain in its text.
    *   **"Must Win By Making Bid" Rule:** Optional game rule setting.
    *   **Pro Mode:** Shows each team's chance of winning the game, updated as soon as a bid is chosen and after every hand. The odds follow the "Must Win By Making Bid" setting.
    *   **0-Point Handling:** Smart popup to confirm 180 or 360-point bonus for the bidding team if the opposing team scores 0.
    *   **Table-Talk/Cheating Penalty:** Flag a team for table-talk with configurable penalties (deduct bid amount or a fixed point value).
*   **User Experience:**
    *   Responsive design for all screen sizes (desktop, tablet, mobile).
    *   Smooth animations and transitions.
    *   Confetti celebration on game win!
    *   Save indicator for data persistence.
    *   Hamburger menu with swipe gesture support.
*   **Progressive Web App (PWA):**
    *   Installable on your device for an app-like experience.
    *   Offline capabilities (once cached by the service worker).
*   **Bug Reporting:** In-app issue form with optional privacy-conscious diagnostics and backend email delivery.
*   **Version Tracking:** Displays current app version.

## 🚀 What's New in 2.6

*   **Statistics, Rebuilt:** Five tabs (Overview, Players, Teams, Bidding, and Records) with charts, leaderboards you can rank by anything, and a period filter for all time, this year, or the last 90 or 30 days.
*   **Player and Team Profiles:** Tap anyone for a rating that tracks the opposition you face, results game by game, best partners, head-to-head records, bidding by size, and recent games.
*   **Bidding Insights:** How each bid size really performs (make rate and average points), how bidding changes when ahead or behind, who sets the most bids, and who bids boldly or safely.
*   **Records and Highlights:** Biggest comebacks and upsets, closest finishes, streaks, a calendar of when you play, and plain-language highlights. Tap a record to open that game.
*   **Lighter Launch:** Statistics ship as a separate bundle that loads on first open and is cached for offline use, so the script the app parses at launch is about a tenth smaller.

## What Was New in 2.5

*   **Home Screen:** When no game is in progress, Home offers Start New Game, your latest frozen game, the last result, and quick tiles for Games, Stats, Paper Game, and Settings. Open it mid-game from the menu.
*   **First-Run Intro:** New players get a short three-card walkthrough the first time they open the app. Replay it anytime from “How it works” on Home.
*   **Full Paper Game Import:** The experimental photo import now brings in every round on the score sheet, bids included, instead of only the current score.
*   **Quieter Saves:** Rounds, settings, and presets save silently. A warning appears only when something needs attention, like full storage or a blocked microphone.
*   **More Reliable Sync:** Cleared games no longer come back after a cloud restore, and cloud sync works again on the GitHub Pages version of the app.
*   **Voice and Accessibility Polish:** Voice scoring handles themes, presets, and sign-in more reliably. The mic button moves out of the keypad's way, screen readers skip hidden panels, reduced-motion settings are respected, and startup is faster.
*   **Faster Home Launch:** Home's styles and utility foundation are inline, so no stylesheet download delays its first render. Empty saved states open Home immediately, launch animations no longer hide already visible controls, and local play starts independently of cloud and analytics downloads. iPhone Home Screen installations also have dark portrait and landscape launch backgrounds. Home now appears once, already filled in and in your team colors, instead of changing after it is on screen, and the side menu no longer flashes past at launch. An app update waits until the app is in the background instead of reloading the screen you are looking at.

## 📊 Statistics

Open **Statistics** from the menu or the Home screen. Everything is computed on the device from your saved games.

*   **Period filter:** One control in the header scopes every screen to all time, this year, or the last 90 or 30 days. The Overview's game count shows how the period compares with the one before it.
*   **Overview:** Games, hands, and time at the table; plain-language highlights (hot streaks, the best bid size, the biggest comeback); a leaderboard preview; a calendar of when you play; how games end and by how much; and a bids-made summary.
*   **Players and Teams:** Leaderboards you can rank by win rate, rating, wins, games, average margin, bid make rate, sets forced, comebacks, close wins, perfect 360s, misdeals, streak, or last played, in either direction. Each row shows a bar for the ranked figure and the last five results. Small samples are marked **New** and held back from the ranking (3 games for rates, 8 bids for make rates).
*   **Profiles:** Tap a row for the win rate and form, rating with its rank among peers, a results chart (margin of each game), a rating-over-time chart, bidding by bid size, partners (players) or members (teams), head-to-head records, highlights, and recent games. Partners and opponents are tappable.
*   **Bidding:** Make rate and average points per hand by bid size, make rate when behind or ahead, the most-called bids, a map of who bids boldly or safely, and who sets the most bids. Bids are recorded for the side, not the person, so a player's bidding figures cover every hand their side bid.
*   **Records:** A hall of fame (highest score, biggest blowout, comeback and upset, the game-changing hand, closest finish, longest game, lead swaps, biggest single-hand swing, highest bid made, longest streaks) and lists of standout games (closest, blowouts, comebacks, upsets, lead swaps, longest) with a small chart of how each lead moved. Tap a record to open that game. Upset and game-changing-hand odds replay each game through the same win-probability model Pro Mode uses, from the score alone.
*   **Rating:** An Elo-style number that starts everyone at 1,000. A side's strength is the average of its players, both partners move together, and beating stronger opponents is worth more. It is a ranking aid, not a prediction.
*   **Charts:** Press or drag across any chart to read values, or focus it and use the arrow keys. Every chart has a data table for screen readers.

The statistics code is a separate bundle (`js/stats.bundle.js` and `css/stats.css`) that loads the first time the sheet opens and is precached by the service worker.

## 🛠️ Tech Stack

*   **Frontend:**
    *   HTML5
    *   CSS3 (Tailwind CSS for utility-first styling, custom CSS for theming and animations)
    *   Vanilla JavaScript (ES6+ Modules)
*   **Backend & Services:**
    *   Firebase
        *   Firebase Authentication (Google Sign-In, Anonymous Sign-In)
        *   Firestore (Cloud database for game data synchronization)
    *   Resend
        *   Backend delivery for in-app bug reports
*   **Libraries:**
    *   Canvas Confetti (for win celebrations)
*   **PWA Features:**
    *   Manifest File (`manifest.json`)
    *   Service Worker (`service-worker.js`) for caching and offline capabilities.

## ▶️ Getting Started

### Accessing the App
Simply open the `index.html` file in your web browser, or deploy it to a web server.
For the best experience, access the live deployed version.

### Online friends tables

A table with a friend on another phone is kept by the Vercel function at `/api/friend-room` (`api/friend-room.js`, `lib/friend-rooms.js`), which holds the deck and every hand in the Firestore collection `friendRooms` of the project named by `FIREBASE_PROJECT_ID`. The function needs server credentials: set `FRIEND_ROOM_CREDENTIALS` to the JSON key of a Google service account with the "Cloud Datastore User" role (see `.env.example`), or supply Application Default Credentials. Without them the function answers `503 NOT_CONFIGURED`, the page says online tables are not switched on, and tables on one phone keep working. `firestore.rules` grants clients nothing on `friendRooms`, so only the function can read or write it; keep it that way. A table is dropped after seven days without a move, and one the host closes is kept (closed to play) until then if it holds a finished game, so a phone that missed the ending can still collect it; add a Firestore TTL policy on `friendRooms.expiresAt` so expired documents are removed. The GitHub Pages copy of the site calls the Vercel deployment for online tables.

### Installation (as a PWA)
Most modern browsers (Chrome, Edge, Safari on iOS) will allow you to "install" the web app to your home screen or desktop:

1.  Open the app in your browser.
2.  Look for an "Install" icon in the address bar or an "Add to Home Screen" option in the browser menu.
3.  Follow the prompts.

This will provide an app-like experience with an icon and potentially offline access.

## 📖 How to Play / Usage

1.  **Start a Game:**
    *   The app loads into an active game state.
    *   To start fresh, open the **menu** (hamburger icon ☰) and select "**New Game**". Confirm if you want to discard any unsaved progress.
    *   If you're continuing from paper scores, use **Menu -> Resume Paper Game** to enter current scores, player names, and dealer order before scoring digitally.
2.  **Team Names (Optional):**
    *   By default, teams are "Us" and "Dem".
    *   To set custom names, you'll be prompted when saving a game for the first time or when freezing a game. You can also proactively set them if you start a "New Game" and then try to save/freeze it immediately.
    *   Alternatively, if you want to set names *before* any rounds are played, start a "New Game", then go to the menu -> "Freeze Game". This will trigger the team name selection. After setting names, you can choose to cancel the freeze if you just wanted to set names.
    *   When dealer order is entered, the app can auto-create teams by pairing players across the table.
3.  **Select Bidding Team:**
    *   Tap on the team card ("Us" or "Dem") that won the bid for the current round. The selected team's card will appear "sunken".
4.  **Enter Bid Amount:**
    *   A panel will appear below the team cards.
    *   Use the **preset bid buttons** (e.g., 120, 125, etc.) or tap "**Other**" and use the in-app number pad for a custom bid amount.
    *   Custom bids must be positive, multiples of 5, and not exceed 360.
5.  **Enter Points Scored:**
    *   Once a valid bid is selected/entered, options to input points will appear.
    *   First, select **whose points you are entering**: the bidding team or the non-bidding team.
    *   Tap the points field to slide the in-app number pad up from the bottom; the app does not open the device keyboard for scoring. Points must be multiples of 5, between 0-180, or exactly 360.
    *   The Us and Dem score cards show the projected totals as the number is entered.
    *   **0-Point Special Handling:** If you enter '0' for a team, a modal will pop up asking if the bidding team should receive a 180 or 360 point bonus (standard Rook rules for "shooting the moon" or taking all points). You can also choose to keep it as 0.
    *   Click "**Submit**".
    *   Alternatively, press and hold the bottom-right microphone while saying a short command like "Dem bid 125 and made 145", "Us bid 130 and got set", "Misdeal, next dealer", "Undo that last hand", "Show Alice's stats", or "Show Alice and Bob's team stats", then release it to process the command. Named statistics commands open the matching saved player or team details. If a set bid omits the other team's points, the app asks before recording the default set score.
6.  **Scoring Logic:**
    *   If the bidding team makes their bid, they get the points they took. The other team gets (180 - points bidding team took).
    *   If the bidding team *fails* to make their bid, they are set back by the amount of their bid (negative points), and the other team scores the points they took.
    *   The total points in a standard hand (excluding the Rook card value if counted separately) are 180. A 360 input implies all points were taken by one team.
7.  **Table-Talk Penalty:**
    *   If a team engages in table-talk/cheating during a hand they bid, click the "📣" (megaphone/shout) icon next to the Undo/Redo buttons while their score input card is active.
    *   Confirm the penalty. Penalties can deduct either the bid amount or a fixed point value (configurable in Settings).
8.  **Game Continues:**
    *   Scores update, the round number increments, and the round details are added to the History card.
    *   The input panel resets for the next round.
9.  **Game Over:**
    *   The game ends when a team reaches 500 points (or more, depending on the "Must win by making bid" setting).
    *   A "Game Over!" overlay appears with the winner and an option to "Save Game" or start a "New Game".
    *   If "Save Game" is clicked, you might be prompted for team names if not already set. The game is then saved to the "Game Library".

### Menu Options
Accessible via the hamburger icon (☰) in the top-left:

*   **View Games:** Opens the "Game Library" modal to browse completed and freezer games.
*   **Resume Paper Game:** Enter existing scores, players, and dealer order to pick up a game from paper tracking.
*   **New Game:** Starts a new game, discarding current progress (with confirmation).
*   **Freeze Game:** Saves the current game state to "Freezer Games" and starts a new game. Useful for pausing a game to resume later.
*   **Settings:** Opens the settings modal (see "Settings & Customization" below).
*   **About:** Shows information about the app, features, and a bug report option.
*   **Statistics:** Opens the Statistics sheet (see "Statistics" below).
*   **Play Rook:** Opens the card table (`play.html`), for a game against the computer or with friends. Its "Score keeper" link comes back here.
*   **Play with friends:** On the card table's opening screen (`play.html`), next to solo play. Start a table, join one with a code, or go back to a table you were at.
*   **Sign in/out with Google:** Manages Firebase cloud synchronization.

### Key Modals

*   **Game Library (`View Games`):**
    *   Tabs for "Completed Games" and "Freezer Games".
    *   Search and sort functionality.
    *   View details of completed games or load/delete freezer games.
*   **Resume Paper Game:** A guided modal to enter current scores and player names so you can keep playing digitally. Its experimental photo reader uses the app's configured OpenRouter model to read the bottom completed `Us | Bid | Dem` row; the user reviews the filled scores before starting.
*   **View Saved Game Details:** A read-only detailed view of a completed game's rounds and stats.
*   **Team Selection:** Prompts for "Us" and "Dem" team names, allowing selection from previously used names or adding new ones. Dealer entry can auto-create the two teams.
*   **Settings:** Configure game rules, Pro Mode, Experimental Features, table-talk penalties, misdeal handling, theme colors, and bid presets.
*   **Theme Customization:** Pick custom primary (Us) and accent (Dem) colors.
*   **Confirmation:** A generic modal to confirm actions like starting a new game, deleting items, etc.
*   **Zero Points Helper:** Assists in correctly scoring when one team gets 0 points.
*   **About:** App information, changelog, and bug report link.
*   **Statistics:** Five tabs of charts and rankings, plus a profile for every player and team (see "Statistics" below).

## ⚙️ Settings & Customization

Access these via **Menu -> Settings**:

*   **Game Rules:**
    *   **Must win by making bid:** If enabled, the bidding team must achieve their bid value to win the game, even if their total score is over 500 but they failed their last bid.
    *   **Misdeal Handling:** Show a Misdeal button to skip to the next dealer without changing scores.
*   **Appearance & Features:**
    *   **Pro Mode:** Turn the win probability on or off. With a bid chosen, it also shows the odds if the bid is made and if it goes set.
    *   **Experimental Features:** Show preview controls such as the microphone-powered voice actions. This is off by default.
    *   **Spoken voice replies:** When Experimental Features is on, choose whether voice answers and results are read aloud. This is on by default and stored only on this device.
    *   **Help improve voice actions:** When Experimental Features is on, separately opt in or out of sharing redacted command text, sanitized structured action targets, limited game context, and action outcomes. This control is hidden when Experimental Features is off.
    *   **Customize Theme Colors:** Opens a modal to pick custom colors for "Us" and "Dem" teams using color pickers. Includes options to randomize or reset to defaults.
    *   **Edit Bid Presets:** Opens a modal to customize the values for the quick bid buttons. Values must be multiples of 5.
    *   **Table-Talk Penalties:** Choose whether penalties subtract the bid amount or a custom point value (multiples of 5).
*   **Game Data:**
    *   **Export / Import Game Data:** Save a backup file of all app data, or restore one (importing replaces this device's app data).
    *   **Delete All Game Data:** Erases every completed, frozen, and in-progress game, saved teams, and learned statistics from this device and cloud sync. Settings, team colors, and bid presets are kept. The dialog lists exactly what will be erased, offers a backup first, and stays disabled until you type `DELETE`. Unless you opt out, a recovery copy stays on this device for 30 days under **Recently Deleted**, where you can restore it (games played since are kept) or erase it.

## 🔥 Firebase Cloud Sync

*   **Sign In:** Use the "Sign in with Google" option in the menu.
*   **Benefits:**
    *   Your active game state, saved games, freezer games, team names, and appearance settings (theme colors, pro mode, bid presets) are automatically backed up to Firebase.
    *   Access your data seamlessly across different devices by signing in with the same Google account.
*   **Anonymous Users:** If you don't sign in, the app will use anonymous Firebase authentication. Your data is still saved locally. If you later sign in with Google, your local data will be merged with any existing cloud data.
*   **Shared Devices:** Games belong to the account that last held them. Signing out asks whether to remove them from the device (only after checking that the account holds them all) or keep them there. Kept games are not uploaded while signed out, and return to the same account when it signs in again. If a different Google account signs in, it is asked whether to keep those games separate, add them to its own, or cancel; nothing is uploaded until it answers.
*   **Data Merging:** When signing in or switching accounts, the app attempts to intelligently merge local and cloud data, prioritizing local data for the active game to prevent overwriting unsaved changes and merging arrays of games.
*   **Deletes Stay Deleted:** The cloud document records the time of the latest Delete All Game Data (`gameDataResetAt`). A device or cloud copy that missed the delete drops its game data from before it on the next merge, and the Firestore rules refuse writes that name an older delete, so another device cannot upload the deleted games again. A device signing in to an account for the first time keeps its own games.

## 📱 Progressive Web App (PWA)

Rook Score! is a PWA, offering:
*   **Installability:** Add it to your home screen on mobile or desktop for quick access.
*   **Offline Access:** Once the app and its assets are cached by the service worker, you can use it even without an internet connection (Firebase sync will resume when connectivity is restored).
*   **App-like Experience:** Runs in its own window, providing a more focused experience.

## 🔧 Development

### Prerequisites
A modern web browser and Node.js 20 or newer for building and testing changes.

Run `npm ci`, `npm run build`, and `npm test` before publishing. The build minifies the core and optional voice bundles while preserving the global handlers used by HTML and Firebase, then stamps `service-worker.js` with a cache name derived from the contents of every runtime asset (`npm run build:sw`), so any change to the shipped files automatically installs a fresh offline cache; there is no manual cache-name bump. Edit `js/modules/` and `css/app.css`, then commit the generated `js/app.bundle.js`, `js/voice-score.bundle.js`, `css/app.min.css`, inline startup styles in `index.html`, `icons/startup-*.png`, `service-worker.js`, and any updated Tailwind CSS with the source changes. App CSS minification removes only formatting and comments; the inline startup styles combine built Tailwind CSS with Home styles extracted from that same output, so colors, layout, and browser fallbacks keep one source. The iPhone launch images are generated from the manifest background by `npm run build:ios`; their relative links select a portrait or landscape image using the screen size and pixel scale. These images stay outside the service-worker precache.

The files that make up the deployed site are listed once in `scripts/static-site-files.cjs`. `scripts/stage-static-site.mjs` copies exactly those files into an output directory: Vercel runs it as the build command and serves only `public/`, and the GitHub Pages workflow runs it to build the Pages artifact. Everything else in the repository (tests, source modules, training data, Firestore rules, scripts) is never published.

Play vs. Bots is one self-contained page, `play.html`, built by `npm run build:play` from the sources in `play/` (rules in `engine.js`, the computer players in `ai.js`, the table in `ui.js` and `style.css`); commit it with the source changes like the other generated files. The game ends by the score keeper's own rule (500 points, won on a made bid or by setting the other team, honoring "Must win by making bid") and uses the team colors from Settings. It never writes saved games itself: a finished game is left under the device-only key `localOnly:botGameOutbox`, and the score keeper files it into `savedGames` the next time it opens, marked `mode: "bots"`, so it syncs, backs up, and deletes like any other game. Everything that learns from past games reads them through `getRatedGames()`, which leaves bot games out.

Playing with friends is the same page. One referee, `play/table.js`, runs every table: on the phone itself when all the seats are on it (`localOnly:friendsTable`), or inside `/api/friend-room` when any seat is on another phone. Each device is sent only what its own seats may see, and `play/shadow.js` turns that into the picture `ui.js` draws; `play/link.js` is the line between them (long-polling, retries, re-sync), `play/friends.js` the setup, join and seats screens, `play/qr.js` the invite code. A finished game is left under `localOnly:friendGameOutbox` by every device seated when it ended (a phone that was out of reach then collects it the next time the page opens, from the table or from what a closed table still owes it), as one identical record with the table's own id (`friends-<table>-<game number>`), so an account signed in on several of those phones keeps a single game. The record carries `source: "friends"`, with `mode: "bots"` if any bot sat down during play or `mode: "substitutions"` if a human seat changed hands. A player reclaiming the same seat with the same name and device keeps the game eligible. Each rematch starts with a fresh roster.

The tests exercise both source modules and production bundles, including timer lifecycle, layout scheduling, lazy voice integration, download-size budgets, the service-worker cache stamp, and the Pages offline asset list. Pages rebuilds and verifies the committed assets before deployment.

### Running Locally
1.  Clone or download this repository.
2.  Simply open the `index.html` file in your web browser for local-only scoring.
3.  To test Firebase cloud sync locally, run the app through Vercel with the Firebase environment variables below.

### Vercel Environment Variables
Firebase cloud sync and AI voice scoring are configured through Vercel serverless endpoints instead of hardcoded source values. Add these variables in Vercel for Production, Preview, and Development as needed:

```text
FIREBASE_API_KEY
FIREBASE_AUTH_DOMAIN
FIREBASE_PROJECT_ID
FIREBASE_STORAGE_BUCKET
FIREBASE_MESSAGING_SENDER_ID
FIREBASE_APP_ID
OPENROUTER_API_KEY
OPENROUTER_MODEL
OPENROUTER_FALLBACK_MODELS
OPENROUTER_REASONING_EFFORT
OPENROUTER_SITE_URL
OPENROUTER_APP_TITLE
RESEND_API_KEY
BUG_REPORT_TO_EMAIL
BUG_REPORT_FROM_EMAIL
BUG_REPORT_ALLOWED_ORIGINS
```

The in-app bug report endpoint sends through Resend. `BUG_REPORT_TO_EMAIL` defaults to `heinonenmh@gmail.com`, and `BUG_REPORT_FROM_EMAIL` defaults to `Rook Score <onboarding@resend.dev>`. The Resend onboarding sender is suitable while testing with the email address associated with the Resend account. For general production delivery, verify a sending domain in Resend and set `BUG_REPORT_FROM_EMAIL` to an address on that domain.

Voice recordings are captured as compact mono speech audio, converted to 16 kHz mono WAV in the browser, and uploaded as binary data to an OpenRouter chat model (no separate transcription step). WAV is used because every model host reads it, while only a few read the compressed formats browsers record; if a browser cannot convert the recording, the original is uploaded and only the models whose hosts read it are tried.

Both AI endpoints send `provider.zdr: true`, so OpenRouter only routes to Zero Data Retention providers and a recording or photo is never stored by the model host. Gemini models do not qualify: Google retains prompts for abuse monitoring. The hosts of the qualifying models get overloaded without warning, so each endpoint has a list of models on separate hosts. The first is tried first, OpenRouter moves to the next when one fails, and a retry after a stalled call starts with the next model:

*   Voice: `xiaomi/mimo-v2.6-pro`, then `mistralai/voxtral-small-24b-2507`, then `xiaomi/mimo-v2.6-flash`.
*   Paper-game photo: `xiaomi/mimo-v2.6-pro`, then `xiaomi/mimo-v2.6-flash`.

`OPENROUTER_MODEL` is optional and replaces the first model of both lists; `OPENROUTER_FALLBACK_MODELS` is an optional comma-separated list that replaces the rest. Leave both unset to use the lists above. A model set there must have a ZDR endpoint, accept audio input (for voice) and image input (for photos), and support JSON output. `OPENROUTER_REASONING_EFFORT` is optional and applies to voice only; it defaults to `minimal` (`none`, `low`, `medium`, and `high` are also accepted). The photo reader always runs with thinking off. `OPENROUTER_SITE_URL` and `OPENROUTER_APP_TITLE` are optional OpenRouter attribution headers.

To keep voice responsive, the app gathers the game context while the mic is held and pings the endpoint (a bodiless `GET`) so the function is warm before the recording uploads. Each provider call is abandoned after 5 seconds, the whole plan (including one retry) must finish within 12 seconds, and the phone gives up after 16 seconds. `vercel.json` caps the function at 20 seconds.

Enabling Experimental Features opens a one-time, device-local onboarding dialog. It says that the recording, player and team names, the current score, and the scores and dates of saved games go to an outside AI service; the same note stays under the setting. Continuing requests microphone permission and immediately stops the permission-check stream without recording. Optional model-improvement consent is stored separately from the Experimental Features setting and defaults to off. Its Settings control is visible only while Experimental Features is enabled, and submissions require both settings to be on.

When improvement sharing is enabled, the existing planner response supplies a text transcription without a second model call. Before one Firestore document is created, Rook Score replaces known player/team names and common email/phone patterns. Schema version 2 stores the redacted command, the planner's sanitized structured target (`status`, confirmation requirement, and full whitelisted action arguments), the final execution outcome, and a pre-execution snapshot of limited game state. That context uses placeholders such as `Player 1`, keeps only the scoring/dealer/statistics identifiers needed to resolve the command, and omits real names and unrelated game-library details. Raw audio, Base64 audio, account profile fields, and unsanitized action or game payloads are never stored.

The voice LLM uses a fixed, server-validated catalog of 29 safe app actions, defined once in `js/modules/09-voice-tools.js`. The Vercel planner builds its schema and prompt from that file, and the browser uses it to whitelist, execute, and sanitize the same actions. To add a tool, add it to the registry, describe it in `VOICE_TOOL_DESCRIPTIONS` in `api/voice-score-command.js`, and give it a handler in `VOICE_SCORE_ACTION_HANDLERS`; tests fail if the three disagree.

- Scoring and game state: score a hand, correct the last hand, edit an older round, undo, redo, record a misdeal, start/reset, freeze, save, or rematch a game.
- Setup and gameplay: set teams or dealer order, start from paper scores, choose the dealer pair or bid, change rules, and apply a table-talk penalty.
- Navigation and account: open or close app panels, toggle the menu, sign in or out, confirm or cancel a visible prompt, and view/search/sort/delete/resume games.
- Personalization and statistics: set theme colors, randomize/reset/apply the theme, edit bid presets, and change statistics view, metric, sort, or selected entity.
- Data: download a backup of all app data.
- `noop` safely records that no action should be taken.

The planner can also return an `answer` status for questions about the current game. Answers never run actions. The planner can return up to five ordered actions for one compound request. It cannot execute arbitrary JavaScript, access unrelated device data, grant microphone permission, or submit the bug-report form; those remain explicit user actions.

For local Vercel development, copy `.env.example` to `.env.local`, fill in the values from your Firebase web app config, and run:

```bash
npx vercel dev
```

Opening `index.html` directly still works for local scoring. LLM voice actions, Google sign-in, and Firestore sync require the Vercel `/api` endpoints.

### Google Analytics
Google Analytics is loaded from `js/analytics.js` on the GitHub Pages host for `https://marvj69.github.io/rook_score/` using the GA4 web stream Measurement ID `G-MCY1GMM4L5`.

### Firestore Rules

The checked-in `firestore.rules` keeps existing `rookData/{userId}` documents owner-only, refuses writes to them that predate the document's latest game data delete, and permits authenticated users to create strictly validated samples under `voiceImprovement/{userId}/samples/{sampleId}`. Whoever shared improvement samples can read and delete them (Settings → Delete shared voice feedback); updates are denied. Samples shared before signing in belong to the anonymous account of that time and cannot be reached from the Google account. Deploy the rules with:

```bash
npx firebase-tools deploy --only firestore:rules --project YOUR_FIREBASE_PROJECT_ID
```

### GitHub Pages
The GitHub Pages build stays fully static. When the app runs from `https://marvj69.github.io/rook_score/`, it uses `https://rook-score.vercel.app` for Firebase config, LLM voice actions, experimental paper-game photo reading, and in-app bug-report delivery. Those endpoints use separate CORS allowlists. If you move the Pages site to a different account or custom domain, add that origin to the Vercel endpoint allowlists or set `FIREBASE_CONFIG_ALLOWED_ORIGINS`, `VOICE_SCORE_ALLOWED_ORIGINS`, `PAPER_GAME_PHOTO_ALLOWED_ORIGINS`, and `BUG_REPORT_ALLOWED_ORIGINS` in Vercel.

Because every GitHub project page for one account shares the `https://marvj69.github.io` origin (and therefore its `localStorage`), Rook Score only ever syncs, exports, or imports its own storage keys. The list lives in `ROOK_APP_STORAGE_KEYS` in `js/modules/03-storage-icons-presets.js` (mirrored in `js/firebase-init.js`); a test fails if a key used by the app is missing from it.

### Endpoint protection
The voice, photo, and bug-report endpoints only accept `POST` requests that carry a browser `Origin` from an allowed site (the allowlists above, a Vercel preview deployment calling its own `/api`, or `localhost` outside production), and each applies a per-client rate limit inside the function (60 voice plans and 20 photo scans per 10 minutes, 5 bug reports per 15 minutes). A script can forge the `Origin` header, so it is not what bounds the cost: `lib/shared-limits.js` also counts usage in Firestore across every server instance, with a daily ceiling per address and for everyone.

| Endpoint | Per address | Everyone, per day (UTC) | Override |
| --- | --- | --- | --- |
| Voice | 60 per 10 minutes, 300 per day | 1,000 | `VOICE_SCORE_DAILY_LIMIT` |
| Photo | 20 per 10 minutes, 60 per day | 200 | `PAPER_GAME_PHOTO_DAILY_LIMIT` |
| Bug report | 5 per 15 minutes, 10 per day | 40 | `BUG_REPORT_DAILY_LIMIT` |
| New online table | 20 per 10 minutes, 60 per day | 300 | `FRIEND_ROOM_DAILY_LIMIT` |

The counts live in `apiUsage/{endpoint}`, which only the server can reach, and hold addresses as keyed hashes for the current day only. They use the same service account as the online tables (`FRIEND_ROOM_CREDENTIALS`); without it, only the per-instance limits apply. If Firestore cannot be reached, each instance serves 20 requests per window and then refuses. Set a spending limit on the OpenRouter key as well, as the last line of defense.

Provider calls are abandoned after a fixed timeout so a hung model can never pin a function until the platform kills it. Vercel also sends `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, and a `frame-ancestors` Content Security Policy for every response (see `vercel.json`).

### Firebase Setup (If forking or self-hosting with cloud sync)
If you want to use your own Firebase backend:
1.  Go to the [Firebase Console](https://console.firebase.google.com/).
2.  Create a new Firebase project.
3.  Add a Web app to your project.
4.  Copy the Firebase configuration values into the matching Vercel environment variables listed above.
5.  **Enable Firebase Services:**
    *   **Authentication:** Enable "Google" and "Anonymous" sign-in methods in the Firebase Authentication section.
    *   **Firestore:** Create a Firestore database in "Production mode".
        *   **Security Rules:** Deploy the checked-in `firestore.rules`, which covers both owner-only cloud sync and voice-improvement samples that only their owner can read or delete. You can use the Firebase CLI command in the Firestore Rules section above or paste the file into the Firebase Console Rules tab.
    *   **API key restriction:** Firebase web app API keys are visible to browsers at runtime. In Google Cloud Console, restrict the key to the required Firebase APIs and your approved HTTP referrers, then rotate any key that was previously committed or deployed publicly. For the two production sites, allow `https://rook-score.vercel.app/*` and `https://marvj69.github.io/*`. Both hostnames also belong in Firebase Authentication's authorized domains. Cross-origin requests to Firebase send the origin, including when the app lives under the Pages `/rook_score/` path.

## Contributing

Contributions are welcome! If you have ideas for improvements or find bugs:
1.  Fork the repository.
2.  Create a new branch (`git checkout -b feature/AmazingFeature`).
3.  Make your changes.
4.  Commit your changes (`git commit -m 'Add some AmazingFeature'`).
5.  Push to the branch (`git push origin feature/AmazingFeature`).
6.  Open a Pull Request.

## Bug Reports & Feedback

Found a bug or have a suggestion?
*   Use the "**Report an Issue**" button in the "About" modal.
*   Complete the in-app form and optionally include diagnostics. Diagnostics exclude player names, team names, saved games, and account IDs.
*   The Vercel backend validates the report and sends it to the configured owner email through Resend; the user's email app never opens.
*   Alternatively, open an issue on this GitHub repository. Please include steps to reproduce the bug and any relevant console errors.

## 📝 License

This project is licensed under the MIT License - see the [LICENSE.md](LICENSE.md) file for details (if you create one, otherwise state MIT License).

## 🧑‍💻 Author

Mark Heinonen
*   Email: `heinonenmh@gmail.com`

---
Enjoy keeping score for your Rook games!
