#!/usr/bin/env node
// CuPay recovery exit — move ALL the USDC out of a CuPay account using ONLY its recovery key.
//
// Self-contained on purpose: it uses viem (MIT) and public infrastructure only. It does NOT talk to any CuPay server,
// does NOT need the CuPay app, the passkey, an account on our side, or our approval.
//
//   node exit.mjs --account 0xYourCuPayAccount --to 0xDestination [--key-file recovery-key.txt] [options]
//
// The recovery key is read from --key-file (the file CuPay let you download; any line "0x" + 64 hex), or from the
// RECOVERY_KEY environment variable, or typed when asked (not shown on screen). It is never printed or sent anywhere:
// it only signs, on this computer.
//
// Options:
//   --chain base-sepolia|base   network (default base-sepolia; CuPay is testnet-only today)
//   --gas usdc|eth              who pays the network fee (default usdc):
//                                 usdc = the Circle Paymaster (public contract, no API key) takes the fee in USDC from the
//                                        account; the USDC sent = balance − fee reserve (unused reserve stays behind)
//                                 eth  = the account pays the fee in ETH (send a little ETH to the account first);
//                                        the whole USDC balance is sent
//   --rpc URL                   public JSON-RPC (default: the network's public RPC)
//   --bundler URL               public ERC-4337 bundler for EntryPoint v0.7 (default: Pimlico's public endpoint, no key)
//   --dry-run                   check everything and estimate, but do not send
//   --yes                       do not ask for confirmation
//   --inspect                   read-only: show the account's validators (passkey + recovery key) and balances; no key
//
// How it works (Kernel v3.1 smart account, ERC-4337 EntryPoint v0.7): the recovery key is a second validator
// (ZeroDev ECDSAValidator) installed on the SAME account by its owner. The script builds a user operation
// whose nonce selects that validator, whose callData is Kernel.execute(USDC.transfer(to, amount)), signs its hash
// with the recovery key, and gives it to a public bundler. The EntryPoint asks the account, the account asks the
// validator, the validator checks the signature against the key it stored. Nobody else is involved.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
    concatHex, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, isAddress, pad,
    parseAbi, toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getUserOperationHash } from 'viem/account-abstraction';

export const ENTRY_POINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
export const ECDSA_VALIDATOR = '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57'; // ZeroDev ECDSAValidator for Kernel >= 0.3.1
export const KERNEL_VERSION = '0.3.1';

export const CHAINS = {
    'base-sepolia': {
        id: 84532,
        name: 'Base Sepolia (testnet)',
        rpc: 'https://sepolia.base.org',
        bundler: 'https://public.pimlico.io/v2/84532/rpc',
        usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        paymaster: '0x31BE08D380A21fc740883c0BC434FcFc88740b58', // Circle Paymaster v0.7 (permissionless)
        explorer: 'https://sepolia.basescan.org',
    },
    base: {
        id: 8453,
        name: 'Base',
        rpc: 'https://mainnet.base.org',
        bundler: 'https://public.pimlico.io/v2/8453/rpc',
        usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        paymaster: null, // not checked yet by us on mainnet: use --gas eth there
        explorer: 'https://basescan.org',
    },
};

export const abi = parseAbi([
    'function execute(bytes32 execMode, bytes executionCalldata)',
    'function transfer(address to, uint256 amount)',
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function nonces(address owner) view returns (uint256)',
    'function name() view returns (string)',
    'function version() view returns (string)',
    'function ecdsaValidatorStorage(address) view returns (address)',
    'function rootValidator() view returns (bytes21)',
    'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
    'function getNonce(address sender, uint192 key) view returns (uint256)',
    'function fetchPrice() view returns (uint256)',
    'function additionalGasCharge() view returns (uint32)',
    'function feeSpread() view returns (uint32)',
]);

export class ExitError extends Error {}

// --- pure helpers (tested in exit.test.js) ------------------------------------------------------------------------

/** EntryPoint nonce key that selects the recovery validator: mode 0x00 | type 0x01 (validator) | validator | key 0x0000. */
export function recoveryNonceKey(validator = ECDSA_VALIDATOR) {
    return BigInt(concatHex(['0x00', '0x01', validator, '0x0000']));
}

/** Kernel.execute in single mode: target (20 bytes) ++ value (32 bytes) ++ data. */
export function executeSingle(to, data, value = 0n) {
    return encodeFunctionData({
        abi, functionName: 'execute', args: [pad('0x00', { size: 32 }), concatHex([to, toHex(value, { size: 32 }), data])],
    });
}

