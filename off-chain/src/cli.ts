import {
  getBundledValidator,
  hasBundledBlueprint,
  parseVaultUtxo,
  paymentKeyHashOf,
} from "./contract.js";
import {
  createLegacyVaultContractFromEnv,
  loadEnv,
  topupOnDevnet,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the vault commands.
// It submits real transactions when the blueprint is bundled and the
// required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before
// this runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                        # status
//   npx tsx src/cli.ts lock <beneficiary> <lovelace> <interval>
//   npx tsx src/cli.ts heartbeat <vaultTxHash>
//   npx tsx src/cli.ts claim <vaultTxHash>
//   npx tsx src/cli.ts cancel <vaultTxHash>
//   npx tsx src/cli.ts list
//
// <beneficiary> is a verification key hash in hex, or a bech32 address
// whose payment key hash is used. <interval> is a duration such as 30d,
// 12h or 10m. <vaultTxHash> is the transaction that created the current
// vault UTxO (the lock transaction, or the latest heartbeat).

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const validator = getBundledValidator();
  console.log("Bundled on-chain blueprint:");
  console.log(`  legacy_vault (spend): ${validator.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <beneficiary> <lovelace> <interval>");
    console.log("  npx tsx src/cli.ts heartbeat <vaultTxHash>");
    console.log("  npx tsx src/cli.ts claim <vaultTxHash>");
    console.log("  npx tsx src/cli.ts cancel <vaultTxHash>");
    console.log("  npx tsx src/cli.ts list");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

/** Parse a duration like 30d, 12h, 10m or 90s into milliseconds. */
function parseDurationMs(text: string): bigint {
  const match = /^(\d+)([dhms])$/.exec(text.trim());
  if (!match) {
    throw new Error(
      `Interval "${text}" is not a duration. Use forms like 30d, 12h, 10m or 90s.`,
    );
  }
  const amount = BigInt(match[1]!);
  const unitMs = { d: 86_400_000n, h: 3_600_000n, m: 60_000n, s: 1_000n }[
    match[2] as "d" | "h" | "m" | "s"
  ];
  return amount * unitMs;
}

/** Accept a beneficiary as a key hash in hex or as a bech32 address. */
function beneficiaryKeyHash(text: string): string {
  return text.startsWith("addr") ? paymentKeyHashOf(text) : text;
}

async function connect() {
  const env = requireEnv();
  const { contract, wallet, provider } = await createLegacyVaultContractFromEnv({
    env,
  });
  // On a local devnet, top the wallet up from the faucet so a fresh wallet
  // has funds and collateral. Amount is in ADA. No-op (and not needed) on
  // Blockfrost.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000");
  if (topped) console.log(`Funded ${address.slice(0, 20)}... from the devnet faucet.`);
  return { contract, wallet, provider, address };
}

async function lock(
  beneficiary: string,
  lovelace: string,
  interval: string,
): Promise<void> {
  const { contract } = await connect();
  const intervalMs = parseDurationMs(interval);
  const built = await contract.lockVault({
    lovelace: BigInt(lovelace),
    beneficiary: beneficiaryKeyHash(beneficiary),
    intervalMs,
  });
  await built.sign();
  await built.submit();

  const deadline = new Date(Date.now() + Number(intervalMs));
  console.log("Vault locked.");
  console.log(`  script address: ${contract.getScriptAddress()}`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  first deadline: ${deadline.toISOString()}`);
  console.log("Check in before the deadline with:");
  console.log(`  npx tsx src/cli.ts heartbeat ${built.txHash}`);
}

async function spendVault(
  action: "heartbeat" | "claim" | "cancel",
  vaultTxHash: string,
): Promise<void> {
  const { contract } = await connect();
  const vaultUtxo = await contract.getVaultUtxo(vaultTxHash);
  if (vaultUtxo === undefined) {
    throw new Error(
      `No vault UTxO (output with an inline datum at the script address) ` +
        `found in tx ${vaultTxHash}. It may already have been spent.`,
    );
  }
  const { datum, lovelace } = parseVaultUtxo(vaultUtxo);
  console.log(
    `Vault holds ${lovelace} lovelace, deadline ` +
      `${new Date(Number(datum.deadline)).toISOString()}.`,
  );

  const built =
    action === "heartbeat"
      ? await contract.heartbeatVault(vaultUtxo)
      : action === "claim"
        ? await contract.claimVault(vaultUtxo)
        : await contract.cancelVault(vaultUtxo);
  await built.sign();
  await built.submit();

  console.log(`Vault ${action} submitted.`);
  console.log(`  tx: ${built.txHash}`);
  if (action === "heartbeat") {
    console.log("The deadline has moved forward. Next check-in:");
    console.log(`  npx tsx src/cli.ts heartbeat ${built.txHash}`);
  }
}

async function list(): Promise<void> {
  const { contract } = await connect();
  const vaults = await contract.listVaults();
  console.log(`Script address: ${contract.getScriptAddress()}`);
  if (vaults.length === 0) {
    console.log("No vaults locked at the script address.");
    return;
  }
  for (const { utxo, datum, lovelace } of vaults) {
    console.log(
      `- ${utxo.input.txHash}#${utxo.input.outputIndex}: ${lovelace} lovelace, ` +
        `owner ${datum.owner.slice(0, 12)}..., ` +
        `beneficiary ${datum.beneficiary.slice(0, 12)}..., ` +
        `deadline ${new Date(Number(datum.deadline)).toISOString()}`,
    );
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock":
      if (args.length < 3) {
        throw new Error("usage: lock <beneficiary> <lovelace> <interval>");
      }
      await lock(args[0]!, args[1]!, args[2]!);
      break;
    case "heartbeat":
    case "claim":
    case "cancel":
      if (args.length < 1) {
        throw new Error(`usage: ${command} <vaultTxHash>`);
      }
      await spendVault(command, args[0]!);
      break;
    case "list":
      await list();
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | lock | heartbeat | claim | cancel | list`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
