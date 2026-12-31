# Contributing

Thank you for improving Obsidian Memory Plugin.

## Before opening a pull request

1. Keep changes scoped to this standalone plugin; do not add a Vault, user notes,
   credentials, or copies of the external `kepano/obsidian-skills` dependency.
2. Update documentation for behavior changes. The tests are kept on the maintainer's machine,
   not in this repository, because they can quote real prompts and project names; describe in the
   pull request how you checked the change.
3. Run the checks:

   ```sh
   npm run check
   npm run check:codex
   npm pack --dry-run
   ```

## Pull requests

- Explain the user-visible behavior and how you verified it.
- Keep commits focused and avoid unrelated formatting churn.
- Do not include secrets, Vault contents, or personal configuration.

## Issues

For bugs, include the plugin version, host (OpenClaw, Codex, or Hermes),
redacted configuration shape, expected behavior, actual behavior, and the exact
validation or reproduction steps.
