# OpenAI Multiplexer for pi

This project provides a local pi extension for reusing multiple OpenAI Plus/Pro
accounts without having to repeatedly `/login` and `/logout`.

## Features

- Create separate aliases for multiple OpenAI accounts
- Store OAuth login state independently for each alias
- Switch the active pi session between accounts with simple commands
- Remove an account alias and its saved credentials together

## Commands

- `/oa-add <alias>` add an account alias and log in immediately
- `/oa-login <alias>` log back into an existing alias
- `/oa-list` list all saved accounts
- `/oa-use <alias>` switch to a specific account
- `/oa-remove <alias>` remove an account alias and its saved login state

## Usage

1. Install the extension

```bash
pi install git:https://github.com/woxQAQ/pi-openai-multiplexer
```

2. Add two accounts, for example:

```text
/oa-add work
/oa-add personal
```

3. Switch between them:

```text
/oa-use work
/oa-use personal
```

## Storage

- Alias configuration is stored in `~/.pi/agent/openai-multiplexer.json`
- OAuth credentials for each alias are still stored in pi's default
  `~/.pi/agent/auth.json`
- Credential keys look like `openai-mux-work` and `openai-mux-personal`

## Notes

- This extension reuses pi's built-in OpenAI Codex OAuth flow and model
  definitions
- When switching accounts, it first tries to keep the current model ID
- If the target provider does not have the same model ID, it falls back to the
  first available model for that provider
