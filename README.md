# Gold Bot: phone dashboard

A static web page (no server code) that shows the bot's signals, trades, status and charts from a Supabase
project and sends commands (approve, reject, mode, emergency stop) back to the PC.

- Works in any browser, and can be installed as an app on Android (Chrome menu > Install app).
- You must sign in with the owner account. Without it the page shows nothing.
- `config.js` holds the project address and the PUBLISHABLE key. These are designed to be public.
  Never put an `sb_secret_` key, a database password or the bot's password in this repository.
- Contains no trading logic and no data.
