# Chatter Sales Tracker

A small local app for logging the sales you make while chatting. Everything stays on your computer.

## Run it

1. Double-click `start.bat` (Windows) or run `./start.sh` (Mac/Linux).
   Or from a terminal in this folder: `npm start`
2. Open http://localhost:3456 (the start scripts open it for you).

Keep the black terminal window open while you work. Close it to stop the app.

Requires Node.js 22.13 or newer (https://nodejs.org). No other dependencies - the server uses only built-in
Node modules, and the built front end is already in `public/`.
On Windows, `start.bat` also uses a portable Node placed in a `node` folder next to it (`node\node.exe`), if present.

## How it works

- **Models tab**: create the models you work with. Models are created only here, once, and then reused.
- **Shifts tab**: tap the weekday (Mon-Sun, with prev/next week arrows), type or tap a shift name, press
  *Open shift*, then tap the models you are chatting for in that shift. Each model is an expandable card.
  Record a sale inside the card: who bought, what (bundle, video, picture, message, tip, custom) and the
  price. Sales can be edited or deleted from the card.
- **Shift details**: in an open shift, choose *Solo* or *Split* (and who you split with), and add optional
  *Shift notes*. Both go into the Excel export.
- **Export**: every model card has an *Export .xlsx* button, and the shift has *Export shift (.xlsx per model)*
  (one file per model with sales, zipped when there is more than one). Each file is a "SALES TRACKER" sheet:
  Writer, Date, Model Name, Clock In/Out, the commissions table (subscriber, content type, price), Payout
  and Payout Statistics, the 5-8% rate table, and Shift Notes. Everything is a live formula, so you can edit
  prices or add a row in Excel and the totals update. File names look like `Writer_ModelName_2026-11-08.xlsx`.
  A *Split* shift fills the *Splitting With (chatter)* cell and shows the payout split 50/50; a *Solo* shift
  leaves it empty (split values stay $0.00). Clock In/Out are left empty for you to fill in.
- **Reports tab**: Today, This month, or a custom date range. Shows your earnings, gross sales,
  and breakdowns by model, type, shift, day and top buyers. *Export CSV* downloads the range.
- **Settings tab**: your commission % (global), platform fee % (only used for *Total Net* and *Net Payout* in the Excel export), your
  writer name, and the currency.
  Each sale remembers the commission % that was active when you recorded it, so changing the
  setting only affects sales you record from then on.

## Security notes

The server listens on `127.0.0.1` only, has no login, and rejects requests whose Host or Origin is not
localhost. Do not expose it to a network or the internet.

## Your data

All data lives in one file: `data/tracker.db`. **Back it up by copying that file.**
To start fresh, stop the app and delete the `data` folder.

Optional environment variables: `PORT` (default 3000; the start scripts set 3456), `DB_PATH` (default `data/tracker.db`).

## Changing the front end (optional)

The ready-to-use build is already in `public/`. The React source is in `client/`.
After editing it, run `npm run build` in this folder to rebuild `public/`.
For live reload while developing, run the server (`npm start`) and in `client/` run `npm run dev`.