export function usdcTransferCallData(usdc, to, amount) {
    return executeSingle(usdc, encodeFunctionData({ abi, functionName: 'transfer', args: [to, BigInt(amount)] }));
}

/** Circle Paymaster (TokenPaymasterV07) worst-case charge in USDC units for these gas limits. */
export function paymasterMaxCharge(gas, maxFeePerGas, terms) {
    const units = ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit']
        .reduce((sum, k) => sum + BigInt(gas[k] ?? 0n), 0n);
    const fee = BigInt(maxFeePerGas);
    const cost = BigInt(terms.additionalGasCharge) * fee + units * fee;
    const base = (cost * BigInt(terms.price)) / 10n ** 18n + 1n;
    return base + (base * BigInt(terms.feeSpread)) / 10000n;
}

/** Most ETH the EntryPoint can take from the account (no paymaster). */
export function ethPrefund(gas, maxFeePerGas) {
    return (BigInt(gas.callGasLimit) + BigInt(gas.verificationGasLimit) + BigInt(gas.preVerificationGas)) * BigInt(maxFeePerGas);
}

/** Kernel's ERC-1271 wrapping (EIP-712 domain "Kernel"), then the validator-mode prefix 0x01 ++ validator. */
export function kernelWrappedHash(hash, account, chainId) {
    return hashTypedData({
        domain: { name: 'Kernel', version: KERNEL_VERSION, chainId, verifyingContract: account },
        types: { Kernel: [{ name: 'hash', type: 'bytes32' }] },
        primaryType: 'Kernel',
        message: { hash },
    });
}

export function readKey(text) {
    const m = String(text ?? '').match(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/);
    if (!m) throw new ExitError('No recovery key found (expected 0x followed by 64 hex characters).');
    return m[0];
}

export function parseArgs(argv) {
    const out = { chain: 'base-sepolia', gas: 'usdc', dryRun: false, yes: false };
    const value = (i) => {
        if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new ExitError(`Missing value for ${argv[i]}`);
        return argv[i + 1];
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--account') out.account = value(i++);
        else if (a === '--to') out.to = value(i++);
        else if (a === '--key-file') out.keyFile = value(i++);
        else if (a === '--chain') out.chain = value(i++);
        else if (a === '--gas') out.gas = value(i++);
        else if (a === '--rpc') out.rpc = value(i++);
        else if (a === '--bundler') out.bundler = value(i++);
        else if (a === '--dry-run') out.dryRun = true;
        else if (a === '--yes') out.yes = true;
        else if (a === '--inspect') out.inspect = true;
        else if (a === '--help' || a === '-h') out.help = true;
        else throw new ExitError(`Unknown option ${a}`);
    }
    if (out.help) return out;
    if (!CHAINS[out.chain]) throw new ExitError('--chain must be base-sepolia or base');
    if (!['usdc', 'eth'].includes(out.gas)) throw new ExitError('--gas must be usdc or eth');
    if (!isAddress(out.account ?? '', { strict: false })) throw new ExitError('--account must be the CuPay account address (0x…)');
    out.account = getAddress(out.account);
    if (out.inspect && out.to === undefined) return out;
    if (!isAddress(out.to ?? '', { strict: false })) throw new ExitError('--to must be the destination address (0x…)');
    out.to = getAddress(out.to);
    if (out.account === out.to) throw new ExitError('--to must be a different address than --account');
    if (out.gas === 'usdc' && !CHAINS[out.chain].paymaster) throw new ExitError(`--gas usdc is not set up for ${out.chain}: use --gas eth`);
    return out;
}

// --- network ------------------------------------------------------------------------------------------------------

export function jsonRpc(url, fetchFn = globalThis.fetch) {
    let id = 0;
    return async (method, params = []) => {
        const res = await fetchFn(url, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        });
        const body = await res.json().catch(() => null);
        if (!body) throw new ExitError(`${method}: no JSON answer from ${new URL(url).host} (HTTP ${res.status})`);
        if (body.error) throw new ExitError(`${method}: ${body.error.message ?? 'error'}`);
        return body.result;
    };
}

function caller(rpc) {
    return async (to, functionName, args = [], resultTypes = [{ type: 'uint256' }]) => {
        const data = encodeFunctionData({ abi, functionName, args });
        const out = await rpc('eth_call', [{ to, data }, 'latest']);
        return decodeAbiParameters(resultTypes, out)[0];
    };
}

