#!/usr/bin/env bun
// Manage IMAP accounts for the Mac Mini email collector.
//
// Account metadata is stored in `~/.solenoid-collector/email-accounts.json`
// (mode 0600); passwords are stored ONLY in macOS Keychain via `security`.
//
// Usage:
//   bun run email:account list
//   bun run email:account add --id icloud --address you@icloud.com --label "iCloud Mail" --provider icloud --host imap.mail.me.com --username you@icloud.com
//   bun run email:account test --id icloud
//   bun run email:account remove --id icloud
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  createImapFlowAdapter,
  emailAccountsFileSchema,
  imapAccountConfigSchema,
  resolveAccountPassword,
  selectMailboxesToSync,
  type ImapAccountConfig,
} from "../src/email/imapCollector";

const root = path.resolve(process.env.SOURCE_COLLECTOR_STATE ?? path.join(homedir(), ".solenoid-collector"));
const accountsPath = process.env.EMAIL_ACCOUNTS_FILE ?? path.join(root, "email-accounts.json");

async function loadAccounts(): Promise<ImapAccountConfig[]> {
  try {
    const raw = await readFile(accountsPath, "utf8");
    return emailAccountsFileSchema.parse(JSON.parse(raw)).accounts;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function saveAccounts(accounts: ImapAccountConfig[]): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(accountsPath + ".tmp", JSON.stringify({ accounts }, null, 2) + "\n", { mode: 0o600 });
  await rename(accountsPath + ".tmp", accountsPath);
}

function flag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

const [command, ...rest] = process.argv.slice(2);

if (!command || command === "--help" || command === "-h") {
  console.log(`Usage:
  bun run email:account list
  bun run email:account add --id <slug> --address <email> --label <name> --host <imap-host> [--port 993] [--provider icloud|gmail|fastmail|imap] [--username <user>] [--mailboxes INBOX,Archive]
  bun run email:account test --id <slug>
  bun run email:account remove --id <slug>`);
  process.exit(0);
}

if (command === "list") {
  const accounts = await loadAccounts();
  if (accounts.length === 0) {
    console.log(`No email accounts configured yet (${accountsPath}).`);
    process.exit(0);
  }
  for (const a of accounts) {
    console.log(
      `${a.id} (${a.enabled ? "enabled" : "disabled"}) — ${a.label} <${a.address}> · ${a.host}:${a.port} · provider=${a.provider} · keychain=${a.keychainService ?? `solenoid-email:${a.id}`}`,
    );
  }
  process.exit(0);
}

if (command === "add") {
  const id = flag(rest, "id")?.toLowerCase();
  const address = flag(rest, "address");
  const label = flag(rest, "label");
  const host = flag(rest, "host");
  const port = Number(flag(rest, "port") ?? 993);
  const provider = flag(rest, "provider") ?? "imap";
  const username = flag(rest, "username") ?? address;
  const mailboxesRaw = flag(rest, "mailboxes");
  const aliasesRaw = flag(rest, "aliases");

  if (!id || !address || !label || !host || !username) {
    console.error("Missing required flags: --id, --address, --label, --host");
    process.exit(1);
  }

  const parsed = imapAccountConfigSchema.parse({
    id,
    address,
    aliases: aliasesRaw ? aliasesRaw.split(",").map((s) => s.trim()).filter(Boolean) : [],
    label,
    provider,
    host,
    port,
    secure: port !== 143,
    username,
    keychainService: `solenoid-email:${id}`,
    ...(mailboxesRaw ? { mailboxes: mailboxesRaw.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    enabled: true,
  });

  if (process.platform === "darwin") {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const password = (await rl.question(`App-specific IMAP password for ${parsed.username} (stored in macOS Keychain, never written to JSON): `)).trim();
    rl.close();
    if (!password) {
      console.error("Password cannot be empty.");
      process.exit(1);
    }
    const proc = Bun.spawn(
      [
        "security",
        "add-generic-password",
        "-U",
        "-s",
        parsed.keychainService!,
        "-a",
        parsed.username,
        "-w",
        password,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    if (code !== 0) {
      const err = await new Response(proc.stderr).text();
      console.error(`Failed to store password in Keychain: ${err.trim()}`);
      process.exit(1);
    }
  }

  const existing = await loadAccounts();
  const next = [...existing.filter((a) => a.id.toLowerCase() !== parsed.id.toLowerCase()), parsed];
  await saveAccounts(next);
  console.log(`Saved account "${parsed.id}" (${parsed.address}) to ${accountsPath}. Test with: bun run email:account test --id ${parsed.id}`);
  process.exit(0);
}

if (command === "remove") {
  const id = flag(rest, "id")?.toLowerCase();
  if (!id) {
    console.error("Missing --id");
    process.exit(1);
  }
  const existing = await loadAccounts();
  const next = existing.filter((a) => a.id.toLowerCase() !== id);
  if (next.length === existing.length) {
    console.error(`No account named "${id}"`);
    process.exit(1);
  }
  await saveAccounts(next);
  console.log(`Removed account "${id}" from ${accountsPath}. (Delete its Keychain item "solenoid-email:${id}" if desired.)`);
  process.exit(0);
}

if (command === "test") {
  const id = flag(rest, "id")?.toLowerCase();
  if (!id) {
    console.error("Missing --id");
    process.exit(1);
  }
  const account = (await loadAccounts()).find((a) => a.id.toLowerCase() === id);
  if (!account) {
    console.error(`No account named "${id}"`);
    process.exit(1);
  }
  const password = await resolveAccountPassword(account);
  const client = createImapFlowAdapter(account, password);
  await client.connect();
  try {
    const all = await client.listMailboxes();
    const synced = selectMailboxesToSync(all, account.mailboxes);
    const syncedSet = new Set(synced.map((m) => m.path));
    console.log(`Connected to ${account.host}:${account.port} as ${account.username}.`);
    console.log(`Mailboxes to sync (${synced.length}): ${synced.map((m) => m.path).join(", ") || "(none)"}`);
    const skipped = all.filter((m) => !syncedSet.has(m.path));
    if (skipped.length) {
      console.log(`Skipped (${skipped.length}, Junk/Trash/Drafts/other): ${skipped.map((m) => m.path).join(", ")}`);
    }
  } finally {
    await client.close();
  }
  process.exit(0);
}

console.error(`Unknown command: ${command}`);
process.exit(1);
