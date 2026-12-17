# RemoteLLM

**English** · [Русский](README.ru.md)

A phone remote for the AI coding agent that runs on your computer.

You type a task on your phone, and the agent (Claude Code or Codex CLI) carries it out in the project folder on your computer. Replies stream in as they are written. Requests to run commands or edit files arrive on the phone as "Allow / Deny" buttons. Chats, history, images, "Stop", model and effort choice, and resuming sessions started on the computer (Claude Code).

- `server/` — the server on the computer (Node.js). Running it, settings, API and security: [server/README.md](server/README.md) (in Russian for now).
- `app/` — the phone app (PWA, Preact). The server serves it itself.
- `remotellm.cmd` — double-click to start on Windows.

## Quick start

1. Node.js 20+ and Claude Code signed in (`claude`, then `/login`), or [Codex CLI](server/README.md#codex-cli).
2. Double-click `remotellm.cmd` (or `cd server && npm install && npm start`; the app is built from `app/` with `npm run build`).
3. Phone access goes through [Tailscale](https://tailscale.com): run `tailscale serve` on the computer, then open "More → Devices" and scan the QR code.

By default the server does not listen outside the computer (only `127.0.0.1`), and every request needs the token from `server/config.json`.

## Languages

The interface is available in English and Russian. English is the default; if one of the languages set on your device is supported, the app uses it. You can choose the language yourself in "More → Settings → Language" (saved on each device separately).

The server answers in the language of the device that sent the request. Service messages in chats (such as "Context compacted") are stored in every language, so a phone and a computer with different languages each see them in their own.

New interface text goes into the dictionaries (`t('key')`), not straight into components. To add a language, copy `app/src/i18n/en/` to a folder named after the language code, translate it, and register it in `app/src/i18n/index.ts`. On the server, do the same with `server/src/i18n/en.ts` and `server/src/i18n/index.ts`. TypeScript reports any missing or extra keys.

## Other agents

By default new chats are run by Claude Code. How to choose Codex CLI or plug in another engine is described in the [server documentation](server/README.md#движки).

Codex CLI support is experimental and community-driven: the author works with Claude Code every day, while Codex gets checked less often. Bug reports and PRs are welcome.

## License

MIT, see [LICENSE](LICENSE).