async function gasPrice(bundler, rpc) {
    try {
        const p = await bundler('pimlico_getUserOperationGasPrice', []);
        if (p?.fast?.maxFeePerGas) return { maxFeePerGas: BigInt(p.fast.maxFeePerGas), maxPriorityFeePerGas: BigInt(p.fast.maxPriorityFeePerGas) };
    } catch { /* not a Pimlico bundler: use the chain's own numbers */ }
    const block = await rpc('eth_getBlockByNumber', ['latest', false]);
    const tip = BigInt(await rpc('eth_maxPriorityFeePerGas', []).catch(() => '0xf4240'));
    return { maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + tip, maxPriorityFeePerGas: tip };
}

const hex = (v) => toHex(BigInt(v));
const bump = (v, pct = 20n) => (BigInt(v) * (100n + pct)) / 100n;
const usdc = (units) => {
    const v = BigInt(units);
    return `${v / 1000000n}.${(v % 1000000n).toString().padStart(6, '0')}`;
};
const eth = (wei) => `${Number(BigInt(wei)) / 1e18}`;

/** RPC shape of the operation (hex quantities, separate paymaster fields) for the bundler. */
function toRpc(op) {
    const out = {
        sender: op.sender, nonce: hex(op.nonce), callData: op.callData,
        callGasLimit: hex(op.callGasLimit), verificationGasLimit: hex(op.verificationGasLimit), preVerificationGas: hex(op.preVerificationGas),
        maxFeePerGas: hex(op.maxFeePerGas), maxPriorityFeePerGas: hex(op.maxPriorityFeePerGas), signature: op.signature,
    };
    if (op.paymaster) {
        Object.assign(out, {
            paymaster: op.paymaster, paymasterData: op.paymasterData,
            paymasterVerificationGasLimit: hex(op.paymasterVerificationGasLimit), paymasterPostOpGasLimit: hex(op.paymasterPostOpGasLimit),
        });
    }
    return out;
}

/**
 * The whole exit. deps (tests): { fetchFn, log, confirm, sleep }. Returns { userOpHash, txHash, amount } or the dry-run plan.
 */
