# Telegram Private for Orca

Telegram Private connects a dedicated Orca Bot chat to one Telegram user. You can bind several different Telegram Bots to the same owner. Each binding starts stopped and creates its own Orca chat when the verified owner sends text.

## Supported desktop

Use a signed macOS Orca 1.4.308 installation at the standard application location. The plugin checks the installed release, the desktop process that owns its worker, the standard Orca data directory and the running instance before accepting sensitive input. It supports the active profile served by the current desktop in that standard directory. Orca's public status command does not identify a logical Profile by name or ID.

Use a dedicated local Orca Bot and a native Codex or Claude chat. Keep the desktop window ready and the dedicated chat available. Stop the bridge before changing the Bot's provider, switching profiles, upgrading Orca or operating its dedicated chat from another tool. Review and start each binding again after a restart. The bundled CLI entry point is specific to the signed release. Review the release, signatures and behavior again before using a different Orca version.

## Verify and install from a local directory

Keep a separate read-only copy of the versioned directory and its checksum list. Run the following from inside the delivery directory.

    shasum -a 256 -c ../D.sha256
    orca plugin validate . --json
    orca plugin inspect . --json

Inspect the file list, MIT license, plugin key local.telegram-private, version and permissions. The expected capabilities are the plugin's own settings, storage and encrypted secrets. The trusted worker runs with your local user access. The directory includes the manifest, runtime source, license and two README files.

    orca plugin install <absolute-verified-directory> --environment local --json

Review the resulting approval request. Use the exact approval command Orca displays only after matching the publisher, version, capabilities, files and approval fingerprint to the intended source. The inspection content hash and the approval fingerprint serve different purposes. Confirm the source in Orca Settings and use the following command to check local installation status.

    orca plugin list --environment local --json

Orca updates an install from a directory by copying that source again. A branch source can move, and manifest URLs do not pin the installation. Install from a dedicated verified version directory. Keep the source stable, and review, test and fingerprint a new version before a manual update. Orca may reuse an earlier approval. Avoid bulk updates and developer loading for this plugin.

## First conversation

1. Stop any older bridge and other consumers of the same Telegram Bot token. If an unused webhook is configured, remove it explicitly at the source. This plugin leaves it intact and stops on a competing consumer. Rotate the token with BotFather if an earlier setup exposed it.
2. Open Telegram Private in Orca and select **Check Orca compatibility**. Supply the local Bot name or ID and its actual folder short name. Explicitly select its current provider, Claude or Codex, even if the Bot was created with another provider. Check the confirmation before entering the Telegram token and your positive numeric Telegram User ID. Enter real credentials only in the local panel.
3. Select **Review binding**, check its Bot and owner, retype your User ID and select **Start and skip unread updates**. Starting, restarting or resetting discards queued updates. This cannot be undone. Wait for the panel to say it can receive new messages, then send a fresh private message. Messages at the same-second cutoff may be dropped.
4. Use **Stop** or the **Telegram Private: Stop All Bindings** command to suspend delivery. **Remove binding and secret** revokes a binding and erases its dedicated secret. If cleanup fails, keep it stopped and rotate its token. Stop, removal and cancellation remain available when compatibility needs review. The plugin leaves earlier plugin data and Orca chat history in place.

Only plain text from the verified owner is submitted to the selected dedicated chat. The exact /start and /help commands give local guidance. Group messages, commands with arguments, rich message contexts and incoming files are discarded. Local controls can send plain text to the verified recipient. An uncertain model reply is suppressed and may require a fresh chat. Open a new dedicated chat when the transcript window becomes incomplete.

The panel warns at 90 of the 100 readable history entries, including tool entries. When fewer than two entries remain, the bridge blocks new questions before submission. A reply that completes a verifiable turn at the limit still goes through. Use **Start a new dedicated chat**, then send a fresh question after the binding is ready.

If a binding's owner cannot be confirmed or saved bindings disagree on the owner, the bridge clears the current authorization. Use **Remove binding and secret** to clean up an invalid binding, then check compatibility and review the remaining bindings. A compatibility recheck or a panel connection failure clears setup drafts and pending confirmations. Enter the credentials again when setting up a binding.

Correct a Bot name, folder or provider selection directly in the form. If a saved binding cannot prove its original Bot or the provider has changed, stop and remove it, then bind again using the original folder short name and the current provider. A desktop compatibility warning requires an explicit compatibility recheck.

## Optional sync and file sending

Sync, question mirroring and file sending start off for each binding. Direct answers are independent of sync. Enable **Sync Orca replies** for the current dedicated chat, then optionally **Also mirror Orca questions**. Enabling sync or changing mirroring starts from the current tail and skips old content. **Sync now** shares a pending check with the timer for the same chat and sync settings.

To send files, create a private outbox. If it already exists, review its ownership and mode before use.

    mkdir -m 700 ~/.telegram-private-outbox

Place one regular file of up to 8 MiB there. The directory must be owned by the current OS user, have mode 0700 and be free of links and shared write permissions. Enable file sending on the binding and enter a visible filename without a path. Review the file, byte count, Bot and full recipient ID, then confirm before the countdown ends or cancel. The worker enforces the 60-second limit even while a confirmation is queued. Each confirmation authorizes one transfer under a neutral filename. The plugin retains no staging copy and leaves the original file in place.

## Delivery and privacy limits

The plugin uses direct official Telegram HTTPS. A proxy, TLS override or extra trust roots stop the connection. It does not follow redirects, download incoming files or interpret model text as a file attachment. Outgoing text with recognizable local paths, credentials or bridge markers is rejected in full. The text check cannot recognize all secrets expressed in ordinary language. Polling stops for a fresh review and backlog drain after clock drift or a long pause.

The authorization and token live in Orca's encrypted plugin secrets. Ordinary plugin storage contains slot states, and settings hold language. Chat text, delivery addresses, cursors and file tickets stay out of ordinary storage. Target verification briefly uses the local Bot directory metadata inside the verified subprocess. Session authorization briefly sees the selected Bot's member summaries and keeps only the fields needed to check membership.

A dedicated chat still uses the selected Bot's permissions, tools and model. Telegram, the Orca host and the model provider have their own retention policies. Requests already handed to them cannot reliably be recalled. The bridge relies on the verified Orca release's native creation path and independent random IDs, then checks the actual chat location and empty history before the first message. The CLI exposes no atomic condition to pin delivery to the previously verified instance. A restart or profile change at the final handoff can leave the outcome uncertain. The plugin never automatically resubmits that request. After a stop or crash it clears backlog at the next start, so messages may be lost.

Validation uses isolated offline fixtures and the signed release's CLI parser. Live Telegram, Orca profiles and the model provider were outside those checks.

MIT license. Original project copyright is preserved in LICENSE.
