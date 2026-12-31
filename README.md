# RemoteLLM

**English** · [Русский](README.ru.md)

**Your coding agent works on your computer. You steer it from your phone.**

RemoteLLM is a small server and a phone app (PWA) for [Claude Code](https://www.claude.com/product/claude-code) and [Codex CLI](https://developers.openai.com/codex/cli/). Give a task from the couch, watch the reply stream in, and tap "Allow" or "Deny" when the agent wants to run a command or edit a file. The agent runs in your project folder on your own machine, and the phone reaches it only through your private network.

<p align="center">
  <img src="docs/screenshots/phone-chats-en.png" width="270" alt="Chat list on a phone: one chat needs permission, one failed, one is working">
  &nbsp;&nbsp;
  <img src="docs/screenshots/phone-permission-en.png" width="270" alt="A chat on a phone with a permission request: Deny, Allow, Always allow">
</p>

## What you can do

- **Run several chats across projects** and see at a glance which one is working, waiting for you, or failed.
- **Approve commands and file edits** from the phone: allow once, deny with a note, or always allow.
- **Answer the agent's questions** by picking an option or typing your own answer.
- **Stop a turn** or queue the next message while the agent is still busy.
- **Follow Claude's subagents**: see who is working and on what. You can write to each one or stop it on its own.
- **Choose the model and effort**, and check context usage and your account's usage limits. In Claude chats, choose how large the context may grow before Claude compacts the history.
- **Send and view images**, and open project files mentioned in replies.
- **Continue a Claude Code session** you started on the computer.
- **Connect devices by QR code.** Each phone or browser gets its own key, and you can disconnect it later.
- **Improve RemoteLLM from the phone.** Ask an agent in the RemoteLLM folder for a change: `npm run restart` builds and tests it, restarts the server once no chat is mid-turn, and brings the previous version back if the new one does not start.
- Sound alerts, light and dark themes, English and Russian.

On a wide screen the same app becomes a three-pane workspace:

![RemoteLLM on a desktop: projects, chat list and an open chat](docs/screenshots/desktop-en.png)

## How it works

```
phone (PWA) ──Tailscale, private network──▶ RemoteLLM server ──▶ Claude Code / Codex CLI
                                             on your computer      in the project folder
```

- The server listens only on `127.0.0.1`. The phone reaches it through [Tailscale](https://tailscale.com) (`tailscale serve`) with HTTPS, and no ports are opened to the internet.
- Every request needs the access token or a device key.
- Agents use the sign-in you already have on the computer: your Claude subscription or API key, or your Codex login. RemoteLLM doesn't ask for them.
- By default the agent asks before running commands. The Auto modes, which skip prompts, need an explicit confirmation in the chat, and bypassing permissions entirely is not available from the phone.

## Quick start

You need Node.js 20+ and either Claude Code signed in (`claude`, then `/login`) or [Codex CLI](server/README.md#codex-cli) signed in. It is developed and used daily on Windows 11.

1. Get the code and start the server:

   ```powershell
   git clone https://github.com/JustTryingAI/RemoteLLM.git
   cd RemoteLLM
   .\remotellm.cmd
   ```

   On the first run it installs dependencies, builds the app and creates `server/config.json` with an access token. Without Windows: `cd app && npm install && npm run build`, then `cd ../server && npm install && npm start`.

2. Open http://127.0.0.1:8787 on the computer and paste the token from `server/config.json`.
3. Install Tailscale on the computer and the phone, signed in to the same account. On the computer, run `tailscale serve --bg 8787`.
4. In the app on the computer, open **More → Devices → Connect device** and scan the QR code with the phone.

Settings, the API and security details are in [server/README.md](server/README.md) (in Russian for now).

## Languages

The interface is available in English and Russian. English is the default; if one of the languages set on your device is supported, the app uses it. You can pick the language yourself in **More → Settings → Language** (saved on each device separately).

The server answers in the language of the device that sent the request. Service messages in chats (such as "Context compacted") are stored in every language, so a phone and a computer with different languages each see them in their own.

New interface text goes into the dictionaries (`t('key')`), not straight into components. To add a language, copy `app/src/i18n/en/` to a folder named after the language code, translate it, and register it in `app/src/i18n/index.ts`. On the server, do the same with `server/src/i18n/en.ts` and `server/src/i18n/index.ts`. TypeScript reports any missing or extra keys.

## Status

RemoteLLM is a personal project that its author uses every day with Claude Code. Codex CLI support is experimental and community-driven: it gets checked less often. Choosing an engine or plugging in your own is described in the [server documentation](server/README.md#движки).

Bug reports and pull requests are welcome.

## License

MIT, see [LICENSE](LICENSE).