export async function exit(opts, privateKey, deps = {}) {
    const log = deps.log ?? ((l) => console.log(l));
    const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const net = CHAINS[opts.chain];
    const rpc = jsonRpc(opts.rpc ?? net.rpc, deps.fetchFn);
    const bundler = jsonRpc(opts.bundler ?? net.bundler, deps.fetchFn);
    const read = caller(rpc);
    const key = privateKeyToAccount(privateKey);
    const account = opts.account;

    // 1) Is this really the recovery key of this account, on this network?
    const chainId = Number(await rpc('eth_chainId', []));
    if (chainId !== net.id) throw new ExitError(`The RPC is on chain ${chainId}, expected ${net.id} (${net.name}).`);
    const code = await rpc('eth_getCode', [account, 'latest']);
    if (!code || code === '0x') throw new ExitError('There is no smart account at that address on this network (a recovery key is added on chain, so the account exists once it has one).');
    const owner = await read(ECDSA_VALIDATOR, 'ecdsaValidatorStorage', [account], [{ type: 'address' }]);
    if (getAddress(owner) !== key.address) {
        throw new ExitError(owner === '0x0000000000000000000000000000000000000000'
            ? 'This account has no recovery key installed.'
            : 'This key is NOT the recovery key of this account.');
    }
    const balance = await read(net.usdc, 'balanceOf', [account]);
    if (balance === 0n) throw new ExitError('The account holds 0 USDC: nothing to move.');
    log(`Network:        ${net.name}`);
    log(`Account:        ${account}`);
    log(`Recovery key:   ${key.address} (matches the key stored in the account's validator ✔)`);
    log(`USDC balance:   ${usdc(balance)}`);
    log(`Destination:    ${opts.to}`);

    // 2) The user operation: nonce selects the recovery validator; callData = execute(USDC.transfer(to, amount)).
    const nonce = await read(ENTRY_POINT_V07, 'getNonce', [account, recoveryNonceKey()]);
    const price = await gasPrice(bundler, rpc);
    let paymasterFields = {};
    let terms = null;
    if (opts.gas === 'usdc') {
        terms = {
            price: await read(net.paymaster, 'fetchPrice'),
            additionalGasCharge: await read(net.paymaster, 'additionalGasCharge', [], [{ type: 'uint32' }]),
            feeSpread: await read(net.paymaster, 'feeSpread', [], [{ type: 'uint32' }]),
        };
        const allowance = await read(net.usdc, 'allowance', [account, net.paymaster]);
        let paymasterData = '0x00'; // mode 0, the account already allows the paymaster to take the fee
        if (allowance < 500000n) {
            // Give the Circle Paymaster an allowance with an EIP-2612 permit, signed by the recovery key THROUGH the account
            // (ERC-1271: Kernel wraps the hash, the ECDSA validator checks it).
            const permitValue = balance < 1000000n ? balance : 1000000n;
            const permitHash = hashTypedData({
                domain: { name: await read(net.usdc, 'name', [], [{ type: 'string' }]), version: await read(net.usdc, 'version', [], [{ type: 'string' }]), chainId, verifyingContract: net.usdc },
                types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
                primaryType: 'Permit',
                message: { owner: account, spender: net.paymaster, value: permitValue, nonce: await read(net.usdc, 'nonces', [account]), deadline: 2n ** 256n - 1n },
            });
            const sig = await key.sign({ hash: kernelWrappedHash(permitHash, account, chainId) });
            paymasterData = concatHex(['0x00', net.usdc, toHex(permitValue, { size: 32 }), concatHex(['0x01', ECDSA_VALIDATOR, sig])]);
            log('Gas allowance:  a USDC permit for the Circle Paymaster is included (signed by the recovery key).');
        }
        paymasterFields = { paymaster: net.paymaster, paymasterData, paymasterVerificationGasLimit: 200000n, paymasterPostOpGasLimit: 60000n };
    }
    const draft = {
        sender: account, nonce, callData: usdcTransferCallData(net.usdc, opts.to, 1n),
        callGasLimit: 0n, verificationGasLimit: 0n, preVerificationGas: 0n, ...price, ...paymasterFields, signature: '0x',
    };
    // Estimate with a REAL signature (over the draft): the validator uses solady's ECDSA.recover, which reverts on a
    // made-up signature. If the bundler changes the gas fields while estimating, the check just says "no", which
    // estimation tolerates.
    draft.signature = await key.signMessage({ message: { raw: getUserOperationHash({ userOperation: draft, entryPointAddress: ENTRY_POINT_V07, entryPointVersion: '0.7', chainId }) } });
    const est = await bundler('eth_estimateUserOperationGas', [toRpc(draft), ENTRY_POINT_V07]);
    const gas = {
        callGasLimit: bump(est.callGasLimit), verificationGasLimit: bump(est.verificationGasLimit), preVerificationGas: bump(est.preVerificationGas),
    };
    let amount = balance;
    if (opts.gas === 'usdc') {
        gas.paymasterVerificationGasLimit = bump(est.paymasterVerificationGasLimit ?? 200000n);
        gas.paymasterPostOpGasLimit = [bump(est.paymasterPostOpGasLimit ?? 60000n), BigInt(terms.additionalGasCharge) + 15000n, 60000n].reduce((a, b) => (a > b ? a : b));
        const reserve = (paymasterMaxCharge(gas, price.maxFeePerGas, terms) * 110n) / 100n + 1n;
        amount = balance - reserve;
        if (amount <= 0n) throw new ExitError(`The balance (${usdc(balance)} USDC) does not cover the network fee (up to ${usdc(reserve)} USDC). Try --gas eth.`);
        log(`Network fee:    at most ${usdc(reserve)} USDC (Circle Paymaster); unused fee stays in the account`);
    } else {
        const prefund = ethPrefund(gas, price.maxFeePerGas);
        const have = BigInt(await rpc('eth_getBalance', [account, 'latest']));
        if (have < prefund) throw new ExitError(`The account needs at least ${eth(prefund)} ETH for the network fee and has ${eth(have)}. Send a little ETH to ${account} first, or use --gas usdc.`);
        log(`Network fee:    at most ${eth(prefund)} ETH (paid by the account)`);
    }
    log(`Will send:      ${usdc(amount)} USDC → ${opts.to}`);

    const op = { ...draft, callData: usdcTransferCallData(net.usdc, opts.to, amount), ...gas, signature: '0x' };
    const userOpHash = getUserOperationHash({ userOperation: op, entryPointAddress: ENTRY_POINT_V07, entryPointVersion: '0.7', chainId });
    if (opts.dryRun) {
        log('Dry run: nothing was sent.');
        return { dryRun: true, amount, userOpHash, nonceKey: recoveryNonceKey() };
    }
    if (!opts.yes && !(await (deps.confirm ?? confirm)('Type YES to send: '))) throw new ExitError('Cancelled. Nothing was sent.');

    // 3) Sign with the recovery key (ECDSAValidator accepts the eth-signed-message form of the userOpHash) and send.
    op.signature = await key.signMessage({ message: { raw: userOpHash } });
    const sent = await bundler('eth_sendUserOperation', [toRpc(op), ENTRY_POINT_V07]);
    log(`Sent. userOpHash ${sent}`);
    for (let i = 0; i < 60; i++) {
        await sleep(3000);
        const receipt = await bundler('eth_getUserOperationReceipt', [sent]);
        if (receipt) {
            const txHash = receipt.receipt?.transactionHash;
            if (!receipt.success) throw new ExitError(`The operation was included but FAILED: ${net.explorer}/tx/${txHash}`);
            const left = await read(net.usdc, 'balanceOf', [account]);
            log(`Done ✔  ${net.explorer}/tx/${txHash}`);
            log(`Account USDC now:     ${usdc(left)}`);
            log(`Destination USDC now: ${usdc(await read(net.usdc, 'balanceOf', [opts.to]))}`);
            return { userOpHash: sent, signedHash: userOpHash, txHash, amount };
        }
    }
    throw new ExitError(`No receipt after 3 minutes. Look up ${sent} on a 4337 explorer (e.g. jiffyscan) before trying again.`);
}

