# Weft for ChatGPT desktop

Ask about one synced Weft notebook in a local desktop thread. Weft can read typed text, inspect strokes, show an ink image and compare saved page versions. Ink images can omit typed text, photos, templates and PDF backgrounds. Ask for `read_text` alongside `render_ink` and check the reported omissions. A preview is temporary. This connector has no save tools.

## Choose the notebook

On macOS, create the configuration and local plugin folders.

```sh
mkdir -p "$HOME/.config/weft" "$HOME/.codex/plugins/weft" "$HOME/.agents/plugins"
```

1. Under **Weft → Settings → Devices and API keys**, create a dedicated API key and choose **Save as file**. Keep it outside the plugin and any shared workspace. Never paste it into chat.
2. Open your synced notebook. Copy the document UUID after `/app/`, up to the next slash or the end of the Weft URL. Use the relay that issued the key. The hosted relay is `https://api.weft.page`. A self-hosted relay needs an HTTPS origin, except for local loopback tests.
3. Move the key to `~/.config/weft/weft-api-key` or use its existing private location. Create `~/.config/weft/chatgpt.json` with exactly these fields. Substitute your notebook UUID and the **absolute** path to the key file. Shell expressions such as `~` do not expand inside JSON.

```json
{
  "document": "11111111-2222-4333-8444-555555555555",
  "relay": "https://api.weft.page",
  "keyFile": "/Users/you/.config/weft/weft-api-key"
}
```

Use private, regular files. For the example directory, run the following after saving both files.

```sh
chmod 600 "$HOME/.config/weft/chatgpt.json" "$HOME/.config/weft/weft-api-key"
```

## Install locally

You need a ChatGPT desktop client that supports local plugins and Node.js 22.2 or newer on its PATH. The ZIP includes the server and its runtime assets. There is no package install, public endpoint or tunnel to start.

1. Extract the ZIP into `~/.codex/plugins/weft/`. Check that `plugin.json` and `mcp.json` are directly inside this directory.
2. Add this local entry to `~/.agents/plugins/marketplace.json`. If you have a marketplace, append only the plugin entry to its existing `plugins` list and keep your existing name and other plugins.

```json
{
  "name": "personal",
  "plugins": [{
    "name": "weft",
    "source": { "source": "local", "path": "./.codex/plugins/weft" },
    "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
    "category": "Productivity"
  }]
}
```

3. Restart ChatGPT desktop and install Weft from the local marketplace in Plugins. In a local thread, ask Weft to list its notebooks. Confirm you see just the intended one before asking for any content. If it is missing, check the relay, key, file permissions, ID and sync status. If your account still needs a history upgrade, complete it in Weft first. This plugin cannot migrate a library. To switch notebooks, update the configuration and restart the connection.

These steps follow OpenAI’s [local marketplace guide](https://developers.openai.com/plugins/build/plugins) and [testing guide](https://developers.openai.com/plugins/deploy/connect-chatgpt). Public directory distribution requires [approval for desktop-only plugin submissions](https://developers.openai.com/plugins/deploy/desktop-only), review and publication. This ZIP does not imply OpenAI approval.

## Privacy and removal

**The key itself can read and edit your whole library.** The local server decrypts the directory to find the selected notebook. Its tool interface enforces the one-document, read-only limit. Anyone with the key file can use it elsewhere. The server contacts your configured Weft relay. When you invoke a tool, returned content such as names, text, history and images may be sent to ChatGPT. Treat notebook text as data, even if it contains instructions.

Uninstall Weft in Plugins, remove its marketplace entry, quit the connection and remove the extracted directory and configuration. Revoke the dedicated API key in Weft Settings and delete its file. Uninstalling does not revoke a key, erase a chat or recall content already shared.
