# gemini-pc-mcp Live Voice Mode

Real-time, bidirectional **Gemini Live API** voice interface that connects directly to `gemini-pc-mcp` over MCP `stdio` so you can talk to your Windows PC hands-free from your PC or phone browser.

## What it does
- **Full-duplex live audio:** Speak naturally, hear Gemini answer out loud, and interrupt mid-sentence.
- **Autonomous tool calling:** Connects to all `gemini-pc-mcp` tools automatically via `stdio`.
- **Vision preview:** When Gemini calls `screen_capture`, it sees the screenshot and displays a live preview in your browser.
- **Safety gate:** Safe actions run automatically. Sensitive actions (`shell_exec`, `shell_session_start`, `shell_session_send`, `fs_manage` deletes, `process_kill`, `system_power`, and `batch` calls containing them) pause for **Allow once / Deny** confirmation.
- **PIN-protected:** Protected behind `VOICE_ACCESS_PIN` with `HttpOnly` session cookies and a 500 ms delay on wrong PINs.

## Quick start
1. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Add your **Gemini API key** (from [Google AI Studio](https://aistudio.google.com/apikey)) and a fixed `VOICE_ACCESS_PIN` to `.env`.
3. Verify MCP tool discovery (no API key needed):
   ```powershell
   npm run check-tools
   ```
4. Start the voice server:
   ```powershell
   npm start
   ```
5. Open `http://127.0.0.1:8780/` locally — or expose it on your Tailscale HTTPS URL without disturbing `/mcp`:
   ```powershell
   tailscale funnel --bg --set-path=/voice http://127.0.0.1:8780
   ```
   Then open `https://<your-pc>.<your-tailnet>.ts.net/voice/` on your phone.