/** Read-only: what is on chain at this address (no key needed). Shows that the recovery key lives in the SAME account. */
export async function inspect(opts, deps = {}) {
    const log = deps.log ?? ((l) => console.log(l));
    const net = CHAINS[opts.chain];
    const rpc = jsonRpc(opts.rpc ?? net.rpc, deps.fetchFn);
    const read = caller(rpc);
    const account = opts.account;
    const code = await rpc('eth_getCode', [account, 'latest']);
    log(`Network:            ${net.name}`);
    log(`Account:            ${account}`);
    if (!code || code === '0x') {
        log('Smart account:      not deployed yet (counterfactual address)');
    } else {
        const domain = decodeAbiParameters(
            [{ type: 'bytes1' }, { type: 'string' }, { type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }, { type: 'uint256[]' }],
            await rpc('eth_call', [{ to: account, data: encodeFunctionData({ abi, functionName: 'eip712Domain' }) }, 'latest']),
        );
        const root = await read(account, 'rootValidator', [], [{ type: 'bytes21' }]);
        log(`Smart account:      ${domain[1]} ${domain[2]} (deployed, ${(code.length - 2) / 2} bytes of proxy code)`);
        log(`Root validator:     ${getAddress('0x' + root.slice(4))} (the passkey)`);
    }
    const owner = await read(ECDSA_VALIDATOR, 'ecdsaValidatorStorage', [account], [{ type: 'address' }]);
    log(`Recovery key:       ${owner === '0x0000000000000000000000000000000000000000' ? 'none' : `${getAddress(owner)} (ECDSAValidator ${ECDSA_VALIDATOR})`}`);
    log(`USDC (account):     ${usdc(await read(net.usdc, 'balanceOf', [account]))}`);
    if (opts.to) log(`USDC (${opts.to.slice(0, 8)}…):  ${usdc(await read(net.usdc, 'balanceOf', [opts.to]))}`);
    return { owner };
}

async function confirm(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((r) => rl.question(question, r));
    rl.close();
    return answer.trim() === 'YES';
}

/** Ask for the key without echoing it. */
async function askHidden(question) {
    process.stdout.write(question);
    const rl = createInterface({ input: process.stdin, output: null, terminal: true });
    const answer = await new Promise((r) => rl.question('', r));
    rl.close();
    process.stdout.write('\n');
    return answer;
}

export const HELP = `Usage: node exit.mjs --account 0x… --to 0x… [--key-file FILE] [--chain base-sepolia|base] [--gas usdc|eth]
                    [--rpc URL] [--bundler URL] [--dry-run] [--yes]
       node exit.mjs --account 0x… [--to 0x…] --inspect     (read-only: validators and balances, no key needed)
Moves all USDC out of a CuPay account with its recovery key only. See README.md.`;

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(HELP);
        return;
    }
    if (opts.inspect) {
        await inspect(opts);
        return;
    }
    const text = opts.keyFile ? readFileSync(opts.keyFile, 'utf8') : (process.env.RECOVERY_KEY || (await askHidden('Recovery key (hidden): ')));
    await exit(opts, readKey(text));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    main().catch((e) => {
        console.error(e instanceof ExitError ? `Error: ${e.message}` : `Error: ${e?.shortMessage ?? e?.message ?? e}`);
        process.exit(1);
    });
}
