# CuPay recovery exit script

Move **all the USDC** out of your CuPay account using **only your recovery key**.
You do not need the CuPay app, a CuPay server, your passkey, or anybody's permission.

## What you need

- Your **recovery key file** (the one CuPay let you download when you created the key), or the key itself (`0x` + 64 hex characters).
- Your **CuPay account address** (it is written in the key file).
- A **destination address** (any wallet you control).
- A computer with **Node.js 20 or newer**.

## How to use it

```sh
mkdir cupay-exit && cd cupay-exit
# copy exit.mjs and package.json from this folder, then:
npm install                      # installs viem (the only dependency)

# 1) look first (read-only, no key needed)
node exit.mjs --account 0xYourAccount --to 0xDestination --inspect

# 2) check everything and see what will happen, without sending
node exit.mjs --account 0xYourAccount --to 0xDestination --key-file cupay-llave-recuperacion-xxxxxx.txt --dry-run

# 3) send (asks you to type YES)
node exit.mjs --account 0xYourAccount --to 0xDestination --key-file cupay-llave-recuperacion-xxxxxx.txt
```

Without `--key-file`, the script reads the key from the `RECOVERY_KEY` environment variable, or asks for it
(it is not shown on the screen). The key is **never printed and never sent anywhere**: it only signs, on your computer.

## What it talks to (all public, none of them is CuPay)

| What | Default | Change it with |
|---|---|---|
| Base RPC (read the chain) | `https://sepolia.base.org` | `--rpc URL` |
| ERC-4337 bundler (EntryPoint v0.7) | `https://public.pimlico.io/v2/84532/rpc` (no API key) | `--bundler URL` (any v0.7 bundler) |
| Gas | Circle Paymaster (public contract, no API key) | `--gas eth` |

## Who pays the network fee (gas)

- `--gas usdc` (default): the **Circle Paymaster** takes the fee in USDC from the account. It is a public,
  permissionless contract: no sign-up, no API key, nobody approves it. The script sends `balance − fee reserve`;
  the part of the reserve that is not used stays in the account (a few cents). If the account never allowed the
  paymaster to take USDC, the script adds a USDC "permit" signed by your recovery key.
  *Why this is the default:* CuPay accounts hold USDC, not ETH, so this works with what you already have.
- `--gas eth`: the account pays the fee in ETH. Send a little ETH to the account address first; then the **whole**
  USDC balance is sent. Use it if the paymaster is ever unavailable.

## How it works (for the curious)

Your CuPay account is a **smart account** (ZeroDev Kernel v3.1, ERC-4337). Its main owner is your passkey.
When you created the recovery key, your passkey signed one operation that **installed a second validator** on the
**same account address**: ZeroDev's open-source `ECDSAValidator` (`0x845ADb2C711129d4f3966735eD98a9F09fC4cE57`),
which stores your recovery key's public address for your account.

The script:
1. checks that the validator stores **your** key's address for **this** account (otherwise it stops);
2. builds a user operation whose nonce selects that validator and whose action is
   `Kernel.execute(USDC.transfer(destination, amount))`;
3. signs it with your recovery key and gives it to a public bundler;
4. waits for the receipt and prints the transaction link and the new balances.

The EntryPoint asks your account, your account asks the validator, the validator checks your signature. That's all.

The same key can also do anything else your account can do (through `Kernel.execute`), so **keep it as safe as
the money itself**.

## Networks

- `--chain base-sepolia` (default): the testnet CuPay uses today. Tested end to end (see `docs/coinbase/`).
- `--chain base`: Base mainnet, with `--gas eth` only for now. **Not tested yet.**

License: MIT (same as the contracts it uses). Source: `tools/recovery/exit.mjs`.
