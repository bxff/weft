# Weft tablet installer

Run the installer in Terminal with Node.js 22.2 or newer.

```sh
npx @bxff/weft
```

Use the arrow keys or a number to choose an action. The setup menu accepts
the command from [Weft setup](https://weft.page/install) without echoing it.
Review the tablet address, relay, and update settings before choosing
**Install on tablet**. Prepare your USB connection and complete the backup
and Developer mode steps on the setup page first.

**Back up notebooks** can list the files available over stock USB or save
them to a new folder. **Check connection** runs the existing tablet checks
over USB.

Use a subcommand for scripts or to pass arguments directly.

```sh
npx @bxff/weft --help
npx @bxff/weft backup --dry-run
npx @bxff/weft doctor --host root@10.11.99.1
```

If you use Bun without Node.js, run `bunx --bun @bxff/weft`.
